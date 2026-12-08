/**
 * Branded identifiers, capability enums, wire error codes, and typed errors
 * shared by the cloud device hub and local device runners.
 * @module @deepseek-ai/dsh-experimental-device-protocol/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'

/** Current wire protocol version spoken between the hub and device runners. */
export const DEVICE_PROTOCOL_VERSION = 1 as const

/** Opaque branded identifier of one paired developer device. */
export type DeviceId = Branded<'DeviceId'>

/**
 * Brand a validated raw string as a {@link DeviceId}.
 * @param id - raw device identifier string.
 * @returns branded device identifier.
 */
export function DeviceId(id: string): DeviceId {
  return id as DeviceId
}

/** Opaque branded one-time pairing code issued by the cloud host. */
export type PairingCode = Branded<'PairingCode'>

/**
 * Brand a raw pairing code string as a {@link PairingCode}.
 * @param code - raw pairing code string.
 * @returns branded pairing code.
 */
export function PairingCode(code: string): PairingCode {
  return code as PairingCode
}

/** Opaque branded per-connection RPC correlation identifier. */
export type TunnelRequestId = Branded<'TunnelRequestId'>

/**
 * Brand a raw request id string as a {@link TunnelRequestId}.
 * @param id - raw RPC request identifier.
 * @returns branded request identifier.
 */
export function TunnelRequestId(id: string): TunnelRequestId {
  return id as TunnelRequestId
}

/** Opaque branded per-connection stream identifier for subprocess stdio or file chunks. */
export type TunnelStreamId = Branded<'TunnelStreamId'>

/**
 * Brand a raw stream id string as a {@link TunnelStreamId}.
 * @param id - raw stream identifier.
 * @returns branded stream identifier.
 */
export function TunnelStreamId(id: string): TunnelStreamId {
  return id as TunnelStreamId
}

/** Supported host operating system platforms for a paired device runner. */
export const DEVICE_PLATFORMS = ['darwin', 'linux', 'win32'] as const

/** One supported operating system platform for a paired device runner. */
export type DevicePlatform = typeof DEVICE_PLATFORMS[number]

/** Zod schema validating {@link DevicePlatform}. */
export const DevicePlatformSchema = z.enum(DEVICE_PLATFORMS)

/** Available shell flavors reported by a device runner during handshake. */
export const DEVICE_SHELL_KINDS = ['bash', 'pwsh', 'none'] as const

/** Shell capability reported by a device runner (`bash`, `pwsh`, or `none`). */
export type DeviceShellKind = typeof DEVICE_SHELL_KINDS[number]

/** Zod schema validating {@link DeviceShellKind}. */
export const DeviceShellKindSchema = z.enum(DEVICE_SHELL_KINDS)

/** One authorized local root directory exported by a device runner. */
export interface DeviceRootInfo {
  /** Canonical absolute path on the runner's operating system. */
  path: string
  /** Optional short display label for UI pickers. */
  label?: string | undefined
}

/** Zod schema validating {@link DeviceRootInfo}. */
export const DeviceRootInfoSchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1).optional(),
})

/** Capabilities advertised by a device runner on tunnel connect. */
export interface DeviceCapabilities {
  /** Whether filesystem RPCs (`fs.*`) are enabled. */
  fs: boolean
  /** Whether subprocess RPCs (`proc.*`) are enabled. */
  proc: boolean
  /** Primary shell flavor available on the runner (`bash`, `pwsh`, or `none`). */
  shell: DeviceShellKind
  /** Resolved bash executable path on the runner when `bash` is available. */
  bashPath?: string | undefined
  /** Resolved PowerShell executable path on the runner when `pwsh` is available. */
  pwshPath?: string | undefined
  /** Whether interactive PTY terminal RPCs (`term.*`) are supported. */
  pty?: boolean | undefined
  /** Names of local stdio MCP servers exposed over the tunnel. */
  mcpServers?: string[] | undefined
}

/** Zod schema validating {@link DeviceCapabilities}. */
export const DeviceCapabilitiesSchema = z.object({
  fs: z.boolean(),
  proc: z.boolean(),
  shell: DeviceShellKindSchema,
  bashPath: z.string().min(1).optional(),
  pwshPath: z.string().min(1).optional(),
  pty: z.boolean().optional(),
  mcpServers: z.array(z.string().min(1)).optional(),
})

/** Stable tunnel and authorization failure codes across hub, runner, and router. */
export const DEVICE_ERROR_CODES = [
  'DEVICE_OFFLINE',
  'DEVICE_UNAUTHORIZED',
  'DEVICE_PAIRING_INVALID',
  'DEVICE_PAIRING_EXPIRED',
  'DEVICE_PROTOCOL_MISMATCH',
  'DEVICE_ROOT_DENIED',
  'DEVICE_ACCESS_DENIED',
  'DEVICE_TIMEOUT',
  'DEVICE_ABORTED',
  'DEVICE_RPC_INVALID',
  'DEVICE_PROCESS_NOT_FOUND',
  'DEVICE_INTERNAL_ERROR',
] as const

/** One machine-routable error code from {@link DEVICE_ERROR_CODES}. */
export type DeviceErrorCode = typeof DEVICE_ERROR_CODES[number]

/** Zod schema validating {@link DeviceErrorCode}. */
export const DeviceErrorCodeSchema = z.enum(DEVICE_ERROR_CODES)

/**
 * Typed error raised across the device tunnel, runner boundary, and execution router.
 */
export class DeviceError extends HarnessError {
  override readonly code: DeviceErrorCode

  constructor(message: string, code: DeviceErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'DeviceError'
    this.code = code
  }
}
