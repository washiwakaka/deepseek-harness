/**
 * One authenticated reverse-tunnel WebSocket connection to a developer device:
 * handles multiplexed RPC dispatch, cancellation propagation, multiplexed stream
 * routing, heartbeat ping/pong, and clean disconnect teardown.
 * @module @deepseek-ai/dsh-experimental-device-hub/connection
 */

import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import {
  DEVICE_RPC_SCHEMAS,
  DeviceError,
  encodeTunnelFrame,
  parseTunnelFrame,
  wireToError,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type {
  DeviceCapabilities,
  DeviceId,
  DevicePlatform,
  DeviceRootInfo,
  DeviceRpcMethod,
  DeviceRpcParams,
  DeviceRpcResult,
  TunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'

/** Listener attached to one multiplexed stream (such as subprocess stdout/stderr). */
export interface TunnelStreamSink {
  onData(chunk: Buffer): void
  onEnd(error?: Error): void
}

interface PendingRpc {
  readonly method: DeviceRpcMethod
  resolve(value: unknown): void
  reject(err: Error): void
  cleanup(): void
}

/** Options controlling one live {@link DeviceConnection}. */
export interface DeviceConnectionOptions {
  readonly deviceId: DeviceId
  readonly platform: DevicePlatform
  readonly capabilities: DeviceCapabilities
  roots: DeviceRootInfo[]
  readonly heartbeatIntervalMs: number
  readonly leaseTimeoutMs: number
  readonly rpcTimeoutMs: number
  readonly onRootsUpdated: (roots: DeviceRootInfo[]) => void
  readonly onClosed: (conn: DeviceConnection) => void
}

/**
 * Live multiplexed RPC + stream session bound to one WebSocket from a runner.
 */
export class DeviceConnection {
  /** Branded id of the connected paired device. */
  readonly deviceId: DeviceId
  /** Operating system platform reported by the runner. */
  readonly platform: DevicePlatform
  /** Execution capabilities advertised by the runner during handshake. */
  readonly capabilities: DeviceCapabilities
  private _roots: DeviceRootInfo[]
  private _closed = false
  private lastActivityAt = Date.now()
  private readonly pending = new Map<string, PendingRpc>()
  private readonly streams = new Map<string, TunnelStreamSink>()
  private readonly watches = new Map<string, (error?: Error) => void>()
  private readonly heartbeatTimer: ReturnType<typeof setInterval>

  constructor(
    private readonly socket: WebSocket,
    private readonly options: DeviceConnectionOptions,
  ) {
    this.deviceId = options.deviceId
    this.platform = options.platform
    this.capabilities = options.capabilities
    this._roots = [...options.roots]

    this.socket.on('message', (data) => {
      const text = Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : Buffer.from(data as Uint8Array).toString('utf8')
      this.handleRawMessage(text)
    })
    this.socket.on('close', () => {
      this.teardown(new DeviceError(`Device '${this.deviceId}' disconnected.`, 'DEVICE_OFFLINE'))
    })
    this.socket.on('error', (err) => {
      this.teardown(new DeviceError(`Device '${this.deviceId}' socket error: ${err.message}`, 'DEVICE_OFFLINE', { cause: err }))
    })

    this.heartbeatTimer = setInterval(() => {
      this.tickHeartbeat()
    }, options.heartbeatIntervalMs)
    this.heartbeatTimer.unref()
  }

  /** Authorized roots currently reported by this live runner. */
  get roots(): readonly DeviceRootInfo[] {
    return this._roots
  }

  /** Whether this tunnel connection has already closed. */
  get closed(): boolean {
    return this._closed
  }

  /**
   * Register a stream sink before issuing the RPC that produces stream frames.
   * @param streamId - unique stream identifier chosen by the caller.
   * @param sink - callbacks receiving decoded chunks and stream termination.
   * @returns disposer detaching the sink.
   */
  registerStream(streamId: string, sink: TunnelStreamSink): () => void {
    this.streams.set(streamId, sink)
    return () => {
      this.streams.delete(streamId)
    }
  }

  /**
   * Register a filesystem watch listener keyed by runner-issued `watchId`.
   * @param watchId - watch identifier returned by `fs.watch`.
   * @param onEvent - callback receiving invalidation notifications or terminal errors.
   * @returns disposer detaching the listener.
   */
  registerWatch(watchId: string, onEvent: (error?: Error) => void): () => void {
    this.watches.set(watchId, onEvent)
    return () => {
      this.watches.delete(watchId)
    }
  }

  /**
   * Invoke one typed RPC method on the remote runner and validate its response.
   * @param method - RPC method name from {@link DEVICE_RPC_SCHEMAS}.
   * @param params - validated method parameters.
   * @param signal - optional cancellation signal that sends `rpc.cancel` to the runner.
   * @param options - optional per-call overrides (e.g. `timeoutMs: 0` disables timeout for long-running waits).
   * @returns validated RPC result.
   */
  call<M extends DeviceRpcMethod>(
    method: M,
    params: DeviceRpcParams<M>,
    signal?: AbortSignal,
    options?: { readonly timeoutMs?: number },
  ): Promise<DeviceRpcResult<M>> {
    if (this._closed || this.socket.readyState !== this.socket.OPEN) {
      return Promise.reject(new DeviceError(`Device '${this.deviceId}' is offline.`, 'DEVICE_OFFLINE'))
    }
    if (signal?.aborted) {
      return Promise.reject(new DeviceError(`RPC '${method}' was aborted before dispatch.`, 'DEVICE_ABORTED'))
    }

    const reqId = randomUUID()
    const schema = DEVICE_RPC_SCHEMAS[method]
    const effectiveTimeoutMs = options?.timeoutMs ?? this.options.rpcTimeoutMs

    return new Promise<DeviceRpcResult<M>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }

      const onAbort = (): void => {
        this.pending.delete(reqId)
        cleanup()
        this.sendIfOpen({ type: 'rpc.cancel', reqId })
        reject(new DeviceError(`RPC '${method}' was aborted.`, 'DEVICE_ABORTED'))
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (effectiveTimeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(reqId)
          cleanup()
          this.sendIfOpen({ type: 'rpc.cancel', reqId })
          reject(new DeviceError(`RPC '${method}' timed out after ${effectiveTimeoutMs}ms.`, 'DEVICE_TIMEOUT'))
        }, effectiveTimeoutMs)
        timer.unref()
      }

      this.pending.set(reqId, {
        method,
        resolve: (rawResult) => {
          const parsed = schema.result.safeParse(rawResult)
          if (!parsed.success) {
            reject(
              new DeviceError(
                `Invalid RPC result for '${method}': ${parsed.error.issues.map(i => i.message).join('; ')}`,
                'DEVICE_RPC_INVALID',
              ),
            )
            return
          }
          resolve(parsed.data as DeviceRpcResult<M>)
        },
        reject,
        cleanup,
      })

      this.socket.send(encodeTunnelFrame({ type: 'rpc.req', reqId, method, params }))
    })
  }

  /**
   * Close the underlying WebSocket and fail all in-flight RPCs/streams immediately.
   * @param code - WebSocket close status code.
   * @param reason - human-readable disconnect reason.
   */
  close(code: number = 1000, reason: string = 'closed'): void {
    const err = new DeviceError(`Device '${this.deviceId}' closed: ${reason}`, 'DEVICE_OFFLINE')
    this.teardown(err)
    if (this.socket.readyState === this.socket.OPEN || this.socket.readyState === this.socket.CONNECTING) {
      this.socket.close(code, reason)
    }
  }

  private sendIfOpen(frame: TunnelFrame): void {
    if (this.socket.readyState === this.socket.OPEN) {
      this.socket.send(encodeTunnelFrame(frame))
    }
  }

  private tickHeartbeat(): void {
    const idleMs = Date.now() - this.lastActivityAt
    if (idleMs >= this.options.leaseTimeoutMs) {
      this.close(4002, 'lease timeout')
      return
    }
    this.sendIfOpen({ type: 'ping', ts: Date.now() })
  }

  private handleRawMessage(raw: string): void {
    this.lastActivityAt = Date.now()
    let frame: TunnelFrame
    try {
      frame = parseTunnelFrame(raw)
    } catch {
      this.close(4003, 'invalid frame')
      return
    }

    switch (frame.type) {
      case 'ping':
        this.sendIfOpen({ type: 'pong', ts: frame.ts })
        return
      case 'pong':
        return
      case 'roots.updated':
        this._roots = [...frame.roots]
        this.options.onRootsUpdated(this._roots)
        return
      case 'rpc.res': {
        const entry = this.pending.get(frame.reqId)
        if (!entry) return
        this.pending.delete(frame.reqId)
        entry.cleanup()
        if (frame.ok) {
          entry.resolve(frame.result)
        } else {
          entry.reject(wireToError(frame.error))
        }
        return
      }
      case 'stream.data': {
        const sink = this.streams.get(frame.streamId)
        if (!sink) return
        sink.onData(Buffer.from(frame.base64, 'base64'))
        return
      }
      case 'stream.end': {
        const sink = this.streams.get(frame.streamId)
        if (!sink) return
        this.streams.delete(frame.streamId)
        sink.onEnd(frame.error ? wireToError(frame.error) : undefined)
        return
      }
      case 'watch.event': {
        const listener = this.watches.get(frame.watchId)
        if (!listener) return
        if (frame.error) {
          this.watches.delete(frame.watchId)
          listener(wireToError(frame.error))
        } else {
          listener()
        }
        return
      }
      default:
        return
    }
  }

  private teardown(reason: Error): void {
    if (this._closed) return
    this._closed = true
    clearInterval(this.heartbeatTimer)

    for (const entry of this.pending.values()) {
      entry.cleanup()
      entry.reject(reason)
    }
    this.pending.clear()

    for (const sink of this.streams.values()) {
      sink.onEnd(reason)
    }
    this.streams.clear()

    for (const listener of this.watches.values()) {
      listener(reason)
    }
    this.watches.clear()

    this.options.onClosed(this)
  }
}
