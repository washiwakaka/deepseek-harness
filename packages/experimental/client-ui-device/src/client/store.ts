/**
 * Observable client snapshot of paired developer devices and workspace bindings.
 * @module @deepseek-ai/dsh-experimental-client-ui-device/client/store
 */

import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  DeviceInfoRow,
  DeviceWorkspaceBindingRow,
} from '@deepseek-ai/dsh-experimental-api-device/types'

/** Immutable client snapshot of devices and workspace bindings. */
export interface DeviceUiSnapshot {
  readonly devices: readonly DeviceInfoRow[]
  readonly bindings: readonly DeviceWorkspaceBindingRow[]
  readonly loaded: boolean
}

const EMPTY_SNAPSHOT: DeviceUiSnapshot = {
  devices: [],
  bindings: [],
  loaded: false,
}

/**
 * Simple synchronous observable store compatible with `HostObservable` and `useSyncExternalStore`.
 */
export class DeviceUiStore implements HostObservable<DeviceUiSnapshot> {
  private snapshot: DeviceUiSnapshot = EMPTY_SNAPSHOT
  private readonly listeners = new Set<() => void>()

  /** Return the current device and binding snapshot. */
  getSnapshot = (): DeviceUiSnapshot => this.snapshot

  /** Subscribe to snapshot updates. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Replace the snapshot and notify all active subscribers.
   * @param next - replacement UI snapshot.
   */
  set(next: DeviceUiSnapshot): void {
    this.snapshot = next
    for (const listener of this.listeners) {
      listener()
    }
  }
}
