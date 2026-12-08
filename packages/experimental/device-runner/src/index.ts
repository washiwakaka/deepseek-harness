/**
 * Cordis plugin entry point for `@deepseek-ai/dsh-experimental-device-runner`.
 * Mounts {@link DeviceRunnerService} to load or pair `0600` credentials and
 * maintain the outbound reverse tunnel to the cloud host.
 * @module @deepseek-ai/dsh-experimental-device-runner
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { DeviceError } from '@deepseek-ai/dsh-experimental-device-protocol'
import { loadRunnerConfig, resolveRunnerConfigPath } from './config.ts'
import type { DeviceRunnerStoredConfig } from './config.ts'
import { DeviceRunner, pairDeviceWithHub } from './runner.ts'

/** Configuration for mounting {@link DeviceRunnerService} inside a Cordis profile. */
export interface DeviceRunnerPluginConfig {
  /** Path to the `0600` runner credential JSON file. Defaults to `$DSH_RUNNER_CONFIG` or `~/.dsh-runner/config.json`. */
  configPath?: string
  /** Optional cloud hub URL used for initial pairing when no credential file exists yet. */
  hubUrl?: string
  /** Optional one-time pairing code used for initial pairing when no credential file exists yet. */
  pairingCode?: string
  /** Optional display name used during initial pairing. */
  deviceName?: string
  /** Authorized local root directories used during initial pairing. */
  roots?: string[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Local device runner Cordis service when mounted via a runner profile. */
    deviceRunner: DeviceRunnerService
  }
}

/**
 * Cordis service wrapping {@link DeviceRunner} so developers can launch the
 * local runner through a supported `dsh` profile without bespoke bin wrappers.
 */
export class DeviceRunnerService extends Service {
  static readonly inject = []

  static readonly Config: z<DeviceRunnerPluginConfig> = z.object({
    configPath: z.string().description('Path to runner credentials JSON file'),
    hubUrl: z.string().description('Cloud hub HTTP/HTTPS base URL for initial pairing'),
    pairingCode: z.string().description('One-time pairing code issued by the cloud host'),
    deviceName: z.string().description('Human-readable device label'),
    roots: z.array(z.string()).description('Authorized local root directories'),
  })

  private runner: DeviceRunner | undefined

  constructor(
    ctx: Context,
    private readonly config: DeviceRunnerPluginConfig,
  ) {
    super(ctx, 'deviceRunner')
  }

  /** Active underlying {@link DeviceRunner} instance once initialized. */
  get instance(): DeviceRunner | undefined {
    return this.runner
  }

  /** Load or pair credentials, start the reverse tunnel, and register teardown. */
  async [Service.init](): Promise<void> {
    const configPath = resolveRunnerConfigPath(this.config.configPath)
    const stored = await this.resolveStoredConfig(configPath)
    const runner = new DeviceRunner({ config: stored })
    this.runner = runner
    await runner.start()

    this.ctx.effect(() => async () => {
      this.runner = undefined
      await runner.stop()
    }, 'deviceRunner: stop tunnel')
  }

  private async resolveStoredConfig(configPath: string): Promise<DeviceRunnerStoredConfig> {
    const wantsPair = Boolean(this.config.hubUrl && this.config.pairingCode)
    if (!wantsPair) {
      const existing = await loadRunnerConfig(configPath)
      if (existing) return existing
    }

    const roots = this.config.roots ?? []
    if (!this.config.hubUrl || !this.config.pairingCode || roots.length === 0) {
      throw new DeviceError(
        `Runner credentials not found at '${configPath}'. Supply hubUrl, pairingCode, and roots to pair first.`,
        'DEVICE_PAIRING_INVALID',
      )
    }
    return await pairDeviceWithHub({
      hubUrl: this.config.hubUrl,
      pairingCode: this.config.pairingCode,
      roots: roots.map(path => ({ path })),
      ...(this.config.deviceName !== undefined ? { deviceName: this.config.deviceName } : {}),
      configPath,
    })
  }
}

export default DeviceRunnerService
