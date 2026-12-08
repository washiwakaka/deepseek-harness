/**
 * Cloud device hub Cordis service (`ctx.deviceHub`): manages one-time pairing
 * codes, HTTP pairing exchange, reverse WebSocket tunnel connections,
 * workspace-to-device bindings, and per-device FileSystem/Subprocess adapters.
 * @module @deepseek-ai/dsh-experimental-device-hub
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceError,
  DeviceId,
  PairingCode,
  PairExchangeRequestSchema,
  encodeTunnelFrame,
  isPathWithinRoots,
  parseTunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceRootInfo } from '@deepseek-ai/dsh-experimental-device-protocol'
import { DeviceConnection } from './connection.ts'
import { DeviceFileSystemAdapter } from './fs-adapter.ts'
import {
  DeviceHubStore,
  generateDeviceToken,
  generatePairingCodeString,
  hashDeviceToken,
  verifyDeviceToken,
} from './store.ts'
import { DeviceSubprocessAdapter } from './subprocess-adapter.ts'
import type {
  DeviceBrowseResult,
  DeviceHubConfig,
  DeviceRecord,
  DeviceStatusChangedEvent,
  DeviceView,
  DeviceWorkspaceBinding,
  PairingTicket,
} from './types.ts'

export type { DeviceConnectionOptions, TunnelStreamSink } from './connection.ts'
export type {
  DeviceBrowseEntry,
  DeviceBrowseResult,
  DeviceHubConfig,
  DeviceRecord,
  DeviceStatusChangedEvent,
  DeviceView,
  DeviceWorkspaceBinding,
  PairingTicket,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cloud host hub for paired developer devices and reverse WebSocket tunnels. */
    deviceHub: DeviceHubService
  }
  interface Events {
    /**
     * Emitted whenever a paired device connects, disconnects, updates roots, or is revoked.
     * @mode emit
     * @param event - device status change payload.
     */
    'device/status-changed'(event: DeviceStatusChangedEvent): void
    /**
     * Emitted whenever a workspace-to-device binding is added or removed.
     * @mode emit
     * @param event - affected workspace id and reason.
     */
    'device/binding-changed'(event: {
      readonly workspaceId: WorkspaceId
      readonly deviceId: DeviceId
      readonly reason: 'bound' | 'unbound'
    }): void
  }
}

const MAX_PAIR_BODY_BYTES = 64 * 1024
const DEFAULT_TUNNEL_PATH = '/api/device-tunnel'
const DEFAULT_PAIR_PATH = '/api/device-tunnel/pair'
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_LEASE_TIMEOUT_MS = 45_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_RPC_TIMEOUT_MS = 60_000

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = chunk as Uint8Array
    total += buf.byteLength
    if (total > MAX_PAIR_BODY_BYTES) {
      throw new DeviceError('Pairing request body exceeds size limit.', 'DEVICE_RPC_INVALID')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new DeviceError(`Malformed JSON in pairing request: ${String(err)}`, 'DEVICE_RPC_INVALID', { cause: err })
  }
}

/**
 * Cordis service hosting the cloud side of the reverse device tunnel, pairing
 * lifecycle, workspace-to-device bindings, and remote execution adapters.
 */
export class DeviceHubService extends Service {
  static readonly inject = []

  static readonly Config: z<DeviceHubConfig> = z.object({
    storeDir: z.string().description('Directory holding paired device records and workspace bindings'),
    tunnelPath: z.string().default(DEFAULT_TUNNEL_PATH).description('WebSocket upgrade path for device tunnels'),
    pairPath: z.string().default(DEFAULT_PAIR_PATH).description('HTTP POST path for one-time device pairing exchange'),
    pairingTtlMs: z.number().default(DEFAULT_PAIRING_TTL_MS).description('Default pairing code lifetime in milliseconds'),
    heartbeatIntervalMs: z.number().default(DEFAULT_HEARTBEAT_INTERVAL_MS).description('Heartbeat ping interval in milliseconds'),
    leaseTimeoutMs: z.number().default(DEFAULT_LEASE_TIMEOUT_MS).description('Tunnel silence timeout before disconnect in milliseconds'),
    handshakeTimeoutMs: z.number().default(DEFAULT_HANDSHAKE_TIMEOUT_MS).description('Maximum wait for runner hello frame in milliseconds'),
    rpcTimeoutMs: z.number().default(DEFAULT_RPC_TIMEOUT_MS).description('Default RPC timeout in milliseconds'),
  })

  private readonly store: DeviceHubStore
  private readonly tunnelPath: string
  private readonly pairPath: string
  private readonly pairingTtlMs: number
  private readonly heartbeatIntervalMs: number
  private readonly leaseTimeoutMs: number
  private readonly handshakeTimeoutMs: number
  private readonly rpcTimeoutMs: number

  private readonly pairingTickets = new Map<PairingCode, PairingTicket>()
  private readonly connections = new Map<DeviceId, DeviceConnection>()
  private readonly wss = new WebSocketServer({ noServer: true })
  private disposing = false

  constructor(ctx: Context, config: DeviceHubConfig) {
    super(ctx, 'deviceHub')
    const storeDir = config.storeDir ?? join(resolveDshHome(), 'device-hub')
    this.store = new DeviceHubStore(storeDir)
    this.tunnelPath = config.tunnelPath as string
    this.pairPath = config.pairPath as string
    this.pairingTtlMs = config.pairingTtlMs as number
    this.heartbeatIntervalMs = config.heartbeatIntervalMs as number
    this.leaseTimeoutMs = config.leaseTimeoutMs as number
    this.handshakeTimeoutMs = config.handshakeTimeoutMs as number
    this.rpcTimeoutMs = config.rpcTimeoutMs as number
  }

  /** Initialize persistence, register WebServer routes, and bind teardown effects. */
  async [Service.init](): Promise<void> {
    await this.store.load()

    this.ctx.effect(() => async () => {
      this.disposing = true
      for (const conn of [...this.connections.values()]) {
        conn.close(1001, 'hub shutting down')
      }
      this.connections.clear()
      this.pairingTickets.clear()
      await new Promise<void>((resolve) => {
        this.wss.close(() => {
          resolve()
        })
      })
      await this.store.flush()
    }, 'deviceHub: close tunnels')

    this.ctx.on('domain/changed', (change) => {
      if (change.domain === 'workspace' && change.table === 'workspaces' && change.operation === 'deleted') {
        void this.unbindWorkspace(WorkspaceId(change.key))
      }
    })

    const webFork = this.ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() =>
        webCtx.webServer.register({
          kind: 'exact',
          path: this.pairPath,
          auth: 'anonymous',
          handler: (req, res) => this.handlePairHttpRequest(req, res),
        }),
      )
      webCtx.effect(() =>
        webCtx.webServer.registerUpgrade({
          path: this.tunnelPath,
          auth: 'anonymous',
          handler: (req, socket, head) => {
            this.handleTunnelUpgrade(req, socket, head)
          },
        }),
      )
    })
    if (this.ctx.get('webServer')) {
      await webFork
    }
  }

  /** Configured WebSocket upgrade path exposed to local runners. */
  get configuredTunnelPath(): string {
    return this.tunnelPath
  }

  /** Configured HTTP POST pairing exchange path exposed to local runners. */
  get configuredPairPath(): string {
    return this.pairPath
  }

  /**
   * Issue a one-time pairing code owned by `ownerAccountId`.
   * @param ownerAccountId - account identifier of the authenticated developer.
   * @param ttlMs - optional override for code lifetime in milliseconds.
   * @returns newly issued pairing ticket.
   */
  createPairingCode(ownerAccountId: string, ttlMs?: number): PairingTicket {
    this.pruneExpiredTickets()
    const now = Date.now()
    const code = PairingCode(generatePairingCodeString())
    const ticket: PairingTicket = {
      code,
      ownerAccountId,
      createdAt: now,
      expiresAt: now + (ttlMs ?? this.pairingTtlMs),
    }
    this.pairingTickets.set(code, ticket)
    return ticket
  }

  /**
   * Exchange a one-time pairing code and runner descriptor for a permanent device credential.
   * @param rawPayload - parsed JSON body from `POST /api/device-tunnel/pair`.
   * @returns paired device credentials and tunnel path.
   */
  async exchangePairingCode(rawPayload: unknown): Promise<{
    deviceId: DeviceId
    deviceToken: string
    tunnelPath: string
    ownerAccountId: string
  }> {
    const parsed = PairExchangeRequestSchema.safeParse(rawPayload)
    if (!parsed.success) {
      throw new DeviceError(
        `Invalid pairing payload: ${parsed.error.issues.map(i => i.message).join('; ')}`,
        'DEVICE_RPC_INVALID',
      )
    }

    const code = PairingCode(parsed.data.pairingCode.trim().toUpperCase())
    const ticket = this.pairingTickets.get(code)
    if (!ticket) {
      throw new DeviceError('Pairing code is invalid or has already been used.', 'DEVICE_PAIRING_INVALID')
    }
    this.pairingTickets.delete(code)
    if (Date.now() > ticket.expiresAt) {
      throw new DeviceError('Pairing code has expired.', 'DEVICE_PAIRING_EXPIRED')
    }

    const now = Date.now()
    const deviceId = DeviceId(randomUUID())
    const deviceToken = generateDeviceToken()
    const record: DeviceRecord = {
      deviceId,
      ownerAccountId: ticket.ownerAccountId,
      deviceName: parsed.data.deviceName,
      platform: parsed.data.platform,
      arch: parsed.data.arch,
      runnerVersion: parsed.data.runnerVersion,
      tokenHash: hashDeviceToken(deviceToken),
      roots: [...parsed.data.roots],
      capabilities: { ...parsed.data.capabilities },
      createdAt: now,
      lastSeenAt: now,
    }
    await this.store.saveDevice(record)
    this.emitStatus(record, false, 'paired')

    return {
      deviceId,
      deviceToken,
      tunnelPath: this.tunnelPath,
      ownerAccountId: ticket.ownerAccountId,
    }
  }

  /**
   * List all non-revoked paired devices belonging to `ownerAccountId` (or all if omitted).
   * @param ownerAccountId - optional account filter.
   * @returns device views with live online status.
   */
  listDevices(ownerAccountId?: string): DeviceView[] {
    return this.store
      .listDevices(ownerAccountId)
      .filter(rec => rec.revokedAt === undefined)
      .map(rec => this.toDeviceView(rec))
  }

  /**
   * Inspect one paired device by id, optionally verifying ownership.
   * @param deviceId - paired device identifier.
   * @param ownerAccountId - when provided, returns `undefined` if owned by another account.
   * @returns device view or `undefined`.
   */
  getDevice(deviceId: DeviceId, ownerAccountId?: string): DeviceView | undefined {
    const rec = this.store.getDevice(deviceId)
    if (!rec || rec.revokedAt !== undefined) return undefined
    if (ownerAccountId !== undefined && rec.ownerAccountId !== ownerAccountId) return undefined
    return this.toDeviceView(rec)
  }

  /**
   * Revoke a paired device, disconnecting any active tunnel immediately.
   * @param deviceId - paired device identifier to revoke.
   * @param ownerAccountId - account requesting revocation; must match device owner unless `allowAdmin` is true.
   * @param options - optional authorization flags (e.g. `allowAdmin` for incident response).
   */
  async revokeDevice(
    deviceId: DeviceId,
    ownerAccountId: string,
    options?: { allowAdmin?: boolean },
  ): Promise<void> {
    const rec = this.store.getDevice(deviceId)
    if (!rec || (!options?.allowAdmin && rec.ownerAccountId !== ownerAccountId)) {
      throw new DeviceError(`Device '${deviceId}' not found or not owned by account.`, 'DEVICE_ACCESS_DENIED')
    }
    rec.revokedAt = Date.now()
    await this.store.saveDevice(rec)
    for (const binding of this.store.listBindings()) {
      if (binding.deviceId !== deviceId) continue
      await this.store.deleteBinding(binding.workspaceId)
      this.ctx.emit('device/binding-changed', {
        workspaceId: binding.workspaceId,
        deviceId,
        reason: 'unbound',
      })
    }
    const active = this.connections.get(deviceId)
    if (active) {
      active.close(4004, 'device revoked')
    }
    this.emitStatus(rec, false, 'revoked')
  }

  /**
   * Browse an authorized directory on an online paired device owned by `ownerAccountId`.
   * @param deviceId - paired device identifier.
   * @param ownerAccountId - account requesting the browse; must match device owner.
   * @param path - optional subdirectory inside an authorized root; defaults to listing roots.
   * @param signal - optional cancellation signal.
   * @returns directory entries or top-level authorized roots.
   */
  async browseDeviceRoots(
    deviceId: DeviceId,
    ownerAccountId: string,
    path?: string,
    signal?: AbortSignal,
  ): Promise<DeviceBrowseResult> {
    const rec = this.store.getDevice(deviceId)
    if (!rec || rec.revokedAt !== undefined || rec.ownerAccountId !== ownerAccountId) {
      throw new DeviceError(`Device '${deviceId}' not found or access denied.`, 'DEVICE_ACCESS_DENIED')
    }
    const conn = this.requireOnlineConnection(deviceId)
    if (path === undefined) {
      const { roots } = await conn.call('roots.list', {}, signal)
      return {
        path: '',
        entries: roots.map(r => ({ name: r.label ?? r.path, path: r.path, type: 'directory' as const })),
      }
    }
    if (!isPathWithinRoots(conn.platform, conn.roots, path)) {
      throw new DeviceError(`Path '${path}' is outside authorized roots of device '${deviceId}'.`, 'DEVICE_ROOT_DENIED')
    }
    return await conn.call('roots.browse', { path }, signal)
  }

  /**
   * Bind a cloud workspace id to an authorized root directory on a paired device.
   * @param input - workspace id, device id, remote root, and owner account id.
   * @returns persisted binding record.
   */
  async bindWorkspace(input: {
    workspaceId: WorkspaceId
    deviceId: DeviceId
    remoteRoot: string
    ownerAccountId: string
  }): Promise<DeviceWorkspaceBinding> {
    const rec = this.store.getDevice(input.deviceId)
    if (!rec || rec.revokedAt !== undefined || rec.ownerAccountId !== input.ownerAccountId) {
      throw new DeviceError(`Device '${input.deviceId}' not found or access denied.`, 'DEVICE_ACCESS_DENIED')
    }
    const activeRoots = this.connections.get(input.deviceId)?.roots ?? rec.roots
    if (!isPathWithinRoots(rec.platform, activeRoots, input.remoteRoot)) {
      throw new DeviceError(
        `Remote root '${input.remoteRoot}' is not within authorized roots of device '${input.deviceId}'.`,
        'DEVICE_ROOT_DENIED',
      )
    }
    const binding: DeviceWorkspaceBinding = {
      workspaceId: input.workspaceId,
      deviceId: input.deviceId,
      remoteRoot: input.remoteRoot,
      ownerAccountId: input.ownerAccountId,
      platform: rec.platform,
      createdAt: Date.now(),
    }
    await this.store.saveBinding(binding)
    this.ctx.emit('device/binding-changed', {
      workspaceId: binding.workspaceId,
      deviceId: binding.deviceId,
      reason: 'bound',
    })
    return binding
  }

  /**
   * Return the persisted device binding for a workspace, or `undefined` for a pure cloud workspace.
   * @param workspaceId - workspace id to inspect.
   * @returns persisted binding when linked to a paired device.
   */
  getWorkspaceBinding(workspaceId: WorkspaceId): DeviceWorkspaceBinding | undefined {
    return this.store.getBinding(workspaceId)
  }

  /**
   * List all persisted workspace-to-device bindings, optionally filtered by owner account id.
   * @param ownerAccountId - optional account filter.
   * @returns matching workspace bindings.
   */
  listWorkspaceBindings(ownerAccountId?: string): DeviceWorkspaceBinding[] {
    return this.store.listBindings(ownerAccountId)
  }

  /**
   * Remove a workspace-to-device binding if present.
   * @param workspaceId - workspace id to unbind.
   * @returns `true` if a binding was removed.
   */
  async unbindWorkspace(workspaceId: WorkspaceId): Promise<boolean> {
    const existing = this.store.getBinding(workspaceId)
    const removed = await this.store.deleteBinding(workspaceId)
    if (removed && existing) {
      this.ctx.emit('device/binding-changed', {
        workspaceId,
        deviceId: existing.deviceId,
        reason: 'unbound',
      })
    }
    return removed
  }

  /**
   * Check whether a paired device currently has an open reverse tunnel connection.
   * @param deviceId - paired device id.
   * @returns `true` when the tunnel is open.
   */
  isDeviceOnline(deviceId: DeviceId): boolean {
    const conn = this.connections.get(deviceId)
    return conn !== undefined && !conn.closed
  }

  /**
   * Return the live {@link DeviceConnection} for a device, or throw `DEVICE_OFFLINE`.
   * @param deviceId - paired device id.
   * @returns active device tunnel connection.
   */
  requireOnlineConnection(deviceId: DeviceId): DeviceConnection {
    const conn = this.connections.get(deviceId)
    if (!conn || conn.closed) {
      throw new DeviceError(`Paired device '${deviceId}' is currently offline.`, 'DEVICE_OFFLINE')
    }
    return conn
  }

  /**
   * Create a {@link DeviceFileSystemAdapter} dynamically bound to `deviceId`'s current connection.
   * @param deviceId - paired device id.
   * @returns remote filesystem adapter.
   */
  createFileSystemAdapter(deviceId: DeviceId): DeviceFileSystemAdapter {
    return new DeviceFileSystemAdapter(() => this.requireOnlineConnection(deviceId))
  }

  /**
   * Create a {@link DeviceSubprocessAdapter} dynamically bound to `deviceId`'s current connection.
   * @param deviceId - paired device id.
   * @returns remote subprocess adapter.
   */
  createSubprocessAdapter(deviceId: DeviceId): DeviceSubprocessAdapter {
    return new DeviceSubprocessAdapter(() => this.requireOnlineConnection(deviceId))
  }

  /**
   * Search indexed relative file and directory paths beneath an authorized root on an online device.
   * @param deviceId - paired device id.
   * @param input - root path, query text, limits, and excluded directory basenames.
   * @param signal - optional cancellation signal.
   * @returns ranked file and directory candidates relative to `input.root`.
   */
  async searchDeviceFiles(
    deviceId: DeviceId,
    input: {
      readonly root: string
      readonly query: string
      readonly maxResults: number
      readonly maxEntries: number
      readonly excludedDirectories: readonly string[]
    },
    signal?: AbortSignal,
  ): Promise<Array<{ path: string; kind: 'file' | 'directory' }>> {
    const conn = this.requireOnlineConnection(deviceId)
    const res = await conn.call(
      'roots.search',
      {
        root: input.root,
        query: input.query,
        maxResults: input.maxResults,
        maxEntries: input.maxEntries,
        excludedDirectories: [...input.excludedDirectories],
      },
      signal,
    )
    return res.candidates
  }

  /**
   * List local stdio MCP servers exposed by an online paired device.
   * @param deviceId - paired device id.
   * @param signal - optional cancellation signal.
   * @returns status summaries of configured local MCP servers.
   */
  async listDeviceMcpServers(
    deviceId: DeviceId,
    signal?: AbortSignal,
  ): Promise<Array<{ name: string; connected: boolean; toolCount: number }>> {
    const conn = this.requireOnlineConnection(deviceId)
    const res = await conn.call('mcp.servers.list', {}, signal)
    return res.servers
  }

  /**
   * Discover tools exposed by one or all local stdio MCP servers on an online device.
   * @param deviceId - paired device id.
   * @param server - optional server name filter.
   * @param signal - optional cancellation signal.
   * @returns discovered MCP tool descriptors.
   */
  async listDeviceMcpTools(
    deviceId: DeviceId,
    server?: string,
    signal?: AbortSignal,
  ): Promise<Array<{ server: string; name: string; description?: string | undefined; inputSchema: Record<string, unknown> }>> {
    const conn = this.requireOnlineConnection(deviceId)
    const res = await conn.call(
      'mcp.tools.list',
      server !== undefined ? { server } : {},
      signal,
    )
    return res.tools
  }

  /**
   * Invoke one tool on a local stdio MCP server running on an online paired device.
   * @param deviceId - paired device id.
   * @param server - local MCP server name.
   * @param tool - MCP tool name.
   * @param args - optional JSON argument object.
   * @param signal - optional cancellation signal.
   * @returns structured MCP tool call result.
   */
  async callDeviceMcpTool(
    deviceId: DeviceId,
    server: string,
    tool: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ isError: boolean; content: unknown[] }> {
    const conn = this.requireOnlineConnection(deviceId)
    return await conn.call(
      'mcp.tools.call',
      {
        server,
        tool,
        ...(args !== undefined ? { arguments: args } : {}),
      },
      signal,
    )
  }

  private toDeviceView(rec: DeviceRecord): DeviceView {
    const active = this.connections.get(rec.deviceId)
    return {
      deviceId: rec.deviceId,
      ownerAccountId: rec.ownerAccountId,
      deviceName: rec.deviceName,
      platform: rec.platform,
      arch: rec.arch,
      runnerVersion: rec.runnerVersion,
      roots: active ? [...active.roots] : [...rec.roots],
      capabilities: active ? { ...active.capabilities } : { ...rec.capabilities },
      online: active !== undefined && !active.closed,
      createdAt: rec.createdAt,
      lastSeenAt: rec.lastSeenAt,
    }
  }

  private persistDeviceBestEffort(record: DeviceRecord): void {
    void this.store.saveDevice(record).catch(() => undefined)
  }

  private emitStatus(
    rec: DeviceRecord,
    online: boolean,
    reason: DeviceStatusChangedEvent['reason'],
  ): void {
    this.ctx.emit('device/status-changed', {
      deviceId: rec.deviceId,
      ownerAccountId: rec.ownerAccountId,
      online,
      reason,
    })
  }

  private pruneExpiredTickets(): void {
    const now = Date.now()
    for (const [code, ticket] of this.pairingTickets) {
      if (now > ticket.expiresAt) {
        this.pairingTickets.delete(code)
      }
    }
  }

  private async handlePairHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { code: 'DEVICE_RPC_INVALID', message: 'Method not allowed; use POST.' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const result = await this.exchangePairingCode(body)
      sendJson(res, 200, result)
    } catch (err) {
      if (err instanceof DeviceError) {
        const status =
          err.code === 'DEVICE_PAIRING_INVALID'
            ? 401
            : err.code === 'DEVICE_PAIRING_EXPIRED'
              ? 410
              : 400
        sendJson(res, status, { code: err.code, message: err.message })
        return
      }
      sendJson(res, 500, { code: 'DEVICE_INTERNAL_ERROR', message: String(err) })
    }
  }

  private handleTunnelUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.acceptSocketHandshake(ws)
    })
  }

  private acceptSocketHandshake(ws: WebSocket): void {
    const handshakeTimer = setTimeout(() => {
      ws.close(4008, 'handshake timeout')
    }, this.handshakeTimeoutMs)
    handshakeTimer.unref()

    const onCloseBeforeAuth = (): void => {
      clearTimeout(handshakeTimer)
    }
    ws.once('close', onCloseBeforeAuth)

    ws.once('message', (data) => {
      clearTimeout(handshakeTimer)
      ws.off('close', onCloseBeforeAuth)
      const raw = (data as Buffer).toString('utf8')
      void this.completeHandshake(ws, raw)
    })
  }

  private async completeHandshake(ws: WebSocket, raw: string): Promise<void> {
    let frame
    try {
      frame = parseTunnelFrame(raw)
    } catch {
      ws.close(4003, 'invalid hello frame')
      return
    }
    if (frame.type !== 'hello') {
      ws.close(4003, 'expected hello frame')
      return
    }
    if (frame.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
      ws.close(4005, 'protocol version mismatch')
      return
    }

    const deviceId = DeviceId(frame.deviceId)
    const record = this.store.getDevice(deviceId)
    if (!record || record.revokedAt !== undefined || !verifyDeviceToken(frame.deviceToken, record.tokenHash)) {
      ws.close(4001, 'unauthorized device')
      return
    }

    record.deviceName = frame.deviceName
    record.platform = frame.platform
    record.arch = frame.arch
    record.runnerVersion = frame.runnerVersion
    record.roots = [...frame.roots]
    record.capabilities = { ...frame.capabilities }
    record.lastSeenAt = Date.now()
    await this.store.saveDevice(record)

    if (this.disposing || ws.readyState !== ws.OPEN) {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close(1001, 'hub shutting down')
      }
      return
    }
    const latest = this.store.getDevice(deviceId)
    if (!latest || latest.revokedAt !== undefined) {
      ws.close(4004, 'device revoked')
      return
    }

    const previous = this.connections.get(deviceId)
    if (previous) {
      this.connections.delete(deviceId)
      previous.close(4006, 'superseded by newer connection')
    }

    const conn = new DeviceConnection(ws, {
      deviceId,
      platform: frame.platform,
      capabilities: { ...frame.capabilities },
      roots: [...frame.roots],
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      leaseTimeoutMs: this.leaseTimeoutMs,
      rpcTimeoutMs: this.rpcTimeoutMs,
      onRootsUpdated: (roots: DeviceRootInfo[]) => {
        record.roots = [...roots]
        record.lastSeenAt = Date.now()
        this.persistDeviceBestEffort(record)
        this.emitStatus(record, true, 'roots-updated')
      },
      onClosed: (closedConn) => {
        if (this.connections.get(deviceId) === closedConn) {
          this.connections.delete(deviceId)
          if (!this.disposing) {
            record.lastSeenAt = Date.now()
            this.persistDeviceBestEffort(record)
            this.emitStatus(record, false, 'disconnected')
          }
        }
      },
    })

    this.connections.set(deviceId, conn)
    ws.send(
      encodeTunnelFrame({
        type: 'hello.ack',
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        deviceId,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
        leaseTimeoutMs: this.leaseTimeoutMs,
      }),
    )
    this.emitStatus(record, true, 'connected')
  }
}

export default DeviceHubService
