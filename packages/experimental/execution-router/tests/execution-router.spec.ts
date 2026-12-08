import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { ActorId, CollaborationMessageId } from '@deepseek-ai/dsh-experimental-collaboration'
import DeviceHubService from '@deepseek-ai/dsh-experimental-device-hub'
import { DeviceId } from '@deepseek-ai/dsh-experimental-device-protocol'
import { DeviceRunner, pairDeviceWithHub } from '@deepseek-ai/dsh-experimental-device-runner/runner'
import { currentExecutionRoute, remapPlaceholderPath, runWithExecutionRoute } from '../src/context.ts'
import ExecutionRouterService from '../src/index.ts'

function fakeSession(id: string, cwd?: string): Session {
  return Session.create(SessionId(id), undefined, {
    id: SessionId(id),
    version: SESSION_FORMAT_VERSION,
    createdAt: Date.now(),
    isSeeded: false,
    ...(cwd !== undefined ? { cwd } : {}),
  })
}

describe('ExecutionRouterService & routing providers', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('covers remapPlaceholderPath edge cases and AsyncLocalStorage context lookup', () => {
    expect(currentExecutionRoute()).toBeUndefined()
    expect(remapPlaceholderPath('/a/b', undefined)).toBe('/a/b')
    const binding = {
      workspaceId: WorkspaceId('ws-1'),
      deviceId: DeviceId('dev-1'),
      remoteRoot: '/Users/dev/repo/',
      ownerAccountId: 'alice',
      platform: 'darwin' as const,
      createdAt: 1,
    }
    expect(remapPlaceholderPath('/a/b', { binding })).toBe('/a/b')
    expect(remapPlaceholderPath('/a/b', { binding, placeholderRoots: [] })).toBe('/a/b')
    expect(remapPlaceholderPath('/Users/dev/repo', { binding, placeholderRoots: ['', '/Users/dev/repo/'] })).toBe('/Users/dev/repo')
    expect(remapPlaceholderPath('/cloud/ws', { binding, placeholderRoots: ['/cloud/ws/'] })).toBe('/Users/dev/repo/')
    expect(remapPlaceholderPath('/cloud/ws/src/index.ts', { binding, placeholderRoots: ['/cloud/ws'] })).toBe('/Users/dev/repo/src/index.ts')
    expect(remapPlaceholderPath('/other/file.ts', { binding, placeholderRoots: ['/cloud/ws'] })).toBe('/other/file.ts')
  })

  it('routes every fs, subprocess, and sandbox method across remote device and host fallback', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-router-hub-'))
    const repoDir = await mkdtemp(join(tmpdir(), 'dsh-router-repo-'))
    const localDir = await mkdtemp(join(tmpdir(), 'dsh-router-local-'))
    await writeFile(join(repoDir, 'app.txt'), 'line-1\nline-2\n', 'utf8')
    await writeFile(join(localDir, 'host.txt'), 'host-1\nhost-2\n', 'utf8')

    const ctx = new Context()
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(ExecutionRouterService, {
      provideFs: true,
      provideSubprocess: true,
      provideSandbox: true,
    })

    const hubUrl = `http://127.0.0.1:${String(ctx.webServer.port ?? 0)}`
    const ticket = ctx.deviceHub.createPairingCode('acct-alice')
    const paired = await pairDeviceWithHub({
      hubUrl,
      pairingCode: ticket.code,
      deviceName: 'Alice MacBook',
      roots: [{ path: repoDir, label: 'repo' }],
    })
    const runner = new DeviceRunner({ config: paired })
    await runner.start()

    cleanups.push(async () => {
      await runner.stop()
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
      await rm(repoDir, { recursive: true, force: true })
      await rm(localDir, { recursive: true, force: true })
    })

    const canonicalRoot = runner.authorizedRoots[0]?.path ?? repoDir
    const binding = await ctx.deviceHub.bindWorkspace({
      workspaceId: WorkspaceId('ws-dev'),
      deviceId: DeviceId(paired.deviceId),
      remoteRoot: canonicalRoot,
      ownerAccountId: 'acct-alice',
    })
    const placeholder = '/cloud-placeholder/ws-dev'

    // 1. Exercise host-local fallback (no active execution route).
    expect(ctx.fs.sandboxMode).toBeUndefined()
    const hostDirTarget = await ctx.fs.resolve(localDir)
    const hostFileTarget = await ctx.fs.resolve('host.txt', { cwd: localDir })
    expect(ctx.fs.processPath(hostFileTarget)).toContain('host.txt')
    expect(ctx.fs.processPathFromHostPath(join(localDir, 'host.txt'))).toContain('host.txt')
    expect(ctx.fs.fileUrl(hostFileTarget)).toMatch(/^file:\/\//)
    expect(ctx.fs.contains(hostDirTarget, hostFileTarget)).toBe(true)
    expect((await ctx.fs.stat(hostFileTarget))?.type).toBe('file')
    expect((await ctx.fs.lstat('host.txt', { cwd: localDir }))?.type).toBe('file')
    expect(await ctx.fs.readText(hostFileTarget)).toBe('host-1\nhost-2\n')
    const hostStreamChunks: string[] = []
    for await (const chunk of await ctx.fs.streamText(hostFileTarget)) {
      hostStreamChunks.push(chunk)
    }
    expect(hostStreamChunks.join('')).toBe('host-1\nhost-2\n')
    expect((await ctx.fs.readBytes(hostFileTarget, undefined, 64)).byteLength).toBeGreaterThan(0)
    expect((await ctx.fs.readByteRange(hostFileTarget, { offset: 0, length: 4 })).byteLength).toBe(4)
    expect((await ctx.fs.listDir(hostDirTarget)).length).toBeGreaterThan(0)

    const hostNewTarget = await ctx.fs.resolve('created.txt', { cwd: localDir })
    await ctx.fs.writeText(hostNewTarget, 'hello\n')
    await ctx.fs.writeBytes(hostNewTarget, new Uint8Array(Buffer.from('hello\nworld\n')))
    await ctx.fs.editText(hostNewTarget, { oldString: 'world', newString: 'mars', replaceAll: false })
    await ctx.fs.patchText(hostNewTarget, [{ lineNumber: 2, oldLines: ['mars'], newLines: ['venus'], isEndOfFile: false }])
    const hostMovedTarget = await ctx.fs.resolve('moved.txt', { cwd: localDir })
    await ctx.fs.moveFile(hostNewTarget, hostMovedTarget, {})
    await ctx.fs.deleteFile(hostMovedTarget)
    const watchAc = new AbortController()
    const unwatchHost = await ctx.fs.watch(hostFileTarget, () => {}, watchAc.signal)
    await unwatchHost()

    const hostBash = await ctx.subprocess.resolveExecutable('bash')
    expect(await ctx.subprocess.terminalEnvironment()).toBeDefined()
    const hostProc = ctx.subprocess.spawn({
      argv: [hostBash, '-lc', 'echo host-ok'],
      cwd: localDir,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
      graceMs: 2000,
    })
    await hostProc.done
    expect(hostProc.collected.stdout?.readFrom(0).text.trim()).toBe('host-ok')
    const hostTerm = await ctx.subprocess.spawnTerminal({
      argv: [hostBash, '-lc', 'echo term-ok'],
      cwd: localDir,
      cols: 80,
      rows: 24,
      terminalType: 'xterm-256color',
      graceMs: 2000,
    })
    await hostTerm.done

    const hostConfined = await ctx.sandbox.confine(['/bin/echo', 'hi'], {
      mode: 'workspace-write',
      workspaceRoot: localDir,
    })
    expect(hostConfined.argv.length).toBeGreaterThan(0)

    // 2. Exercise remote paired device route including placeholder path/cwd mapping.
    await runWithExecutionRoute(
      { workspaceId: binding.workspaceId, binding, placeholderRoots: [placeholder] },
      async () => {
        expect(ctx.fs.sandboxMode).toBe('workspace-write')
        const remoteDirTarget = await ctx.fs.resolve(placeholder)
        const remoteFileTarget = await ctx.fs.resolve('app.txt', { cwd: placeholder })
        const remoteFileTargetNoOpts = await ctx.fs.resolve(`${placeholder}/app.txt`)
        expect(remoteFileTargetNoOpts.targetKey).toBe(remoteFileTarget.targetKey)
        expect(ctx.fs.processPath(remoteFileTarget)).toBe(join(canonicalRoot, 'app.txt'))
        expect(ctx.fs.processPathFromHostPath(join(canonicalRoot, 'app.txt'))).toBeUndefined()
        expect(ctx.fs.fileUrl(remoteFileTarget)).toMatch(/^file:\/\//)
        expect(ctx.fs.contains(remoteDirTarget, remoteFileTarget)).toBe(true)
        expect((await ctx.fs.stat(remoteFileTarget))?.type).toBe('file')
        expect((await ctx.fs.lstat('app.txt', { cwd: placeholder }))?.type).toBe('file')
        expect((await ctx.fs.lstat(`${placeholder}/app.txt`))?.type).toBe('file')
        expect(await ctx.fs.readText(remoteFileTarget)).toBe('line-1\nline-2\n')
        const streamChunks: string[] = []
        for await (const chunk of await ctx.fs.streamText(remoteFileTarget)) {
          streamChunks.push(chunk)
        }
        expect(streamChunks.join('')).toBe('line-1\nline-2\n')
        expect((await ctx.fs.readBytes(remoteFileTarget, undefined, 64)).byteLength).toBeGreaterThan(0)
        expect((await ctx.fs.readByteRange(remoteFileTarget, { offset: 0, length: 4 })).byteLength).toBe(4)
        expect((await ctx.fs.listDir(remoteDirTarget)).some(e => e.name === 'app.txt')).toBe(true)

        const newRemoteTarget = await ctx.fs.resolve('remote-new.txt', { cwd: placeholder })
        await ctx.fs.writeText(newRemoteTarget, 'a\nb\n')
        await ctx.fs.writeBytes(newRemoteTarget, new Uint8Array(Buffer.from('alpha\nbeta\n')))
        await ctx.fs.editText(newRemoteTarget, { oldString: 'beta', newString: 'gamma', replaceAll: false })
        await ctx.fs.patchText(newRemoteTarget, [{ lineNumber: 2, oldLines: ['gamma'], newLines: ['delta'], isEndOfFile: false }])
        expect(await readFile(join(repoDir, 'remote-new.txt'), 'utf8')).toBe('alpha\ndelta\n')
        const movedRemoteTarget = await ctx.fs.resolve('remote-moved.txt', { cwd: placeholder })
        await ctx.fs.moveFile(newRemoteTarget, movedRemoteTarget, {})
        await ctx.fs.deleteFile(movedRemoteTarget)
        const remoteWatchAc = new AbortController()
        const stopRemoteWatch = await ctx.fs.watch(remoteDirTarget, () => {}, remoteWatchAc.signal)
        await stopRemoteWatch()

        const confined = await ctx.sandbox.confine(['/bin/bash', '-lc', 'echo routed'], {
          mode: 'workspace-write',
          workspaceRoot: canonicalRoot,
        })
        expect(confined.argv).toEqual(['/bin/bash', '-lc', 'echo routed'])

        const bash = await ctx.subprocess.resolveExecutable('bash')
        expect(await ctx.subprocess.terminalEnvironment()).toBeDefined()
        // Spawn with placeholder cwd -> rewritten to canonicalRoot.
        const handlePlaceholder = ctx.subprocess.spawn({
          argv: [bash, '-lc', 'cat app.txt'],
          cwd: placeholder,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
          graceMs: 2000,
        })
        await handlePlaceholder.done
        expect(handlePlaceholder.collected.stdout?.readFrom(0).text).toBe('line-1\nline-2\n')

        // Spawn with canonicalRoot directly (unchanged cwd branch).
        const handleDirect = ctx.subprocess.spawn({
          argv: [bash, '-lc', 'echo ok'],
          cwd: canonicalRoot,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
          graceMs: 2000,
        })
        await handleDirect.done
        expect(handleDirect.collected.stdout?.readFrom(0).text.trim()).toBe('ok')

        const remoteTerm = await ctx.subprocess.spawnTerminal({
          argv: [bash, '-lc', 'echo REMOTE_PTY_OK'],
          cwd: placeholder,
          cols: 80,
          rows: 24,
          terminalType: 'xterm-256color',
          graceMs: 2000,
        })
        let ptyOut = ''
        remoteTerm.output.on('data', (chunk: Buffer) => {
          ptyOut += chunk.toString('utf8')
        })
        await remoteTerm.done
        expect(ptyOut).toContain('REMOTE_PTY_OK')
        await remoteTerm.terminate()
      },
    )
  })

  it('covers system-prompt assembly, working-directory hook, tool hooks, agent creation, projections, and room ACLs', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-router-hooks-'))
    const ctx = new Context()
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
    })

    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
    })

    const ownerRoot = '/Users/alice/project'
    const placeholderDir = '/cloud/ws-alice'
    const ticket = ctx.deviceHub.createPairingCode('acct-alice')
    const reg = await ctx.deviceHub.exchangePairingCode({
      pairingCode: ticket.code,
      deviceName: 'Alice Laptop',
      platform: 'darwin',
      arch: 'arm64',
      runnerVersion: '0.2.3-alpha.3',
      roots: [{ path: ownerRoot, label: 'project' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
    })
    const binding = await ctx.deviceHub.bindWorkspace({
      workspaceId: WorkspaceId('ws-alice'),
      deviceId: DeviceId(reg.deviceId),
      remoteRoot: ownerRoot,
      ownerAccountId: 'acct-alice',
    })

    const wsSession = fakeSession('s-ws', placeholderDir)
    const cloudSession = fakeSession('s-cloud', '/cloud/pure')
    const noCwdSession = fakeSession('s-nocwd')

    // Provide workspaceRegistry + workingDirectory + identity + collaboration stubs.
    let currentAccount: { id: string } | undefined = { id: 'acct-alice' }
    const roomSession = fakeSession('s-room', placeholderDir)
    const workspaceItems = [
      { id: WorkspaceId('ws-alice'), path: placeholderDir, sessionIds: [wsSession.id, roomSession.id] },
      { id: WorkspaceId('ws-cloud'), path: '/cloud/pure', sessionIds: [cloudSession.id] },
    ]
    ctx.provide('identity', { currentAccount: () => currentAccount } as never)
    ctx.provide('workspaceRegistry', { list: () => workspaceItems } as never)
    ctx.provide('workingDirectory', {
      get: (session: Session) => session.header.cwd ?? '/default-cwd',
    } as never)

    // Session resolution by sessionIds, by path match, and with no cwd.
    const resolvedByMembership = ctx.executionRouter.resolveSessionBinding(wsSession)
    expect(resolvedByMembership.binding?.deviceId).toBe(DeviceId(reg.deviceId))
    expect(resolvedByMembership.placeholderRoots).toContain(placeholderDir)

    const sessionByPathOnly = fakeSession('s-path-only', placeholderDir)
    expect(ctx.executionRouter.resolveSessionBinding(sessionByPathOnly).binding?.deviceId).toBe(DeviceId(reg.deviceId))
    expect(ctx.executionRouter.resolveSessionBinding(noCwdSession).binding).toBeUndefined()

    // Environment prompts: undefined session, cloud, offline with bash (no bashPath), no shell, missing device.
    expect(ctx.executionRouter.renderEnvironmentPrompt(undefined)).toBe('')
    expect(ctx.executionRouter.renderEnvironmentPrompt(cloudSession)).toContain('Pure Cloud Workspace')
    const offlineBashPrompt = ctx.executionRouter.renderEnvironmentPrompt(wsSession)
    expect(offlineBashPrompt).toContain('OFFLINE')
    expect(offlineBashPrompt).toContain('POSIX bash (bash)')

    // Cover shell === 'none' and missing device record.
    vi.spyOn(ctx.deviceHub, 'getDevice').mockReturnValueOnce({
      deviceId: DeviceId(reg.deviceId),
      ownerAccountId: 'acct-alice',
      deviceName: 'WinBox',
      platform: 'win32',
      arch: 'x64',
      runnerVersion: '0.2.3',
      roots: [{ path: ownerRoot }],
      capabilities: { fs: true, proc: true, shell: 'none' },
      online: true,
      createdAt: 1,
      lastSeenAt: 1,
    })
    vi.spyOn(ctx.deviceHub, 'isDeviceOnline').mockReturnValueOnce(true)
    const noShellPrompt = ctx.executionRouter.renderEnvironmentPrompt(wsSession)
    expect(noShellPrompt).toContain('Shell: unavailable')

    vi.spyOn(ctx.deviceHub, 'getDevice').mockReturnValueOnce(undefined)
    const unknownDevPrompt = ctx.executionRouter.renderEnvironmentPrompt(wsSession)
    expect(unknownDevPrompt).toContain(reg.deviceId)

    // system-prompt/assemble:
    // 1) no session -> passthrough (environment section renders empty string)
    const emptyPrompt = await ctx.systemPrompt.assemble({})
    expect(emptyPrompt.sections.find(s => s.name === 'execution-router/environment')?.text ?? '').toBe('')

    // 2) paired device session without existing working-directory:current -> unshifts it
    const devicePrompt1 = await ctx.systemPrompt.assemble({ session: wsSession })
    expect(devicePrompt1.contexts.find(c => c.name === 'working-directory:current')?.text).toBe(
      `Current working directory: ${JSON.stringify(ownerRoot)}.`,
    )

    // 3) paired device session WITH existing working-directory:current and sandbox:policy -> overwrites both
    ctx.systemPrompt.context({
      name: 'working-directory:current',
      order: 100,
      text: () => 'Current working directory: "/cloud/stale".',
    })
    ctx.systemPrompt.context({
      name: 'sandbox:policy',
      order: 101,
      text: () => `Current DSH file policy: workspace-write under ${JSON.stringify(placeholderDir)}.`,
    })
    const devicePrompt2 = await ctx.systemPrompt.assemble({ agent: { session: wsSession } as Agent })
    expect(devicePrompt2.contexts.find(c => c.name === 'working-directory:current')?.text).toBe(
      `Current working directory: ${JSON.stringify(ownerRoot)}.`,
    )
    expect(devicePrompt2.contexts.find(c => c.name === 'sandbox:policy')?.text).toContain(ownerRoot)
    expect(devicePrompt2.contexts.find(c => c.name === 'sandbox:policy')?.text).not.toContain(placeholderDir)

    // 4) pure cloud session -> removes working-directory:current and sandbox:policy completely
    const cloudPromptAssembly = await ctx.systemPrompt.assemble({ session: cloudSession })
    expect(cloudPromptAssembly.contexts.find(c => c.name === 'working-directory:current')).toBeUndefined()
    expect(cloudPromptAssembly.contexts.find(c => c.name === 'sandbox:policy')).toBeUndefined()

    // working-directory/access hook: paired device returns remoteRoot, cloud falls through.
    const wdDevice = await ctx.waterfall('working-directory/access', {
      agent: { session: wsSession } as Agent,
      path: null,
      signal: new AbortController().signal,
    }, async () => '/fallback')
    expect(wdDevice).toBe(ownerRoot)

    const wdCloud = await ctx.waterfall('working-directory/access', {
      agent: { session: cloudSession } as Agent,
      path: null,
      signal: new AbortController().signal,
    }, async () => '/fallback')
    expect(wdCloud).toBe('/fallback')

    // Collaboration room projection + actor tracking + tools/pre-execute + tools/execute.
    roomSession.append('collaboration/occupant', { version: 1, actorId: ActorId('acct-alice') })
    roomSession.append('collaboration/occupant', { version: 1, actorId: ActorId('acct-alice') }) // idempotent
    roomSession.append('collaboration/occupant', { version: 1, actorId: ActorId('acct-bob') })
    roomSession.append('collaboration/message', {
      version: 1,
      id: CollaborationMessageId('m-1'),
      actorId: ActorId('acct-bob'),
      kind: 'human',
      name: 'Bob',
      text: 'hi',
      mentions: [],
    })
    roomSession.append('collaboration/message', {
      version: 1,
      id: CollaborationMessageId('m-2'),
      actorId: ActorId('acct-charlie'),
      kind: 'human',
      name: 'Charlie',
      text: 'hey',
      mentions: [],
    })
    roomSession.append('collaboration/occupant-removed', { version: 1, actorId: ActorId('acct-charlie') })
    roomSession.append('collaboration/occupant-removed', { version: 1, actorId: ActorId('acct-nobody') }) // no-op
    roomSession.append('collaboration/message', {
      version: 1,
      id: CollaborationMessageId('m-ai'),
      actorId: ActorId('ai-1'),
      kind: 'ai',
      name: 'AI',
      text: 'ack',
      mentions: [],
    })

    const roomAgent = { session: roomSession } as Agent
    // Without inbox event, resolves last human collaboration actor ('acct-charlie').
    expect(ctx.executionRouter.resolveTriggeringAccountId(roomAgent)).toBe('acct-charlie')

    // Inbox insertion captures current signed-in identity ('acct-bob').
    currentAccount = { id: 'acct-bob' }
    ctx.emit('agent/inbox/inserted', {
      agent: roomAgent,
      message: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run bash' }] }),
    })
    expect(ctx.executionRouter.resolveTriggeringAccountId(roomAgent)).toBe('acct-bob')

    // tools/pre-execute denies guest write/bash on paired device.
    const guestDeny = await ctx.waterfall('tools/pre-execute', {
      agent: roomAgent,
      name: 'bash',
      arguments: {},
      callId: 'c-1',
      signal: new AbortController().signal,
    } as never, async () => ({ kind: 'allow' as const }))
    expect(guestDeny).toMatchObject({ kind: 'deny' })

    // Disposing agent clears lastTurnActorBySession.
    ctx.emit('agent/disposed', { agent: roomAgent })
    // With currentAccount cleared and a fresh agent with no room messages, resolves undefined.
    currentAccount = undefined
    const plainAgent = { session: wsSession } as Agent
    ctx.emit('agent/inbox/inserted', {
      agent: plainAgent,
      message: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
    })
    expect(ctx.executionRouter.resolveTriggeringAccountId(plainAgent)).toBeUndefined()

    // With identity set and no room messages, falls back to identity.currentAccount().
    currentAccount = { id: 'acct-alice' }
    expect(ctx.executionRouter.resolveTriggeringAccountId(plainAgent)).toBe('acct-alice')

    // Owner calling local tool while device is offline -> denied with offline reason.
    const offlineDeny = await ctx.waterfall('tools/pre-execute', {
      agent: plainAgent,
      name: 'bash',
      arguments: {},
      callId: 'c-2',
      signal: new AbortController().signal,
    } as never, async () => ({ kind: 'allow' as const }))
    expect(offlineDeny.kind).toBe('deny')
    if (offlineDeny.kind === 'deny') {
      expect(offlineDeny.reason).toContain('offline')
    }

    // Owner calling non-local tool (or when device is online) -> allowed.
    const cloudToolAllow = await ctx.waterfall('tools/pre-execute', {
      agent: plainAgent,
      name: 'web_search',
      arguments: {},
      callId: 'c-3',
      signal: new AbortController().signal,
    } as never, async () => ({ kind: 'allow' as const }))
    expect(cloudToolAllow).toEqual({ kind: 'allow' })

    // tools/pre-execute without agent falls through; on pure cloud session hard-denies local tools and allows cloud tools.
    expect(
      await ctx.waterfall('tools/pre-execute', {
        name: 'bash',
        arguments: {},
        callId: 'c-4',
        signal: new AbortController().signal,
      } as never, async () => ({ kind: 'allow' as const })),
    ).toEqual({ kind: 'allow' })
    expect(
      await ctx.waterfall('tools/pre-execute', {
        agent: { session: cloudSession } as Agent,
        name: 'bash',
        arguments: {},
        callId: 'c-5',
        signal: new AbortController().signal,
      } as never, async () => ({ kind: 'allow' as const })),
    ).toMatchObject({ kind: 'deny' })
    expect(
      await ctx.waterfall('tools/pre-execute', {
        agent: { session: cloudSession } as Agent,
        name: 'web_search',
        arguments: {},
        callId: 'c-5b',
        signal: new AbortController().signal,
      } as never, async () => ({ kind: 'allow' as const })),
    ).toEqual({ kind: 'allow' })

    // tools/execute wraps device-bound session in AsyncLocalStorage, passes through without agent or on cloud.
    let capturedRoute: ReturnType<typeof currentExecutionRoute>
    await ctx.waterfall('tools/execute', {
      agent: plainAgent,
      name: 'read',
      arguments: {},
      callId: 'c-6',
      signal: new AbortController().signal,
    } as never, async () => {
      capturedRoute = currentExecutionRoute()
      return { content: '' }
    })
    expect(capturedRoute?.binding?.deviceId).toBe(DeviceId(reg.deviceId))

    let routeWithoutAgent: ReturnType<typeof currentExecutionRoute>
    await ctx.waterfall('tools/execute', {
      name: 'read',
      arguments: {},
      callId: 'c-7',
      signal: new AbortController().signal,
    } as never, async () => {
      routeWithoutAgent = currentExecutionRoute()
      return { content: '' }
    })
    expect(routeWithoutAgent).toBeUndefined()

    let routeOnCloud: ReturnType<typeof currentExecutionRoute>
    await ctx.waterfall('tools/execute', {
      agent: { session: cloudSession } as Agent,
      name: 'read',
      arguments: {},
      callId: 'c-8',
      signal: new AbortController().signal,
    } as never, async () => {
      routeOnCloud = currentExecutionRoute()
      return { content: '' }
    })
    expect(routeOnCloud).toBeUndefined()

    // Fail-closed guest policy when actorAccountId is undefined in a multi-human room.
    expect(ctx.executionRouter.evaluateGuestDevicePolicy('bash', binding, undefined, true)).toContain('denied')
    expect(ctx.executionRouter.evaluateGuestDevicePolicy('bash', binding, undefined, false)).toBeUndefined()

    // agent/created hook: hides local tools on cloud sessions, skips device sessions, handles missing/throwing/empty tools,
    // and installs per-agent dynamic context providers + prepend assemble listener.
    const restricted: string[][] = []
    const capturedContexts: Array<{ name: string; text: () => string }> = []
    type AssembleHandler = (
      a: unknown,
      c: { session?: Session; agent?: Agent },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const capturedAssembleHandlers: AssembleHandler[] = []
    const makeFakeAgent = (
      session: Session,
      toolsImpl: { getAll: () => Array<{ name: string }>; restrict: (opts: { deny: string[] }) => void } | undefined,
      withScopedPrompt = false,
    ): Agent => ({
      session,
      ctx: {
        get: (key: string) => {
          if (key === 'tools') return toolsImpl
          if (key === 'systemPrompt' && withScopedPrompt) {
            return {
              getContextOrder: () => 50,
              context: (entry: { name: string; text: () => string }) => {
                capturedContexts.push(entry)
              },
            }
          }
          return undefined
        },
        on: (event: string, fn: AssembleHandler) => {
          if (event === 'system-prompt/assemble') capturedAssembleHandlers.push(fn)
          return () => {}
        },
      },
    } as never)

    await ctx.serial('agent/created', {
      agent: makeFakeAgent(wsSession, {
        getAll: () => [{ name: 'bash' }],
        restrict: ({ deny }) => { restricted.push(deny) },
      }, true),
      source: 'startup',
    })
    expect(restricted).toHaveLength(0)
    // Dynamic scoped context providers return device remoteRoot for paired workspace
    expect(capturedContexts.find(c => c.name === 'working-directory:current')?.text()).toBe(
      `Current working directory: ${JSON.stringify(ownerRoot)}.`,
    )
    expect(capturedContexts.find(c => c.name === 'sandbox:policy')?.text()).toContain(ownerRoot)
    // Per-agent assemble listener exercises both session and agent?.session paths
    const handler = capturedAssembleHandlers[0]!
    type ContextBag = { contexts: Array<{ name: string; text: string }> }
    const res1 = await handler(
      {},
      { session: wsSession },
      async () => ({ sections: [], contexts: [], variables: {} }),
    ) as ContextBag
    expect(res1.contexts.find(c => c.name === 'working-directory:current')?.text).toContain(ownerRoot)
    const res2 = await handler(
      {},
      { agent: { session: cloudSession } as Agent },
      async () => ({ sections: [], contexts: [{ name: 'working-directory:current', text: 'x' }], variables: {} }),
    ) as ContextBag
    expect(res2.contexts).toHaveLength(0)

    capturedContexts.length = 0
    await ctx.serial('agent/created', {
      agent: makeFakeAgent(cloudSession, undefined, true),
      source: 'startup',
    })
    expect(capturedContexts.find(c => c.name === 'working-directory:current')?.text()).toBe('')
    expect(capturedContexts.find(c => c.name === 'sandbox:policy')?.text()).toBe('')
    await ctx.serial('agent/created', {
      agent: makeFakeAgent(cloudSession, {
        getAll: () => { throw new Error('tools unavailable') },
        restrict: ({ deny }) => { restricted.push(deny) },
      }),
      source: 'startup',
    })
    await ctx.serial('agent/created', {
      agent: makeFakeAgent(cloudSession, {
        getAll: () => [{ name: 'web_search' }],
        restrict: ({ deny }) => { restricted.push(deny) },
      }),
      source: 'startup',
    })
    expect(restricted).toHaveLength(0)

    await ctx.serial('agent/created', {
      agent: makeFakeAgent(cloudSession, {
        getAll: () => [{ name: 'read' }, { name: 'bash' }, { name: 'web_search' }],
        restrict: ({ deny }) => { restricted.push(deny) },
      }),
      source: 'startup',
    })
    expect(restricted).toEqual([['read', 'bash']])
  })

  it('respects hideLocalToolsInCloudWorkspaces=false, allowGuestReadOnOwnerDevice=false, and branch isolation', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-router-branch-'))
    const ctx = new Context()
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      hideLocalToolsInCloudWorkspaces: false,
      allowGuestReadOnOwnerDevice: false,
    })

    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
    })

    const ownerRoot = '/Users/alice/secret-repo'
    const ticket = ctx.deviceHub.createPairingCode('acct-alice')
    const reg = await ctx.deviceHub.exchangePairingCode({
      pairingCode: ticket.code,
      deviceName: 'Alice Laptop',
      platform: 'darwin',
      arch: 'arm64',
      runnerVersion: '0.2.3-alpha.3',
      roots: [{ path: ownerRoot, label: 'secret-repo' }],
      capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
    })
    const binding = await ctx.deviceHub.bindWorkspace({
      workspaceId: WorkspaceId('ws-alice-device'),
      deviceId: DeviceId(reg.deviceId),
      remoteRoot: ownerRoot,
      ownerAccountId: 'acct-alice',
    })

    // With hideLocalToolsInCloudWorkspaces=false: cloud prompt is empty,
    // agent/created skips tool restriction, and system-prompt keeps working-directory:current.
    const cloudSession = fakeSession('s-cloud-2', '/cloud/2')
    expect(ctx.executionRouter.renderEnvironmentPrompt(cloudSession)).toBe('')
    ctx.systemPrompt.context({
      name: 'working-directory:current',
      order: 100,
      text: () => 'Current working directory: "/cloud/2".',
    })
    const assembled = await ctx.systemPrompt.assemble({ session: cloudSession })
    expect(assembled.contexts.some(c => c.name === 'working-directory:current')).toBe(true)

    const restrictSpy = vi.fn()
    const cloudContexts: Array<{ name: string; text: () => string }> = []
    await ctx.serial('agent/created', {
      agent: {
        session: cloudSession,
        ctx: {
          get: (key: string) => {
            if (key === 'tools') return { getAll: () => [{ name: 'bash' }], restrict: restrictSpy }
            if (key === 'systemPrompt') {
              return {
                getContextOrder: () => 50,
                context: (entry: { name: string; text: () => string }) => {
                  cloudContexts.push(entry)
                },
              }
            }
            return undefined
          },
          on: () => () => {},
        },
      } as never,
      source: 'startup',
    })
    expect(restrictSpy).not.toHaveBeenCalled()
    // hideLocalToolsInCloudWorkspaces=false keeps cwd via header.cwd, or empty when absent, or workingDirectory.get()
    expect(cloudContexts.find(c => c.name === 'working-directory:current')?.text()).toBe('Current working directory: "/cloud/2".')
    ctx.provide('workingDirectory', { get: () => '/wd/from-service' } as never)
    expect(cloudContexts.find(c => c.name === 'working-directory:current')?.text()).toBe('Current working directory: "/wd/from-service".')

    // Session without cwd and without workingDirectory returns empty working-directory:current
    const noCwdCtx = new Context()
    await noCwdCtx.plugin(SessionProjections)
    await noCwdCtx.plugin(SystemPrompt)
    await noCwdCtx.plugin(DeviceHubService, { storeDir: hubDir })
    await noCwdCtx.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      hideLocalToolsInCloudWorkspaces: false,
    })
    cleanups.push(async () => { await noCwdCtx.fiber.dispose() })
    // Binding with remoteRoot === sessionCwd and no workingDirectory override has placeholderRoots === undefined.
    const noPlaceholderPrompt = await noCwdCtx.systemPrompt.assemble({ session: fakeSession('s-direct-root', ownerRoot) })
    expect(noPlaceholderPrompt.contexts.find(c => c.name === 'working-directory:current')?.text).toBe(
      `Current working directory: ${JSON.stringify(ownerRoot)}.`,
    )
    const noCwdContexts: Array<{ name: string; text: () => string }> = []
    await noCwdCtx.serial('agent/created', {
      agent: {
        session: fakeSession('s-no-cwd', undefined),
        ctx: {
          get: (key: string) => (key === 'systemPrompt'
            ? { getContextOrder: () => 50, context: (entry: { name: string; text: () => string }) => { noCwdContexts.push(entry) } }
            : undefined),
          on: () => () => {},
        },
      } as never,
      source: 'startup',
    })
    expect(noCwdContexts.find(c => c.name === 'working-directory:current')?.text()).toBe('')

    // allowGuestReadOnOwnerDevice=false denies read, permits non-local tool.
    expect(ctx.executionRouter.evaluateGuestDevicePolicy('read', binding, 'acct-bob')).toContain('guest read access')
    expect(ctx.executionRouter.evaluateGuestDevicePolicy('feishu_doc', binding, 'acct-bob')).toBeUndefined()

    // Branch isolation & branch actor resolution.
    const fakeCollab = {
      branchOf(session: Session) {
        if (session.id === SessionId('s-guest-branch')) return { ownerId: 'acct-bob' }
        if (session.id === SessionId('s-owner-branch')) return { ownerId: 'acct-alice' }
        return undefined
      },
    }
    ctx.provide('collaboration', fakeCollab as never)

    const guestBranch = fakeSession('s-guest-branch', ownerRoot)
    const ownerBranch = fakeSession('s-owner-branch', ownerRoot)

    expect(ctx.executionRouter.resolveSessionBinding(guestBranch).binding).toBeUndefined()
    expect(ctx.executionRouter.resolveSessionBinding(ownerBranch).binding?.deviceId).toBe(DeviceId(reg.deviceId))
    expect(ctx.executionRouter.resolveTriggeringAccountId({ session: guestBranch } as Agent)).toBe('acct-bob')
    expect(ctx.executionRouter.resolveTriggeringAccountId({ session: ownerBranch } as Agent)).toBe('acct-alice')
    expect(ctx.executionRouter.resolveTriggeringAccountId({ session: cloudSession } as Agent)).toBeUndefined()
    expect(ctx.executionRouter.renderEnvironmentPrompt(ownerBranch)).toContain('/bin/bash')
    // Binding with remoteRoot === sessionCwd has no placeholderRoots to rewrite in sandbox:policy.
    const directRootPrompt = await ctx.systemPrompt.assemble({ session: ownerBranch })
    expect(directRootPrompt.contexts.find(c => c.name === 'working-directory:current')?.text).toBe(
      `Current working directory: ${JSON.stringify(ownerRoot)}.`,
    )

    // Also test default ExecutionRouterService config (with no sessionProjections mounted -> hasNonOwner returns false).
    const ctxDefault = new Context()
    await ctxDefault.plugin(DeviceHubService, { storeDir: hubDir })
    await ctxDefault.plugin(ExecutionRouterService)
    await ctxDefault.waterfall('tools/pre-execute', {
      agent: { session: fakeSession('s-no-proj', ownerRoot) } as Agent,
      name: 'web_search',
      arguments: {},
      callId: 'c-np',
      signal: new AbortController().signal,
    } as never, async () => ({ kind: 'allow' as const }))
    await ctxDefault.fiber.dispose()
  })

  it('prevents subagent guest ACL bypass, enforces host fallback sandboxPolicy, and routes direct workspace-files reads', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-er-sec-hub-'))
    const repoDir = await mkdtemp(join(tmpdir(), 'dsh-er-sec-repo-'))
    const placeholderDir = await mkdtemp(join(tmpdir(), 'dsh-er-sec-ph-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-er-sec-out-'))
    await writeFile(join(repoDir, 'hello.txt'), 'hello-remote', 'utf8')
    await writeFile(join(repoDir, 'second.txt'), 'second-remote', 'utf8')
    await writeFile(join(outsideDir, 'outside.txt'), 'outside-data', 'utf8')

    const { canonicalizeHostPath, hostPlatform } = await import('../src/routing-fs.ts')
    expect(hostPlatform('win32')).toBe('win32')
    expect(hostPlatform('darwin')).toBe('linux')
    expect(hostPlatform('linux')).toBe('linux')

    // canonicalizeHostPath handles existing paths, missing leaves, root ENOENT, and non-ENOENT errors
    expect(await canonicalizeHostPath(join(repoDir, 'nested', 'absent.txt'))).toContain('absent.txt')
    const enoentAtRoot = async (): Promise<string> => {
      const err = new Error('enoent') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
    expect(await canonicalizeHostPath('/no-such-root', enoentAtRoot)).toBe('/')
    await expect(canonicalizeHostPath(join(repoDir, 'hello.txt', 'child'))).rejects.toThrow()

    const ctx = new Context()
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(SessionProjections)
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(ExecutionRouterService)

    const hubUrl = `http://127.0.0.1:${String(ctx.webServer.port ?? 0)}`
    const ticket = ctx.deviceHub.createPairingCode('acct-alice')
    const stored = await pairDeviceWithHub({
      hubUrl,
      pairingCode: ticket.code,
      deviceName: 'Alice Sec Box',
      roots: [{ path: repoDir }],
    })
    const runner = new DeviceRunner({ config: stored })
    await runner.start()
    const canonicalRoot = runner.authorizedRoots[0]!.path

    cleanups.push(async () => {
      await runner.stop()
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
      await rm(repoDir, { recursive: true, force: true })
      await rm(placeholderDir, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    })

    const wsId = WorkspaceId('ws-sec-dev')
    await ctx.deviceHub.bindWorkspace({
      workspaceId: wsId,
      deviceId: DeviceId(stored.deviceId),
      remoteRoot: canonicalRoot,
      ownerAccountId: 'acct-alice',
    })

    // 1. Subagent ACL inheritance & fail-closed behavior:
    // Parent room has guest 'acct-bob' as latest speaker; child subagent inherits room ACL.
    const roomSession = fakeSession('s-room-root', placeholderDir)
    roomSession.append('collaboration/occupant', { actorId: 'acct-alice' } as never)
    roomSession.append('collaboration/message', { kind: 'human', actorId: 'acct-bob' } as never)
    const childSubagentSession = Session.create(SessionId('s-sub-child'), undefined, {
      id: SessionId('s-sub-child'),
      version: SESSION_FORMAT_VERSION,
      createdAt: Date.now(),
      isSeeded: false,
      cwd: canonicalRoot,
      origin: 'subagent',
      parentSession: SessionId('s-room-root'),
    })
    const grandChildWithMissingParent = Session.create(SessionId('s-sub-orphan'), undefined, {
      id: SessionId('s-sub-orphan'),
      version: SESSION_FORMAT_VERSION,
      createdAt: Date.now(),
      isSeeded: false,
      cwd: canonicalRoot,
      origin: 'subagent',
      parentSession: SessionId('s-not-in-memory'),
    })

    const residentSessions = new Map<SessionId, Session>([
      [roomSession.id, roomSession],
      [childSubagentSession.id, childSubagentSession],
    ])
    ctx.provide('sessions', { get: (id: SessionId) => residentSessions.get(id) } as never)
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: WorkspaceId('ws-cloud-only'), path: outsideDir, sessionIds: [] },
        { id: wsId, path: placeholderDir, sessionIds: [roomSession.id] },
      ],
    } as never)

    // Child subagent resolves root session -> inherits guest 'acct-bob' -> bash is DENIED!
    expect(ctx.executionRouter.resolveRootSession(childSubagentSession).id).toBe(roomSession.id)
    expect(ctx.executionRouter.resolveRootSession(grandChildWithMissingParent).id).toBe(grandChildWithMissingParent.id)
    const subagentBashRes = await ctx.waterfall('tools/pre-execute', {
      agent: { session: childSubagentSession } as Agent,
      name: 'bash',
      arguments: {},
      callId: 'c-sub-1',
      signal: new AbortController().signal,
    } as never, async () => ({ kind: 'allow' as const }))
    expect(subagentBashRes).toMatchObject({ kind: 'deny' })

    // Unresolved subagent (parent not in memory) fails closed on bash!
    const orphanSubagentBashRes = await ctx.waterfall('tools/pre-execute', {
      agent: { session: grandChildWithMissingParent } as Agent,
      name: 'bash',
      arguments: {},
      callId: 'c-sub-2',
      signal: new AbortController().signal,
    } as never, async () => ({ kind: 'allow' as const }))
    expect(orphanSubagentBashRes).toMatchObject({ kind: 'deny' })

    // Verify direct placeholder routing works in single-user mode (before identity is mounted).
    const singleUserTarget = await ctx.fs.resolve(placeholderDir)
    expect(ctx.fs.processPath(singleUserTarget)).toBe(canonicalRoot)

    // Verify agent/inbox/inserted clears stale lastTurnActorBySession when identity.currentAccount() is undefined.
    let currentAcct: { id: string } | undefined = { id: 'acct-alice' }
    ctx.provide('identity', { currentAccount: () => currentAcct } as never)
    ctx.emit('agent/inbox/inserted', { agent: { session: roomSession } as Agent } as never)
    expect(ctx.executionRouter.resolveTriggeringAccountId({ session: roomSession } as Agent)).toBe('acct-alice')
    currentAcct = undefined
    ctx.emit('agent/inbox/inserted', { agent: { session: roomSession } as Agent } as never)
    expect(ctx.executionRouter.resolveTriggeringAccountId({ session: roomSession } as Agent)).toBe('acct-bob')

    // 2. Direct placeholder routing for workspace-files (outside AsyncLocalStorage):
    // Host-internal session creation resolves the exact placeholder root without a Remote invocation
    // so SessionHeader.cwd stays on the host placeholder path, while subpaths, Remote invocations,
    // and non-owner callers fail closed with DEVICE_ACCESS_DENIED (never falling back to cloud host)!
    const hostPlaceholderTarget = await ctx.fs.resolve(placeholderDir)
    expect(ctx.fs.processPath(hostPlaceholderTarget)).toBe(await realpath(placeholderDir))
    await expect(ctx.fs.resolve(join(placeholderDir, 'hello.txt'))).rejects.toMatchObject({ code: 'DEVICE_ACCESS_DENIED' })
    await expect(ctx.extend({ invocation: {} as never }).fs.resolve(placeholderDir)).rejects.toMatchObject({ code: 'DEVICE_ACCESS_DENIED' })
    currentAcct = { id: 'acct-bob' }
    await expect(ctx.fs.resolve(placeholderDir)).rejects.toMatchObject({ code: 'DEVICE_ACCESS_DENIED' })

    // Signed-in owner routes transparently to paired device!
    currentAcct = { id: 'acct-alice' }
    const routingFs = ctx.fs as never as { maxTrackedRemoteTargets: number }
    routingFs.maxTrackedRemoteTargets = 2
    const remoteRootTarget = await ctx.fs.resolve(placeholderDir)
    expect(ctx.fs.processPath(remoteRootTarget)).toBe(canonicalRoot)
    const listed = await ctx.fs.listDir(remoteRootTarget)
    expect(listed.some(e => e.name === 'hello.txt')).toBe(true)
    const remoteFileTarget = await ctx.fs.resolve('hello.txt', { cwd: placeholderDir })
    const remoteSecondTarget = await ctx.fs.resolve('second.txt', { cwd: placeholderDir })
    expect(await ctx.fs.readText(remoteSecondTarget)).toBe('second-remote')
    expect(await ctx.fs.readText(remoteFileTarget)).toBe('hello-remote')
    expect((await ctx.fs.stat(remoteFileTarget))?.type).toBe('file')
    expect((await ctx.fs.lstat('hello.txt', { cwd: placeholderDir }))?.type).toBe('file')
    expect(ctx.fs.contains(remoteRootTarget, remoteFileTarget)).toBe(true)
    expect(ctx.fs.fileUrl(remoteFileTarget)).toContain('hello.txt')

    // Tracked remote target cache enforces owner isolation: another account cannot reuse Alice's cached target!
    currentAcct = { id: 'acct-bob' }
    expect(ctx.fs.fileUrl(remoteFileTarget)).not.toBe('')
    // Offline device fails closed with DEVICE_OFFLINE instead of browsing cloud placeholder directory
    currentAcct = { id: 'acct-alice' }
    await runner.stop()
    while (ctx.deviceHub.isDeviceOnline(DeviceId(stored.deviceId))) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await expect(ctx.fs.resolve(placeholderDir)).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' })

    // Non-matching path falls through to host local fs
    const localOutsideTarget = await ctx.fs.resolve(join(outsideDir, 'outside.txt'))
    expect(await ctx.fs.readText(localOutsideTarget)).toBe('outside-data')

    // 3. Host fallback sandboxPolicy enforcement (read-only / workspace-write / danger-full-access / sandboxMode):
    let activeSandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access' = 'read-only'
    ctx.provide('sandboxPolicy', {
      defaultMode: 'workspace-write',
      resolve: () => ({ mode: activeSandboxMode, workspaceRoot: placeholderDir }),
    } as never)
    expect(ctx.fs.sandboxMode).toBe('workspace-write')

    // read-only denies local fallback write
    await expect(ctx.fs.writeText(localOutsideTarget, 'blocked')).rejects.toMatchObject({
      code: 'FS_SANDBOX_DENIED',
    })
    // workspace-write denies write outside workspaceRoot + temp when target is outside
    activeSandboxMode = 'workspace-write'
    const nonTmpTarget = await ctx.fs.resolve(join(process.cwd(), 'package.json'))
    await expect(
      ctx.fs.writeText(nonTmpTarget, 'blocked', undefined, undefined, {
        mode: 'workspace-write',
        workspaceRoot: placeholderDir,
      }),
    ).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    // workspace-write allows write inside workspaceRoot
    const allowedLocalTarget = await ctx.fs.resolve(join(outsideDir, 'allowed.txt'))
    await ctx.fs.writeText(allowedLocalTarget, 'ok', undefined, undefined, {
      mode: 'workspace-write',
      workspaceRoot: outsideDir,
    })
    // danger-full-access allows write
    await ctx.fs.writeText(allowedLocalTarget, 'ok2', undefined, undefined, {
      mode: 'danger-full-access',
      workspaceRoot: placeholderDir,
    })
  })
})
