import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import DeviceHubService from '@deepseek-ai/dsh-experimental-device-hub'
import {
  DeviceConnection,
  DeviceSubprocessAdapter,
} from '@deepseek-ai/dsh-experimental-device-hub/internal'
import type { TunnelStreamSink } from '@deepseek-ai/dsh-experimental-device-hub/internal'
import {
  DeviceId,
  encodeTunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'

class FakeSocket extends EventEmitter {
  readonly OPEN = 1
  readonly CONNECTING = 0
  readyState = 1
  readonly sent: string[] = []

  send(payload: string): void {
    this.sent.push(payload)
  }

  close(): void {
    this.readyState = 3
  }
}

describe('Phase 2 device-hub (watch.event, PTY terminal adapter, search & MCP hub RPCs)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('dispatches watch.event invalidations, errors, unknown ids, and disconnect teardown on DeviceConnection', () => {
    const sock = new FakeSocket()
    const conn = new DeviceConnection(sock as never as WebSocket, {
      deviceId: DeviceId('dev-watch'),
      platform: 'linux',
      capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash', pty: true },
      roots: [{ path: '/repo' }],
      heartbeatIntervalMs: 60_000,
      leaseTimeoutMs: 180_000,
      rpcTimeoutMs: 5_000,
      onRootsUpdated: vi.fn(),
      onClosed: vi.fn(),
    })

    const listener1 = vi.fn()
    const listener2 = vi.fn()
    const detach1 = conn.registerWatch('w-1', listener1)
    conn.registerWatch('w-2', listener2)

    // Unknown watchId is ignored
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'watch.event', watchId: 'unknown' }), 'utf8'))
    expect(listener1).not.toHaveBeenCalled()

    // Normal invalidation
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'watch.event', watchId: 'w-1' }), 'utf8'))
    expect(listener1).toHaveBeenCalledWith()

    // Error event detaches listener1 and forwards reconstructed error
    sock.emit(
      'message',
      Buffer.from(
        encodeTunnelFrame({
          type: 'watch.event',
          watchId: 'w-1',
          error: { domain: 'fs', code: 'FS_IO_ERROR', message: 'watch failed' },
        }),
        'utf8',
      ),
    )
    expect(listener1).toHaveBeenCalledTimes(2)
    expect(listener1.mock.calls[1]?.[0]).toBeInstanceOf(Error)
    detach1()

    // Teardown notifies remaining active watchers with offline error
    conn.close(1000, 'closing')
    expect(listener2).toHaveBeenCalledWith(expect.any(Error))
  })

  it('exercises DeviceSubprocessAdapter terminalEnvironment and spawnTerminal lifecycle & errors', async () => {
    const call = vi.fn()
    const sinks = new Map<string, TunnelStreamSink>()
    const conn = {
      platform: 'win32' as const,
      closed: false,
      capabilities: { fs: true, proc: true, shell: 'pwsh' as const, pwshPath: 'C:\\pwsh.exe', pty: true },
      call,
      registerStream(id: string, sink: TunnelStreamSink) {
        sinks.set(id, sink)
        return () => {
          sinks.delete(id)
        }
      },
    }
    const adapter = new DeviceSubprocessAdapter(() => conn as never as DeviceConnection)

    // terminalEnvironment with pty=true: success with & without defaultShell
    call.mockResolvedValueOnce({ platform: 'windows', defaultShell: 'C:\\pwsh.exe' })
    expect(await adapter.terminalEnvironment()).toEqual({ platform: 'windows', defaultShell: 'C:\\pwsh.exe' })
    call.mockResolvedValueOnce({ platform: 'posix' })
    expect(await adapter.terminalEnvironment()).toEqual({ platform: 'posix' })

    // terminalEnvironment error fallback to capabilities (non-aborted)
    call.mockRejectedValueOnce(new Error('rpc failed'))
    expect(await adapter.terminalEnvironment()).toEqual({ platform: 'windows', defaultShell: 'C:\\pwsh.exe' })

    // terminalEnvironment error rethrows when signal aborted
    const acAbort = new AbortController()
    call.mockImplementationOnce(async () => {
      acAbort.abort()
      throw new Error('aborted')
    })
    await expect(adapter.terminalEnvironment(acAbort.signal)).rejects.toThrow('aborted')

    // spawnTerminal validation: pre-aborted & empty argv
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      adapter.spawnTerminal({
        argv: ['sh'],
        cwd: '/repo',
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 1000,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(SubprocessError)

    await expect(
      adapter.spawnTerminal({
        argv: [],
        cwd: '/repo',
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 1000,
      }),
    ).rejects.toThrow(SubprocessError)

    // spawnTerminal RPC failure cleans up registered stream sink
    call.mockRejectedValueOnce(new Error('spawn failed'))
    await expect(
      adapter.spawnTerminal({
        argv: ['sh'],
        cwd: '/repo',
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 1000,
      }),
    ).rejects.toThrow('spawn failed')
    expect(sinks.size).toBe(0)

    // Full live terminal lifecycle
    let resolveWait!: (value: { exitCode: number | null; signal: string | null }) => void
    call.mockImplementation((method: string) => {
      if (method === 'term.spawn') return Promise.resolve({ termId: 't-1', pid: 1234 })
      if (method === 'term.wait') {
        return new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          resolveWait = resolve
        })
      }
      if (method === 'term.inspectForeground') return Promise.resolve({ foreground: { processGroupId: 42, inputWaiting: true } })
      if (method === 'term.inspectActivity') return Promise.resolve({ activity: { state: 'idle', revision: 1 } })
      if (method === 'term.signalForeground') return Promise.resolve({ processGroupId: 42 })
      return Promise.resolve({ ok: true })
    })

    const term = await adapter.spawnTerminal({
      argv: ['sh'],
      cwd: '/repo',
      env: { FOO: 'bar' },
      cols: 80,
      rows: 24,
      terminalType: 'xterm-256color',
      shellActivity: true,
      graceMs: 1000,
    })
    expect(term.pid).toBe(1234)
    const chunks: string[] = []
    term.output.on('data', (c: Buffer) => chunks.push(c.toString('utf8')))
    const [streamId] = [...sinks.keys()]
    sinks.get(streamId!)?.onData(Buffer.from('prompt$ '))

    await term.write('ls\n')
    await term.resize(120, 40)
    expect(await term.inspectForeground()).toEqual({ processGroupId: 42, inputWaiting: true })
    call.mockResolvedValueOnce({ foreground: null })
    expect(await term.inspectForeground()).toBeUndefined()
    expect(await term.inspectActivity()).toEqual({ state: 'idle', revision: 1 })
    expect(await term.signalForeground('SIGINT')).toBe(42)

    sinks.get(streamId!)?.onEnd()
    resolveWait({ exitCode: 0, signal: null })
    expect(await term.done).toEqual({ exitCode: 0, signal: null })
    expect(chunks.join('')).toBe('prompt$ ')
    call.mockRejectedValueOnce(new Error('already gone'))
    await term.terminate()

    // Stream error termination & closed-connection terminate
    let rejectWait!: (err: Error) => void
    call.mockImplementation((method: string) => {
      if (method === 'term.spawn') return Promise.resolve({ termId: 't-2', pid: 5678 })
      if (method === 'term.wait') {
        return new Promise((_resolve, reject) => {
          rejectWait = reject
        })
      }
      return Promise.resolve({ ok: true })
    })
    const term2 = await adapter.spawnTerminal({
      argv: ['sh'],
      cwd: '/repo',
      cols: 80,
      rows: 24,
      terminalType: 'xterm-256color',
      graceMs: 1000,
    })
    term2.output.on('error', () => undefined)
    const [streamId2] = [...sinks.keys()]
    sinks.get(streamId2!)?.onEnd(new Error('stream broken'))
    conn.closed = true
    rejectWait(new Error('closed'))
    await term2.terminate()
  })

  it('forwards searchDeviceFiles and MCP hub methods over DeviceHubService', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-hub-p2-'))
    const ctx = new Context()
    await ctx.plugin(DeviceHubService, { storeDir })
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(storeDir, { recursive: true, force: true })
    })

    const fakeCall = vi.fn()
    const fakeConn = { closed: false, call: fakeCall }
    vi.spyOn(ctx.deviceHub, 'requireOnlineConnection').mockReturnValue(fakeConn as never as DeviceConnection)

    const devId = DeviceId('dev-mcp')
    fakeCall.mockResolvedValueOnce({ candidates: [{ path: 'src/a.ts', kind: 'file' }] })
    expect(
      await ctx.deviceHub.searchDeviceFiles(devId, {
        root: '/repo',
        query: 'a',
        maxResults: 10,
        maxEntries: 100,
        excludedDirectories: ['.git'],
      }),
    ).toEqual([{ path: 'src/a.ts', kind: 'file' }])

    fakeCall.mockResolvedValueOnce({ servers: [{ name: 'local', connected: true, toolCount: 1 }] })
    expect(await ctx.deviceHub.listDeviceMcpServers(devId)).toEqual([{ name: 'local', connected: true, toolCount: 1 }])

    fakeCall.mockResolvedValueOnce({ tools: [{ server: 'local', name: 'ping', inputSchema: {} }] })
    expect(await ctx.deviceHub.listDeviceMcpTools(devId)).toEqual([{ server: 'local', name: 'ping', inputSchema: {} }])

    fakeCall.mockResolvedValueOnce({ tools: [{ server: 'local', name: 'ping', inputSchema: {} }] })
    expect(await ctx.deviceHub.listDeviceMcpTools(devId, 'local')).toEqual([{ server: 'local', name: 'ping', inputSchema: {} }])

    fakeCall.mockResolvedValueOnce({ isError: false, content: [{ type: 'text', text: 'pong' }] })
    expect(await ctx.deviceHub.callDeviceMcpTool(devId, 'local', 'ping', { x: 1 })).toEqual({
      isError: false,
      content: [{ type: 'text', text: 'pong' }],
    })

    fakeCall.mockResolvedValueOnce({ isError: false, content: [] })
    expect(await ctx.deviceHub.callDeviceMcpTool(devId, 'local', 'ping')).toEqual({ isError: false, content: [] })
  })
})
