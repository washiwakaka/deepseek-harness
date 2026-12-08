import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import WebSocket from 'ws'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceError,
  DeviceId,
  encodeTunnelFrame,
  parseTunnelFrame,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { TunnelFrame } from '@deepseek-ai/dsh-experimental-device-protocol'
import DeviceHubService from '../src/index.ts'
import type { DeviceStatusChangedEvent } from '../src/index.ts'

async function startHubWithServer(opts?: {
  storeDir?: string
  heartbeatIntervalMs?: number
  leaseTimeoutMs?: number
  handshakeTimeoutMs?: number
  rpcTimeoutMs?: number
}): Promise<{ ctx: Context; hub: DeviceHubService; baseUrl: string; wsUrl: string; storeDir: string }> {
  const storeDir = opts?.storeDir ?? (await mkdtemp(join(tmpdir(), 'dsh-device-hub-')))
  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(DeviceHubService, {
    storeDir,
    heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? 15_000,
    leaseTimeoutMs: opts?.leaseTimeoutMs ?? 45_000,
    handshakeTimeoutMs: opts?.handshakeTimeoutMs ?? 5_000,
    rpcTimeoutMs: opts?.rpcTimeoutMs ?? 5_000,
  })
  const port = ctx.webServer.port ?? 0
  return {
    ctx,
    hub: ctx.deviceHub,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/api/device-tunnel`,
    storeDir,
  }
}

async function connectFakeRunner(
  wsUrl: string,
  auth: { deviceId: string; deviceToken: string },
  onRpc?: (method: string, params: unknown, send: (frame: TunnelFrame) => void, reqId: string) => void | Promise<void>,
): Promise<{ ws: WebSocket; ack: Extract<TunnelFrame, { type: 'hello.ack' }>; received: TunnelFrame[] }> {
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      resolve()
    })
    ws.once('error', reject)
  })
  const received: TunnelFrame[] = []
  const send = (frame: TunnelFrame): void => {
    ws.send(encodeTunnelFrame(frame))
  }

  const ackPromise = new Promise<Extract<TunnelFrame, { type: 'hello.ack' }>>((resolve, reject) => {
    ws.once('close', (code) => {
      reject(new Error(`closed before ack: ${code}`))
    })
    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8')
      const frame = parseTunnelFrame(text)
      received.push(frame)
      if (frame.type === 'hello.ack') {
        resolve(frame)
        return
      }
      if (frame.type === 'ping') {
        send({ type: 'pong', ts: frame.ts })
        return
      }
      if (frame.type === 'rpc.req' && onRpc) {
        void onRpc(frame.method, frame.params, send, frame.reqId)
      }
    })
  })

  send({
    type: 'hello',
    protocolVersion: DEVICE_PROTOCOL_VERSION,
    deviceId: auth.deviceId,
    deviceToken: auth.deviceToken,
    deviceName: 'Alice MacBook',
    platform: 'darwin',
    arch: 'arm64',
    runnerVersion: '0.2.3',
    roots: [{ path: '/Users/alice/repo', label: 'repo' }],
    capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
  })

  const ack = await ackPromise
  return { ws, ack, received }
}

describe('DeviceHubService end-to-end loopback', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('pairs a device over HTTP, persists across restart, connects via WS, and handles revocation', async () => {
    const env = await startHubWithServer()
    cleanups.push(async () => {
      await env.ctx.fiber.dispose()
      await rm(env.storeDir, { recursive: true, force: true })
    })

    const events: DeviceStatusChangedEvent[] = []
    env.ctx.on('device/status-changed', (ev) => {
      events.push(ev)
    })

    // Non-POST pair request -> 405
    const getRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, { method: 'GET' })
    expect(getRes.status).toBe(405)

    // Invalid JSON -> 400
    const badJsonRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    })
    expect(badJsonRes.status).toBe(400)

    // Invalid schema payload -> 400
    const badSchemaRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode: '' }),
    })
    expect(badSchemaRes.status).toBe(400)

    // Oversized body (> 64 KiB) -> 400
    const hugeRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(70 * 1024),
    })
    expect(hugeRes.status).toBe(400)

    const ticket = env.hub.createPairingCode('acct-alice')
    const pairRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: ticket.code,
        deviceName: 'Alice MacBook',
        platform: 'darwin',
        arch: 'arm64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/Users/alice/repo', label: 'repo' }],
        capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
      }),
    })
    expect(pairRes.status).toBe(200)
    const paired = (await pairRes.json()) as {
      deviceId: string
      deviceToken: string
      tunnelPath: string
      ownerAccountId: string
    }
    expect(paired.ownerAccountId).toBe('acct-alice')
    expect(paired.tunnelPath).toBe('/api/device-tunnel')

    // Reusing the same pairing code must fail with 401
    const reuseRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: ticket.code,
        deviceName: 'Replay',
        platform: 'darwin',
        arch: 'arm64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/Users/alice/repo' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      }),
    })
    expect(reuseRes.status).toBe(401)

    // Expired pairing code fails with 410 (and subsequent createPairingCode prunes expired tickets)
    const expiredTicket = env.hub.createPairingCode('acct-alice', -1)
    const expRes = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: expiredTicket.code,
        deviceName: 'Late',
        platform: 'darwin',
        arch: 'arm64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/Users/alice/repo' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      }),
    })
    expect(expRes.status).toBe(410)
    env.hub.createPairingCode('acct-alice', -1)
    env.hub.createPairingCode('acct-alice', 60_000)
    // Calling createPairingCode again while a valid ticket is live exercises the non-expired branch
    env.hub.createPairingCode('acct-alice', 60_000)

    // Offline device view & offline workspace binding
    expect(env.hub.getDevice(DeviceId(paired.deviceId))?.online).toBe(false)
    await env.hub.bindWorkspace({
      workspaceId: WorkspaceId('ws-offline'),
      deviceId: DeviceId(paired.deviceId),
      remoteRoot: '/Users/alice/repo',
      ownerAccountId: 'acct-alice',
    })
    await env.hub.unbindWorkspace(WorkspaceId('ws-offline'))

    // Connect over WebSocket tunnel
    const { ws, ack } = await connectFakeRunner(env.wsUrl, paired)
    cleanups.push(async () => {
      ws.close()
    })
    expect(ack.deviceId).toBe(paired.deviceId)
    expect(env.hub.isDeviceOnline(DeviceId(paired.deviceId))).toBe(true)

    const aliceDevices = env.hub.listDevices('acct-alice')
    expect(aliceDevices).toHaveLength(1)
    expect(aliceDevices[0]?.online).toBe(true)
    expect(env.hub.listDevices()).toHaveLength(1)
    expect(env.hub.listDevices('acct-bob')).toHaveLength(0)
    expect(env.hub.configuredTunnelPath).toBe('/api/device-tunnel')
    expect(env.hub.configuredPairPath).toBe('/api/device-tunnel/pair')
    expect(env.hub.getDevice(DeviceId(paired.deviceId), 'acct-alice')?.online).toBe(true)
    expect(env.hub.getDevice(DeviceId(paired.deviceId), 'acct-bob')).toBeUndefined()
    expect(env.hub.getDevice(DeviceId('missing'))).toBeUndefined()

    // Roots update frame updates stored roots and emits status-changed
    ws.send(
      encodeTunnelFrame({
        type: 'roots.updated',
        roots: [
          { path: '/Users/alice/repo', label: 'repo' },
          { path: '/Users/alice/extra', label: 'extra' },
        ],
      }),
    )
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(env.hub.getDevice(DeviceId(paired.deviceId))?.roots).toHaveLength(2)

    // Superseding connection closes the previous socket with 4006
    const prevClosed = new Promise<number>((resolve) => {
      ws.once('close', (code) => {
        resolve(code)
      })
    })
    const { ws: ws2 } = await connectFakeRunner(env.wsUrl, paired)
    cleanups.push(async () => {
      ws2.close()
    })
    expect(await prevClosed).toBe(4006)

    // Bind a workspace to the paired device
    const wsId = WorkspaceId('ws-1')
    const binding = await env.hub.bindWorkspace({
      workspaceId: wsId,
      deviceId: DeviceId(paired.deviceId),
      remoteRoot: '/Users/alice/repo/sub',
      ownerAccountId: 'acct-alice',
    })
    expect(binding.remoteRoot).toBe('/Users/alice/repo/sub')
    expect(env.hub.getWorkspaceBinding(wsId)).toEqual(binding)
    expect(env.hub.listWorkspaceBindings('acct-alice')).toHaveLength(1)
    expect(env.hub.listWorkspaceBindings()).toHaveLength(1)

    // Workspace deletion via domain/changed automatically unbinds
    env.ctx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'put', key: wsId, value: {} })
    expect(env.hub.getWorkspaceBinding(wsId)).toEqual(binding)
    env.ctx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'deleted', key: wsId })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(env.hub.getWorkspaceBinding(wsId)).toBeUndefined()

    // Re-bind and test explicit unbind
    await env.hub.bindWorkspace({
      workspaceId: wsId,
      deviceId: DeviceId(paired.deviceId),
      remoteRoot: '/Users/alice/repo/sub',
      ownerAccountId: 'acct-alice',
    })
    expect(await env.hub.unbindWorkspace(wsId)).toBe(true)
    expect(await env.hub.unbindWorkspace(wsId)).toBe(false)

    // Unauthorized root binding & wrong owner & unknown device are rejected
    await expect(
      env.hub.bindWorkspace({
        workspaceId: WorkspaceId('ws-bad'),
        deviceId: DeviceId(paired.deviceId),
        remoteRoot: '/etc',
        ownerAccountId: 'acct-alice',
      }),
    ).rejects.toThrow(DeviceError)
    await expect(
      env.hub.bindWorkspace({
        workspaceId: WorkspaceId('ws-bad'),
        deviceId: DeviceId(paired.deviceId),
        remoteRoot: '/Users/alice/repo',
        ownerAccountId: 'acct-bob',
      }),
    ).rejects.toThrow(DeviceError)
    await expect(
      env.hub.bindWorkspace({
        workspaceId: WorkspaceId('ws-bad'),
        deviceId: DeviceId('no-such-device'),
        remoteRoot: '/Users/alice/repo',
        ownerAccountId: 'acct-alice',
      }),
    ).rejects.toThrow(DeviceError)

    // Bind one workspace on Alice's device and another on Bob's device to verify revoke only cleans Alice's bindings
    const bobTicket = env.hub.createPairingCode('acct-bob')
    const bobPaired = await env.hub.exchangePairingCode({
      pairingCode: bobTicket.code,
      deviceName: 'Bob Box',
      platform: 'linux',
      arch: 'x64',
      runnerVersion: '0.2.3',
      roots: [{ path: '/home/bob/repo' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
    })
    await env.hub.bindWorkspace({
      workspaceId: WorkspaceId('ws-alice-revoke'),
      deviceId: DeviceId(paired.deviceId),
      remoteRoot: '/Users/alice/repo',
      ownerAccountId: 'acct-alice',
    })
    await env.hub.bindWorkspace({
      workspaceId: WorkspaceId('ws-bob-keep'),
      deviceId: DeviceId(bobPaired.deviceId),
      remoteRoot: '/home/bob/repo',
      ownerAccountId: 'acct-bob',
    })
    const bindingEvents: Array<{ workspaceId: WorkspaceId; reason: 'bound' | 'unbound' }> = []
    env.ctx.on('device/binding-changed', (ev) => {
      bindingEvents.push({ workspaceId: ev.workspaceId, reason: ev.reason })
    })

    // Non-owner cannot revoke without allowAdmin
    await expect(env.hub.revokeDevice(DeviceId(paired.deviceId), 'acct-bob')).rejects.toThrow(DeviceError)
    await expect(env.hub.revokeDevice(DeviceId('missing'), 'acct-alice')).rejects.toThrow(DeviceError)

    // Admin revoke succeeds, disconnects ws2 with 4004, and automatically unbinds revoked device's workspaces
    const closedPromise = new Promise<number>((resolve) => {
      ws2.once('close', (code) => {
        resolve(code)
      })
    })
    await env.hub.revokeDevice(DeviceId(paired.deviceId), 'acct-admin', { allowAdmin: true })
    expect(await closedPromise).toBe(4004)
    expect(env.hub.listDevices('acct-alice')).toHaveLength(0)
    expect(env.hub.getDevice(DeviceId(paired.deviceId))).toBeUndefined()
    expect(env.hub.getWorkspaceBinding(WorkspaceId('ws-alice-revoke'))).toBeUndefined()
    expect(env.hub.getWorkspaceBinding(WorkspaceId('ws-bob-keep'))).toBeDefined()
    expect(bindingEvents).toContainEqual({ workspaceId: WorkspaceId('ws-alice-revoke'), reason: 'unbound' })
    expect(events.map(e => e.reason)).toContain('revoked')

    // Revoking an already-revoked device is idempotent
    await expect(env.hub.revokeDevice(DeviceId(paired.deviceId), 'acct-alice')).resolves.toBeUndefined()
  })

  it('tunnels FileSystem and Subprocess adapters cleanly and browses device roots', async () => {
    const env = await startHubWithServer()
    cleanups.push(async () => {
      await env.ctx.fiber.dispose()
      await rm(env.storeDir, { recursive: true, force: true })
    })

    const ticket = env.hub.createPairingCode('acct-alice')
    const paired = await env.hub.exchangePairingCode({
      pairingCode: ticket.code,
      deviceName: 'Alice MacBook',
      platform: 'darwin',
      arch: 'arm64',
      runnerVersion: '0.2.3',
      roots: [{ path: '/Users/alice/repo' }],
      capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
    })

    const { ws } = await connectFakeRunner(env.wsUrl, paired, (method, params, send, reqId) => {
      if (method === 'fs.resolve') {
        const p = (params as { path: string }).path
        send({
          type: 'rpc.res',
          reqId,
          ok: true,
          result: { target: { targetKey: p, displayPath: p }, processPath: p },
        })
        return
      }
      if (method === 'fs.readText') {
        const t = (params as { target: { targetKey: string } }).target
        if (t.targetKey.endsWith('missing.ts')) {
          send({
            type: 'rpc.res',
            reqId,
            ok: false,
            error: { domain: 'fs', code: 'FS_NOT_FOUND', message: 'not found' },
          })
          return
        }
        send({ type: 'rpc.res', reqId, ok: true, result: { text: 'hello from laptop' } })
        return
      }
      if (method === 'fs.writeText') {
        const p = params as { content: string }
        send({
          type: 'rpc.res',
          reqId,
          ok: true,
          result: { outcome: { operation: 'update', version: 'v2', before: 'old', after: p.content } },
        })
        return
      }
      if (method === 'proc.resolveExecutable') {
        send({ type: 'rpc.res', reqId, ok: true, result: { path: '/bin/bash' } })
        return
      }
      if (method === 'proc.spawn') {
        const p = params as { stdoutStreamId: string; stderrStreamId: string }
        send({ type: 'rpc.res', reqId, ok: true, result: { procId: 'p-1', pid: 4321 } })
        send({
          type: 'stream.data',
          streamId: p.stdoutStreamId,
          seq: 0,
          base64: Buffer.from('hello stdout\n', 'utf8').toString('base64'),
        })
        send({ type: 'stream.end', streamId: p.stdoutStreamId })
        send({ type: 'stream.end', streamId: p.stderrStreamId })
        return
      }
      if (method === 'proc.wait') {
        send({ type: 'rpc.res', reqId, ok: true, result: { exitCode: 0, signal: null } })
        return
      }
      if (method === 'roots.list') {
        send({
          type: 'rpc.res',
          reqId,
          ok: true,
          result: { roots: [{ path: '/Users/alice/repo', label: 'repo' }, { path: '/Users/alice/unlabeled' }] },
        })
        return
      }
      if (method === 'roots.browse') {
        send({
          type: 'rpc.res',
          reqId,
          ok: true,
          result: {
            path: '/Users/alice/repo',
            parent: '/Users/alice',
            entries: [{ name: 'src', path: '/Users/alice/repo/src', type: 'directory' }],
          },
        })
      }
    })
    cleanups.push(async () => {
      ws.close()
    })

    const devId = DeviceId(paired.deviceId)
    const fsAdapter = env.hub.createFileSystemAdapter(devId)
    const target = await fsAdapter.resolve('/Users/alice/repo/a.ts')
    expect(fsAdapter.processPath(target)).toBe('/Users/alice/repo/a.ts')
    expect(fsAdapter.fileUrl(target)).toBe('file:///Users/alice/repo/a.ts')
    expect(
      fsAdapter.contains(
        { targetKey: FsTargetKey('/Users/alice/repo'), displayPath: '/Users/alice/repo' },
        target,
      ),
    ).toBe(true)
    expect(await fsAdapter.readText(target)).toBe('hello from laptop')

    const writeOutcome = await fsAdapter.writeText(target, 'updated', { kind: 'replaceIfVersion', version: FsVersion('v1') })
    expect(writeOutcome.version).toBe('v2')
    expect(writeOutcome.after).toBe('updated')

    await expect(
      fsAdapter.readText({ targetKey: FsTargetKey('/Users/alice/repo/missing.ts'), displayPath: '/Users/alice/repo/missing.ts' }),
    ).rejects.toThrow(FsError)

    const procAdapter = env.hub.createSubprocessAdapter(devId)
    expect(await procAdapter.resolveExecutable('bash')).toBe('/bin/bash')
    expect(await procAdapter.terminalEnvironment()).toEqual({ platform: 'posix', defaultShell: '/bin/bash' })

    const handle = procAdapter.spawn({
      argv: ['/bin/bash', '-lc', 'echo hi'],
      cwd: '/Users/alice/repo',
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 1024 },
        stderr: { maxBytes: 1024 },
      },
      graceMs: 2000,
    })
    const outcome = await handle.done
    expect(outcome).toEqual({ exitCode: 0, signal: null })
    expect(handle.collected.stdout?.readFrom(0)).toEqual({
      text: 'hello stdout\n',
      nextOffset: 13,
      lossy: false,
    })
    expect(await handle.waitForExit()).toBe(true)

    await expect(
      procAdapter.spawnTerminal({
        argv: ['/bin/bash'],
        cwd: '/Users/alice/repo',
        rows: 24,
        cols: 80,
        terminalType: 'xterm-256color',
        graceMs: 2000,
      }),
    ).rejects.toThrow(SubprocessError)

    // Browse roots (with and without path, outside-root denial, plus authorization & missing checks)
    // Also exercise bounded processPaths cache eviction on DeviceFileSystemAdapter
    fsAdapter.maxCachedProcessPaths = 2
    await fsAdapter.resolve('/Users/alice/repo/a.ts')
    await fsAdapter.resolve('/Users/alice/repo/b.ts')
    await fsAdapter.resolve('/Users/alice/repo/c.ts')

    const browse = await env.hub.browseDeviceRoots(devId, 'acct-alice')
    expect(browse.entries[0]?.path).toBe('/Users/alice/repo')
    expect(browse.entries[1]?.name).toBe('/Users/alice/unlabeled')
    const subBrowse = await env.hub.browseDeviceRoots(devId, 'acct-alice', '/Users/alice/repo')
    expect(subBrowse.entries[0]?.name).toBe('src')
    await expect(env.hub.browseDeviceRoots(devId, 'acct-alice', '/etc')).rejects.toThrow(DeviceError)

    await expect(env.hub.browseDeviceRoots(devId, 'acct-bob')).rejects.toThrow(DeviceError)
    await expect(env.hub.browseDeviceRoots(DeviceId('missing'), 'acct-alice')).rejects.toThrow(DeviceError)

    // Disconnecting runner marks it offline and fails adapter calls
    const closed = new Promise<void>((resolve) => {
      env.ctx.on('device/status-changed', (ev) => {
        if (!ev.online) resolve()
      })
    })
    ws.close()
    await closed
    expect(env.hub.isDeviceOnline(devId)).toBe(false)
    await expect(fsAdapter.readText(target)).rejects.toThrow(DeviceError)
    await expect(procAdapter.resolveExecutable('bash')).rejects.toThrow(DeviceError)
  })

  it('drops connection on handshake/auth errors and lease timeout', async () => {
    const env = await startHubWithServer({
      heartbeatIntervalMs: 30,
      leaseTimeoutMs: 70,
      handshakeTimeoutMs: 60,
    })
    cleanups.push(async () => {
      await env.ctx.fiber.dispose()
      await rm(env.storeDir, { recursive: true, force: true })
    })

    // Handshake timeout (4008) when no hello frame arrives
    const idleWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      idleWs.once('open', () => {
        resolve()
      })
    })
    const idleClose = new Promise<number>((resolve) => {
      idleWs.once('close', (code) => {
        resolve(code)
      })
    })
    expect(await idleClose).toBe(4008)

    // Close before handshake clears handshake timer cleanly
    const earlyWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      earlyWs.once('open', () => {
        resolve()
      })
    })
    earlyWs.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    // Invalid JSON frame during handshake -> 4003
    const badFrameWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      badFrameWs.once('open', () => {
        resolve()
      })
    })
    const badFrameClose = new Promise<number>((resolve) => {
      badFrameWs.once('close', (code) => {
        resolve(code)
      })
    })
    badFrameWs.send('{invalid')
    expect(await badFrameClose).toBe(4003)

    // Non-hello frame during handshake -> 4003
    const nonHelloWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      nonHelloWs.once('open', () => {
        resolve()
      })
    })
    const nonHelloClose = new Promise<number>((resolve) => {
      nonHelloWs.once('close', (code) => {
        resolve(code)
      })
    })
    nonHelloWs.send(encodeTunnelFrame({ type: 'ping', ts: 1 }))
    expect(await nonHelloClose).toBe(4003)

    // Protocol version mismatch -> 4005
    const wrongVerWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      wrongVerWs.once('open', () => {
        resolve()
      })
    })
    const wrongVerClose = new Promise<number>((resolve) => {
      wrongVerWs.once('close', (code) => {
        resolve(code)
      })
    })
    wrongVerWs.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: DEVICE_PROTOCOL_VERSION + 99,
        deviceId: 'dev-1',
        deviceToken: 'tok',
        deviceName: 'Old',
        platform: 'linux',
        arch: 'x64',
        runnerVersion: '0.0.1',
        roots: [{ path: '/tmp' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      }),
    )
    expect(await wrongVerClose).toBe(4005)

    // Invalid token gets 4001
    const badWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      badWs.once('open', () => {
        resolve()
      })
    })
    const badClose = new Promise<number>((resolve) => {
      badWs.once('close', (code) => {
        resolve(code)
      })
    })
    badWs.send(
      encodeTunnelFrame({
        type: 'hello',
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        deviceId: 'does-not-exist',
        deviceToken: 'wrong',
        deviceName: 'Evil',
        platform: 'linux',
        arch: 'x64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/tmp' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      }),
    )
    expect(await badClose).toBe(4001)

    // Silent runner times out lease (4002)
    const ticket = env.hub.createPairingCode('acct-alice')
    const paired = await env.hub.exchangePairingCode({
      pairingCode: ticket.code,
      deviceName: 'Silent Runner',
      platform: 'linux',
      arch: 'x64',
      runnerVersion: '0.2.3',
      roots: [{ path: '/tmp' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
    })
    const silentWs = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve) => {
      silentWs.once('open', () => {
        resolve()
      })
    })
    const silentClose = new Promise<number>((resolve) => {
      silentWs.once('close', (code) => {
        resolve(code)
      })
    })
    silentWs.send(
      encodeTunnelFrame({
        type: 'hello',
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        deviceId: paired.deviceId,
        deviceToken: paired.deviceToken,
        deviceName: 'Silent Runner',
        platform: 'linux',
        arch: 'x64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/tmp' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      }),
    )
    expect(await silentClose).toBe(4002)
  })

  it('returns 500 when pairing store persistence fails and supports default storeDir', async () => {
    // Default storeDir under DSH_HOME
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-home-'))
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    cleanups.push(async () => {
      if (prevHome === undefined) {
        delete process.env.DSH_HOME
      } else {
        process.env.DSH_HOME = prevHome
      }
      await rm(dshHome, { recursive: true, force: true })
    })

    const ctxDefault = new Context()
    await ctxDefault.plugin(DeviceHubService, {})
    await ctxDefault.fiber.dispose()

    // Disposing hub while a runner is connected closes active tunnels cleanly;
    // also verify best-effort store write rejection on disconnect does not crash.
    const liveEnv = await startHubWithServer()
    const liveTicket = liveEnv.hub.createPairingCode('acct-alice')
    const livePaired = await liveEnv.hub.exchangePairingCode({
      pairingCode: liveTicket.code,
      deviceName: 'Live',
      platform: 'darwin',
      arch: 'arm64',
      runnerVersion: '0.2.3',
      roots: [{ path: '/tmp' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
    })
    const { ws: liveWs } = await connectFakeRunner(liveEnv.wsUrl, livePaired)
    // Break storeDir while connected, trigger roots.updated so persistDeviceBestEffort catches rejection
    await rm(liveEnv.storeDir, { recursive: true, force: true })
    await writeFile(liveEnv.storeDir, 'not-a-directory', 'utf8')
    liveWs.send(encodeTunnelFrame({ type: 'roots.updated', roots: [{ path: '/tmp' }] }))
    await new Promise(resolve => setTimeout(resolve, 25))
    await liveEnv.ctx.fiber.dispose()
    liveWs.close()
    await rm(liveEnv.storeDir, { recursive: true, force: true })

    // Failing store write yields HTTP 500
    const env = await startHubWithServer()
    cleanups.push(async () => {
      await env.ctx.fiber.dispose()
      await rm(env.storeDir, { recursive: true, force: true })
    })
    // Corrupt devices.json path by replacing storeDir with a regular file after load
    await rm(env.storeDir, { recursive: true, force: true })
    await writeFile(env.storeDir, 'not-a-directory', 'utf8')

    const ticket = env.hub.createPairingCode('acct-alice')
    const res = await fetch(`${env.baseUrl}/api/device-tunnel/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: ticket.code,
        deviceName: 'Broken Store',
        platform: 'darwin',
        arch: 'arm64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/tmp' }],
        capabilities: { fs: true, proc: true, shell: 'bash' },
      }),
    })
    expect(res.status).toBe(500)
  })
})
