/** Per-profile persisted ownership ledger for user-installed plugin bundles. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { PluginManagerError } from './error.ts'

/** Persisted filename under the profile directory holding bundle-to-owner mappings. */
export const PLUGIN_OWNERS_FILENAME = join('.plugin-manager', 'owners.json')

interface PersistedOwners {
  version: 1
  owners: Record<string, string>
}

/**
 * Resolve the path of the profile's bundle-ownership ledger.
 * @param profileDir - profile directory path.
 * @returns absolute path to `owners.json`.
 */
export function ownersFilePath(profileDir: string): string {
  return join(profileDir, PLUGIN_OWNERS_FILENAME)
}

/**
 * Read the persisted bundle ownership map for a profile.
 * @param profileDir - profile directory path.
 * @returns map from bundle package name to owner account id; empty when the ledger does not exist yet.
 * @throws {PluginManagerError} when an existing ledger cannot be read or parsed.
 */
export function readBundleOwners(profileDir: string): Map<string, string> {
  const path = ownersFilePath(profileDir)
  if (!existsSync(path)) return new Map()
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof raw !== 'object' || raw === null) {
      throw new Error('bundle owners ledger must be a JSON object')
    }
    const entries = Reflect.get(raw, 'owners')
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) {
      throw new Error('bundle owners ledger must contain an owners map')
    }
    const result = new Map<string, string>()
    for (const [bundle, owner] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof owner === 'string' && owner.length > 0) result.set(bundle, owner)
    }
    return result
  } catch (error) {
    throw new PluginManagerError(
      `cannot read bundle owners ledger: ${error instanceof Error ? error.message : String(error)}`,
      'PLUGIN_MANAGER_PROFILE_READ_FAILED',
      { cause: error },
    )
  }
}

/**
 * Atomically persist the full bundle ownership map for a profile.
 * @param profileDir - profile directory path.
 * @param owners - complete bundle-to-owner mapping.
 */
async function saveBundleOwners(profileDir: string, owners: ReadonlyMap<string, string>): Promise<void> {
  const sorted: Record<string, string> = {}
  for (const key of [...owners.keys()].sort()) {
    const value = owners.get(key)
    if (value !== undefined) sorted[key] = value
  }
  const payload: PersistedOwners = { version: 1, owners: sorted }
  await writeFileAtomic(ownersFilePath(profileDir), `${JSON.stringify(payload, undefined, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/**
 * Record or update the owner of one installed bundle in the profile ledger.
 * Callers must hold the profile manifest lock.
 * @param profileDir - profile directory path.
 * @param bundleName - installed bundle package name.
 * @param ownerId - stable account id of the owner.
 */
export async function writeBundleOwner(profileDir: string, bundleName: string, ownerId: string): Promise<void> {
  const owners = readBundleOwners(profileDir)
  if (owners.get(bundleName) === ownerId) return
  owners.set(bundleName, ownerId)
  await saveBundleOwners(profileDir, owners)
}

/**
 * Remove the persisted owner entry for one bundle when it is uninstalled or deselected.
 * Callers must hold the profile manifest lock.
 * @param profileDir - profile directory path.
 * @param bundleName - bundle package name to clear.
 */
export async function deleteBundleOwner(profileDir: string, bundleName: string): Promise<void> {
  const owners = readBundleOwners(profileDir)
  if (!owners.delete(bundleName)) return
  await saveBundleOwners(profileDir, owners)
}

/**
 * Extract the npm package name from an exact `<name>@<version>` pair (scoped or unscoped).
 * @param packageVersion - string formatted as `name@version` or `@scope/name@version`.
 * @returns package name, or `undefined` when no separator follows a non-empty name.
 */
export function packageNameFromVersion(packageVersion: string): string | undefined {
  const at = packageVersion.lastIndexOf('@')
  if (at <= 0) return undefined
  const name = packageVersion.slice(0, at)
  if (name === '' || name.startsWith('@') && !name.includes('/')) return undefined
  return name
}
