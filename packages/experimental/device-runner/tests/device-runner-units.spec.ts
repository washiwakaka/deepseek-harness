import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { Context, Service } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import DeviceHubService from '@deepseek-ai/dsh-experimental-device-hub'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceError,
  encodeTunnelFrame,
  parseTunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { TunnelFrame } from '@deepseek-ai/dsh-experimental-device-protocol'
import DeviceRunnerService from '../src/index.ts'
import {
  DeviceRunner,
  RunnerRootFence,
  RunnerRpcExecutor,
  buildRunnerCapabilities,
  buildTunnelWsUrl,
  canonicalizeAuthorizedRoots,
  canonicalizeCandidatePath,
  currentDevicePlatform,
  detectRunnerBash,
  loadRunnerConfig,
  pairDeviceWithHub,
  resolveRunnerConfigPath,
  saveRunnerConfig,
} from '../src/runner-exports.ts'

describe('bash-detect & config & root-fence units', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('detects bash across explicit env override, POSIX, win32, and missing shell', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bash-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const fakeBash = join(dir, 'custom-bash')
    await writeFile(fakeBash, '#!/bin/sh\n', 'utf8')
    await chmod(fakeBash, 0o755)

    // Explicit DSH_RUNNER_BASH executable
    expect(await detectRunnerBash('darwin', { DSH_RUNNER_BASH: fakeBash })).toEqual({
      shell: 'bash',
      bashPath: fakeBash,
    })

    // Non-executable DSH_RUNNER_BASH falls through to standard POSIX probing
    const posixResult = await detectRunnerBash('linux', { DSH_RUNNER_BASH: join(dir, 'nope') })
    expect(posixResult.shell).toBe('bash')

    // win32 with empty env hits default ProgramFiles and returns { shell: 'none' }
    expect(await detectRunnerBash('win32', {})).toEqual({ shell: 'none' })

    // win32 with duplicate PATH entries & fake bash.exe
    const fakeWinBash = join(dir, 'bash.exe')
    await writeFile(fakeWinBash, '#!/bin/sh\n', 'utf8')
    await chmod(fakeWinBash, 0o755)
    const emptyDir = join(dir, 'empty')
    await mkdir(emptyDir)
    expect(
      await detectRunnerBash('win32', {
        ProgramFiles: emptyDir,
        'ProgramFiles(x86)': emptyDir,
        Path: `${emptyDir}${delimiter}${emptyDir}${delimiter}${dir}`,
      }),
    ).toEqual({ shell: 'bash', bashPath: fakeWinBash })
  })

  it('resolves, loads, and validates runner config paths and files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'))
    const prevEnv = process.env['DSH_RUNNER_CONFIG']
    cleanups.push(async () => {
      if (prevEnv === undefined) {
        delete process.env['DSH_RUNNER_CONFIG']
      } else {
        process.env['DSH_RUNNER_CONFIG'] = prevEnv
      }
      await rm(dir, { recursive: true, force: true })
    })

    expect(resolveRunnerConfigPath('/explicit/config.json')).toBe('/explicit/config.json')
    process.env['DSH_RUNNER_CONFIG'] = '/env/config.json'
    expect(resolveRunnerConfigPath('   ')).toBe('/env/config.json')
    delete process.env['DSH_RUNNER_CONFIG']
    expect(resolveRunnerConfigPath()).toMatch(/\.dsh-runner[/\\]config\.json$/)

    // ENOENT returns undefined
    expect(await loadRunnerConfig(join(dir, 'missing.json'))).toBeUndefined()

    // Invalid JSON rethrows
    const corrupt = join(dir, 'corrupt.json')
    await writeFile(corrupt, '{bad-json', 'utf8')
    await expect(loadRunnerConfig(corrupt)).rejects.toThrow()

    // Valid save & load
    const validPath = join(dir, 'nested', 'cfg.json')
    const cfg = {
      hubUrl: 'http://127.0.0.1:8080',
      tunnelPath: '/api/device-tunnel',
      deviceId: 'dev-1',
      deviceToken: 'tok-1',
      deviceName: 'My Mac',
      ownerAccountId: 'acct-1',
      roots: [{ path: dir, label: 'dir' }],
    }
    await saveRunnerConfig(validPath, cfg)
    expect(await loadRunnerConfig(validPath)).toEqual(cfg)
  })

  it('validates authorized roots and root fence boundary checks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-fence-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const filePath = join(dir, 'regular.txt')
    await writeFile(filePath, 'hi', 'utf8')

    await expect(canonicalizeAuthorizedRoots([])).rejects.toThrow(DeviceError)
    await expect(canonicalizeAuthorizedRoots([{ path: filePath }])).rejects.toThrow(DeviceError)

    // Deduplicates duplicate roots and derives default label
    const roots = await canonicalizeAuthorizedRoots([{ path: dir }, { path: dir, label: 'dup' }])
    expect(roots).toHaveLength(1)
    expect(roots[0]?.label).toBeTruthy()

    // Relative path without baseDir uses process.cwd()
    expect(await canonicalizeCandidatePath('.')).toBeTruthy()
    // Non-ENOENT error (ENOTDIR) propagates
    await expect(canonicalizeCandidatePath(join(filePath, 'child'))).rejects.toThrow()
    // Root-level ENOENT guard (e.g. unmounted Windows drive) throws instead of looping infinitely
    const enoentAtRoot = async (): Promise<string> => {
      const err = new Error('missing root') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
    await expect(canonicalizeCandidatePath('/nonexistent', undefined, enoentAtRoot)).rejects.toThrow('missing root')

    // Empty fence throws DEVICE_ROOT_DENIED for both assertAuthorized and assertAuthorizedWithoutFollowingLeaf
    const emptyFence = new RunnerRootFence('darwin', [])
    await expect(emptyFence.assertAuthorized('/tmp')).rejects.toThrow(DeviceError)
    await expect(emptyFence.assertAuthorizedWithoutFollowingLeaf('/tmp')).rejects.toThrow(DeviceError)

    // assertAuthorizedWithoutFollowingLeaf handles filesystem root '/' when '/' is authorized
    const rootFence = new RunnerRootFence('darwin', [{ path: '/' }])
    expect(await rootFence.assertAuthorizedWithoutFollowingLeaf('/')).toBe('/')
  })
})

describe('RunnerRpcExecutor complete method coverage', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('covers every RPC method, optional arguments, validation errors, and disconnect cleanup', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'dsh-rpc-'))
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }))
    const subDir = join(rootDir, 'sub')
    await mkdir(subDir)
    await writeFile(join(rootDir, 'a.txt'), 'alpha\nmid\nbeta\n', 'utf8')
    await symlink(join(rootDir, 'a.txt'), join(rootDir, 'a-link.txt'))

    const canonicalRoots = await canonicalizeAuthorizedRoots([{ path: rootDir }])
    const canonicalRoot = canonicalRoots[0]?.path ?? rootDir
    const fence = new RunnerRootFence(currentDevicePlatform(), canonicalRoots)
    const executor = new RunnerRpcExecutor(fence)

    // Dispose before start is a no-op
    await executor.dispose()
    await executor.start()
    // Second start is idempotent
    await executor.start()
    cleanups.push(() => executor.dispose())

    const frames: TunnelFrame[] = []
    const send = (f: TunnelFrame): void => {
      frames.push(f)
    }
    const signal = new AbortController().signal

    // Unknown method & invalid params
    await expect(executor.execute('no.such.method', {}, send, signal)).rejects.toThrow(DeviceError)
    await expect(executor.execute('fs.resolve', { path: 123 }, send, signal)).rejects.toThrow(DeviceError)

    // roots.browse includes directory, file, and symlink ('other')
    const browsed = (await executor.execute('roots.browse', { path: canonicalRoot }, send, signal)) as {
      entries: Array<{ name: string; type: string }>
    }
    expect(browsed.entries.find(e => e.name === 'sub')?.type).toBe('directory')
    expect(browsed.entries.find(e => e.name === 'a.txt')?.type).toBe('file')
    expect(browsed.entries.find(e => e.name === 'a-link.txt')?.type).toBe('other')

    // fs.resolve without cwd + fs.lstat with/without cwd (present and absent)
    const resolvedA = (await executor.execute('fs.resolve', { path: 'a.txt' }, send, signal)) as {
      target: { targetKey: string; displayPath: string }
    }
    expect(await executor.execute('fs.lstat', { path: 'a-link.txt', cwd: canonicalRoot }, send, signal)).toMatchObject({
      info: { type: 'symlink' },
    })
    expect(await executor.execute('fs.lstat', { path: 'does-not-exist.txt' }, send, signal)).toEqual({ info: null })
    await expect(
      executor.execute('fs.lstat', { path: '/etc/passwd' }, send, signal),
    ).rejects.toMatchObject({ code: 'DEVICE_ROOT_DENIED' })

    // Verify sandboxPolicy enforcement: read-only denies write, workspace-write outside root denies write,
    // and danger-full-access allows writes inside authorized roots.
    await expect(
      executor.execute(
        'fs.writeText',
        {
          target: resolvedA.target,
          content: 'blocked',
          sandboxPolicy: { mode: 'read-only', workspaceRoot: canonicalRoot },
        },
        send,
        signal,
      ),
    ).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(
      executor.execute(
        'fs.writeText',
        {
          target: resolvedA.target,
          content: 'blocked',
          sandboxPolicy: { mode: 'workspace-write', workspaceRoot: join(canonicalRoot, 'sub') },
        },
        send,
        signal,
      ),
    ).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await executor.execute(
      'fs.writeText',
      {
        target: resolvedA.target,
        content: 'alpha\nmid\nbeta\n',
        sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: join(canonicalRoot, 'sub') },
      },
      send,
      signal,
    )

    // fs.readBytes + fs.listDir
    const readBytesRes = (await executor.execute('fs.readBytes', { target: resolvedA.target, maxBytes: 100 }, send, signal)) as {
      base64: string
    }
    expect(Buffer.from(readBytesRes.base64, 'base64').toString('utf8')).toBe('alpha\nmid\nbeta\n')
    const dirTarget = (await executor.execute('fs.resolve', { path: canonicalRoot }, send, signal)) as {
      target: { targetKey: string; displayPath: string }
    }
    const listRes = (await executor.execute('fs.listDir', { target: dirTarget.target }, send, signal)) as {
      entries: unknown[]
    }
    expect(listRes.entries.length).toBeGreaterThanOrEqual(3)

    // fs.writeText (without expected, with sandboxPolicy) + fs.writeBytes (with/without expected)
    const binTarget = (await executor.execute('fs.resolve', { path: 'bin.dat' }, send, signal)) as {
      target: { targetKey: string; displayPath: string }
    }
    await executor.execute(
      'fs.writeText',
      {
        target: binTarget.target,
        content: 'plain',
        sandboxPolicy: { mode: 'workspace-write', workspaceRoot: canonicalRoot },
      },
      send,
      signal,
    )
    const wb1 = (await executor.execute(
      'fs.writeBytes',
      { target: binTarget.target, base64: Buffer.from([1, 2, 3]).toString('base64') },
      send,
      signal,
    )) as { outcome: { version: string } }
    await executor.execute(
      'fs.writeBytes',
      {
        target: binTarget.target,
        base64: Buffer.from([4, 5]).toString('base64'),
        expected: { kind: 'replaceIfVersion', version: wb1.outcome.version },
      },
      send,
      signal,
    )

    // fs.editText without expectedVersion + fs.patchText with/without context & expectedVersion
    const editRes = (await executor.execute(
      'fs.editText',
      { target: resolvedA.target, edit: { oldString: 'alpha', newString: 'ALPHA', replaceAll: false } },
      send,
      signal,
    )) as { outcome: { version: string } }
    const patchRes = (await executor.execute(
      'fs.patchText',
      {
        target: resolvedA.target,
        hunks: [{ lineNumber: 2, context: 'ALPHA', oldLines: ['beta'], newLines: ['BETA'], isEndOfFile: false }],
        expectedVersion: editRes.outcome.version,
      },
      send,
      signal,
    )) as { outcome: { version: string } }
    await executor.execute(
      'fs.patchText',
      {
        target: resolvedA.target,
        hunks: [{ lineNumber: 1, oldLines: ['ALPHA'], newLines: ['ALPHA2'], isEndOfFile: false }],
      },
      send,
      signal,
    )
    void patchRes

    // fs.moveFile with hunks (with & without context) + fs.moveFile without optional args + fs.deleteFile without expectedVersion
    const moved1 = (await executor.execute('fs.resolve', { path: 'moved1.txt' }, send, signal)) as {
      target: { targetKey: string; displayPath: string }
    }
    await executor.execute(
      'fs.moveFile',
      {
        from: resolvedA.target,
        to: moved1.target,
        hunks: [
          { lineNumber: 1, oldLines: ['ALPHA2'], newLines: ['ALPHA3'], isEndOfFile: false },
          { lineNumber: 3, context: 'mid', oldLines: ['BETA'], newLines: ['BETA2'], isEndOfFile: true },
        ],
      },
      send,
      signal,
    )
    const moved2 = (await executor.execute('fs.resolve', { path: 'moved2.txt' }, send, signal)) as {
      target: { targetKey: string; displayPath: string }
    }
    await executor.execute('fs.moveFile', { from: moved1.target, to: moved2.target }, send, signal)
    await executor.execute('fs.deleteFile', { target: moved2.target }, send, signal)

    // proc.spawn with pipe stdin, data stdin (with & without stdinData), env (string & null), proc.stdin, proc.terminate, proc.wait
    const bashRes = (await executor.execute('proc.resolveExecutable', { command: 'bash' }, send, signal)) as { path: string }

    // pipe stdin + env with string & null
    const pipeSpawn = (await executor.execute(
      'proc.spawn',
      {
        argv: [bashRes.path, '-lc', 'cat && echo "$TEST_KEEP:$TEST_DROP"'],
        cwd: canonicalRoot,
        env: { TEST_KEEP: 'ok', TEST_DROP: null },
        stdinMode: 'pipe',
        stdoutStreamId: 'out-pipe',
        stderrStreamId: 'err-pipe',
        graceMs: 1000,
      },
      send,
      signal,
    )) as { procId: string }
    await executor.execute(
      'proc.stdin',
      { procId: pipeSpawn.procId, base64: Buffer.from('piped-input\n').toString('base64'), eof: false },
      send,
      signal,
    )
    await executor.execute('proc.stdin', { procId: pipeSpawn.procId, eof: true }, send, signal)
    expect(await executor.execute('proc.wait', { procId: pipeSpawn.procId }, send, signal)).toEqual({
      exitCode: 0,
      signal: null,
    })

    // data stdin mode without stdinData + proc.stdin when stdin is not piped (no-op branch)
    const dataSpawn = (await executor.execute(
      'proc.spawn',
      {
        argv: [bashRes.path, '-lc', 'sleep 0.05'],
        cwd: canonicalRoot,
        stdinMode: 'data',
        stdoutStreamId: 'out-data',
        stderrStreamId: 'err-data',
        graceMs: 1000,
      },
      send,
      signal,
    )) as { procId: string }
    await executor.execute('proc.stdin', { procId: dataSpawn.procId, eof: true }, send, signal)
    await executor.execute('proc.wait', { procId: dataSpawn.procId }, send, signal)

    // Missing procId error/no-op paths
    await expect(executor.execute('proc.stdin', { procId: 'missing', eof: true }, send, signal)).rejects.toThrow(DeviceError)
    await expect(executor.execute('proc.wait', { procId: 'missing' }, send, signal)).rejects.toThrow(DeviceError)
    expect(await executor.execute('proc.terminate', { procId: 'missing', graceMs: 100 }, send, signal)).toEqual({ ok: true })

    // Pre-aborted proc.spawn rejects immediately without leaking a child process
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      executor.execute(
        'proc.spawn',
        {
          argv: [bashRes.path, '-lc', 'echo never'],
          cwd: canonicalRoot,
          stdinMode: 'ignore',
          stdoutStreamId: 'out-aborted',
          stderrStreamId: 'err-aborted',
          graceMs: 100,
        },
        send,
        preAborted.signal,
      ),
    ).rejects.toMatchObject({ code: 'DEVICE_ABORTED' })

    // Pre-aborted proc.wait terminates the child process and rejects with DEVICE_ABORTED
    const waitAbortSpawn = (await executor.execute(
      'proc.spawn',
      {
        argv: [bashRes.path, '-lc', 'sleep 30'],
        cwd: canonicalRoot,
        stdinMode: 'ignore',
        stdoutStreamId: 'out-wait-aborted',
        stderrStreamId: 'err-wait-aborted',
        graceMs: 100,
      },
      send,
      signal,
    )) as { procId: string }
    await expect(
      executor.execute('proc.wait', { procId: waitAbortSpawn.procId }, send, preAborted.signal),
    ).rejects.toMatchObject({ code: 'DEVICE_ABORTED' })

    // Mid-flight abort on proc.wait terminates the child process cleanly
    const midAbortSpawn = (await executor.execute(
      'proc.spawn',
      {
        argv: [bashRes.path, '-lc', 'sleep 30'],
        cwd: canonicalRoot,
        stdinMode: 'ignore',
        stdoutStreamId: 'out-mid-aborted',
        stderrStreamId: 'err-mid-aborted',
        graceMs: 100,
      },
      send,
      signal,
    )) as { procId: string }
    const midAc = new AbortController()
    const midWait = executor.execute('proc.wait', { procId: midAbortSpawn.procId }, send, midAc.signal)
    setTimeout(() => {
      midAc.abort()
    }, 30)
    await midWait

    // Active process terminated cleanly by terminateAllProcesses()
    await executor.execute(
      'proc.spawn',
      {
        argv: [bashRes.path, '-lc', 'sleep 30'],
        cwd: canonicalRoot,
        stdinMode: 'ignore',
        stdoutStreamId: 'out-sleep',
        stderrStreamId: 'err-sleep',
        graceMs: 200,
      },
      send,
      signal,
    )
    await executor.terminateAllProcesses()
  })
})

describe('DeviceRunner, pairDeviceWithHub, and DeviceRunnerService lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('covers platform helpers, URL builder, and pairDeviceWithHub error branches', async () => {
    expect(currentDevicePlatform('darwin')).toBe('darwin')
    expect(currentDevicePlatform('win32')).toBe('win32')
    expect(currentDevicePlatform('freebsd')).toBe('linux')
    expect(buildTunnelWsUrl('http://host:8080', '/api/device-tunnel')).toBe('ws://host:8080/api/device-tunnel')
    expect(buildTunnelWsUrl('https://host.example', '/api/device-tunnel')).toBe('wss://host.example/api/device-tunnel')
    expect(buildRunnerCapabilities({ shell: 'none' })).toEqual({ fs: true, proc: true, shell: 'none', pty: true })
    expect(buildRunnerCapabilities({ shell: 'bash', bashPath: '/bin/bash' })).toEqual({
      fs: true,
      proc: true,
      shell: 'bash',
      bashPath: '/bin/bash',
      pty: true,
    })
    expect(buildRunnerCapabilities({ shell: 'pwsh', pwshPath: 'C:\\pwsh.exe' }, ['local-db'])).toEqual({
      fs: true,
      proc: true,
      shell: 'pwsh',
      pwshPath: 'C:\\pwsh.exe',
      pty: true,
      mcpServers: ['local-db'],
    })

    const rootDir = await mkdtemp(join(tmpdir(), 'dsh-pair-err-'))
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }))

    let mode: 'json-expired' | 'json-other' | 'non-json' | 'ok' = 'json-expired'
    const server = createServer((_req, res) => {
      if (mode === 'json-expired') {
        res.writeHead(410, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'DEVICE_PAIRING_EXPIRED', message: 'expired' }))
        return
      }
      if (mode === 'json-other') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'OTHER' }))
        return
      }
      if (mode === 'non-json') {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('bad gateway')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          deviceId: 'dev-1',
          deviceToken: 'tok-1',
          tunnelPath: '/api/device-tunnel',
          ownerAccountId: 'acct-1',
        }),
      )
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve()
          })
        }),
    )
    const addr = server.address() as { port: number }
    const hubUrl = `http://127.0.0.1:${addr.port}`

    await expect(pairDeviceWithHub({ hubUrl, pairingCode: 'CODE', roots: [{ path: rootDir }] })).rejects.toMatchObject({
      code: 'DEVICE_PAIRING_EXPIRED',
    })
    mode = 'json-other'
    await expect(pairDeviceWithHub({ hubUrl, pairingCode: 'CODE', roots: [{ path: rootDir }] })).rejects.toMatchObject({
      code: 'DEVICE_RPC_INVALID',
    })
    mode = 'non-json'
    await expect(pairDeviceWithHub({ hubUrl, pairingCode: 'CODE', roots: [{ path: rootDir }] })).rejects.toMatchObject({
      code: 'DEVICE_RPC_INVALID',
    })

    // Success without configPath and default hostname deviceName (and bashPath omitted when DSH_RUNNER_BASH is not needed)
    mode = 'ok'
    const stored = await pairDeviceWithHub({ hubUrl, pairingCode: 'CODE', roots: [{ path: rootDir }] })
    expect(stored.deviceId).toBe('dev-1')
  })

  it('covers tunnel frames, rpc.cancel, lease watchdog, permanent rejection, and reconnect backoff', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'dsh-ws-runner-'))
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }))

    let connCount = 0
    const receivedFrames: TunnelFrame[] = []
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>((resolve) => {
      wss.once('listening', resolve)
    })
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate()
          wss.close(() => {
            resolve()
          })
        }),
    )
    const port = (wss.address() as { port: number }).port

    let scenario: 'permanent' | 'lifecycle' = 'permanent'
    wss.on('connection', (ws) => {
      connCount += 1
      const currentConn = connCount
      ws.on('message', (data) => {
        const frame = parseTunnelFrame((data as Buffer).toString('utf8'))
        receivedFrames.push(frame)
        if (frame.type !== 'hello') return
        if (scenario === 'permanent') {
          ws.close(4001, '')
          return
        }
        if (currentConn === 2) {
          // Exercise hello.ack, ping/pong, unhandled frame, rpc.req + rpc.cancel,
          // then invalid frame -> 4003 to trigger automatic reconnect.
          ws.send(
            encodeTunnelFrame({
              type: 'hello.ack',
              protocolVersion: DEVICE_PROTOCOL_VERSION,
              deviceId: 'dev-1',
              heartbeatIntervalMs: 20,
              leaseTimeoutMs: 60,
            }),
          )
          ws.send(encodeTunnelFrame({ type: 'ping', ts: 99 }))
          ws.send(encodeTunnelFrame({ type: 'pong', ts: 99 }))
          ws.send(encodeTunnelFrame({ type: 'roots.updated', roots: [{ path: rootDir }] }))
          ws.send(encodeTunnelFrame({ type: 'rpc.cancel', reqId: 'unknown-req' }))
          ws.send(
            encodeTunnelFrame({
              type: 'rpc.req',
              reqId: 'slow-1',
              method: 'fs.resolve',
              params: { path: rootDir },
            }),
          )
          ws.send(encodeTunnelFrame({ type: 'rpc.cancel', reqId: 'slow-1' }))
          setTimeout(() => {
            ws.send('{invalid-frame')
          }, 25)
          return
        }
        if (currentConn === 3) {
          // Stay silent so runner's lease watchdog expires and closes with 4002, triggering reconnect #4
          ws.send(
            encodeTunnelFrame({
              type: 'hello.ack',
              protocolVersion: DEVICE_PROTOCOL_VERSION,
              deviceId: 'dev-1',
              heartbeatIntervalMs: 1000,
              leaseTimeoutMs: 40,
            }),
          )
          return
        }
        if (currentConn === 4) {
          // Send hello.ack twice to exercise startLeaseWatchdog timer replacement,
          // then spawn a sleeping proc + wait so disconnect aborts an in-flight RPC
          ws.send(
            encodeTunnelFrame({
              type: 'hello.ack',
              protocolVersion: DEVICE_PROTOCOL_VERSION,
              deviceId: 'dev-1',
              heartbeatIntervalMs: 5000,
              leaseTimeoutMs: 5000,
            }),
          )
          ws.send(
            encodeTunnelFrame({
              type: 'hello.ack',
              protocolVersion: DEVICE_PROTOCOL_VERSION,
              deviceId: 'dev-1',
              heartbeatIntervalMs: 5000,
              leaseTimeoutMs: 5000,
            }),
          )
          ws.send(
            encodeTunnelFrame({
              type: 'rpc.req',
              reqId: 'spawn-sleep',
              method: 'proc.spawn',
              params: {
                argv: ['/bin/sh', '-c', 'sleep 10'],
                cwd: rootDir,
                stdinMode: 'ignore',
                stdoutStreamId: 's-out',
                stderrStreamId: 's-err',
                graceMs: 100,
              },
            }),
          )
        }
      })
      ws.on('message', (data) => {
        const frame = parseTunnelFrame((data as Buffer).toString('utf8'))
        if (frame.type === 'rpc.res' && frame.reqId === 'spawn-sleep' && frame.ok) {
          const procId = (frame.result as { procId: string }).procId
          ws.send(
            encodeTunnelFrame({
              type: 'rpc.req',
              reqId: 'wait-sleep',
              method: 'proc.wait',
              params: { procId },
            }),
          )
        }
      })
    })

    const baseCfg = {
      hubUrl: `http://127.0.0.1:${port}`,
      tunnelPath: '/',
      deviceId: 'dev-1',
      deviceToken: 'tok-1',
      deviceName: 'Test',
      ownerAccountId: 'acct-1',
      roots: [{ path: rootDir }],
    }

    // 0. Calling stop() before start() is safe; connecting to an unreachable port triggers ws 'error' + stop() rejects start() cleanly
    const unusedRunner = new DeviceRunner({ config: { ...baseCfg, hubUrl: 'http://127.0.0.1:1' }, initialReconnectDelayMs: 20 })
    await unusedRunner.stop()
    const pendingStart = unusedRunner.start()
    await new Promise(resolve => setTimeout(resolve, 40))
    await unusedRunner.stop()
    await expect(pendingStart).rejects.toMatchObject({ code: 'DEVICE_ABORTED' })

    // 1. Permanent close code 4001 rejects start()
    const rejectedRunner = new DeviceRunner({ config: baseCfg, initialReconnectDelayMs: 20 })
    await expect(rejectedRunner.start()).rejects.toThrow(DeviceError)
    await rejectedRunner.stop()

    // 2. Lifecycle: connect -> ping/pong/cancel/invalid-frame(4003) -> reconnect -> lease timeout(4002) -> reconnect #4 -> stop
    scenario = 'lifecycle'
    const onConnected = vi.fn()
    const onDisconnected = vi.fn()
    const runner = new DeviceRunner({
      config: baseCfg,
      initialReconnectDelayMs: 25,
      maxReconnectDelayMs: 50,
      onConnected,
      onDisconnected,
    })
    await runner.start()
    // Wait until connection #4 completes hello.ack (x2) and wait-sleep is in-flight
    await vi.waitFor(() => {
      expect(onConnected).toHaveBeenCalledTimes(4)
    }, { timeout: 3000 })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(onDisconnected).toHaveBeenCalled()
    expect(receivedFrames.some(f => f.type === 'pong')).toBe(true)

    // Disconnect while wait-sleep RPC is in-flight (exercises abortAllInflight + sendIfOpen on closed socket)
    for (const client of wss.clients) {
      client.close(1012, 'restart')
    }
    await new Promise(resolve => setTimeout(resolve, 25))
    await runner.stop()
    // Second stop() exercises stop() when socket is already closed/absent
    await runner.stop()
    expect(runner.isConnected).toBe(false)
  })

  it('mounts DeviceRunnerService plugin to pair once and reload saved 0600 credentials', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-svc-hub-'))
    const repoDir = await mkdtemp(join(tmpdir(), 'dsh-svc-repo-'))
    const cfgDir = await mkdtemp(join(tmpdir(), 'dsh-svc-cfg-'))
    const configPath = join(cfgDir, 'runner.json')
    cleanups.push(async () => {
      await rm(hubDir, { recursive: true, force: true })
      await rm(repoDir, { recursive: true, force: true })
      await rm(cfgDir, { recursive: true, force: true })
    })

    // Missing credentials without pair params (missing hubUrl, pairingCode, or roots) fails loud
    const failCtx = new Context()
    await expect(failCtx.plugin(DeviceRunnerService, { configPath })).rejects.toThrow(DeviceError)
    await expect(
      failCtx.plugin(DeviceRunnerService, { configPath, hubUrl: 'http://127.0.0.1:1' }),
    ).rejects.toThrow(DeviceError)
    await expect(
      failCtx.plugin(DeviceRunnerService, { configPath, hubUrl: 'http://127.0.0.1:1', pairingCode: 'CODE' }),
    ).rejects.toThrow(DeviceError)
    await expect(
      failCtx.plugin(DeviceRunnerService, { configPath, hubUrl: 'http://127.0.0.1:1', pairingCode: 'CODE', roots: [] }),
    ).rejects.toThrow(DeviceError)
    // Directly constructing DeviceRunnerService without Schemastery default also handles roots: undefined cleanly
    const directSvc = new DeviceRunnerService(failCtx, {
      configPath,
      hubUrl: 'http://127.0.0.1:1',
      pairingCode: 'CODE',
    })
    await expect(directSvc[Service.init]()).rejects.toMatchObject({ code: 'DEVICE_PAIRING_INVALID' })
    await failCtx.fiber.dispose()

    // Start real DeviceHubService
    const hubCtx = new Context()
    await hubCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await hubCtx.plugin(DeviceHubService, { storeDir: hubDir })
    cleanups.push(() => hubCtx.fiber.dispose())
    const hubUrl = `http://127.0.0.1:${hubCtx.webServer.port ?? 0}`

    // First mount: pair with hubUrl + pairingCode + roots + deviceName
    const ticket = hubCtx.deviceHub.createPairingCode('acct-svc')
    const pairCtx = new Context()
    await pairCtx.plugin(DeviceRunnerService, {
      configPath,
      hubUrl,
      pairingCode: ticket.code,
      deviceName: 'Plugin Runner',
      roots: [repoDir],
    })
    expect(pairCtx.deviceRunner.instance?.isConnected).toBe(true)
    await pairCtx.fiber.dispose()

    // Second mount: reload saved 0600 config without hubUrl / pairingCode
    const reloadCtx = new Context()
    await reloadCtx.plugin(DeviceRunnerService, { configPath })
    expect(reloadCtx.deviceRunner.instance?.isConnected).toBe(true)
    await reloadCtx.fiber.dispose()

    // Also cover pairing without deviceName override
    const ticket2 = hubCtx.deviceHub.createPairingCode('acct-svc')
    const noNameCtx = new Context()
    await noNameCtx.plugin(DeviceRunnerService, {
      configPath: join(cfgDir, 'runner2.json'),
      hubUrl,
      pairingCode: ticket2.code,
      roots: [repoDir],
    })
    expect(noNameCtx.deviceRunner.instance?.isConnected).toBe(true)
    await noNameCtx.fiber.dispose()
  })
})
