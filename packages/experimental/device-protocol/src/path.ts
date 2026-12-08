/**
 * Pure cross-platform path containment, authorization, and `file:` URI helpers
 * so a cloud Linux host can accurately inspect paths belonging to macOS, Linux,
 * or Windows runners without assuming the host's native `node:path` flavor.
 * @module @deepseek-ai/dsh-experimental-device-protocol/path
 */

import type { DevicePlatform, DeviceRootInfo } from './types.ts'

/**
 * Normalize slashes and strip redundant trailing separators for a target OS platform.
 * Preserves POSIX root `/` and Windows drive roots like `C:/`.
 * @param platform - operating system of the runner owning the path.
 * @param rawPath - absolute path string from the runner.
 * @returns canonical slash-normalized path without trailing slash except at root.
 */
export function normalizePlatformPath(platform: DevicePlatform, rawPath: string): string {
  if (platform === 'win32') {
    const slashed = rawPath.replace(/\\/g, '/')
    if (/^[a-zA-Z]:\/+$/.test(slashed)) {
      return `${slashed.charAt(0).toUpperCase()}:/`
    }
    const stripped = slashed.replace(/\/+$/, '')
    if (/^[a-zA-Z]:$/.test(stripped)) {
      return `${stripped.charAt(0).toUpperCase()}:/`
    }
    if (/^[a-zA-Z]:\//.test(stripped)) {
      return `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}`
    }
    return stripped
  }
  const stripped = rawPath.replace(/\/+$/, '')
  return stripped.length === 0 ? '/' : stripped
}

/**
 * Compare two normalized paths for containment (`child` is `parent` or strictly
 * inside `parent`), honoring Windows case-insensitivity and drive letters.
 * @param platform - operating system of the runner owning both paths.
 * @param parent - canonical directory path.
 * @param child - candidate path to test.
 * @returns true when `child` equals `parent` or is a descendant of `parent`.
 */
export function containsPlatformPath(platform: DevicePlatform, parent: string, child: string): boolean {
  const normParent = normalizePlatformPath(platform, parent)
  const normChild = normalizePlatformPath(platform, child)

  const cmpParent = platform === 'win32' ? normParent.toLowerCase() : normParent
  const cmpChild = platform === 'win32' ? normChild.toLowerCase() : normChild

  if (cmpChild === cmpParent) return true
  if (cmpParent.endsWith('/')) {
    return cmpChild.startsWith(cmpParent)
  }
  return cmpChild.startsWith(`${cmpParent}/`)
}

/**
 * Check whether a canonical path lies within at least one authorized runner root.
 * @param platform - operating system of the runner.
 * @param roots - list of authorized canonical roots exported by the runner.
 * @param candidate - canonical target path to check.
 * @returns true when `candidate` is contained by any authorized root.
 */
export function isPathWithinRoots(
  platform: DevicePlatform,
  roots: readonly DeviceRootInfo[],
  candidate: string,
): boolean {
  return roots.some(root => containsPlatformPath(platform, root.path, candidate))
}

/**
 * Encode an absolute path from a runner's execution world into a canonical `file:` URI.
 * @param platform - operating system of the runner.
 * @param targetPath - absolute path on the runner.
 * @returns encoded `file://` URI string.
 */
export function fileUrlForPlatformPath(platform: DevicePlatform, targetPath: string): string {
  const normalized = normalizePlatformPath(platform, targetPath)
  const encodeSegment = (seg: string): string =>
    encodeURIComponent(seg).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)

  if (platform === 'win32') {
    const driveMatch = /^([A-Z]:)(\/.*)$/.exec(normalized)
    if (driveMatch !== null && driveMatch[1] !== undefined && driveMatch[2] !== undefined) {
      const encodedRest = driveMatch[2]
        .split('/')
        .map(seg => (seg.length === 0 ? '' : encodeSegment(seg)))
        .join('/')
      return `file:///${driveMatch[1]}${encodedRest}`
    }
    const unc = normalized.replace(/^\/+/, '')
    const parts = unc.split('/').map(encodeSegment)
    return `file://${parts.join('/')}`
  }

  const encoded = normalized
    .split('/')
    .map(seg => (seg.length === 0 ? '' : encodeSegment(seg)))
    .join('/')
  return `file://${encoded.startsWith('/') ? encoded : `/${encoded}`}`
}
