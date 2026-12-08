/**
 * JSON-safe inputs, results, and RemoteError declarations for the experimental
 * `remote.device` Typert Remote.
 * @module @deepseek-ai/dsh-experimental-api-device/types
 */

import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Identity is loaded and nobody is signed in. */
    'device/unauthorized': { readonly reason: string }
    /** The caller does not own the requested paired device or workspace binding. */
    'device/forbidden': { readonly reason: string }
    /** The paired device is currently offline. */
    'device/offline': { readonly deviceId: string; readonly reason: string }
    /** The requested path lies outside the device's authorized root directories. */
    'device/root-denied': { readonly reason: string }
    /** The request failed validation or workspace registration. */
    'device/invalid-argument': { readonly reason: string }
    /** The device operation failed unexpectedly. */
    'device/failed': { readonly reason: string }
  }
}

/** One authorized root directory advertised by a paired device. */
export interface DeviceRootRow {
  readonly path: string
  readonly label?: string
}

/** Capabilities advertised by a paired device runner. */
export interface DeviceCapabilitiesRow {
  readonly fs: boolean
  readonly proc: boolean
  readonly shell: 'bash' | 'pwsh' | 'none'
  readonly bashPath?: string
  readonly pwshPath?: string
  readonly pty?: boolean
  readonly mcpServers?: readonly string[]
}

/** One paired developer device exposed to the Client UI. */
export interface DeviceInfoRow {
  readonly deviceId: string
  readonly ownerAccountId: string
  readonly deviceName: string
  readonly platform: 'darwin' | 'linux' | 'win32'
  readonly arch: string
  readonly runnerVersion: string
  readonly roots: readonly DeviceRootRow[]
  readonly capabilities: DeviceCapabilitiesRow
  readonly online: boolean
  readonly createdAt: number
  readonly lastSeenAt: number
}

/** One-time pairing ticket returned to the Client UI for pasting into the local runner. */
export interface DevicePairingCodeResult {
  readonly code: string
  readonly expiresAt: number
  readonly pairPath: string
  readonly tunnelPath: string
  readonly hubOrigin?: string
}

/** One directory entry returned by browsing an online paired device. */
export interface DeviceBrowseEntryRow {
  readonly name: string
  readonly path: string
  readonly type: 'file' | 'directory' | 'other'
}

/** Directory listing result from an online paired device. */
export interface DeviceBrowseResultRow {
  readonly path: string
  readonly entries: readonly DeviceBrowseEntryRow[]
}

/** Request to create a cloud Workspace bound to an authorized root on a paired device. */
export interface CreateDeviceWorkspaceRequest {
  readonly deviceId: string
  readonly remoteRoot: string
  readonly title?: string
}

/** Persisted workspace-to-device binding enriched with live device status for UI badges. */
export interface DeviceWorkspaceBindingRow {
  readonly workspaceId: string
  readonly deviceId: string
  readonly deviceName?: string
  readonly remoteRoot: string
  readonly ownerAccountId: string
  readonly platform: 'darwin' | 'linux' | 'win32'
  readonly online: boolean
  readonly createdAt: number
}

/** Result returned when creating a Pure Cloud Workspace with no local device binding. */
export interface CloudWorkspaceResult {
  readonly workspaceId: string
  readonly title: string
  readonly path: string
}

/** Real-time status stream frame emitted by `remote.device.follow()`. */
export type DeviceFollowFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'changed' }
