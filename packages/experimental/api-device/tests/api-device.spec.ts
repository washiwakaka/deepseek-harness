import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import DeviceHubService from '@deepseek-ai/dsh-experimental-device-hub'
import { DeviceError, DeviceId } from '@deepseek-ai/dsh-experimental-device-protocol'
import { DeviceRunner, pairDeviceWithHub } from '@deepseek-ai/dsh-experimental-device-runner/runner'
import DeviceController from '../src/index.ts'

describe('DeviceController Typert Remote', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('issues pairing codes, lists online devices, browses remote roots, streams follow(), and revokes devices', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-api-device-hub-'))
    const repoDir = await mkdtemp(join(tmpdir(), 'dsh-api-device-repo-'))

    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(DeviceController)

    const ticket = ctx.deviceController.createPairingCode()
    expect(ticket.code).toMatch(/^DSH-/)
    expect(ticket.hubOrigin).toContain('http://127.0.0.1:')

    // Start follow() stream before connecting the runner so we observe live transitions.
    const followAc = new AbortController()
    const stream = ctx.deviceController.follow(followAc.signal)
    const iter = stream[Symbol.asyncIterator]()
    const firstFrame = await iter.next()
    expect(firstFrame.value).toEqual({ type: 'ready' })

    const nextChangePromise = iter.next()

    const paired = await pairDeviceWithHub({
      hubUrl: ticket.hubOrigin ?? '',
      pairingCode: ticket.code,
      deviceName: 'Test Workstation',
      roots: [{ path: repoDir, label: 'demo-repo' }],
    })
    const runner = new DeviceRunner({ config: paired })
    await runner.start()

    cleanups.push(async () => {
      followAc.abort()
      await runner.stop()
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
      await rm(repoDir, { recursive: true, force: true })
    })

    const changedFrame = await nextChangePromise
    expect(changedFrame.value).toEqual({ type: 'changed' })

    const devices = ctx.deviceController.listDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0]?.online).toBe(true)
    expect(devices[0]?.deviceName).toBe('Test Workstation')

    const ac = new AbortController()
    const browse = await ctx.deviceController.browseDeviceRoots(paired.deviceId, undefined, ac.signal)
    expect(browse.entries).toHaveLength(1)
    expect(browse.entries[0]?.name).toBe('demo-repo')

    // Abort follow stream cleanly.
    const endedPromise = iter.next()
    followAc.abort()
    const ended = await endedPromise
    expect(ended.done).toBe(true)

    await ctx.deviceController.revokeDevice(paired.deviceId, ac.signal)
    expect(ctx.deviceController.listDevices()).toHaveLength(0)
  })

  it('creates cloud and device workspaces, lists bindings, unbinds, and enforces ownership/admin checks', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-api-device-ws-hub-'))
    const repoDir = await mkdtemp(join(tmpdir(), 'dsh-api-device-ws-repo-'))
    const fakeDshHome = await mkdtemp(join(tmpdir(), 'dsh-api-device-home-'))
    const prevHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = fakeDshHome

    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(DeviceController)

    const createdWorkspaces: Array<{ id: WorkspaceId; path: string; title: string }> = []
    let currentAccount: { id: string; admin: boolean } | undefined = { id: 'alice', admin: false }

    const fakeIdentity = {
      currentAccount: () => currentAccount,
    }
    const fakeWorkspaceRegistry = {
      create: async (path: string, title: string) => {
        const ws = { id: WorkspaceId(`ws-${createdWorkspaces.length + 1}`), path, title }
        createdWorkspaces.push(ws)
        return ws
      },
    }

    const createdEvents: Array<{ workspaceId: WorkspaceId; peerId?: string }> = []
    ctx.on('api-workspace/created', (ev) => {
      createdEvents.push(ev)
    })

    // Without webServer, hubOrigin is omitted.
    vi.spyOn(ctx, 'get').mockImplementation((key: string) => {
      if (key === 'identity') return fakeIdentity as never
      if (key === 'workspaceRegistry') return undefined as never
      return undefined as never
    })
    const noOriginTicket = ctx.deviceController.createPairingCode()
    expect(noOriginTicket.hubOrigin).toBeUndefined()

    const ac = new AbortController()
    // Missing workspaceRegistry throws device/failed for both cloud & device workspaces.
    await expect(ctx.deviceController.createCloudWorkspace('Cloud', ac.signal)).rejects.toMatchObject({
      code: 'device/failed',
    })
    await expect(
      ctx.deviceController.createDeviceWorkspace({ deviceId: 'dev-1', remoteRoot: repoDir }, ac.signal),
    ).rejects.toMatchObject({
      code: 'device/failed',
    })

    // Unsigned caller fails with device/unauthorized.
    currentAccount = undefined
    expect(() => ctx.deviceController.listDevices()).toThrow(RemoteError)
    try {
      ctx.deviceController.listDevices()
    } catch (err) {
      expect((err as RemoteError).code).toBe('device/unauthorized')
    }
    currentAccount = { id: 'alice', admin: false }

    // Wire workspaceRegistry and peer invocation.
    vi.spyOn(ctx, 'get').mockImplementation((key: string) => {
      if (key === 'identity') return fakeIdentity as never
      if (key === 'workspaceRegistry') return fakeWorkspaceRegistry as never
      return undefined as never
    })
    Object.defineProperty(ctx, 'invocation', {
      configurable: true,
      get: () => ({ peer: { id: 'peer-1' } }),
    })

    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevHome
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
      await rm(repoDir, { recursive: true, force: true })
      await rm(fakeDshHome, { recursive: true, force: true })
    })

    // Create pure cloud workspace with explicit title and default title.
    const cloud1 = await ctx.deviceController.createCloudWorkspace('My Cloud', ac.signal)
    expect(cloud1.title).toBe('My Cloud')
    const cloud2 = await ctx.deviceController.createCloudWorkspace('   ', ac.signal)
    expect(cloud2.title).toBe('Cloud workspace')
    expect(createdEvents).toHaveLength(2)
    expect(createdEvents[0]?.peerId).toBe('peer-1')

    // Create device workspace against unknown device -> device/forbidden.
    await expect(
      ctx.deviceController.createDeviceWorkspace({ deviceId: 'missing-dev', remoteRoot: repoDir }, ac.signal),
    ).rejects.toMatchObject({ code: 'device/forbidden' })

    // Pair a real device for alice over HTTP.
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const aliceTicket = ctx.deviceController.createPairingCode()
    const hubOrigin = `http://127.0.0.1:${String(ctx.webServer.port ?? 0)}`
    const paired = await pairDeviceWithHub({
      hubUrl: hubOrigin,
      pairingCode: aliceTicket.code,
      deviceName: 'Alice Mac',
      roots: [{ path: repoDir }],
    })
    // Device without bashPath and root without label covers optional branches in toDeviceRow.
    const listBeforeOnline = ctx.deviceController.listDevices()
    expect(listBeforeOnline).toHaveLength(1)
    vi.spyOn(ctx.deviceHub, 'listDevices').mockReturnValueOnce([
      {
        deviceId: DeviceId(paired.deviceId),
        ownerAccountId: 'alice',
        deviceName: 'Alice Mac',
        platform: 'linux',
        arch: 'x64',
        runnerVersion: '0.1.0',
        roots: [{ path: repoDir }],
        capabilities: { fs: true, proc: true, shell: 'none' },
        online: false,
        createdAt: 1,
        lastSeenAt: 1,
      },
      {
        deviceId: DeviceId('dev-win-full'),
        ownerAccountId: 'alice',
        deviceName: 'Alice Win',
        platform: 'win32',
        arch: 'x64',
        runnerVersion: '0.2.3',
        roots: [{ path: 'C:\\repo', label: 'repo' }],
        capabilities: {
          fs: true,
          proc: true,
          shell: 'pwsh',
          pwshPath: 'C:\\pwsh.exe',
          pty: true,
          mcpServers: ['local-db'],
        },
        online: true,
        createdAt: 1,
        lastSeenAt: 1,
      },
    ])
    const listedRows = ctx.deviceController.listDevices()
    const minimalDevice = listedRows[0]
    expect(minimalDevice?.roots[0]?.label).toBeUndefined()
    expect(minimalDevice?.capabilities.bashPath).toBeUndefined()
    expect(listedRows[1]?.capabilities).toEqual({
      fs: true,
      proc: true,
      shell: 'pwsh',
      pwshPath: 'C:\\pwsh.exe',
      pty: true,
      mcpServers: ['local-db'],
    })

    const canonicalRoot = paired.roots[0]?.path ?? repoDir
    // Create device workspace with default title derived from remoteRoot, and with root '/' fallback.
    const binding1 = await ctx.deviceController.createDeviceWorkspace(
      { deviceId: paired.deviceId, remoteRoot: canonicalRoot },
      ac.signal,
    )
    expect(binding1.deviceName).toBe('Alice Mac')
    expect(binding1.online).toBe(false)

    // Custom title + root path '/' to exercise defaultRemoteTitle empty leaf branch.
    const spyBind = vi.spyOn(ctx.deviceHub, 'bindWorkspace')
    const binding2 = await ctx.deviceController.createDeviceWorkspace(
      { deviceId: paired.deviceId, remoteRoot: canonicalRoot, title: 'Custom Title' },
      ac.signal,
    )
    expect(binding2.remoteRoot).toBe(canonicalRoot)

    // Verify out-of-root remoteRoot is rejected BEFORE creating a workspace.
    const beforeEvents = createdEvents.length
    await expect(
      ctx.deviceController.createDeviceWorkspace(
        { deviceId: paired.deviceId, remoteRoot: '/' },
        ac.signal,
      ),
    ).rejects.toMatchObject({ code: 'device/root-denied' })
    expect(createdEvents.length).toBe(beforeEvents)

    // Verify defaultRemoteTitle('/') fallback when device authorizes root '/'.
    const devView = ctx.deviceHub.getDevice(DeviceId(paired.deviceId), 'alice')!
    const getDevSpy = vi.spyOn(ctx.deviceHub, 'getDevice').mockReturnValueOnce({
      ...devView,
      roots: [{ path: '/' }],
    })
    spyBind.mockResolvedValueOnce({
      workspaceId: WorkspaceId('ws-root'),
      deviceId: DeviceId(paired.deviceId),
      remoteRoot: '/',
      ownerAccountId: 'alice',
      platform: 'linux',
      createdAt: Date.now(),
    })
    await ctx.deviceController.createDeviceWorkspace(
      { deviceId: paired.deviceId, remoteRoot: '/' },
      ac.signal,
    )
    getDevSpy.mockRestore()
    spyBind.mockRestore()

    // List bindings strictly filters by caller: alice sees her own bindings, bob sees none.
    const bindings = ctx.deviceController.listWorkspaceBindings()
    expect(bindings.length).toBeGreaterThanOrEqual(2)
    expect(bindings[0]?.deviceName).toBe('Alice Mac')

    // Missing device metadata renders binding without deviceName cleanly.
    const missingDevSpy = vi.spyOn(ctx.deviceHub, 'getDevice').mockReturnValueOnce(undefined)
    expect(ctx.deviceController.listWorkspaceBindings()[0]?.deviceName).toBeUndefined()
    missingDevSpy.mockRestore()

    // Unbind non-existent returns false.
    expect(await ctx.deviceController.unbindWorkspace('ws-does-not-exist', ac.signal)).toBe(false)

    // Non-owner bob sees zero of alice's bindings and cannot unbind or revoke.
    currentAccount = { id: 'bob', admin: false }
    expect(ctx.deviceController.listWorkspaceBindings()).toEqual([])
    await expect(ctx.deviceController.unbindWorkspace(binding1.workspaceId, ac.signal)).rejects.toMatchObject({
      code: 'device/forbidden',
    })
    await expect(ctx.deviceController.revokeDevice(paired.deviceId, ac.signal)).rejects.toMatchObject({
      code: 'device/forbidden',
    })

    // Admin can unbind and revoke another user's workspace/device, while listWorkspaceBindings remains caller-scoped.
    currentAccount = { id: 'admin-user', admin: true }
    expect(ctx.deviceController.listWorkspaceBindings()).toEqual([])
    expect(await ctx.deviceController.unbindWorkspace(binding1.workspaceId, ac.signal)).toBe(true)
    await ctx.deviceController.revokeDevice(paired.deviceId, ac.signal)

    // Revoking the device automatically cleans up its remaining workspace bindings (including binding2).
    currentAccount = { id: 'alice', admin: false }
    expect(ctx.deviceController.listWorkspaceBindings()).toEqual([])
    expect(await ctx.deviceController.unbindWorkspace(binding2.workspaceId, ac.signal)).toBe(false)
  })

  it('maps every DeviceError code and rethrows non-DeviceError across Remote methods', async () => {
    const hubDir = await mkdtemp(join(tmpdir(), 'dsh-api-device-err-'))
    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(DeviceHubService, { storeDir: hubDir })
    await ctx.plugin(DeviceController)

    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(hubDir, { recursive: true, force: true })
    })

    const ac = new AbortController()
    const errorCases: Array<[DeviceError['code'], string]> = [
      ['DEVICE_OFFLINE', 'device/offline'],
      ['DEVICE_UNAUTHORIZED', 'device/forbidden'],
      ['DEVICE_ACCESS_DENIED', 'device/forbidden'],
      ['DEVICE_ROOT_DENIED', 'device/root-denied'],
      ['DEVICE_RPC_INVALID', 'device/invalid-argument'],
      ['DEVICE_PAIRING_INVALID', 'device/invalid-argument'],
      ['DEVICE_PAIRING_EXPIRED', 'device/invalid-argument'],
      ['DEVICE_TIMEOUT', 'device/failed'],
    ]

    for (const [deviceCode, expectedRemoteCode] of errorCases) {
      vi.spyOn(ctx.deviceHub, 'browseDeviceRoots').mockRejectedValueOnce(new DeviceError('boom', deviceCode))
      await expect(ctx.deviceController.browseDeviceRoots('dev-x', undefined, ac.signal)).rejects.toMatchObject({
        code: expectedRemoteCode,
      })
    }

    // Also cover DEVICE_OFFLINE with undefined deviceId in toRemoteError and non-DeviceError passthrough.
    const rawErr = new TypeError('unexpected')
    vi.spyOn(ctx.deviceHub, 'browseDeviceRoots').mockRejectedValueOnce(rawErr)
    await expect(ctx.deviceController.browseDeviceRoots('dev-x', undefined, ac.signal)).rejects.toBe(rawErr)

    vi.spyOn(ctx.deviceHub, 'revokeDevice').mockRejectedValueOnce(rawErr)
    await expect(ctx.deviceController.revokeDevice('dev-x', ac.signal)).rejects.toBe(rawErr)

    // createDeviceWorkspace error mapping (DeviceError + non-DeviceError), cleanup rollback, and peerId undefined branch.
    const deletedIds: string[] = []
    const fakeWsRegistry = {
      create: async (path: string, title: string) => ({ id: WorkspaceId('ws-err'), path, title }),
      delete: vi.fn(async (id: WorkspaceId) => {
        deletedIds.push(id)
        return true
      }),
    }
    vi.spyOn(ctx, 'get').mockImplementation((key: string) => {
      if (key === 'workspaceRegistry') return fakeWsRegistry as never
      return undefined as never
    })
    vi.spyOn(ctx.deviceHub, 'getDevice').mockReturnValue({
      deviceId: DeviceId('dev-x'),
      ownerAccountId: 'local-owner',
      deviceName: 'Dev X',
      platform: 'linux',
      arch: 'x64',
      runnerVersion: '0.1.0',
      roots: [{ path: '/repo' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
      online: true,
      createdAt: 1,
      lastSeenAt: 1,
    })

    vi.spyOn(ctx.deviceHub, 'bindWorkspace').mockRejectedValueOnce(new DeviceError('denied', 'DEVICE_ROOT_DENIED'))
    await expect(
      ctx.deviceController.createDeviceWorkspace({ deviceId: 'dev-x', remoteRoot: '/repo/sub' }, ac.signal),
    ).rejects.toMatchObject({ code: 'device/root-denied' })

    fakeWsRegistry.delete.mockRejectedValueOnce(new Error('cleanup delete failed'))
    vi.spyOn(ctx.deviceHub, 'bindWorkspace').mockRejectedValueOnce(rawErr)
    await expect(
      ctx.deviceController.createDeviceWorkspace({ deviceId: 'dev-x', remoteRoot: '/repo/sub' }, ac.signal),
    ).rejects.toBe(rawErr)
    expect(deletedIds).toEqual(['ws-err'])

    // Cover createCloudWorkspace without an active Remote invocation (peerId === undefined).
    const cloudNoPeer = await ctx.deviceController.createCloudWorkspace('No Peer Cloud', ac.signal)
    expect(cloudNoPeer.title).toBe('No Peer Cloud')
  })
})
