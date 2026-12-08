/**
 * Routing `FileSystem` service (`ctx.fs`): delegates to a paired developer
 * device when the active async context carries a {@link DeviceWorkspaceBinding}
 * (or when a direct host caller such as `workspace-files` targets a bound
 * device workspace's placeholder directory), and enforces `sandboxPolicy` on
 * the isolated host `LocalFileSystem` fallback otherwise.
 * @module @deepseek-ai/dsh-experimental-execution-router/routing-fs
 */

import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { FileSystem, FsError } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsMoveOutcome,
  FsPathInfo,
  FsTarget,
  FsVersion,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-experimental-identity'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-workspace'
import type { DeviceHubService } from '@deepseek-ai/dsh-experimental-device-hub'
import type { DeviceFileSystemAdapter } from '@deepseek-ai/dsh-experimental-device-hub/internal'
import { DeviceError, containsPlatformPath } from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceId, DevicePlatform } from '@deepseek-ai/dsh-experimental-device-protocol'
import { currentExecutionRoute, remapPlaceholderPath } from './context.ts'
import type { ExecutionRouteContext } from './context.ts'

const MAX_TRACKED_REMOTE_TARGETS = 4096

/**
 * Resolve the host platform flavor used for cross-platform path containment checks.
 * @param platform - Node `process.platform` string (defaults to current host).
 * @returns normalized {@link DevicePlatform}.
 */
export function hostPlatform(platform: NodeJS.Platform = process.platform): DevicePlatform {
  return platform === 'win32' ? 'win32' : 'linux'
}

/**
 * Canonicalize a host path via `realpath` on its deepest existing ancestor.
 * @param candidate - host filesystem path.
 * @param realpathFn - optional `realpath` implementation.
 * @returns canonical absolute path.
 */
export async function canonicalizeHostPath(
  candidate: string,
  realpathFn: (p: string) => Promise<string> = realpath,
): Promise<string> {
  let current = resolve(candidate)
  const missing: string[] = []
  while (true) {
    try {
      const resolved = await realpathFn(current)
      return missing.length === 0 ? resolved : join(resolved, ...missing.reverse())
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = dirname(current)
      if (parent === current) return current
      missing.push(basename(current))
      current = parent
    }
  }
}

function hasRemoteInvocation(ctx: Context): boolean {
  let cursor: object | null = ctx
  while (cursor !== null) {
    const desc = Object.getOwnPropertyDescriptor(cursor, 'invocation')
    if (desc !== undefined) {
      return desc.value !== undefined
    }
    cursor = Object.getPrototypeOf(cursor) as object | null
  }
  return false
}

/**
 * Per-call routing `FileSystem` provider registered as `ctx.fs`.
 */
export class RoutingFileSystem extends FileSystem {
  static readonly inject = ['deviceHub']

  private readonly localCtx = new Context()
  private readonly adapters = new Map<DeviceId, DeviceFileSystemAdapter>()
  private readonly targetDevices = new Map<string, { readonly deviceId: DeviceId; readonly ownerAccountId: string }>()
  /** Maximum number of remote target keys remembered for direct non-ALS lookups. */
  maxTrackedRemoteTargets = MAX_TRACKED_REMOTE_TARGETS

  /** Initialize the private host-local fallback `LocalFileSystem` and bind disposal. */
  async [Service.init](): Promise<void> {
    await this.localCtx.plugin(LocalFileSystem)
    this.ctx.effect(() => async () => {
      this.adapters.clear()
      this.targetDevices.clear()
      await this.localCtx.fiber.dispose()
    }, 'routing-fs: dispose fallback')
  }

  override get sandboxMode(): SandboxMode | undefined {
    const remote = this.activeRemote()
    if (remote) return remote.sandboxMode
    return this.ctx.get('sandboxPolicy')?.defaultMode ?? this.localCtx.fs.sandboxMode
  }

  override watch(
    target: FsTarget,
    changed: (error?: Error) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>> {
    const remote = this.remoteForTarget(target)
    return remote ? remote.watch(target, changed, signal) : this.localCtx.fs.watch(target, changed, signal)
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const route = currentExecutionRoute() ?? this.resolveDirectPlaceholderRoute(path, opts?.cwd)
    if (!route?.binding) {
      return await this.localCtx.fs.resolve(path, opts)
    }
    const remote = this.adapterFor(route.binding.deviceId)
    const mappedPath = remapPlaceholderPath(path, route)
    const mappedOpts = opts?.cwd !== undefined
      ? { ...opts, cwd: remapPlaceholderPath(opts.cwd, route) }
      : opts
    const target = await remote.resolve(mappedPath, mappedOpts)
    this.rememberRemoteTarget(target.targetKey, route.binding.deviceId, route.binding.ownerAccountId)
    return target
  }

  override processPath(target: FsTarget): string {
    const remote = this.remoteForTarget(target)
    return remote ? remote.processPath(target) : this.localCtx.fs.processPath(target)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    const remote = this.activeRemote()
    return remote
      ? remote.processPathFromHostPath(hostPath)
      : this.localCtx.fs.processPathFromHostPath(hostPath)
  }

  override fileUrl(target: FsTarget): string {
    const remote = this.remoteForTarget(target)
    return remote ? remote.fileUrl(target) : this.localCtx.fs.fileUrl(target)
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const remote = this.remoteForTarget(parent) ?? this.remoteForTarget(child)
    return remote ? remote.contains(parent, child) : this.localCtx.fs.contains(parent, child)
  }

  override stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const remote = this.remoteForTarget(target)
    return remote ? remote.stat(target, signal) : this.localCtx.fs.stat(target, signal)
  }

  override lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const route = currentExecutionRoute() ?? this.resolveDirectPlaceholderRoute(path, opts?.cwd)
    if (!route?.binding) {
      return this.localCtx.fs.lstat(path, opts, signal)
    }
    const remote = this.adapterFor(route.binding.deviceId)
    const mappedPath = remapPlaceholderPath(path, route)
    const mappedOpts = opts?.cwd !== undefined
      ? { ...opts, cwd: remapPlaceholderPath(opts.cwd, route) }
      : opts
    return remote.lstat(mappedPath, mappedOpts, signal)
  }

  override readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const remote = this.remoteForTarget(target)
    return remote ? remote.readText(target, signal) : this.localCtx.fs.readText(target, signal)
  }

  override streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const remote = this.remoteForTarget(target)
    return remote ? remote.streamText(target, signal) : this.localCtx.fs.streamText(target, signal)
  }

  override readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const remote = this.remoteForTarget(target)
    return remote
      ? remote.readBytes(target, signal, maxBytes)
      : this.localCtx.fs.readBytes(target, signal, maxBytes)
  }

  override readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const remote = this.remoteForTarget(target)
    return remote
      ? remote.readByteRange(target, range, signal)
      : this.localCtx.fs.readByteRange(target, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const activeBinding = currentExecutionRoute()?.binding
    const entry = activeBinding
      ? { deviceId: activeBinding.deviceId, ownerAccountId: activeBinding.ownerAccountId }
      : this.lookupTrackedRemote(target.targetKey)
    if (entry === undefined) {
      return await this.localCtx.fs.listDir(target, signal)
    }
    const entries = await this.adapterFor(entry.deviceId).listDir(target, signal)
    for (const child of entries) {
      this.rememberRemoteTarget(child.target.targetKey, entry.deviceId, entry.ownerAccountId)
    }
    return entries
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const remote = this.remoteForTarget(target)
    if (remote) {
      return await remote.writeText(target, content, expected, signal, sandboxPolicy)
    }
    await this.assertLocalSandboxWriteAllowed(target, sandboxPolicy)
    return await this.localCtx.fs.writeText(target, content, expected, signal, sandboxPolicy)
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const remote = this.remoteForTarget(target)
    if (remote) {
      return await remote.writeBytes(target, data, expected, signal, sandboxPolicy)
    }
    await this.assertLocalSandboxWriteAllowed(target, sandboxPolicy)
    return await this.localCtx.fs.writeBytes(target, data, expected, signal, sandboxPolicy)
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const remote = this.remoteForTarget(target)
    if (remote) {
      return await remote.editText(target, edit, expected, signal, sandboxPolicy)
    }
    await this.assertLocalSandboxWriteAllowed(target, sandboxPolicy)
    return await this.localCtx.fs.editText(target, edit, expected, signal, sandboxPolicy)
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const remote = this.remoteForTarget(target)
    if (remote) {
      return await remote.patchText(target, hunks, expected, signal, sandboxPolicy)
    }
    await this.assertLocalSandboxWriteAllowed(target, sandboxPolicy)
    return await this.localCtx.fs.patchText(target, hunks, expected, signal, sandboxPolicy)
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const remote = this.remoteForTarget(target)
    if (remote) {
      return await remote.deleteFile(target, expected, signal, sandboxPolicy)
    }
    await this.assertLocalSandboxWriteAllowed(target, sandboxPolicy)
    return await this.localCtx.fs.deleteFile(target, expected, signal, sandboxPolicy)
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[]
      expectedSource?: { version: FsVersion }
      expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const remote = this.remoteForTarget(source) ?? this.remoteForTarget(destination)
    if (remote) {
      return await remote.moveFile(source, destination, options, signal, sandboxPolicy)
    }
    await this.assertLocalSandboxWriteAllowed(source, sandboxPolicy)
    await this.assertLocalSandboxWriteAllowed(destination, sandboxPolicy)
    return await this.localCtx.fs.moveFile(source, destination, options, signal, sandboxPolicy)
  }

  private adapterFor(deviceId: DeviceId): DeviceFileSystemAdapter {
    let adapter = this.adapters.get(deviceId)
    if (!adapter) {
      const hub: DeviceHubService = this.ctx.deviceHub
      adapter = hub.createFileSystemAdapter(deviceId)
      this.adapters.set(deviceId, adapter)
    }
    return adapter
  }

  private activeRemote(): DeviceFileSystemAdapter | undefined {
    const binding = currentExecutionRoute()?.binding
    if (!binding) return undefined
    return this.adapterFor(binding.deviceId)
  }

  private lookupTrackedRemote(targetKey: string): { readonly deviceId: DeviceId; readonly ownerAccountId: string } | undefined {
    const entry = this.targetDevices.get(targetKey)
    if (entry === undefined) return undefined
    const identity = this.ctx.get('identity')
    if (identity) {
      const caller = identity.currentAccount()
      if (!caller || caller.id !== entry.ownerAccountId) return undefined
    }
    return entry
  }

  private remoteForTarget(target: FsTarget): DeviceFileSystemAdapter | undefined {
    const active = this.activeRemote()
    if (active) return active
    const entry = this.lookupTrackedRemote(target.targetKey)
    if (entry === undefined) return undefined
    return this.adapterFor(entry.deviceId)
  }

  private rememberRemoteTarget(targetKey: string, deviceId: DeviceId, ownerAccountId: string): void {
    if (this.targetDevices.size >= this.maxTrackedRemoteTargets && !this.targetDevices.has(targetKey)) {
      for (const oldest of this.targetDevices.keys()) {
        this.targetDevices.delete(oldest)
        break
      }
    }
    this.targetDevices.set(targetKey, { deviceId, ownerAccountId })
  }

  private resolveDirectPlaceholderRoute(path: string, cwd: string | undefined): ExecutionRouteContext | undefined {
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry) return undefined
    const identity = this.ctx.get('identity')
    const caller = identity ? identity.currentAccount() : undefined
    const platform = hostPlatform()
    for (const ws of registry.list()) {
      const binding = this.ctx.deviceHub.getWorkspaceBinding(ws.id)
      if (!binding) continue
      const matchesCwd = cwd !== undefined && containsPlatformPath(platform, ws.path, cwd)
      const matchesPath = containsPlatformPath(platform, ws.path, path)
      if (!matchesCwd && !matchesPath) continue
      if (identity && (!caller || binding.ownerAccountId !== caller.id)) {
        // Host-internal session creation (`SessionAgentController.canonical`) resolves
        // the exact workspace placeholder root without a Remote invocation to record
        // `SessionHeader.cwd` on the cloud host. Keep all Remote calls, subpaths, and
        // mismatched callers strictly fail-closed.
        if (!hasRemoteInvocation(this.ctx) && !caller && cwd === undefined && path === ws.path) {
          return undefined
        }
        throw new DeviceError(
          `Access denied: workspace '${ws.id}' is bound to another account's paired device.`,
          'DEVICE_ACCESS_DENIED',
        )
      }
      if (!this.ctx.deviceHub.isDeviceOnline(binding.deviceId)) {
        throw new DeviceError(
          `Paired device '${binding.deviceId}' is currently offline.`,
          'DEVICE_OFFLINE',
        )
      }
      return {
        workspaceId: ws.id,
        binding,
        placeholderRoots: [ws.path],
      }
    }
    return undefined
  }

  private async assertLocalSandboxWriteAllowed(
    target: FsTarget,
    sandboxPolicy: SandboxExecutionPolicy | undefined,
  ): Promise<void> {
    const policy = sandboxPolicy ?? this.ctx.get('sandboxPolicy')?.resolve()
    if (!policy) return
    if (policy.mode === 'read-only') {
      throw new FsError('Write denied: sandbox policy is read-only.', 'FS_SANDBOX_DENIED')
    }
    if (policy.mode !== 'workspace-write') return
    const platform = hostPlatform()
    const canonicalTarget = await canonicalizeHostPath(this.localCtx.fs.processPath(target))
    for (const root of writableRoots(policy)) {
      const canonicalRoot = await canonicalizeHostPath(root)
      if (containsPlatformPath(platform, canonicalRoot, canonicalTarget)) {
        return
      }
    }
    throw new FsError(
      `Write denied: '${canonicalTarget}' is outside workspace root '${policy.workspaceRoot}'.`,
      'FS_SANDBOX_DENIED',
    )
  }
}
