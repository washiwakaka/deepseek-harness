/**
 * Routing `SandboxProvider` service (`ctx.sandbox`): skips host-OS confinement
 * wrapping when dispatching to a remote paired developer device (which enforces
 * its own root fence and local OS rules), and delegates host-local calls to an
 * isolated `LocalSandboxProvider`.
 * @module @deepseek-ai/dsh-experimental-execution-router/routing-sandbox
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import { currentExecutionRoute } from './context.ts'

/**
 * Per-call routing `SandboxProvider` provider registered as `ctx.sandbox`.
 */
export class RoutingSandboxProvider extends SandboxProvider {
  static readonly inject = []

  private readonly localCtx = new Context()

  /** Initialize the private host-local fallback sandbox provider and bind disposal. */
  async [Service.init](): Promise<void> {
    await this.localCtx.plugin(LocalSandboxProvider)
    this.ctx.effect(() => async () => {
      await this.localCtx.fiber.dispose()
    }, 'routing-sandbox: dispose fallback')
  }

  override async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    signal?.throwIfAborted()
    if (currentExecutionRoute()?.binding) {
      return {
        argv: [...argv],
        enforcement: 'partial',
        denialSignatures: ['DEVICE_ROOT_DENIED', 'FS_SANDBOX_DENIED'],
        runnerFailureRules: [],
      }
    }
    return await this.localCtx.sandbox.confine(argv, policy, signal)
  }
}
