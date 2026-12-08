/**
 * Outbound reverse WebSocket tunnel client (`DeviceRunner`) and pairing helper
 * (`pairDeviceWithHub`) with automatic exponential-backoff reconnect, heartbeat
 * lease enforcement, and immediate subprocess cleanup on disconnect.
 * @module @deepseek-ai/dsh-experimental-device-runner/runner
 */

import { hostname } from 'node:os'
import WebSocket from 'ws'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceError,
  PairExchangeResponseSchema,
  encodeTunnelFrame,
  errorToWire,
  parseTunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type {
  DeviceCapabilities,
  DevicePlatform,
  DeviceRootInfo,
  TunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import { detectRunnerBash } from './bash-detect.ts'
import { saveRunnerConfig } from './config.ts'
import type { DeviceRunnerStoredConfig } from './config.ts'
import { RunnerRootFence, canonicalizeAuthorizedRoots } from './root-fence.ts'
import { RunnerRpcExecutor } from './rpc-handler.ts'

/** Runner software version reported during pairing and tunnel handshakes. */
export const DEVICE_RUNNER_VERSION = '0.2.3-alpha.3'

/** Permanent WebSocket close codes that must NOT trigger automatic reconnect. */
const PERMANENT_CLOSE_CODES = new Set([4001, 4004, 4005, 4006])

/**
 * Resolve the supported {@link DevicePlatform} for the current Node runtime.
 * @param platform - Node `process.platform` string to normalize.
 * @returns normalized device platform tag.
 */
export function currentDevicePlatform(platform: NodeJS.Platform = process.platform): DevicePlatform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/**
 * Build the WebSocket tunnel URL from an HTTP/HTTPS hub base URL and tunnel path.
 * @param hubUrl - base HTTP or HTTPS URL of the cloud hub.
 * @param tunnelPath - WebSocket upgrade path on the hub.
 * @returns `ws://` or `wss://` URL string.
 */
export function buildTunnelWsUrl(hubUrl: string, tunnelPath: string): string {
  const url = new URL(tunnelPath, hubUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/** Options for one-time pairing via {@link pairDeviceWithHub}. */
export interface PairDeviceOptions {
  /** Base HTTP/HTTPS URL of the cloud DeepSeek Harness host. */
  hubUrl: string
  /** One-time pairing code issued in the cloud Web UI. */
  pairingCode: string
  /** Local root directories to authorize for remote agent access. */
  roots: readonly DeviceRootInfo[]
  /** Optional display name for this device (defaults to OS hostname). */
  deviceName?: string
  /** Optional HTTP pairing path override (defaults to `/api/device-tunnel/pair`). */
  pairPath?: string
  /** Optional file path to save the `0600` credentials config automatically. */
  configPath?: string
}

/**
 * Build wire capabilities from a detected local shell result and optional MCP server names.
 * @param detected - result from {@link detectRunnerBash}.
 * @param mcpServers - optional list of configured local stdio MCP server names.
 * @returns wire capabilities object.
 */
export function buildRunnerCapabilities(
  detected: { shell: 'bash' | 'pwsh' | 'none'; bashPath?: string | undefined; pwshPath?: string | undefined },
  mcpServers?: readonly string[],
): DeviceCapabilities {
  return {
    fs: true,
    proc: true,
    shell: detected.shell,
    ...(detected.bashPath !== undefined ? { bashPath: detected.bashPath } : {}),
    ...(detected.pwshPath !== undefined ? { pwshPath: detected.pwshPath } : {}),
    pty: true,
    ...(mcpServers && mcpServers.length > 0 ? { mcpServers: [...mcpServers] } : {}),
  }
}

/**
 * Exchange a one-time pairing code with the cloud hub for permanent device credentials,
 * optionally persisting them to disk with `0600` permissions.
 * @param options - hub URL, pairing code, authorized roots, and optional config path.
 * @returns persisted runner configuration ready to pass into {@link DeviceRunner}.
 */
export async function pairDeviceWithHub(options: PairDeviceOptions): Promise<DeviceRunnerStoredConfig> {
  const platform = currentDevicePlatform()
  const canonicalRoots = await canonicalizeAuthorizedRoots(options.roots)
  const capabilities = buildRunnerCapabilities(await detectRunnerBash(platform))
  const deviceName = options.deviceName?.trim() || hostname()
  const pairUrl = new URL(options.pairPath ?? '/api/device-tunnel/pair', options.hubUrl).toString()

  const response = await fetch(pairUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      pairingCode: options.pairingCode,
      deviceName,
      platform,
      arch: process.arch,
      runnerVersion: DEVICE_RUNNER_VERSION,
      roots: canonicalRoots,
      capabilities,
    }),
  })

  if (!response.ok) {
    let message = `Pairing failed with HTTP ${response.status}`
    let code: 'DEVICE_PAIRING_INVALID' | 'DEVICE_PAIRING_EXPIRED' | 'DEVICE_RPC_INVALID' = 'DEVICE_RPC_INVALID'
    try {
      const body = (await response.json()) as { code?: string; message?: string }
      if (body.message) message = body.message
      if (body.code === 'DEVICE_PAIRING_INVALID' || body.code === 'DEVICE_PAIRING_EXPIRED') {
        code = body.code
      }
    } catch (err) {
      void err
    }
    throw new DeviceError(message, code)
  }

  const parsed = PairExchangeResponseSchema.parse(await response.json())
  const stored: DeviceRunnerStoredConfig = {
    hubUrl: options.hubUrl,
    tunnelPath: parsed.tunnelPath,
    deviceId: parsed.deviceId,
    deviceToken: parsed.deviceToken,
    deviceName,
    ownerAccountId: parsed.ownerAccountId,
    roots: canonicalRoots,
  }
  if (options.configPath) {
    await saveRunnerConfig(options.configPath, stored)
  }
  return stored
}

/** Options configuring a live {@link DeviceRunner} instance. */
export interface DeviceRunnerOptions {
  /** Persisted pairing credentials and authorized local roots. */
  readonly config: DeviceRunnerStoredConfig
  /** Initial reconnect delay in milliseconds. @default 1000 */
  readonly initialReconnectDelayMs?: number
  /** Maximum reconnect backoff delay in milliseconds. @default 30000 */
  readonly maxReconnectDelayMs?: number
  /** Callback fired whenever the runner completes a handshake and goes online. */
  readonly onConnected?: () => void
  /** Callback fired whenever a live tunnel disconnects. */
  readonly onDisconnected?: (code: number, reason: string) => void
}

/**
 * Outbound reverse-tunnel runner executing cloud-dispatched `roots.*`, `fs.*`,
 * and `proc.*` RPCs strictly inside the developer's authorized local roots.
 */
export class DeviceRunner {
  private readonly initialDelayMs: number
  private readonly maxDelayMs: number
  private executor: RunnerRpcExecutor | undefined
  private capabilities: DeviceCapabilities | undefined
  private canonicalRoots: DeviceRootInfo[] = []
  private ws: WebSocket | undefined
  private connected = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private leaseTimer: ReturnType<typeof setInterval> | undefined
  private lastHubActivityAt = 0
  private attempt = 0
  private readonly inflight = new Map<string, AbortController>()
  private firstConnectResolve: (() => void) | undefined
  private firstConnectReject: ((err: Error) => void) | undefined

  constructor(private readonly options: DeviceRunnerOptions) {
    this.initialDelayMs = options.initialReconnectDelayMs ?? 1_000
    this.maxDelayMs = options.maxReconnectDelayMs ?? 30_000
  }

  /** Whether the runner currently has an authenticated live tunnel to the cloud hub. */
  get isConnected(): boolean {
    return this.connected
  }

  /** Canonicalized local roots currently enforced by this runner. */
  get authorizedRoots(): readonly DeviceRootInfo[] {
    return this.canonicalRoots
  }

  /**
   * Initialize local services and establish the outbound WebSocket tunnel.
   * Resolves once the first `hello.ack` completes (or rejects on permanent auth error).
   */
  async start(): Promise<void> {
    const platform = currentDevicePlatform()
    this.canonicalRoots = await canonicalizeAuthorizedRoots(this.options.config.roots)
    const mcpNames = Object.keys(this.options.config.mcpServers ?? {})
    this.capabilities = buildRunnerCapabilities(await detectRunnerBash(platform), mcpNames)

    const fence = new RunnerRootFence(platform, this.canonicalRoots)
    this.executor = new RunnerRpcExecutor(fence, this.options.config.mcpServers)
    await this.executor.start()

    await new Promise<void>((resolve, reject) => {
      this.firstConnectResolve = resolve
      this.firstConnectReject = reject
      this.connectOnce()
    })
  }

  /** Close the tunnel cleanly, stop reconnect timers, and terminate all local child processes. */
  async stop(): Promise<void> {
    this.connected = false
    const pendingReject = this.firstConnectReject
    this.firstConnectResolve = undefined
    this.firstConnectReject = undefined
    pendingReject?.(new DeviceError('Device runner stopped before initial connection completed.', 'DEVICE_ABORTED'))
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.leaseTimer !== undefined) {
      clearInterval(this.leaseTimer)
      this.leaseTimer = undefined
    }
    this.abortAllInflight()
    if (this.ws) {
      const sock = this.ws
      this.ws = undefined
      sock.close(1000, 'runner stopping')
    }
    if (this.executor) {
      const exec = this.executor
      this.executor = undefined
      await exec.dispose()
    }
  }

  private sendIfOpen(ws: WebSocket, frame: TunnelFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeTunnelFrame(frame))
    }
  }

  private connectOnce(): void {
    const wsUrl = buildTunnelWsUrl(this.options.config.hubUrl, this.options.config.tunnelPath)
    const ws = new WebSocket(wsUrl)
    this.ws = ws

    ws.once('open', () => {
      this.sendIfOpen(ws, {
        type: 'hello',
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        deviceId: this.options.config.deviceId,
        deviceToken: this.options.config.deviceToken,
        deviceName: this.options.config.deviceName,
        platform: currentDevicePlatform(),
        arch: process.arch,
        runnerVersion: DEVICE_RUNNER_VERSION,
        roots: this.canonicalRoots,
        capabilities: this.capabilities as DeviceCapabilities,
      })
    })

    ws.on('message', (data) => {
      const raw = (data as Buffer).toString('utf8')
      this.handleMessage(ws, raw)
    })

    ws.once('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8')
      this.handleDisconnect(ws, code, reason)
    })

    ws.on('error', () => {
      // Follow-up 'close' event drives disconnect and reconnect handling.
    })
  }

  private handleMessage(ws: WebSocket, raw: string): void {
    this.lastHubActivityAt = Date.now()
    let frame: TunnelFrame
    try {
      frame = parseTunnelFrame(raw)
    } catch {
      ws.close(4003, 'invalid frame')
      return
    }

    switch (frame.type) {
      case 'hello.ack': {
        this.connected = true
        this.attempt = 0
        this.lastHubActivityAt = Date.now()
        this.startLeaseWatchdog(ws, frame.leaseTimeoutMs)
        const resolve = this.firstConnectResolve
        this.firstConnectResolve = undefined
        this.firstConnectReject = undefined
        resolve?.()
        this.options.onConnected?.()
        return
      }
      case 'ping':
        this.sendIfOpen(ws, { type: 'pong', ts: frame.ts })
        return
      case 'pong':
        return
      case 'rpc.cancel': {
        const controller = this.inflight.get(frame.reqId)
        if (controller) {
          controller.abort()
          this.inflight.delete(frame.reqId)
        }
        return
      }
      case 'rpc.req': {
        void this.dispatchRpc(ws, frame.reqId, frame.method, frame.params)
        return
      }
      default:
        return
    }
  }

  private async dispatchRpc(ws: WebSocket, reqId: string, method: string, params: unknown): Promise<void> {
    const executor = this.executor as RunnerRpcExecutor
    const controller = new AbortController()
    this.inflight.set(reqId, controller)
    const sendFrame = (frame: TunnelFrame): void => {
      this.sendIfOpen(ws, frame)
    }

    try {
      const result = await executor.execute(method, params, sendFrame, controller.signal)
      sendFrame({ type: 'rpc.res', reqId, ok: true, result })
    } catch (err) {
      sendFrame({ type: 'rpc.res', reqId, ok: false, error: errorToWire(err) })
    } finally {
      this.inflight.delete(reqId)
    }
  }

  private startLeaseWatchdog(ws: WebSocket, leaseTimeoutMs: number): void {
    if (this.leaseTimer !== undefined) clearInterval(this.leaseTimer)
    const checkEvery = Math.max(20, Math.floor(leaseTimeoutMs / 3))
    this.leaseTimer = setInterval(() => {
      if (Date.now() - this.lastHubActivityAt >= leaseTimeoutMs) {
        ws.close(4002, 'hub lease expired')
      }
    }, checkEvery)
    this.leaseTimer.unref()
  }

  private handleDisconnect(ws: WebSocket, code: number, reason: string): void {
    if (this.ws !== ws) return
    this.ws = undefined
    const wasConnected = this.connected
    this.connected = false
    if (this.leaseTimer !== undefined) {
      clearInterval(this.leaseTimer)
      this.leaseTimer = undefined
    }

    this.abortAllInflight()
    void this.executor?.terminateAllProcesses()

    if (wasConnected) {
      this.options.onDisconnected?.(code, reason)
    }

    if (PERMANENT_CLOSE_CODES.has(code)) {
      const reject = this.firstConnectReject
      this.firstConnectResolve = undefined
      this.firstConnectReject = undefined
      reject?.(new DeviceError(`Tunnel rejected permanently (close ${code}: ${reason || 'unauthorized'}).`, 'DEVICE_UNAUTHORIZED'))
      return
    }

    const base = Math.min(this.maxDelayMs, this.initialDelayMs * 2 ** this.attempt)
    this.attempt += 1
    const jitter = Math.floor(Math.random() * Math.min(500, base * 0.25))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connectOnce()
    }, base + jitter)
    this.reconnectTimer.unref()
  }

  private abortAllInflight(): void {
    for (const controller of this.inflight.values()) {
      controller.abort()
    }
    this.inflight.clear()
  }
}
