/**
 * Authenticated Typert Remote (`remote.device`) exposing paired device
 * management, one-time pairing codes, real-time status streaming, remote root
 * browsing, and dual-mode workspace creation (Pure Cloud vs Paired Local Device).
 * @module @deepseek-ai/dsh-experimental-api-device
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { DeviceError, DeviceId, isPathWithinRoots } from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceView } from '@deepseek-ai/dsh-experimental-device-hub'
import type {} from '@deepseek-ai/dsh-experimental-identity'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type {
  CloudWorkspaceResult,
  CreateDeviceWorkspaceRequest,
  DeviceBrowseResultRow,
  DeviceFollowFrame,
  DeviceInfoRow,
  DevicePairingCodeResult,
  DeviceWorkspaceBindingRow,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Emitted after a Remote workspace creation call registers a workspace,
     * allowing access policies to record the calling peer's account as an owner.
     * @mode emit
     * @param created - the Workspace id and the calling Remote Peer id, when any.
     */
    'api-workspace/created'(created: {
      readonly workspaceId: WorkspaceId
      readonly peerId?: string
    }): void
  }
}

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Authenticated Typert Remote for paired developer devices and dual-mode workspaces. */
    deviceController: DeviceController
  }
}

const LOCAL_OWNER_FALLBACK = 'local-owner'

interface ResolvedCallerAccount {
  readonly id: string
  readonly admin: boolean
}

function toRemoteError(error: DeviceError, deviceId: string): RemoteError {
  switch (error.code) {
    case 'DEVICE_OFFLINE':
      return new RemoteError(
        'device/offline',
        error.message,
        { deviceId, reason: error.message },
        { cause: error },
      )
    case 'DEVICE_ACCESS_DENIED':
    case 'DEVICE_UNAUTHORIZED':
      return new RemoteError('device/forbidden', error.message, { reason: error.message }, { cause: error })
    case 'DEVICE_ROOT_DENIED':
      return new RemoteError('device/root-denied', error.message, { reason: error.message }, { cause: error })
    case 'DEVICE_RPC_INVALID':
    case 'DEVICE_PAIRING_INVALID':
    case 'DEVICE_PAIRING_EXPIRED':
      return new RemoteError('device/invalid-argument', error.message, { reason: error.message }, { cause: error })
    default:
      return new RemoteError('device/failed', error.message, { reason: error.message }, { cause: error })
  }
}

function toDeviceRow(view: DeviceView): DeviceInfoRow {
  return {
    deviceId: view.deviceId,
    ownerAccountId: view.ownerAccountId,
    deviceName: view.deviceName,
    platform: view.platform,
    arch: view.arch,
    runnerVersion: view.runnerVersion,
    roots: view.roots.map(r => ({
      path: r.path,
      ...(r.label !== undefined ? { label: r.label } : {}),
    })),
    capabilities: {
      fs: view.capabilities.fs,
      proc: view.capabilities.proc,
      shell: view.capabilities.shell,
      ...(view.capabilities.bashPath !== undefined ? { bashPath: view.capabilities.bashPath } : {}),
      ...(view.capabilities.pwshPath !== undefined ? { pwshPath: view.capabilities.pwshPath } : {}),
      ...(view.capabilities.pty !== undefined ? { pty: view.capabilities.pty } : {}),
      ...(view.capabilities.mcpServers !== undefined ? { mcpServers: [...view.capabilities.mcpServers] } : {}),
    },
    online: view.online,
    createdAt: view.createdAt,
    lastSeenAt: view.lastSeenAt,
  }
}

function defaultRemoteTitle(remoteRoot: string): string {
  const normalized = remoteRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  const leaf = basename(normalized)
  return leaf.length > 0 ? leaf : remoteRoot
}

/**
 * Typert Remote controller mounted under the `device` namespace (`remote.device`).
 */
export default class DeviceController extends TypertRemoteService {
  static inject = ['deviceHub', 'typert']

  private readonly statusListeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'deviceController', { namespace: 'device' })
    ctx.on('device/status-changed', () => {
      this.notifyFollowers()
    })
    ctx.on('device/binding-changed', () => {
      this.notifyFollowers()
    })
  }

  /**
   * Stream real-time invalidation signals whenever any paired device connects,
   * disconnects, is revoked, or workspace bindings change.
   * @param signal - Client stream cancellation signal.
   * @returns `ready` immediately, then `changed` on each device or binding transition.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<DeviceFollowFrame> {
    this.requireCallerAccount()
    yield { type: 'ready' }
    while (!signal.aborted) {
      const woken = await new Promise<boolean>((resolve) => {
        const onChange = (): void => {
          cleanup()
          resolve(true)
        }
        const onAbort = (): void => {
          cleanup()
          resolve(false)
        }
        const cleanup = (): void => {
          this.statusListeners.delete(onChange)
          signal.removeEventListener('abort', onAbort)
        }
        this.statusListeners.add(onChange)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      if (!woken) break
      yield { type: 'changed' }
    }
  }

  /**
   * List all non-revoked paired devices belonging to the signed-in account.
   * @returns paired device snapshots including live online status and authorized roots.
   */
  @Remote
  listDevices(): DeviceInfoRow[] {
    const caller = this.requireCallerAccount()
    return this.ctx.deviceHub.listDevices(caller.id).map(toDeviceRow)
  }

  /**
   * Issue a one-time pairing code owned by the signed-in account so the
   * developer can connect their local machine via `device-runner`.
   * @returns pairing code, expiration timestamp, and hub connection paths.
   */
  @Remote
  createPairingCode(): DevicePairingCodeResult {
    const caller = this.requireCallerAccount()
    const ticket = this.ctx.deviceHub.createPairingCode(caller.id)
    const webServer = this.ctx.get('webServer')
    let hubOrigin: string | undefined
    if (webServer && webServer.port !== undefined) {
      hubOrigin = webServer.getOrigin()
    }
    return {
      code: ticket.code,
      expiresAt: ticket.expiresAt,
      pairPath: this.ctx.deviceHub.configuredPairPath,
      tunnelPath: this.ctx.deviceHub.configuredTunnelPath,
      ...(hubOrigin !== undefined ? { hubOrigin } : {}),
    }
  }

  /**
   * Revoke a paired device owned by the signed-in account (or any device when
   * invoked by a host administrator) and disconnect its active tunnel.
   * @param deviceId - paired device identifier to revoke.
   * @param signal - Client cancellation signal.
   */
  @Remote
  async revokeDevice(deviceId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const caller = this.requireCallerAccount()
    try {
      await this.ctx.deviceHub.revokeDevice(DeviceId(deviceId), caller.id, {
        allowAdmin: caller.admin,
      })
      this.notifyFollowers()
    } catch (err: unknown) {
      if (err instanceof DeviceError) throw toRemoteError(err, deviceId)
      throw err
    }
  }

  /**
   * Browse authorized roots or one subdirectory inside an online paired device.
   * @param deviceId - paired device identifier.
   * @param path - optional directory path within an authorized root; omit to list roots.
   * @param signal - Client cancellation signal.
   * @returns directory listing entries.
   */
  @Remote
  async browseDeviceRoots(
    deviceId: string,
    path: string | undefined,
    signal: AbortSignal,
  ): Promise<DeviceBrowseResultRow> {
    signal.throwIfAborted()
    const caller = this.requireCallerAccount()
    try {
      const result = await this.ctx.deviceHub.browseDeviceRoots(
        DeviceId(deviceId),
        caller.id,
        path,
        signal,
      )
      return {
        path: result.path,
        entries: result.entries.map(e => ({ name: e.name, path: e.path, type: e.type })),
      }
    } catch (err: unknown) {
      if (err instanceof DeviceError) throw toRemoteError(err, deviceId)
      throw err
    }
  }

  /**
   * Create a Workspace bound to an authorized root directory on a paired developer device.
   * Uses an empty placeholder directory under `$DSH_HOME/device-workspaces/<id>` in
   * `workspaceRegistry` while persisting the actual device binding in `deviceHub`.
   * @param request - target device id, remote root path, and optional workspace display title.
   * @param signal - Client cancellation signal.
   * @returns newly created workspace-to-device binding.
   */
  @Remote
  async createDeviceWorkspace(
    request: CreateDeviceWorkspaceRequest,
    signal: AbortSignal,
  ): Promise<DeviceWorkspaceBindingRow> {
    signal.throwIfAborted()
    const caller = this.requireCallerAccount()
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry) {
      throw new RemoteError('device/failed', 'Workspace registry is not available on this host.', {
        reason: 'Workspace registry is not available on this host.',
      })
    }

    const devId = DeviceId(request.deviceId)
    const device = this.ctx.deviceHub.getDevice(devId, caller.id)
    if (!device) {
      throw new RemoteError('device/forbidden', `Device '${request.deviceId}' not found or access denied.`, {
        reason: `Device '${request.deviceId}' not found or access denied.`,
      })
    }
    if (!isPathWithinRoots(device.platform, device.roots, request.remoteRoot)) {
      throw new RemoteError(
        'device/root-denied',
        `Remote root '${request.remoteRoot}' is not within authorized roots of device '${request.deviceId}'.`,
        { reason: `Remote root '${request.remoteRoot}' is not within authorized roots of device '${request.deviceId}'.` },
      )
    }

    const placeholderDir = join(resolveDshHome(), 'device-workspaces', randomUUID())
    await mkdir(placeholderDir, { recursive: true })
    const title = request.title?.trim() || defaultRemoteTitle(request.remoteRoot)
    const workspace = await registry.create(placeholderDir, title)
    const peerId = this.ctx.invocation?.peer.id
    this.ctx.emit('api-workspace/created', {
      workspaceId: workspace.id,
      ...(peerId === undefined ? {} : { peerId }),
    })

    try {
      const binding = await this.ctx.deviceHub.bindWorkspace({
        workspaceId: workspace.id,
        deviceId: devId,
        remoteRoot: request.remoteRoot,
        ownerAccountId: caller.id,
      })
      return {
        workspaceId: binding.workspaceId,
        deviceId: binding.deviceId,
        deviceName: device.deviceName,
        remoteRoot: binding.remoteRoot,
        ownerAccountId: binding.ownerAccountId,
        platform: binding.platform,
        online: this.ctx.deviceHub.isDeviceOnline(devId),
        createdAt: binding.createdAt,
      }
    } catch (err: unknown) {
      try {
        await registry.delete(workspace.id)
      } catch (cleanupErr) {
        void cleanupErr
      }
      await rm(placeholderDir, { recursive: true, force: true })
      if (err instanceof DeviceError) throw toRemoteError(err, request.deviceId)
      throw err
    }
  }

  /**
   * Create a Pure Cloud Workspace with no local device binding (local filesystem
   * and shell tools are hidden automatically by `execution-router`).
   * @param title - optional display title for the cloud workspace.
   * @param signal - Client cancellation signal.
   * @returns newly created cloud workspace descriptor.
   */
  @Remote
  async createCloudWorkspace(
    title: string | undefined,
    signal: AbortSignal,
  ): Promise<CloudWorkspaceResult> {
    signal.throwIfAborted()
    this.requireCallerAccount()
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry) {
      throw new RemoteError('device/failed', 'Workspace registry is not available on this host.', {
        reason: 'Workspace registry is not available on this host.',
      })
    }
    const cloudDir = join(resolveDshHome(), 'cloud-workspaces', randomUUID())
    await mkdir(cloudDir, { recursive: true })
    const workspaceTitle = title?.trim() || 'Cloud workspace'
    const workspace = await registry.create(cloudDir, workspaceTitle)
    const peerId = this.ctx.invocation?.peer.id
    this.ctx.emit('api-workspace/created', {
      workspaceId: workspace.id,
      ...(peerId === undefined ? {} : { peerId }),
    })
    return {
      workspaceId: workspace.id,
      title: workspace.title,
      path: workspace.path,
    }
  }

  /**
   * List workspace-to-device bindings owned by the signed-in account, enriched
   * with live device status so the Client sidebar can distinguish Cloud
   * workspaces from Paired Device workspaces without leaking other accounts' paths.
   * @returns enriched workspace binding rows belonging to the caller.
   */
  @Remote
  listWorkspaceBindings(): DeviceWorkspaceBindingRow[] {
    const caller = this.requireCallerAccount()
    return this.ctx.deviceHub.listWorkspaceBindings(caller.id).map((binding) => {
      const device = this.ctx.deviceHub.getDevice(binding.deviceId)
      return {
        workspaceId: binding.workspaceId,
        deviceId: binding.deviceId,
        ...(device !== undefined ? { deviceName: device.deviceName } : {}),
        remoteRoot: binding.remoteRoot,
        ownerAccountId: binding.ownerAccountId,
        platform: binding.platform,
        online: this.ctx.deviceHub.isDeviceOnline(binding.deviceId),
        createdAt: binding.createdAt,
      }
    })
  }

  /**
   * Remove the device binding from a workspace owned by the signed-in account
   * (or any workspace when invoked by a host administrator).
   * @param workspaceId - workspace id to unbind.
   * @param signal - Client cancellation signal.
   * @returns true when an existing binding was removed.
   */
  @Remote
  async unbindWorkspace(workspaceId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    const caller = this.requireCallerAccount()
    const wsId = WorkspaceId(workspaceId)
    const existing = this.ctx.deviceHub.getWorkspaceBinding(wsId)
    if (!existing) return false
    if (!caller.admin && existing.ownerAccountId !== caller.id) {
      throw new RemoteError(
        'device/forbidden',
        `Workspace '${workspaceId}' device binding belongs to another account.`,
        { reason: `Workspace '${workspaceId}' device binding belongs to another account.` },
      )
    }
    return await this.ctx.deviceHub.unbindWorkspace(wsId)
  }

  private notifyFollowers(): void {
    for (const listener of [...this.statusListeners]) {
      listener()
    }
  }

  private requireCallerAccount(): ResolvedCallerAccount {
    const identity = this.ctx.get('identity')
    if (!identity) return { id: LOCAL_OWNER_FALLBACK, admin: true }
    const signed = identity.currentAccount()
    if (!signed) {
      throw new RemoteError('device/unauthorized', 'Sign in is required to manage paired devices.', {
        reason: 'Sign in is required to manage paired devices.',
      })
    }
    return { id: String(signed.id), admin: signed.admin }
  }
}
