import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import ToolService from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DeviceHubService from '@deepseek-ai/dsh-experimental-device-hub'
import type { DeviceView } from '@deepseek-ai/dsh-experimental-device-hub'
import { DeviceId } from '@deepseek-ai/dsh-experimental-device-protocol'
import ExecutionRouterService from '@deepseek-ai/dsh-experimental-execution-router'

describe('Phase 2 execution-router (direct PTY/rg routing, @ file refs, pwsh switching, device MCP tools)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('routes direct non-ALS subprocess spawn and spawnTerminal with ownership fence and cross-OS shell adaptation', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-p2-subproc-'))
    const placeholder = await mkdtemp(join(tmpdir(), 'dsh-p2-placeholder-'))
    const ctx = new Context()
    await ctx.plugin(DeviceHubService, { storeDir })
    await ctx.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSandbox: false,
      provideFileReferences: false,
    })
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(storeDir, { recursive: true, force: true })
      await rm(placeholder, { recursive: true, force: true })
    })

    const wsId = WorkspaceId('ws-win')
    const devId = DeviceId('dev-win')
    const binding = {
      workspaceId: wsId,
      deviceId: devId,
      remoteRoot: 'C:\\repo',
      ownerAccountId: 'acct-owner',
      platform: 'win32' as const,
      createdAt: Date.now(),
    }

    let currentAccount: { id: string } | undefined = { id: 'acct-owner' }
    let hasIdentity = true
    let online = true
    const cloudDir = await mkdtemp(join(tmpdir(), 'dsh-p2-cloud-ws-'))
    cleanups.push(() => rm(cloudDir, { recursive: true, force: true }))
    const origGet = ctx.get.bind(ctx) as (name: string) => unknown
    vi.spyOn(ctx, 'get').mockImplementation(((key: string) => {
      if (key === 'identity') return hasIdentity ? { currentAccount: () => currentAccount } : undefined
      if (key === 'workspaceRegistry') {
        return {
          list: () => [
            { id: WorkspaceId('ws-cloud'), path: cloudDir, sessionIds: [] },
            { id: wsId, path: placeholder, sessionIds: [] },
          ],
        }
      }
      return origGet(key)
    }) as never)
    vi.spyOn(ctx.deviceHub, 'getWorkspaceBinding').mockImplementation(id => (id === wsId ? binding : undefined))
    vi.spyOn(ctx.deviceHub, 'isDeviceOnline').mockImplementation(() => online)

    const fakeSpawn = vi.fn().mockReturnValue({ done: Promise.resolve({ exitCode: 0, signal: null }) })
    const fakeSpawnTerminal = vi.fn().mockResolvedValue({ pid: 999 })
    const fakeTermEnv = vi.fn().mockResolvedValue({ platform: 'windows', defaultShell: 'C:\\pwsh.exe' })
    vi.spyOn(ctx.deviceHub, 'createSubprocessAdapter').mockReturnValue({
      spawn: fakeSpawn,
      spawnTerminal: fakeSpawnTerminal,
      terminalEnvironment: fakeTermEnv,
    } as never)

    // Direct spawn matching placeholder & matching remoteRoot
    ctx.subprocess.spawn({
      argv: ['rg', 'hello'],
      cwd: placeholder,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1000,
    })
    expect(fakeSpawn).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: 'C:\\repo' }))

    ctx.subprocess.spawn({
      argv: ['rg', 'hello'],
      cwd: 'C:\\repo\\sub',
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1000,
    })
    expect(fakeSpawn).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: 'C:\\repo\\sub' }))

    // Cross-OS spawnTerminal adapts single-element default shell argv using remote terminalEnvironment
    await ctx.subprocess.spawnTerminal({
      argv: ['/bin/zsh'],
      cwd: placeholder,
      cols: 80,
      rows: 24,
      terminalType: 'xterm-256color',
      graceMs: 1000,
    })
    expect(fakeSpawnTerminal).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: 'C:\\repo', argv: ['C:\\pwsh.exe'] }),
    )

    // When remote defaultShell is undefined or argv has extra args, preserve argv
    fakeTermEnv.mockResolvedValueOnce({ platform: 'windows' })
    await ctx.subprocess.spawnTerminal({
      argv: ['/bin/zsh'],
      cwd: placeholder,
      cols: 80,
      rows: 24,
      terminalType: 'xterm-256color',
      graceMs: 1000,
    })
    expect(fakeSpawnTerminal).toHaveBeenLastCalledWith(
      expect.objectContaining({ argv: ['/bin/zsh'] }),
    )

    // Unrelated cwd falls back cleanly (no match) for spawn, while Pure Cloud Workspace blocks interactive PTY terminal!
    const foreignDir = await mkdtemp(join(tmpdir(), 'dsh-p2-foreign-'))
    cleanups.push(() => rm(foreignDir, { recursive: true, force: true }))
    const localHandle = ctx.subprocess.spawn({
      argv: ['/bin/sh', '-c', 'true'],
      cwd: foreignDir,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1000,
    })
    await localHandle.done
    await expect(
      ctx.subprocess.spawnTerminal({
        argv: ['/bin/sh'],
        cwd: foreignDir,
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 1000,
      }),
    ).rejects.toMatchObject({ code: 'SUBPROCESS_PTY_UNAVAILABLE' })

    // P0 fence: other account or unauthenticated caller fails closed with DEVICE_ACCESS_DENIED (never falling back to cloud host!)
    fakeSpawn.mockClear()
    currentAccount = { id: 'acct-guest' }
    expect(() =>
      ctx.subprocess.spawn({
        argv: ['/bin/sh', '-c', 'true'],
        cwd: placeholder,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 1000,
      }),
    ).toThrow(/Access denied/)
    expect(fakeSpawn).not.toHaveBeenCalled()

    currentAccount = undefined
    expect(() =>
      ctx.subprocess.spawn({
        argv: ['/bin/sh', '-c', 'true'],
        cwd: placeholder,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 1000,
      }),
    ).toThrow(/Access denied/)
    expect(fakeSpawn).not.toHaveBeenCalled()

    // Offline device fails closed with DEVICE_OFFLINE (never falling back to cloud host!)
    currentAccount = { id: 'acct-owner' }
    online = false
    expect(() =>
      ctx.subprocess.spawn({
        argv: ['/bin/sh', '-c', 'true'],
        cwd: placeholder,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 1000,
      }),
    ).toThrow(/offline/)
    expect(fakeSpawn).not.toHaveBeenCalled()

    // Also test direct route when identity service is absent
    online = true
    hasIdentity = false
    ctx.subprocess.spawn({
      argv: ['rg', 'ok'],
      cwd: placeholder,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1000,
    })
    expect(fakeSpawn).toHaveBeenCalledTimes(1)
  })

  it('exercises RoutingFileReferenceService over tunnel, cloud hide, local fallback, and identity rules', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-p2-refs-'))
    const localDir = await mkdtemp(join(tmpdir(), 'dsh-p2-localrefs-'))
    await mkdir(join(localDir, 'src'))
    await mkdir(join(localDir, 'node_modules'))
    await mkdir(join(localDir, 'unreadable'))
    await writeFile(join(localDir, 'src', 'app.ts'), 'export {}\n', 'utf8')
    await writeFile(join(localDir, 'node_modules', 'skip.js'), '', 'utf8')
    await symlink(join(localDir, 'src', 'app.ts'), join(localDir, 'src', 'link.ts'))
    await chmod(join(localDir, 'unreadable'), 0o000)
    cleanups.push(() => chmod(join(localDir, 'unreadable'), 0o755).catch(() => undefined))

    const ctx = new Context()
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(DeviceHubService, { storeDir })
    await ctx.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      hideLocalToolsInCloudWorkspaces: true,
      allowGuestReadOnOwnerDevice: false,
    })
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(storeDir, { recursive: true, force: true })
      await rm(localDir, { recursive: true, force: true })
    })

    const wsId = WorkspaceId('ws-refs')
    const devId = DeviceId('dev-refs')
    const binding = {
      workspaceId: wsId,
      deviceId: devId,
      remoteRoot: '/laptop/repo',
      ownerAccountId: 'acct-owner',
      platform: 'darwin' as const,
      createdAt: Date.now(),
    }

    let bound = false
    let online = true
    let hasIdentity = true
    let currentAccount: { id: string } | undefined = { id: 'acct-owner' }
    const origRefsGet = ctx.get.bind(ctx) as (name: string) => unknown
    vi.spyOn(ctx, 'get').mockImplementation(((key: string) => {
      if (key === 'identity') return hasIdentity ? { currentAccount: () => currentAccount } : undefined
      return origRefsGet(key)
    }) as never)
    vi.spyOn(ctx.executionRouter, 'resolveSessionBinding').mockImplementation(() =>
      bound ? { workspaceId: wsId, binding } : {},
    )
    vi.spyOn(ctx.deviceHub, 'isDeviceOnline').mockImplementation(() => online)
    const searchSpy = vi
      .spyOn(ctx.deviceHub, 'searchDeviceFiles')
      .mockResolvedValue([{ path: 'src/remote.ts', kind: 'file' }])

    const promptSections: Array<{ name: string; order: number; text: string }> = []
    const makeAgent = (cwd?: string): Agent =>
      ({
        session: { id: SessionId('s-1'), header: { cwd } },
        ctx: {
          get: (name: string) =>
            name === 'systemPrompt'
              ? {
                context: vi.fn(),
                section: (s: { name: string; order: number; text: string }) => promptSections.push(s),
                getContextOrder: () => 10,
                getSectionOrder: () => 20,
              }
              : undefined,
          on: vi.fn(),
        },
      }) as never as Agent

    const ac = new AbortController()
    // Pure cloud workspace returns []
    expect(await ctx.fileReferences.list(makeAgent(localDir), 'app', ac.signal)).toEqual([])
    await ctx.serial('agent/created', { agent: makeAgent(localDir), source: 'startup' })

    // Bound online device returns tunnel candidates
    bound = true
    await ctx.serial('agent/created', { agent: makeAgent(localDir), source: 'startup' })
    expect(await ctx.fileReferences.list(makeAgent(localDir), 'remote', ac.signal)).toEqual([
      { path: 'src/remote.ts', kind: 'file' },
    ])
    expect(searchSpy).toHaveBeenCalledTimes(1)

    // Guest denied when allowGuestReadOnOwnerDevice=false
    currentAccount = { id: 'acct-guest' }
    expect(await ctx.fileReferences.list(makeAgent(localDir), 'remote', ac.signal)).toEqual([])

    // Unauthenticated returns []
    currentAccount = undefined
    expect(await ctx.fileReferences.list(makeAgent(localDir), 'remote', ac.signal)).toEqual([])

    // Offline device returns []
    currentAccount = { id: 'acct-owner' }
    online = false
    expect(await ctx.fileReferences.list(makeAgent(localDir), 'remote', ac.signal)).toEqual([])

    // Without identity service mounted, online device works
    online = true
    hasIdentity = false
    expect(await ctx.fileReferences.list(makeAgent(localDir), 'remote', ac.signal)).toHaveLength(1)

    // Local fallback when hideLocalToolsInCloudWorkspaces=false
    const ctxLocal = new Context()
    await ctxLocal.plugin(DeviceHubService, { storeDir })
    await ctxLocal.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      hideLocalToolsInCloudWorkspaces: false,
    })
    cleanups.push(() => ctxLocal.fiber.dispose())

    // Missing cwd -> []
    expect(await ctxLocal.fileReferences.list(makeAgent(undefined), '', ac.signal)).toEqual([])
    // With workingDirectory service & with header.cwd
    const localList = await ctxLocal.fileReferences.list(makeAgent(localDir), 'app', ac.signal)
    expect(localList).toEqual([{ path: 'src/app.ts', kind: 'file' }])
    expect(await ctxLocal.fileReferences.list(makeAgent(localDir), 'nomatch-xyz', ac.signal)).toEqual([])
    const localAll = await ctxLocal.fileReferences.list(makeAgent(localDir), '', ac.signal)
    expect(localAll.some(c => c.kind === 'directory' && c.path === 'src')).toBe(true)

    const origLocalGet = ctxLocal.get.bind(ctxLocal) as (name: string) => unknown
    vi.spyOn(ctxLocal, 'get').mockImplementation(((key: string) => {
      if (key === 'workingDirectory') return { get: () => localDir }
      return origLocalGet(key)
    }) as never)
    expect(await ctxLocal.fileReferences.list(makeAgent(undefined), 'app', ac.signal)).toEqual([
      { path: 'src/app.ts', kind: 'file' },
    ])

    // Direct RoutingFileReferenceService with default config and bounded maxEntries=1
    const { RoutingFileReferenceService } = await import('@deepseek-ai/dsh-experimental-execution-router/src/routing-file-references.ts')
    const ctxDef = new Context()
    await ctxDef.plugin(DeviceHubService, { storeDir })
    await ctxDef.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      provideFileReferences: false,
    })
    await ctxDef.plugin(RoutingFileReferenceService)
    cleanups.push(() => ctxDef.fiber.dispose())
    expect(await ctxDef.fileReferences.list(makeAgent(localDir), 'app', ac.signal)).toEqual([])

    const ctxBounded = new Context()
    await ctxBounded.plugin(DeviceHubService, { storeDir })
    await ctxBounded.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      provideFileReferences: false,
    })
    await ctxBounded.plugin(RoutingFileReferenceService, {
      hideLocalToolsInCloudWorkspaces: false,
      maxEntries: 1,
    })
    cleanups.push(() => ctxBounded.fiber.dispose())
    expect((await ctxBounded.fileReferences.list(makeAgent(localDir), '', ac.signal)).length).toBeLessThanOrEqual(1)
  })

  it('handles dynamic pwsh/bash/none shell pruning, prompt rendering, and device MCP proxy tools', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-p2-mcp-tools-'))
    const ctx = new Context()
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolService)
    ctx.tools.setRoot(new NativeToolRegistry())
    await ctx.plugin(DeviceHubService, { storeDir })
    await ctx.plugin(ExecutionRouterService, {
      provideFs: false,
      provideSubprocess: false,
      provideSandbox: false,
      provideFileReferences: false,
    })
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(storeDir, { recursive: true, force: true })
    })

    // Register dummy bash & pwsh tools to verify dynamic shell pruning
    const makeStubTool = (name: string) => ({
      name,
      description: name,
      parameters: { type: 'object' as const, properties: {} },
      output: {
        schema: { type: 'object' as const, additionalProperties: false, properties: {} },
        render: () => [{ type: 'text' as const, text: '{}' }],
      },
      execute: async () => ({}),
    })
    ctx.tools.register(makeStubTool('bash'))
    ctx.tools.register(makeStubTool('pwsh'))

    const devId = DeviceId('dev-shell')
    const wsId = WorkspaceId('ws-shell')
    const binding = {
      workspaceId: wsId,
      deviceId: devId,
      remoteRoot: 'C:\\work',
      ownerAccountId: 'acct-owner',
      platform: 'win32' as const,
      createdAt: Date.now(),
    }

    let activeBinding: typeof binding | undefined = binding
    let deviceView: DeviceView | undefined = {
      deviceId: devId,
      ownerAccountId: 'acct-owner',
      deviceName: 'WinBox',
      platform: 'win32',
      arch: 'x64',
      runnerVersion: '0.2.3',
      roots: [{ path: 'C:\\work' }],
      capabilities: { fs: true, proc: true, shell: 'pwsh', pwshPath: 'C:\\pwsh.exe', mcpServers: ['local-db'] },
      online: true,
      createdAt: 1,
      lastSeenAt: 1,
    }

    vi.spyOn(ctx.executionRouter, 'resolveSessionBinding').mockImplementation(() =>
      activeBinding ? { workspaceId: wsId, binding: activeBinding } : {},
    )
    vi.spyOn(ctx.deviceHub, 'getDevice').mockImplementation(() => deviceView)
    vi.spyOn(ctx.deviceHub, 'isDeviceOnline').mockReturnValue(true)
    vi.spyOn(ctx.deviceHub, 'listDeviceMcpTools').mockResolvedValue([
      { server: 'local-db', name: 'query', description: 'Run SQL', inputSchema: { type: 'object' } },
      { server: 'local-db', name: 'ping', inputSchema: { type: 'object' } },
    ])
    vi.spyOn(ctx.deviceHub, 'callDeviceMcpTool').mockResolvedValue({
      isError: false,
      content: [{ type: 'text', text: 'rows: 3' }],
    })

    const fakeSession = { id: SessionId('s-mcp'), header: {} } as never

    // 1) pwsh + mcpServers -> prompt mentions PowerShell & local-db; bash is pruned, pwsh & device_mcp_* remain
    const pwshPrompt = ctx.executionRouter.renderEnvironmentPrompt(fakeSession)
    expect(pwshPrompt).toContain('PowerShell (C:\\pwsh.exe)')
    expect(pwshPrompt).toContain('local-db')

    const makeScopedAgent = () => {
      const restricted: Array<{ deny?: readonly string[] }> = []
      const fakeTools = {
        getAll: () => ctx.tools.getAll(),
        restrict: (r: { deny?: readonly string[] }) => restricted.push(r),
      }
      const agent = {
        session: fakeSession,
        ctx: {
          get: (name: string) => (name === 'tools' ? fakeTools : undefined),
          on: vi.fn(),
        },
      } as never as Agent
      return { agent, restricted }
    }

    const pwshCase = makeScopedAgent()
    await ctx.serial('agent/created', { agent: pwshCase.agent, source: 'startup' })
    expect(pwshCase.restricted).toEqual([{ deny: ['bash'] }])

    // 2) pwsh without pwshPath falls back to 'pwsh'
    deviceView = {
      ...deviceView,
      capabilities: { fs: true, proc: true, shell: 'pwsh' },
    }
    expect(ctx.executionRouter.renderEnvironmentPrompt(fakeSession)).toContain('PowerShell (pwsh)')

    // 3) bash without mcpServers -> pwsh & device_mcp_* are pruned
    deviceView = {
      ...deviceView,
      capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
    }
    const bashCase = makeScopedAgent()
    await ctx.serial('agent/created', { agent: bashCase.agent, source: 'startup' })
    expect(bashCase.restricted).toEqual([{ deny: ['pwsh', 'device_mcp_list', 'device_mcp_call'] }])

    // 4) shell=none without mcpServers -> bash, pwsh, and device_mcp_* are pruned
    deviceView = {
      ...deviceView,
      capabilities: { fs: true, proc: true, shell: 'none' },
    }
    const noneCase = makeScopedAgent()
    await ctx.serial('agent/created', { agent: noneCase.agent, source: 'startup' })
    expect(noneCase.restricted).toEqual([{ deny: ['bash', 'pwsh', 'device_mcp_list', 'device_mcp_call'] }])

    // 5) Missing device view -> no device-specific pruning
    deviceView = undefined
    const unknownDevCase = makeScopedAgent()
    await ctx.serial('agent/created', { agent: unknownDevCase.agent, source: 'startup' })
    expect(unknownDevCase.restricted).toEqual([])

    // 6) Invoke device_mcp_list and device_mcp_call directly through ToolService
    const allTools = ctx.tools.getAll()
    const listTool = allTools.find(t => t.name === 'device_mcp_list')!
    const callTool = allTools.find(t => t.name === 'device_mcp_call')!
    expect(listTool.isConcurrencySafe?.({})).toBe(true)

    const fakeExec = { agent: pwshCase.agent, signal: new AbortController().signal, callId: 'c-1' } as never
    const listResult = await listTool.execute({ server: 'local-db' }, fakeExec)
    expect(listResult).toEqual({
      tools: [
        { server: 'local-db', name: 'query', description: 'Run SQL', inputSchema: { type: 'object' } },
        { server: 'local-db', name: 'ping', inputSchema: { type: 'object' } },
      ],
    })
    expect(listTool.output.render({}, listResult as never)).toHaveLength(1)

    const callResult = await callTool.execute({ server: 'local-db', tool: 'query', arguments: { sql: 'SELECT 1' } }, fakeExec)
    expect(callResult).toEqual({ isError: false, content: [{ type: 'text', text: 'rows: 3' }] })
    expect(callTool.output.render({}, callResult as never)).toHaveLength(1)

    // Unbound session -> device_mcp_* throws DEVICE_ACCESS_DENIED
    activeBinding = undefined
    await expect(listTool.execute({}, fakeExec)).rejects.toThrow('No paired developer device')
    await expect(callTool.execute({ server: 'local-db', tool: 'query' }, fakeExec)).rejects.toThrow('No paired developer device')
    await expect(listTool.execute({}, { signal: new AbortController().signal } as never)).rejects.toThrow('No paired developer device')
    await expect(callTool.execute({ server: 'local-db', tool: 'query' }, { signal: new AbortController().signal } as never)).rejects.toThrow('No paired developer device')
  })
})
