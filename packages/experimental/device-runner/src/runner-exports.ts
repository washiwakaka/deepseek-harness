/**
 * Programmatic runner helpers and classes exported from
 * `@deepseek-ai/dsh-experimental-device-runner/runner` for embedding,
 * integration testing, and tooling without cluttering the plugin root entry.
 * @module @deepseek-ai/dsh-experimental-device-runner/runner
 */

export { detectRunnerBash } from './bash-detect.ts'
export type { DetectedShell } from './bash-detect.ts'
export { loadRunnerConfig, resolveRunnerConfigPath, saveRunnerConfig } from './config.ts'
export type { DeviceRunnerStoredConfig } from './config.ts'
export { RunnerMcpRelay } from './mcp-relay.ts'
export type {
  DeviceMcpServerConfig,
  DeviceMcpServerSummary,
  DeviceMcpToolCallResult,
  DeviceMcpToolDescriptor,
} from './mcp-relay.ts'
export { RunnerRootFence, canonicalizeAuthorizedRoots, canonicalizeCandidatePath } from './root-fence.ts'
export { RunnerRpcExecutor } from './rpc-handler.ts'
export {
  DEVICE_RUNNER_VERSION,
  DeviceRunner,
  buildRunnerCapabilities,
  buildTunnelWsUrl,
  currentDevicePlatform,
  pairDeviceWithHub,
} from './runner.ts'
export type { DeviceRunnerOptions, PairDeviceOptions } from './runner.ts'
