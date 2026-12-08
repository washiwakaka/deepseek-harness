import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import DeviceHubService from '@deepseek-ai/dsh-experimental-device-hub'
import { DeviceId } from '@deepseek-ai/dsh-experimental-device-protocol'
import { DeviceRunner, loadRunnerConfig, pairDeviceWithHub } from '../src/runner-exports.ts'

describe('DeviceRunner + DeviceHub real loopback integration', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('pairs, saves 0600 credentials, tunnels real fs + bash operations, and blocks escapes', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-runner-hub-'))
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'dsh-runner-repo-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-runner-outside-'))
    const configPath = join(outsideDir, 'runner-config.json')

    await writeFile(join(workspaceRoot, 'hello.txt'), 'line 1\nline 2\n', 'utf8')
    await writeFile(join(outsideDir, 'secret.txt'), 'top-secret', 'utf8')
    await symlink(join(outsideDir, 'secret.txt'), join(workspaceRoot, 'escape-link.txt'))

    const hubCtx = new Context()
    await hubCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await hubCtx.plugin(DeviceHubService, {
      storeDir: hubDir,
      heartbeatIntervalMs: 5_000,
      leaseTimeoutMs: 15_000,
    })

    const hubUrl = `http://127.0.0.1:${hubCtx.webServer.port ?? 0}`
    const ticket = hubCtx.deviceHub.createPairingCode('acct-dev')

    const pairedConfig = await pairDeviceWithHub({
      hubUrl,
      pairingCode: ticket.code,
      deviceName: 'Dev MacBook',
      roots: [{ path: workspaceRoot, label: 'my-repo' }],
      configPath,
    })

    // Verify 0600 file permissions and clean reload
    if (process.platform !== 'win32') {
      const cfgStat = await stat(configPath)
      expect(cfgStat.mode & 0o777).toBe(0o600)
    }
    expect(await loadRunnerConfig(configPath)).toEqual(pairedConfig)

    const runner = new DeviceRunner({ config: pairedConfig, initialReconnectDelayMs: 50 })
    cleanups.push(async () => {
      await runner.stop()
      await hubCtx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
      await rm(workspaceRoot, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    })

    await runner.start()
    expect(runner.isConnected).toBe(true)
    expect(runner.authorizedRoots).toHaveLength(1)

    const devId = DeviceId(pairedConfig.deviceId)
    expect(hubCtx.deviceHub.isDeviceOnline(devId)).toBe(true)

    // 1. Browse roots + subdirectory
    const rootsList = await hubCtx.deviceHub.browseDeviceRoots(devId, 'acct-dev')
    expect(rootsList.entries).toHaveLength(1)
    const canonicalRoot = rootsList.entries[0]?.path ?? ''
    const dirBrowse = await hubCtx.deviceHub.browseDeviceRoots(devId, 'acct-dev', canonicalRoot)
    expect(dirBrowse.entries.map(e => e.name)).toContain('hello.txt')

    // 2. Real remote FileSystem operations
    const fs = hubCtx.deviceHub.createFileSystemAdapter(devId)
    const helloTarget = await fs.resolve('hello.txt', { cwd: canonicalRoot })
    expect(await fs.readText(helloTarget)).toBe('line 1\nline 2\n')

    const info = await fs.stat(helloTarget)
    expect(info?.type).toBe('file')
    if (!info) throw new Error('expected stat info')

    const editOutcome = await fs.editText(
      helloTarget,
      { oldString: 'line 2', newString: 'line TWO', replaceAll: false },
      { version: info.version },
    )
    expect(editOutcome.after).toBe('line 1\nline TWO\n')
    expect(await readFile(join(workspaceRoot, 'hello.txt'), 'utf8')).toBe('line 1\nline TWO\n')

    // Stale version guard must reject with FsError(FS_STALE_VERSION)
    await expect(
      fs.editText(
        helloTarget,
        { oldString: 'line 1', newString: 'nope', replaceAll: false },
        { version: info.version },
      ),
    ).rejects.toMatchObject({ name: 'FsError', code: 'FS_STALE_VERSION' })

    // Write + readBytes + readByteRange + move + delete
    const createdTarget = await fs.resolve('new-file.txt', { cwd: canonicalRoot })
    const writeOut = await fs.writeText(createdTarget, 'abcdef', { kind: 'createIfAbsent' })
    expect(writeOut.operation).toBe('create')
    const slice = await fs.readByteRange(createdTarget, { offset: 2, length: 3 })
    expect(Buffer.from(slice).toString('utf8')).toBe('cde')

    const movedTarget = await fs.resolve('moved-file.txt', { cwd: canonicalRoot })
    const moveOut = await fs.moveFile(createdTarget, movedTarget, {
      expectedSource: { version: writeOut.version },
      expectedDestination: { kind: 'createIfAbsent' },
    })
    expect(moveOut.sourceDeleted).toBe(true)
    await fs.deleteFile(movedTarget, { version: moveOut.destination.version })
    expect(await fs.stat(movedTarget)).toBeUndefined()

    // 3. Hard root fence rejects traversal (../) and symlink escapes!
    await expect(fs.resolve(join(outsideDir, 'secret.txt'))).rejects.toMatchObject({
      name: 'DeviceError',
      code: 'DEVICE_ROOT_DENIED',
    })
    await expect(fs.resolve('escape-link.txt', { cwd: canonicalRoot })).rejects.toMatchObject({
      name: 'DeviceError',
      code: 'DEVICE_ROOT_DENIED',
    })

    // 4. Real remote Subprocess operations (bash inside authorized root + outside cwd rejection)
    const proc = hubCtx.deviceHub.createSubprocessAdapter(devId)
    const bashPath = await proc.resolveExecutable('bash')
    expect(bashPath.length).toBeGreaterThan(0)

    const run = proc.spawn({
      argv: [bashPath, '-lc', 'echo "remote-ok" && cat hello.txt'],
      cwd: canonicalRoot,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 4096 },
        stderr: { maxBytes: 4096 },
      },
      graceMs: 2000,
    })
    const outcome = await run.done
    expect(outcome).toEqual({ exitCode: 0, signal: null })
    expect(run.collected.stdout?.readFrom(0).text).toContain('remote-ok')
    expect(run.collected.stdout?.readFrom(0).text).toContain('line TWO')

    // Reject subprocess spawn outside authorized root
    const badRun = proc.spawn({
      argv: [bashPath, '-lc', 'pwd'],
      cwd: outsideDir,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
      graceMs: 2000,
    })
    await expect(badRun.done).rejects.toMatchObject({
      name: 'DeviceError',
      code: 'DEVICE_ROOT_DENIED',
    })

    // Terminate a long-running remote command via AbortSignal
    const abort = new AbortController()
    const sleeper = proc.spawn({
      argv: [bashPath, '-lc', 'sleep 30'],
      cwd: canonicalRoot,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
      graceMs: 500,
      signal: abort.signal,
    })
    setTimeout(() => {
      abort.abort()
    }, 80)
    const sleepOut = await sleeper.done
    expect(sleepOut.exitCode === null || sleepOut.exitCode !== 0).toBe(true)
  })
})
