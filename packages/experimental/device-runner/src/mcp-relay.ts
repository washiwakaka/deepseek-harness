/**
 * Local stdio MCP relay managed by the device runner.
 * Spawns configured private local stdio MCP servers on demand, speaks standard
 * newline-delimited JSON-RPC 2.0 MCP frames (`initialize`, `tools/list`, `tools/call`),
 * and terminates every child process when the tunnel disconnects or stops.
 * @module @deepseek-ai/dsh-experimental-device-runner/mcp-relay
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { DeviceError } from '@deepseek-ai/dsh-experimental-device-protocol'

/** Static configuration for one local stdio MCP server exposed by the runner. */
export interface DeviceMcpServerConfig {
  /** Executable command to launch the local stdio MCP server. */
  readonly command: string
  /** Optional command-line arguments. */
  readonly args?: readonly string[] | undefined
  /** Optional environment variable overrides merged on top of the runner environment. */
  readonly env?: Readonly<Record<string, string>> | undefined
  /** Optional working directory for the MCP server process. */
  readonly cwd?: string | undefined
}

/** Summary of one configured local MCP server. */
export interface DeviceMcpServerSummary {
  readonly name: string
  readonly connected: boolean
  readonly toolCount: number
}

/** Tool descriptor discovered from a local stdio MCP server. */
export interface DeviceMcpToolDescriptor {
  readonly server: string
  readonly name: string
  readonly description?: string | undefined
  readonly inputSchema: Record<string, unknown>
}

/** Result returned from invoking a local stdio MCP tool. */
export interface DeviceMcpToolCallResult {
  readonly isError: boolean
  readonly content: unknown[]
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
}

interface LiveMcpClient {
  readonly child: ChildProcessWithoutNullStreams
  readonly rl: ReturnType<typeof createInterface>
  readonly pending: Map<number, PendingRpc>
  readonly ready: Promise<void>
  nextId: number
  tools: DeviceMcpToolDescriptor[]
  closed: boolean
}

const MCP_PROTOCOL_VERSION = '2025-03-26'

/**
 * Manages a bounded set of explicitly configured local stdio MCP servers and
 * exposes discovery/invocation methods for the runner RPC dispatcher.
 */
export class RunnerMcpRelay {
  private readonly configs: Readonly<Record<string, DeviceMcpServerConfig>>
  private readonly clients = new Map<string, LiveMcpClient>()

  constructor(configs: Readonly<Record<string, DeviceMcpServerConfig>> = {}) {
    this.configs = configs
  }

  /** Configured server names exported in runner capabilities. */
  get serverNames(): string[] {
    return Object.keys(this.configs)
  }

  /**
   * Return status summaries for all configured local stdio MCP servers.
   * @returns configured server summary rows.
   */
  listServers(): DeviceMcpServerSummary[] {
    return Object.keys(this.configs).map((name) => {
      const live = this.clients.get(name)
      return {
        name,
        connected: Boolean(live && !live.closed),
        toolCount: live && !live.closed ? live.tools.length : 0,
      }
    })
  }

  /**
   * Discover tools from one or all configured local stdio MCP servers.
   * @param server - optional single server name filter.
   * @param signal - optional abort signal.
   * @returns list of discovered tool descriptors.
   */
  async listTools(server?: string, signal?: AbortSignal): Promise<DeviceMcpToolDescriptor[]> {
    const names = server !== undefined ? [server] : Object.keys(this.configs)
    const all: DeviceMcpToolDescriptor[] = []
    for (const name of names) {
      const client = await this.ensureConnected(name, signal)
      const res = (await this.sendRequest(client, 'tools/list', {}, signal)) as {
        tools?: Array<{
          name?: unknown
          description?: unknown
          inputSchema?: unknown
        }>
      }
      const discovered: DeviceMcpToolDescriptor[] = []
      for (const item of res.tools ?? []) {
        if (typeof item.name !== 'string' || item.name.length === 0) continue
        discovered.push({
          server: name,
          name: item.name,
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
          inputSchema:
            typeof item.inputSchema === 'object' && item.inputSchema !== null && !Array.isArray(item.inputSchema)
              ? (item.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} },
        })
      }
      client.tools = discovered
      all.push(...discovered)
    }
    return all
  }

  /**
   * Invoke one tool on a configured local stdio MCP server.
   * @param server - configured server name.
   * @param tool - MCP tool name.
   * @param args - optional JSON argument object.
   * @param signal - optional abort signal.
   * @returns structured MCP tool call result.
   */
  async callTool(
    server: string,
    tool: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DeviceMcpToolCallResult> {
    const client = await this.ensureConnected(server, signal)
    const res = (await this.sendRequest(
      client,
      'tools/call',
      { name: tool, arguments: args ?? {} },
      signal,
    )) as { isError?: unknown; content?: unknown }
    return {
      isError: res.isError === true,
      content: Array.isArray(res.content) ? res.content : [],
    }
  }

  /** Terminate all spawned local stdio MCP server processes immediately. */
  dispose(): Promise<void> {
    const entries = [...this.clients.entries()]
    this.clients.clear()
    for (const [, client] of entries) {
      client.closed = true
      client.rl.close()
      for (const pending of client.pending.values()) {
        pending.reject(new DeviceError('Local MCP relay disposed.', 'DEVICE_ABORTED'))
      }
      client.pending.clear()
      client.child.kill()
    }
    return Promise.resolve()
  }

  private async ensureConnected(name: string, signal?: AbortSignal): Promise<LiveMcpClient> {
    const existing = this.clients.get(name)
    if (existing && !existing.closed) {
      await existing.ready
      return existing
    }

    const cfg = this.configs[name]
    if (!cfg) {
      throw new DeviceError(`Local MCP server '${name}' is not configured on this device.`, 'DEVICE_ACCESS_DENIED')
    }

    const child = spawn(cfg.command, [...(cfg.args ?? [])], {
      cwd: cfg.cwd,
      env: { ...process.env, ...(cfg.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stderr.resume()
    child.stdin.on('error', () => {
      // Stdin write errors on broken pipes are reported via child exit/error handlers.
    })

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let resolveReady!: () => void
    let rejectReady!: (err: Error) => void
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    // Prevent unhandled rejection when initialization fails before a waiter attaches.
    ready.catch(() => undefined)

    const client: LiveMcpClient = {
      child,
      rl,
      pending: new Map(),
      ready,
      nextId: 1,
      tools: [],
      closed: false,
    }
    this.clients.set(name, client)

    const rejectAll = (reason: string): void => {
      if (client.closed) return
      client.closed = true
      this.clients.delete(name)
      rl.close()
      const err = new DeviceError(reason, 'DEVICE_INTERNAL_ERROR')
      rejectReady(err)
      for (const pending of client.pending.values()) {
        pending.reject(err)
      }
      client.pending.clear()
    }

    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: { id?: unknown; result?: unknown; error?: { message?: unknown } }
      try {
        msg = JSON.parse(trimmed) as { id?: unknown; result?: unknown; error?: { message?: unknown } }
      } catch (err) {
        void err
        return
      }
      if (typeof msg.id !== 'number') return
      const pending = client.pending.get(msg.id)
      if (!pending) return
      client.pending.delete(msg.id)
      if (msg.error) {
        pending.reject(
          new DeviceError(
            typeof msg.error.message === 'string' ? msg.error.message : 'Local MCP server error.',
            'DEVICE_INTERNAL_ERROR',
          ),
        )
      } else {
        pending.resolve(msg.result)
      }
    })

    child.once('error', (err) => {
      rejectAll(`Local MCP server '${name}' failed: ${err.message}`)
    })
    child.once('exit', (code, sig) => {
      rejectAll(`Local MCP server '${name}' exited (code=${String(code)}, signal=${String(sig)}).`)
    })

    try {
      await this.sendRequest(
        client,
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'dsh-device-runner', version: '0.2.3-alpha.3' },
        },
        signal,
      )
      client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
      resolveReady()
      return client
    } catch (err) {
      rejectAll(`Local MCP server '${name}' failed to initialize: ${(err as Error).message}`)
      child.kill()
      throw err
    }
  }

  private sendRequest(
    client: LiveMcpClient,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new DeviceError(`Local MCP request '${method}' aborted.`, 'DEVICE_ABORTED'))
    }
    const id = client.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        client.pending.delete(id)
        reject(new DeviceError(`Local MCP request '${method}' aborted.`, 'DEVICE_ABORTED'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      client.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      client.child.stdin.write(`${payload}\n`)
    })
  }
}
