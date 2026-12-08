/**
 * Internal adapters, store, and crypto helpers for `@deepseek-ai/dsh-experimental-device-hub`.
 * Consumers outside this package should prefer the `ctx.deviceHub` service where possible.
 * @module @deepseek-ai/dsh-experimental-device-hub/internal
 */

export { DeviceConnection } from './connection.ts'
export type { DeviceConnectionOptions, TunnelStreamSink } from './connection.ts'
export { DeviceFileSystemAdapter } from './fs-adapter.ts'
export { DeviceSubprocessAdapter } from './subprocess-adapter.ts'
export {
  DeviceHubStore,
  generateDeviceToken,
  generatePairingCodeString,
  hashDeviceToken,
  verifyDeviceToken,
} from './store.ts'
