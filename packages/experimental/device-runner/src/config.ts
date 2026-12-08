/**
 * Runner local credential and authorized-roots configuration persisted on disk
 * with `0600` permissions (`~/.dsh-runner/config.json` by default).
 * @module @deepseek-ai/dsh-experimental-device-runner/config
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { DeviceRootInfoSchema } from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceRootInfo } from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceMcpServerConfig } from './mcp-relay.ts'

/** Persisted local runner credentials and authorized root directories. */
export interface DeviceRunnerStoredConfig {
  readonly hubUrl: string
  readonly tunnelPath: string
  readonly deviceId: string
  readonly deviceToken: string
  readonly deviceName: string
  readonly ownerAccountId: string
  readonly roots: DeviceRootInfo[]
  readonly mcpServers?: Readonly<Record<string, DeviceMcpServerConfig>> | undefined
}

const McpServerConfigSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
})

const StoredConfigSchema = z.object({
  hubUrl: z.url(),
  tunnelPath: z.string().min(1),
  deviceId: z.string().min(1),
  deviceToken: z.string().min(1),
  deviceName: z.string().min(1),
  ownerAccountId: z.string().min(1),
  roots: z.array(DeviceRootInfoSchema).min(1),
  mcpServers: z.record(z.string().min(1), McpServerConfigSchema).optional(),
})

/**
 * Resolve the default path for runner credentials (`$DSH_RUNNER_CONFIG` or `~/.dsh-runner/config.json`).
 * @param override - explicit config file path override.
 * @returns absolute file path.
 */
export function resolveRunnerConfigPath(override?: string): string {
  if (override && override.trim().length > 0) return override
  const fromEnv = process.env['DSH_RUNNER_CONFIG']
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv
  return join(homedir(), '.dsh-runner', 'config.json')
}

/**
 * Read and validate persisted runner credentials from disk.
 * @param configPath - path to the runner JSON file.
 * @returns validated config or `undefined` when the file does not exist.
 */
export async function loadRunnerConfig(configPath: string): Promise<DeviceRunnerStoredConfig | undefined> {
  try {
    const raw = await readFile(configPath, 'utf8')
    return StoredConfigSchema.parse(JSON.parse(raw))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

/**
 * Atomically persist runner credentials to disk with `0600` permissions so the
 * bearer token is unreadable by other OS users.
 * @param configPath - target file path.
 * @param config - runner credentials and authorized roots to persist.
 */
export async function saveRunnerConfig(configPath: string, config: DeviceRunnerStoredConfig): Promise<void> {
  const validated = StoredConfigSchema.parse(config)
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 })
  const tmp = `${configPath}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmp, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, configPath)
}
