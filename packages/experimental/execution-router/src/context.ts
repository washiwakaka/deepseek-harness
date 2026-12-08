/**
 * `AsyncLocalStorage`-backed execution route context and routing provider
 * exports for `@deepseek-ai/dsh-experimental-execution-router/context`.
 * @module @deepseek-ai/dsh-experimental-execution-router/context
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { DeviceWorkspaceBinding } from '@deepseek-ai/dsh-experimental-device-hub'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'

/** Default local-only tools hidden automatically in pure cloud workspaces. */
export const DEFAULT_LOCAL_ONLY_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'bash',
  'pwsh',
  'terminal',
  'device_mcp_list',
  'device_mcp_call',
] as const

/** Default mutating or command-execution tools hard-denied for non-owner collaboration guests. */
export const DEFAULT_GUEST_FORBIDDEN_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
  'terminal',
  'device_mcp_call',
] as const

/** Active execution target bound to the current async call chain. */
export interface ExecutionRouteContext {
  /** Workspace id when resolved for the active session. */
  readonly workspaceId?: WorkspaceId | undefined
  /** Device binding when the workspace executes on a paired developer machine. */
  readonly binding?: DeviceWorkspaceBinding | undefined
  /**
   * Cloud host placeholder directory paths (e.g. `session.header.cwd` or
   * `workspace.path`) that should be rewritten to `binding.remoteRoot` when
   * passed as `cwd` or target path by host tools.
   */
  readonly placeholderRoots?: readonly string[] | undefined
}

const routeStorage = new AsyncLocalStorage<ExecutionRouteContext>()

/**
 * Run `fn` with `route` bound to the current async execution chain so
 * `RoutingFileSystem`, `RoutingSubprocessRuntime`, and `RoutingSandboxProvider`
 * dispatch calls to the matching paired device without altering core tool signatures.
 * @param route - resolved workspace/device binding for the active tool call.
 * @param fn - async or synchronous callback executed within the bound route.
 * @returns the return value of `fn`.
 */
export function runWithExecutionRoute<T>(route: ExecutionRouteContext, fn: () => T): T {
  return routeStorage.run(route, fn)
}

/**
 * Inspect the execution route bound to the current async call chain, if any.
 * @returns active {@link ExecutionRouteContext} or `undefined` outside a routed tool call.
 */
export function currentExecutionRoute(): ExecutionRouteContext | undefined {
  return routeStorage.getStore()
}

/**
 * Rewrite a cloud placeholder directory path (or a child path under it) to the
 * active paired device's `remoteRoot`.
 * @param candidate - path or working directory supplied by a host tool.
 * @param route - active execution route carrying `binding` and `placeholderRoots`.
 * @returns rewritten path on the paired device, or `candidate` unchanged.
 */
export function remapPlaceholderPath(candidate: string, route: ExecutionRouteContext | undefined): string {
  const binding = route?.binding
  const placeholders = route?.placeholderRoots
  if (!binding || !placeholders || placeholders.length === 0) {
    return candidate
  }
  const trimmedCandidate = candidate.replace(/\/+$/, '')
  for (const raw of placeholders) {
    const placeholder = raw.replace(/\/+$/, '')
    if (placeholder.length === 0 || placeholder === binding.remoteRoot.replace(/\/+$/, '')) {
      continue
    }
    if (trimmedCandidate === placeholder) {
      return binding.remoteRoot
    }
    if (candidate.startsWith(`${placeholder}/`)) {
      const remoteBase = binding.remoteRoot.replace(/\/+$/, '')
      return `${remoteBase}${candidate.slice(placeholder.length)}`
    }
  }
  return candidate
}
