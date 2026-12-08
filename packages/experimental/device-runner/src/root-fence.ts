/**
 * Hard local root-directory boundary enforcement for the device runner.
 * Every filesystem and subprocess path is canonicalized through `realpath`
 * (including absent leaf paths via deepest existing ancestor) and verified
 * against the developer's authorized root whitelist before execution.
 * @module @deepseek-ai/dsh-experimental-device-runner/root-fence
 */

import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  DeviceError,
  isPathWithinRoots,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DevicePlatform, DeviceRootInfo } from '@deepseek-ai/dsh-experimental-device-protocol'

/**
 * Canonicalize one candidate path via `realpath`, walking up to its deepest
 * existing ancestor when creating a new file or nested directory so symlink
 * escapes in any ancestor are caught before creation.
 * @param candidate - absolute or relative path.
 * @param baseDir - base directory for resolving relative paths.
 * @param realpathFn - optional `realpath` implementation (defaults to `node:fs/promises` `realpath`).
 * @returns canonical absolute path with symlinks resolved.
 */
export async function canonicalizeCandidatePath(
  candidate: string,
  baseDir?: string,
  realpathFn: (p: string) => Promise<string> = realpath,
): Promise<string> {
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(baseDir ?? process.cwd(), candidate)
  let current = abs
  const missing: string[] = []
  while (true) {
    try {
      const resolved = await realpathFn(current)
      return missing.length === 0 ? resolved : join(resolved, ...missing.reverse())
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = dirname(current)
      if (parent === current) throw err
      missing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Canonicalize and validate an initial list of authorized root directories.
 * Every root must exist and be a directory on the local filesystem.
 * @param roots - user-supplied root entries.
 * @returns canonicalized root entries.
 */
export async function canonicalizeAuthorizedRoots(roots: readonly DeviceRootInfo[]): Promise<DeviceRootInfo[]> {
  if (roots.length === 0) {
    throw new DeviceError('Device runner requires at least one authorized root directory.', 'DEVICE_ROOT_DENIED')
  }
  const result: DeviceRootInfo[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    const canonical = await realpath(resolve(root.path))
    const info = await stat(canonical)
    if (!info.isDirectory()) {
      throw new DeviceError(`Authorized root '${root.path}' is not a directory.`, 'DEVICE_ROOT_DENIED')
    }
    if (!seen.has(canonical)) {
      seen.add(canonical)
      result.push({
        path: canonical,
        label: root.label ?? basename(canonical),
      })
    }
  }
  return result
}

/**
 * Immutable root fence enforcing that every path accessed by remote RPCs
 * stays strictly inside one of the runner's authorized local roots.
 */
export class RunnerRootFence {
  constructor(
    readonly platform: DevicePlatform,
    readonly roots: readonly DeviceRootInfo[],
  ) {}

  /**
   * Canonicalize `candidate` and assert it resides within an authorized root.
   * @param candidate - path requested by a remote RPC.
   * @param cwd - optional working directory for relative paths.
   * @returns canonical authorized path.
   * @throws {DeviceError} with code `DEVICE_ROOT_DENIED` when outside all authorized roots.
   */
  async assertAuthorized(candidate: string, cwd?: string): Promise<string> {
    const firstRoot = this.roots[0]
    if (!firstRoot) {
      throw new DeviceError('Runner has no authorized roots configured.', 'DEVICE_ROOT_DENIED')
    }
    const base = cwd ?? firstRoot.path
    const canonical = await canonicalizeCandidatePath(candidate, base)
    if (!isPathWithinRoots(this.platform, this.roots, canonical)) {
      throw new DeviceError(
        `Access denied: '${candidate}' resolves outside authorized device roots.`,
        'DEVICE_ROOT_DENIED',
      )
    }
    return canonical
  }

  /**
   * Verify `candidate` resides within an authorized root WITHOUT following a final
   * symlink component (for `fs.lstat`), while still canonicalizing every ancestor.
   * @param candidate - path requested by `fs.lstat`.
   * @param cwd - optional working directory for relative paths.
   * @returns authorized path preserving any final symlink component.
   * @throws {DeviceError} with code `DEVICE_ROOT_DENIED` when outside all authorized roots.
   */
  async assertAuthorizedWithoutFollowingLeaf(candidate: string, cwd?: string): Promise<string> {
    const firstRoot = this.roots[0]
    if (!firstRoot) {
      throw new DeviceError('Runner has no authorized roots configured.', 'DEVICE_ROOT_DENIED')
    }
    const base = cwd ?? firstRoot.path
    const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate)
    const parent = dirname(abs)
    const leaf = basename(abs)
    const canonicalParent = await canonicalizeCandidatePath(parent)
    const pathWithoutLeafFollow = parent === abs ? canonicalParent : join(canonicalParent, leaf)
    if (!isPathWithinRoots(this.platform, this.roots, pathWithoutLeafFollow)) {
      throw new DeviceError(
        `Access denied: '${candidate}' lies outside authorized device roots.`,
        'DEVICE_ROOT_DENIED',
      )
    }
    return pathWithoutLeafFollow
  }
}
