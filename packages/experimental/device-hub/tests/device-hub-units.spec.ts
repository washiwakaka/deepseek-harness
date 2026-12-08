import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { SubprocessError, SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type WebSocket from 'ws'
import {
  DeviceError,
  DeviceId,
  encodeTunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import {
  DeviceConnection,
  DeviceFileSystemAdapter,
  DeviceHubStore,
  DeviceSubprocessAdapter,
  generatePairingCodeString,
  hashDeviceToken,
  verifyDeviceToken,
} from '../src/internal.ts'
import type { DeviceRecord, DeviceWorkspaceBinding } from '../src/index.ts'

class FakeSocket extends EventEmitter {
  readonly OPEN = 1
  readonly CONNECTING = 0
  readonly CLOSED = 3
  readyState = 1
  sent: string[] = []
  closedWith: { code: number; reason: string } | undefined

  send(data: string): void {
    this.sent.push(data)
  }

  close(code: number, reason: string): void {
    this.closedWith = { code, reason }
    this.readyState = this.CLOSED
  }
}

describe('DeviceHubStore', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists, reloads, filters, and deletes devices and workspace bindings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-store-'))
    dirs.push(dir)

    const token = 'secret-device-token'
    const hash = hashDeviceToken(token)
    expect(verifyDeviceToken(token, hash)).toBe(true)
    expect(verifyDeviceToken('wrong-token', hash)).toBe(false)
    expect(verifyDeviceToken(token, 'short-hash')).toBe(false)
    expect(generatePairingCodeString()).toMatch(/^DSH-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)

    const store = new DeviceHubStore(dir)
    await store.load()

    const rec: DeviceRecord = {
      deviceId: DeviceId('dev-1'),
      ownerAccountId: 'alice',
      deviceName: 'Laptop',
      platform: 'darwin',
      arch: 'arm64',
      runnerVersion: '0.2.3',
      tokenHash: hash,
      roots: [{ path: '/repo' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
      createdAt: 1,
      lastSeenAt: 1,
    }
    const revoked: DeviceRecord = { ...rec, deviceId: DeviceId('dev-2'), revokedAt: 2 }
    await store.saveDevice(rec)
    await store.saveDevice(revoked)

    const binding: DeviceWorkspaceBinding = {
      workspaceId: WorkspaceId('ws-1'),
      deviceId: DeviceId('dev-1'),
      remoteRoot: '/repo',
      platform: 'darwin',
      ownerAccountId: 'alice',
      createdAt: 3,
    }
    await store.saveBinding(binding)

    // Reload from disk in a fresh store instance
    const reloaded = new DeviceHubStore(dir)
    await reloaded.load()
    expect(reloaded.getDevice(DeviceId('dev-1'))?.deviceName).toBe('Laptop')
    expect(reloaded.listDevices()).toHaveLength(2)
    expect(reloaded.listDevices('alice')).toHaveLength(2)
    expect(reloaded.listDevices('bob')).toHaveLength(0)
    expect(reloaded.getBinding(WorkspaceId('ws-1'))).toEqual(binding)
    expect(reloaded.listBindings()).toHaveLength(1)
    expect(reloaded.listBindings('alice')).toHaveLength(1)
    expect(reloaded.listBindings('bob')).toHaveLength(0)
    expect(await reloaded.deleteBinding(WorkspaceId('ws-missing'))).toBe(false)
    expect(await reloaded.deleteBinding(WorkspaceId('ws-1'))).toBe(true)
    expect(reloaded.getBinding(WorkspaceId('ws-1'))).toBeUndefined()
  })

  it('propagates non-ENOENT read errors on load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-store-corrupt-'))
    dirs.push(dir)
    await writeFile(join(dir, 'devices.json'), '{broken', 'utf8')
    const store = new DeviceHubStore(dir)
    await expect(store.load()).rejects.toThrow()
  })
})

describe('DeviceConnection', () => {
  function makeConn(opts?: { rpcTimeoutMs?: number; heartbeatIntervalMs?: number; leaseTimeoutMs?: number }) {
    const sock = new FakeSocket()
    const rootsUpdated = vi.fn()
    const closedCb = vi.fn()
    const conn = new DeviceConnection(sock as never as WebSocket, {
      deviceId: DeviceId('dev-1'),
      platform: 'darwin',
      capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
      roots: [{ path: '/repo' }],
      heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? 60_000,
      leaseTimeoutMs: opts?.leaseTimeoutMs ?? 120_000,
      rpcTimeoutMs: opts?.rpcTimeoutMs ?? 500,
      onRootsUpdated: rootsUpdated,
      onClosed: closedCb,
    })
    return { sock, conn, rootsUpdated, closedCb }
  }

  it('handles ping, pong, chunked Buffer[] messages, roots.updated, streams, unknown frames, and errors', async () => {
    const { sock, conn, rootsUpdated, closedCb } = makeConn({ rpcTimeoutMs: 0 })
    expect(conn.roots).toEqual([{ path: '/repo' }])
    expect(conn.closed).toBe(false)

    // Ping -> pong reply
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'ping', ts: 42 }), 'utf8'))
    expect(sock.sent).toHaveLength(1)
    expect(JSON.parse(sock.sent[0] ?? '{}')).toEqual({ type: 'pong', ts: 42 })

    // Pong and unhandled-by-hub valid tunnel frames (e.g. rpc.cancel) are ignored cleanly
    sock.emit('message', [Buffer.from('{"type":"pong","ts":42}', 'utf8')])
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'rpc.cancel', reqId: 'ignored' }), 'utf8'))

    // roots.updated
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'roots.updated', roots: [{ path: '/new' }] }), 'utf8'))
    expect(rootsUpdated).toHaveBeenCalledWith([{ path: '/new' }])
    expect(conn.roots).toEqual([{ path: '/new' }])

    // Unknown reqId / streamId frames are safely ignored
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'rpc.res', reqId: 'nope', ok: true, result: {} }), 'utf8'))
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'stream.data', streamId: 'nope', seq: 0, base64: '' }), 'utf8'))
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'stream.end', streamId: 'nope' }), 'utf8'))

    // Registered stream receives chunks and error on end
    const chunks: string[] = []
    let endErr: Error | undefined
    conn.registerStream('s-1', {
      onData: buf => chunks.push(buf.toString('utf8')),
      onEnd: (err) => {
        endErr = err
      },
    })
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'stream.data', streamId: 's-1', seq: 0, base64: Buffer.from('hi').toString('base64') }), 'utf8'))
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'stream.end', streamId: 's-1', error: { domain: 'device', code: 'DEVICE_OFFLINE', message: 'boom' } }), 'utf8'))
    expect(chunks).toEqual(['hi'])
    expect(endErr).toBeInstanceOf(DeviceError)

    // Invalid result schema rejects with DEVICE_RPC_INVALID
    const badResPromise = conn.call('roots.list', {})
    const sentReq = JSON.parse(sock.sent[sock.sent.length - 1] ?? '{}') as { reqId: string }
    sock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'rpc.res', reqId: sentReq.reqId, ok: true, result: { bogus: true } }), 'utf8'))
    await expect(badResPromise).rejects.toThrow(DeviceError)

    // Invalid frame closes socket with 4003 and tears down active streams & RPCs
    const activeStreamEnd = vi.fn()
    conn.registerStream('s-2', { onData: vi.fn(), onEnd: activeStreamEnd })
    const inFlight = conn.call('roots.list', {})
    sock.emit('message', Buffer.from('{not-json', 'utf8'))
    await expect(inFlight).rejects.toThrow(DeviceError)
    expect(activeStreamEnd).toHaveBeenCalledTimes(1)
    expect(sock.closedWith).toEqual({ code: 4003, reason: 'invalid frame' })
    expect(conn.closed).toBe(true)
    expect(closedCb).toHaveBeenCalledTimes(1)

    // Calling after close rejects immediately; calling close() again is idempotent
    await expect(conn.call('roots.list', {})).rejects.toThrow(DeviceError)
    conn.close()
  })

  it('handles pre-abort, mid-flight abort, timeout, socket error, and heartbeat tick', async () => {
    const { sock, conn } = makeConn({ rpcTimeoutMs: 30, heartbeatIntervalMs: 15, leaseTimeoutMs: 500 })

    // Pre-aborted signal
    const preAc = new AbortController()
    preAc.abort()
    await expect(conn.call('roots.list', {}, preAc.signal)).rejects.toThrow(DeviceError)

    // Mid-flight abort sends rpc.cancel
    const midAc = new AbortController()
    const midPromise = conn.call('roots.list', {}, midAc.signal)
    midAc.abort()
    await expect(midPromise).rejects.toThrow(DeviceError)
    expect(sock.sent.some(s => (JSON.parse(s) as { type: string }).type === 'rpc.cancel')).toBe(true)

    // Timeout sends rpc.cancel and rejects with DEVICE_TIMEOUT
    await expect(conn.call('roots.list', {})).rejects.toThrow(/timed out/)

    // Heartbeat interval sends ping while alive
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(sock.sent.some(s => (JSON.parse(s) as { type: string }).type === 'ping')).toBe(true)

    // Socket error tears down connection
    sock.emit('error', new Error('ECONNRESET'))
    expect(conn.closed).toBe(true)

    // sendIfOpen no-ops when socket readyState is not OPEN (e.g. ping on closed socket)
    const closedSock = new FakeSocket()
    const c2 = new DeviceConnection(closedSock as never as WebSocket, {
      deviceId: DeviceId('dev-2'),
      platform: 'darwin',
      capabilities: { fs: true, proc: true, shell: 'bash' },
      roots: [],
      heartbeatIntervalMs: 60_000,
      leaseTimeoutMs: 120_000,
      rpcTimeoutMs: 0,
      onRootsUpdated: vi.fn(),
      onClosed: vi.fn(),
    })
    closedSock.readyState = closedSock.CLOSED
    closedSock.emit('message', Buffer.from(encodeTunnelFrame({ type: 'ping', ts: 1 }), 'utf8'))
    expect(closedSock.sent).toHaveLength(0)
    c2.close()
  })
})

describe('DeviceFileSystemAdapter', () => {
  function makeFsAdapter() {
    const call = vi.fn()
    const watchListeners = new Map<string, (err?: Error) => void>()
    const conn = {
      platform: 'darwin' as const,
      closed: false,
      capabilities: { fs: true, proc: true, shell: 'bash' as const, bashPath: '/bin/bash' },
      call,
      registerWatch(id: string, cb: (err?: Error) => void) {
        watchListeners.set(id, cb)
        return () => {
          watchListeners.delete(id)
        }
      },
    }
    const adapter = new DeviceFileSystemAdapter(() => conn as never as DeviceConnection)
    return { adapter, call, conn, watchListeners }
  }

  it('delegates every FileSystem operation and handles optional fields cleanly', async () => {
    const { adapter, call, conn, watchListeners } = makeFsAdapter()
    expect(adapter.sandboxMode).toBe('workspace-write')
    expect(adapter.processPathFromHostPath('/host/file')).toBeUndefined()

    const ac = new AbortController()
    const watchChanged = vi.fn()
    call.mockResolvedValueOnce({ watchId: 'w-1' })
    const unwatch = await adapter.watch({ targetKey: FsTargetKey('k'), displayPath: '/a' }, watchChanged, ac.signal)
    watchListeners.get('w-1')?.()
    expect(watchChanged).toHaveBeenCalledTimes(1)
    call.mockRejectedValueOnce(new Error('unwatch failed'))
    await unwatch()
    await unwatch()
    call.mockResolvedValueOnce({ watchId: 'w-2' })
    const unwatch2 = await adapter.watch({ targetKey: FsTargetKey('k'), displayPath: '/a' }, watchChanged, ac.signal)
    watchListeners.get('w-2')?.(new Error('watch failed'))
    expect(watchChanged).toHaveBeenLastCalledWith(expect.any(Error))
    await unwatch2()
    call.mockResolvedValueOnce({ watchId: 'w-3' })
    const unwatch3 = await adapter.watch({ targetKey: FsTargetKey('k'), displayPath: '/a' }, watchChanged, ac.signal)
    conn.closed = true
    await unwatch3()
    conn.closed = false

    const target = { targetKey: FsTargetKey('/repo/f.ts'), displayPath: '/repo/f.ts' }
    // Fallback to displayPath before resolve caches processPath
    expect(adapter.processPath(target)).toBe('/repo/f.ts')

    call.mockResolvedValueOnce({ target: { targetKey: '/repo/f.ts', displayPath: '/repo/f.ts' }, processPath: '/repo/f.ts' })
    await adapter.resolve('f.ts', { cwd: '/repo' })

    // stat present & null
    call.mockResolvedValueOnce({ info: { type: 'file', size: 3, mtimeMs: 1, version: 'v1' } })
    expect((await adapter.stat(target))?.type).toBe('file')
    call.mockResolvedValueOnce({ info: null })
    expect(await adapter.stat(target)).toBeUndefined()

    // lstat present & null (with and without cwd)
    call.mockResolvedValueOnce({ info: { type: 'symlink', size: 0, mtimeMs: 1 } })
    expect((await adapter.lstat('link', { cwd: '/repo' }))?.type).toBe('symlink')
    call.mockResolvedValueOnce({ info: null })
    expect(await adapter.lstat('/missing')).toBeUndefined()

    // streamText non-empty & empty
    call.mockResolvedValueOnce({ text: 'abc' })
    const nonEmpty: string[] = []
    for await (const chunk of await adapter.streamText(target)) {
      nonEmpty.push(chunk)
    }
    expect(nonEmpty).toEqual(['abc'])
    call.mockResolvedValueOnce({ text: '' })
    const empty: string[] = []
    for await (const chunk of await adapter.streamText(target)) {
      empty.push(chunk)
    }
    expect(empty).toEqual([])

    // readBytes & readByteRange
    call.mockResolvedValueOnce({ base64: Buffer.from([1, 2, 3]).toString('base64') })
    expect(Array.from(await adapter.readBytes(target, undefined, 16))).toEqual([1, 2, 3])
    call.mockResolvedValueOnce({ base64: Buffer.from([2]).toString('base64') })
    expect(Array.from(await adapter.readByteRange(target, { offset: 1, length: 1 }))).toEqual([2])

    // listDir
    call.mockResolvedValueOnce({
      entries: [{ name: 'a.ts', kind: 'file', target: { targetKey: '/repo/a.ts', displayPath: '/repo/a.ts' } }],
    })
    const entries = await adapter.listDir(target)
    expect(entries).toHaveLength(1)

    const policy = { mode: 'workspace-write' as const, workspaceRoot: '/repo' }
    // writeText without optional args and with policy
    call.mockResolvedValueOnce({ outcome: { operation: 'create', version: 'v1', after: 'x' } })
    await adapter.writeText(target, 'x', undefined, undefined, policy)

    // writeBytes with and without optional args
    call.mockResolvedValueOnce({ outcome: { operation: 'create', version: 'v1', bytesWritten: 2 } })
    await adapter.writeBytes(target, new Uint8Array([9, 8]), { kind: 'createIfAbsent' }, undefined, policy)
    call.mockResolvedValueOnce({ outcome: { operation: 'update', version: 'v2', bytesWritten: 1 } })
    await adapter.writeBytes(target, new Uint8Array([7]))

    // editText with and without optional args
    call.mockResolvedValueOnce({ outcome: { version: 'v2', before: 'a', after: 'b', replacements: 1 } })
    await adapter.editText(target, { oldString: 'a', newString: 'b', replaceAll: false }, { version: FsVersion('v1') }, undefined, policy)
    call.mockResolvedValueOnce({ outcome: { version: 'v3', before: 'b', after: 'c', replacements: 1 } })
    await adapter.editText(target, { oldString: 'b', newString: 'c', replaceAll: false })

    // patchText with context and without context/optional args
    call.mockResolvedValueOnce({ outcome: { version: 'v4', before: 'c', after: 'd', replacements: 1 } })
    await adapter.patchText(
      target,
      [{ lineNumber: 1, context: 'ctx', oldLines: ['c'], newLines: ['d'], isEndOfFile: false }],
      { version: FsVersion('v3') },
      undefined,
      policy,
    )
    call.mockResolvedValueOnce({ outcome: { version: 'v5', before: 'd', after: 'e', replacements: 1 } })
    await adapter.patchText(target, [{ lineNumber: 1, oldLines: ['d'], newLines: ['e'], isEndOfFile: true }])

    // deleteFile with and without optional args
    call.mockResolvedValueOnce({ outcome: { existed: true, previousText: 'e' } })
    await adapter.deleteFile(target, { version: FsVersion('v5') }, undefined, policy)
    call.mockResolvedValueOnce({ outcome: { existed: false } })
    await adapter.deleteFile(target)

    // moveFile with all options and without options
    const dest = { targetKey: FsTargetKey('/repo/g.ts'), displayPath: '/repo/g.ts' }
    call.mockResolvedValueOnce({ outcome: { destination: { operation: 'create', version: 'v1', after: 'd' }, sourceDeleted: true } })
    await adapter.moveFile(
      target,
      dest,
      {
        hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['b'], isEndOfFile: false }],
        expectedSource: { version: FsVersion('v1') },
        expectedDestination: { kind: 'createIfAbsent' },
      },
      undefined,
      policy,
    )
    call.mockResolvedValueOnce({ outcome: { destination: { operation: 'create', version: 'v2', after: 'd' }, sourceDeleted: true } })
    await adapter.moveFile(target, dest, {})
  })
})

describe('DeviceSubprocessAdapter', () => {
  it('covers pipe/data stdin, bounded tail ring lossy reads, abort/terminate, waitForExit, and errors', async () => {
    const sinks = new Map<string, { onData: (b: Buffer) => void; onEnd: (e?: Error) => void }>()
    const calls: Array<{ method: string; params: unknown }> = []
    let releaseWait: ((v: { exitCode: number | null; signal: string | null }) => void) | undefined

    const conn = {
      platform: 'win32' as const,
      capabilities: { fs: true, proc: true, shell: 'bash' as const },
      registerStream(id: string, sink: { onData: (b: Buffer) => void; onEnd: (e?: Error) => void }) {
        sinks.set(id, sink)
        return () => {
          sinks.delete(id)
        }
      },
      call: vi.fn((method: string, params: unknown) => {
        calls.push({ method, params })
        if (method === 'proc.resolveExecutable') {
          return Promise.reject(new Error('not found'))
        }
        if (method === 'proc.spawn') {
          return Promise.resolve({ procId: 'p-1', pid: 100 })
        }
        if (method === 'proc.wait') {
          return new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
            releaseWait = resolve
          })
        }
        return Promise.resolve({})
      }),
    }

    const adapter = new DeviceSubprocessAdapter(() => conn as never as DeviceConnection)

    // resolveExecutable error mapping (with and without env)
    await expect(adapter.resolveExecutable('missing', { PATH: '/bin' })).rejects.toThrow(SubprocessExecutableNotFoundError)
    await expect(adapter.resolveExecutable('missing-no-env')).rejects.toThrow(SubprocessExecutableNotFoundError)

    // Windows terminalEnvironment without bashPath
    expect(await adapter.terminalEnvironment()).toEqual({ platform: 'windows' })

    // Pre-aborted and empty argv validation
    const preAborted = new AbortController()
    preAborted.abort()
    expect(() =>
      adapter.spawn({
        argv: ['bash'],
        cwd: '/repo',
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 100,
        signal: preAborted.signal,
      }),
    ).toThrow(SubprocessError)
    expect(() =>
      adapter.spawn({
        argv: [],
        cwd: '/repo',
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 100,
      }),
    ).toThrow(SubprocessError)

    // Pipe stdin + pipe stdout + bounded tail stderr (maxBytes = 4 and maxBytes = 0)
    const ac = new AbortController()
    const handle = adapter.spawn({
      argv: ['bash', '-c', 'cat'],
      cwd: '/repo',
      env: { FOO: 'bar', REMOVED: undefined },
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4 } },
      graceMs: 100,
      signal: ac.signal,
    })

    // Write stdin before proc.spawn resolves (buffered) and after (flushed)
    handle.stdin?.write('first')
    await new Promise(resolve => setTimeout(resolve, 15))
    handle.stdin?.end('second')

    // Emit stdout/stderr chunks + stream error on stdout
    const spawnParams = calls.find(c => c.method === 'proc.spawn')?.params as {
      stdoutStreamId: string
      stderrStreamId: string
    }
    const stdoutErrPromise = new Promise<Error>((resolve) => {
      handle.stdout?.once('error', resolve)
    })
    sinks.get(spawnParams.stdoutStreamId)?.onData(Buffer.from('out'))
    sinks.get(spawnParams.stdoutStreamId)?.onEnd(new Error('stream broken'))
    expect((await stdoutErrPromise).message).toBe('stream broken')

    // Empty chunk ignored, then overflow triggers lossy tail read
    sinks.get(spawnParams.stderrStreamId)?.onData(Buffer.alloc(0))
    sinks.get(spawnParams.stderrStreamId)?.onData(Buffer.from('123'))
    sinks.get(spawnParams.stderrStreamId)?.onData(Buffer.from('456'))
    sinks.get(spawnParams.stderrStreamId)?.onEnd()
    expect(handle.collected.stderr?.readFrom(0)).toEqual({ text: '3456', nextOffset: 6, lossy: true })

    // waitForExit pre-aborted & mid-aborted
    const wPre = new AbortController()
    wPre.abort()
    expect(await handle.waitForExit(wPre.signal)).toBe(false)
    const wMid = new AbortController()
    const wMidPromise = handle.waitForExit(wMid.signal)
    wMid.abort()
    expect(await wMidPromise).toBe(false)

    // Abort triggers terminate once; second terminate is a no-op
    ac.abort()
    handle.terminate()

    const wDoneAc = new AbortController()
    const wDonePromise = handle.waitForExit(wDoneAc.signal)
    releaseWait?.({ exitCode: null, signal: 'SIGTERM' })
    expect(await handle.done).toEqual({ exitCode: null, signal: 'SIGTERM' })
    expect(await wDonePromise).toBe(true)

    // Data stdin mode + maxBytes = 0 + terminate before spawn resolves + waitForExit on rejection
    let rejectSpawn: ((e: Error) => void) | undefined
    conn.call.mockImplementationOnce(() => new Promise((_res, rej) => {
      rejectSpawn = rej
    }))
    const h2 = adapter.spawn({
      argv: ['bash'],
      cwd: '/repo',
      stdio: { stdin: { data: 'hello' }, stdout: { maxBytes: 0 }, stderr: 'pipe' },
      graceMs: 100,
    })
    h2.terminate()
    const h2WaitAc = new AbortController()
    const h2Wait = h2.waitForExit(h2WaitAc.signal)
    const h2Stream = Array.from(sinks.values())[0]
    h2Stream?.onData(Buffer.from('discarded'))
    expect(h2.collected.stdout?.readFrom(0)).toEqual({ text: '', nextOffset: 9, lossy: true })
    rejectSpawn?.(new Error('spawn failed'))
    await expect(h2.done).rejects.toThrow('spawn failed')
    expect(await h2Wait).toBe(true)
    expect(await h2.waitForExit()).toBe(true)

    // Terminate called before proc.spawn resolves, then proc.spawn succeeds -> immediate proc.terminate
    let resolveSpawn3: ((v: { procId: string; pid: number }) => void) | undefined
    conn.call.mockImplementationOnce(() => new Promise((res) => {
      resolveSpawn3 = res
    }))
    const h3 = adapter.spawn({
      argv: ['bash'],
      cwd: '/repo',
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 50,
    })
    h3.terminate()
    resolveSpawn3?.({ procId: 'p-3', pid: 300 })
    await new Promise(resolve => setTimeout(resolve, 10))
    releaseWait?.({ exitCode: 143, signal: null })
    expect(await h3.done).toEqual({ exitCode: 143, signal: null })

    // Pipe stderr + normal stream end + fireAndForget rejected proc.terminate/proc.stdin
    conn.call.mockImplementation((method: string) => {
      if (method === 'proc.spawn') return Promise.resolve({ procId: 'p-4', pid: 400 })
      if (method === 'proc.stdin' || method === 'proc.terminate') return Promise.reject(new Error('gone'))
      return Promise.resolve({ exitCode: 0, signal: null })
    })
    const h4 = adapter.spawn({
      argv: ['bash'],
      cwd: '/repo',
      stdio: { stdin: 'pipe', stdout: { maxBytes: 64 }, stderr: 'pipe' },
      graceMs: 50,
    })
    h4.stdin?.end('x')
    const stderrSink4 = Array.from(sinks.values())[1]
    stderrSink4?.onData(Buffer.from('err'))
    stderrSink4?.onEnd()
    h4.terminate()
    await h4.done
  })
})

describe('DeviceHubService handshake race guards', () => {
  it('closes tunnel without marking online when device is revoked, hub disposes, or socket closes mid-handshake', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-race-'))
    const { Context } = await import('@deepseek-ai/cordis')
    const { DeviceHubService } = await import('../src/index.ts')
    const { DeviceHubStore } = await import('../src/store.ts')
    const ctx = new Context()
    await ctx.plugin(DeviceHubService, { storeDir: dir })

    try {
      const ticket = ctx.deviceHub.createPairingCode('acct-race')
      const paired = await ctx.deviceHub.exchangePairingCode({
        pairingCode: ticket.code,
        deviceName: 'Race Box',
        platform: 'linux',
        arch: 'x64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/repo' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      })

      const hello = JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        deviceId: paired.deviceId,
        deviceToken: paired.deviceToken,
        deviceName: 'Race Box',
        platform: 'linux',
        arch: 'x64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/repo' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      })

      const completeHandshake = (
        ctx.deviceHub as never as {
          completeHandshake: (ws: unknown, raw: string) => Promise<void>
          disposing: boolean
        }
      )

      // 1. Socket already closed during saveDevice -> returns without closing or registering.
      const closedWs = { readyState: 3, OPEN: 1, CONNECTING: 0, close: vi.fn(), send: vi.fn(), on: vi.fn() }
      const saveSpy = vi.spyOn(DeviceHubStore.prototype, 'saveDevice').mockResolvedValueOnce(undefined)
      await completeHandshake.completeHandshake(closedWs, hello)
      expect(closedWs.close).not.toHaveBeenCalled()
      expect(ctx.deviceHub.isDeviceOnline(DeviceId(paired.deviceId))).toBe(false)

      // 2. Hub starts disposing during saveDevice -> closes with 1001.
      const openWs = { readyState: 1, OPEN: 1, CONNECTING: 0, close: vi.fn(), send: vi.fn(), on: vi.fn() }
      saveSpy.mockImplementationOnce(async () => {
        completeHandshake.disposing = true
      })
      await completeHandshake.completeHandshake(openWs, hello)
      expect(openWs.close).toHaveBeenCalledWith(1001, 'hub shutting down')
      completeHandshake.disposing = false

      // 3. Socket in CONNECTING state while disposing -> also closes with 1001.
      const connectingWs = { readyState: 0, OPEN: 1, CONNECTING: 0, close: vi.fn(), send: vi.fn(), on: vi.fn() }
      saveSpy.mockImplementationOnce(async () => {
        completeHandshake.disposing = true
      })
      await completeHandshake.completeHandshake(connectingWs, hello)
      expect(connectingWs.close).toHaveBeenCalledWith(1001, 'hub shutting down')
      completeHandshake.disposing = false

      // 4. Device revoked during saveDevice -> closes with 4004 and stays offline.
      const revokeWs = { readyState: 1, OPEN: 1, CONNECTING: 0, close: vi.fn(), send: vi.fn(), on: vi.fn() }
      saveSpy.mockImplementationOnce(async () => {
        await ctx.deviceHub.revokeDevice(DeviceId(paired.deviceId), 'acct-race')
      })
      await completeHandshake.completeHandshake(revokeWs, hello)
      expect(revokeWs.close).toHaveBeenCalledWith(4004, 'device revoked')
      expect(ctx.deviceHub.isDeviceOnline(DeviceId(paired.deviceId))).toBe(false)
      saveSpy.mockRestore()
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
