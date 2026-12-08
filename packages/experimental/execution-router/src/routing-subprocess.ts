/**
 * Routing `SubprocessRuntime` service (`ctx.subprocess`): delegates process
 * and interactive PTY execution to a paired developer device when either the
 * active async context carries a {@link DeviceWorkspaceBinding} or a direct
 * host caller (such as `workspace-files` search or `terminal-controller`)
 * targets an online device workspace owned by the current authenticated account.
 * @module @deepseek-ai/dsh-experimental-execution-router/routing-subprocess
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-experimental-identity'
import { SubprocessError, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle,
  SubprocessSpawnSpec,
  SubprocessTerminalEnvironment,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type {} from '@deepseek-ai/dsh-workspace'
import type { DeviceHubService } from '@deepseek-ai/dsh-experimental-device-hub'
import type { DeviceSubprocessAdapter } from '@deepseek-ai/dsh-experimental-device-hub/internal'
import { DeviceError, containsPlatformPath } from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceId } from '@deepseek-ai/dsh-experimental-device-protocol'
import { currentExecutionRoute, remapPlaceholderPath } from './context.ts'
import type { ExecutionRouteContext } from './context.ts'
import { hostPlatform } from './routing-fs.ts'

/** Configuration for {@link RoutingSubprocessRuntime}. */
export interface RoutingSubprocessConfig {
  /** Block interactive cloud host terminals in Pure Cloud Workspaces when `identity` is active. @default true */
  readonly hideLocalToolsInCloudWorkspaces?: boolean
}

/**
 * Per-call routing `SubprocessRuntime` provider registered as `ctx.subprocess`.
 */
export class RoutingSubprocessRuntime extends SubprocessRuntime {
  static readonly inject = ['deviceHub']

  private readonly localCtx = new Context()
  private readonly adapters = new Map<DeviceId, DeviceSubprocessAdapter>()
  private readonly hideLocalToolsInCloudWorkspaces: boolean

  constructor(ctx: Context, config: RoutingSubprocessConfig) {
    super(ctx)
    this.hideLocalToolsInCloudWorkspaces = config.hideLocalToolsInCloudWorkspaces !== false
  }

  /** Initialize the private host-local fallback `LocalSubprocessRuntime` and bind disposal. */
  async [Service.init](): Promise<void> {
    await this.localCtx.plugin(LocalSubprocessRuntime)
    this.ctx.effect(() => async () => {
      this.adapters.clear()
      await this.localCtx.fiber.dispose()
    }, 'routing-subprocess: dispose fallback')
  }

  override resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    const remote = this.activeRemote()
    return remote
      ? remote.resolveExecutable(command, env, signal)
      : this.localCtx.subprocess.resolveExecutable(command, env, signal)
  }

  override terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    const remote = this.activeRemote()
    return remote
      ? remote.terminalEnvironment(signal)
      : this.localCtx.subprocess.terminalEnvironment(signal)
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const route = currentExecutionRoute() ?? this.resolveDirectRoute(spec.cwd)
    if (!route?.binding) {
      return this.localCtx.subprocess.spawn(spec)
    }
    const remote = this.adapterFor(route.binding.deviceId)
    const mappedCwd = remapPlaceholderPath(spec.cwd, route)
    const mappedSpec = mappedCwd === spec.cwd ? spec : { ...spec, cwd: mappedCwd }
    return remote.spawn(mappedSpec)
  }

  override async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    const route = currentExecutionRoute() ?? this.resolveDirectRoute(spec.cwd)
    if (!route?.binding) {
      if (this.hideLocalToolsInCloudWorkspaces && this.ctx.get('identity') !== undefined) {
        throw new SubprocessError(
          'Interactive terminal is unavailable in a Pure Cloud Workspace (no paired local device attached).',
          'SUBPROCESS_PTY_UNAVAILABLE',
        )
      }
      return await this.localCtx.subprocess.spawnTerminal(spec)
    }
    const remote = this.adapterFor(route.binding.deviceId)
    const mappedCwd = remapPlaceholderPath(spec.cwd, route)
    let mappedArgv = spec.argv
    const hostIsWindows = hostPlatform() === 'win32'
    const remoteIsWindows = route.binding.platform === 'win32'
    if (hostIsWindows !== remoteIsWindows && spec.argv.length === 1) {
      const remoteEnv = await remote.terminalEnvironment(spec.signal)
      if (remoteEnv.defaultShell) {
        mappedArgv = [remoteEnv.defaultShell]
      }
    }
    return await remote.spawnTerminal({
      ...spec,
      argv: mappedArgv,
      cwd: mappedCwd,
    })
  }

  private activeRemote(): DeviceSubprocessAdapter | undefined {
    const binding = currentExecutionRoute()?.binding
    if (!binding) return undefined
    return this.adapterFor(binding.deviceId)
  }

  private adapterFor(deviceId: DeviceId): DeviceSubprocessAdapter {
    let adapter = this.adapters.get(deviceId)
    if (!adapter) {
      const hub: DeviceHubService = this.ctx.deviceHub
      adapter = hub.createSubprocessAdapter(deviceId)
      this.adapters.set(deviceId, adapter)
    }
    return adapter
  }

  private resolveDirectRoute(cwd: string): ExecutionRouteContext | undefined {
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry) return undefined
    const identity = this.ctx.get('identity')
    const caller = identity ? identity.currentAccount() : undefined
    const localPlatform = hostPlatform()
    for (const ws of registry.list()) {
      const binding = this.ctx.deviceHub.getWorkspaceBinding(ws.id)
      if (!binding) continue
      const matchesPlaceholder = containsPlatformPath(localPlatform, ws.path, cwd)
      const matchesRemoteRoot = containsPlatformPath(binding.platform, binding.remoteRoot, cwd)
      if (!matchesPlaceholder && !matchesRemoteRoot) continue
      if (identity && (!caller || binding.ownerAccountId !== caller.id)) {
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
}
