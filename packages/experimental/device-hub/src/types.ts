/**
 * Domain types, persisted record structures, configuration, and Cordis event
 * declarations for `@deepseek-ai/dsh-experimental-device-hub`.
 * @module @deepseek-ai/dsh-experimental-device-hub/types
 */

import type {
  DeviceCapabilities,
  DeviceId,
  DevicePlatform,
  DeviceRootInfo,
  PairingCode,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'

/** Persisted paired device record stored on the cloud host. */
export interface DeviceRecord {
  /** Stable paired device identifier. */
  readonly deviceId: DeviceId
  /** Account identifier of the developer who paired this device. */
  readonly ownerAccountId: string
  /** Human-readable device label reported by the runner. */
  deviceName: string
  /** Operating system of the paired device. */
  platform: DevicePlatform
  /** CPU architecture of the paired device. */
  arch: string
  /** Runner software version reported on last handshake. */
  runnerVersion: string
  /** SHA-256 hex digest of the runner's bearer token (plaintext is never stored). */
  readonly tokenHash: string
  /** Last reported authorized local root directories. */
  roots: DeviceRootInfo[]
  /** Last reported runner capability flags. */
  capabilities: DeviceCapabilities
  /** Unix epoch milliseconds when the device was paired. */
  readonly createdAt: number
  /** Unix epoch milliseconds of the last connection or heartbeat activity. */
  lastSeenAt: number
  /** Unix epoch milliseconds when the device was revoked, if revoked. */
  revokedAt?: number
}

/** Public view of a paired device exposed to API and UI layers (excludes tokenHash). */
export interface DeviceView {
  readonly deviceId: DeviceId
  readonly ownerAccountId: string
  readonly deviceName: string
  readonly platform: DevicePlatform
  readonly arch: string
  readonly runnerVersion: string
  readonly roots: readonly DeviceRootInfo[]
  readonly capabilities: DeviceCapabilities
  readonly online: boolean
  readonly createdAt: number
  readonly lastSeenAt: number
  readonly revokedAt?: number
}

/** Persisted mapping between a cloud WorkspaceId and a remote developer device directory. */
export interface DeviceWorkspaceBinding {
  readonly workspaceId: WorkspaceId
  readonly deviceId: DeviceId
  /** Canonical root path on the remote developer device. */
  readonly remoteRoot: string
  /** Account identifier of the device owner who bound this workspace. */
  readonly ownerAccountId: string
  /** Operating system of the bound device. */
  readonly platform: DevicePlatform
  /** Unix epoch milliseconds when this binding was created. */
  readonly createdAt: number
}

/** One-time pairing ticket returned to the user to paste into their local runner. */
export interface PairingTicket {
  readonly code: PairingCode
  readonly ownerAccountId: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** Entry returned by browsing a directory on an online paired device. */
export interface DeviceBrowseEntry {
  readonly name: string
  readonly path: string
  readonly type: 'file' | 'directory' | 'other'
}

/** Result returned by browsing an authorized root on an online paired device. */
export interface DeviceBrowseResult {
  readonly path: string
  readonly entries: readonly DeviceBrowseEntry[]
}

/** Event payload emitted whenever a paired device connects, disconnects, updates roots, or is revoked. */
export interface DeviceStatusChangedEvent {
  readonly deviceId: DeviceId
  readonly ownerAccountId: string
  readonly online: boolean
  readonly reason: 'connected' | 'disconnected' | 'roots-updated' | 'revoked' | 'paired'
}

/** Configuration for {@link DeviceHubService}. */
export interface DeviceHubConfig {
  /** Directory holding `devices.json` and `workspace-bindings.json`. Defaults to `$DSH_HOME/device-hub`. */
  storeDir?: string
  /** WebSocket upgrade path registered on `ctx.webServer`. @default '/api/device-tunnel' */
  tunnelPath?: string
  /** HTTP POST pairing exchange path registered on `ctx.webServer`. @default '/api/device-tunnel/pair' */
  pairPath?: string
  /** Default lifetime of a one-time pairing code in milliseconds. @default 300000 */
  pairingTtlMs?: number
  /** Interval between hub-to-runner heartbeat pings in milliseconds. @default 15000 */
  heartbeatIntervalMs?: number
  /** Maximum silence before the hub drops an unresponsive tunnel in milliseconds. @default 45000 */
  leaseTimeoutMs?: number
  /** Maximum wait for a freshly upgraded socket to send its `hello` frame in milliseconds. @default 10000 */
  handshakeTimeoutMs?: number
  /** Default per-RPC timeout in milliseconds when a caller supplies no signal. @default 60000 */
  rpcTimeoutMs?: number
}
