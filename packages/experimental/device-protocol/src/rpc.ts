/**
 * Zod schemas for HTTP device pairing and tunneled `roots.*`, `fs.*`, and
 * `proc.*` RPC requests, responses, and structured wire errors.
 * @module @deepseek-ai/dsh-experimental-device-protocol/rpc
 */

import { FS_ERROR_CODES, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsErrorCode,
  FsInfo,
  FsMoveOutcome,
  FsPathInfo,
  FsTarget,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { z } from 'zod'
import {
  DEVICE_ERROR_CODES,
  DeviceCapabilitiesSchema,
  DeviceError,
  DevicePlatformSchema,
  DeviceRootInfoSchema,
} from './types.ts'
import type { DeviceErrorCode } from './types.ts'

/** Zod schema validating an opaque filesystem target over the wire. */
export const WireFsTargetSchema = z.object({
  targetKey: z.string().min(1),
  displayPath: z.string().min(1),
})

/**
 * Convert a wire target object into a branded {@link FsTarget}.
 * @param wire - validated wire target payload.
 * @returns branded {@link FsTarget}.
 */
export function wireToFsTarget(wire: z.infer<typeof WireFsTargetSchema>): FsTarget {
  return {
    targetKey: FsTargetKey(wire.targetKey),
    displayPath: wire.displayPath,
  }
}

/** Zod schema validating {@link FsInfo}. */
export const WireFsInfoSchema = z.object({
  version: z.string().min(1),
  type: z.enum(['file', 'directory', 'other']),
  size: z.number().int().nonnegative().optional(),
})

function buildWireInfo<T extends string>(wire: {
  version: string
  type: T
  size?: number | undefined
}): { version: FsVersion; type: T; size?: number } {
  return {
    version: FsVersion(wire.version),
    type: wire.type,
    ...(wire.size !== undefined ? { size: wire.size } : {}),
  }
}

/**
 * Convert a wire info object into a branded {@link FsInfo}.
 * @param wire - validated wire stat payload.
 * @returns branded {@link FsInfo}.
 */
export function wireToFsInfo(wire: z.infer<typeof WireFsInfoSchema>): FsInfo {
  return buildWireInfo(wire)
}

/** Zod schema validating {@link FsPathInfo}. */
export const WireFsPathInfoSchema = z.object({
  version: z.string().min(1),
  type: z.enum(['file', 'directory', 'symlink', 'other']),
  size: z.number().int().nonnegative().optional(),
})

/**
 * Convert a wire path-info object into a branded {@link FsPathInfo}.
 * @param wire - validated wire lstat payload.
 * @returns branded {@link FsPathInfo}.
 */
export function wireToFsPathInfo(wire: z.infer<typeof WireFsPathInfoSchema>): FsPathInfo {
  return buildWireInfo(wire)
}

/** Zod schema validating {@link FsDirEntry}. */
export const WireFsDirEntrySchema = z.object({
  name: z.string().min(1),
  type: z.enum(['file', 'directory', 'other']),
  target: WireFsTargetSchema,
  version: z.string().min(1).optional(),
  size: z.number().int().nonnegative().optional(),
})

/**
 * Convert a wire dir entry into a branded {@link FsDirEntry}.
 * @param wire - validated wire directory entry.
 * @returns branded {@link FsDirEntry}.
 */
export function wireToFsDirEntry(wire: z.infer<typeof WireFsDirEntrySchema>): FsDirEntry {
  return {
    name: wire.name,
    type: wire.type,
    target: wireToFsTarget(wire.target),
    ...(wire.version !== undefined ? { version: FsVersion(wire.version) } : {}),
    ...(wire.size !== undefined ? { size: wire.size } : {}),
  }
}

/** Zod schema validating {@link FsWriteIntent}. */
export const WireFsWriteIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('createIfAbsent') }),
  z.object({ kind: z.literal('replaceIfVersion'), version: z.string().min(1) }),
])

/**
 * Convert a wire write intent into a branded {@link FsWriteIntent}.
 * @param wire - validated wire write intent.
 * @returns branded {@link FsWriteIntent}.
 */
export function wireToFsWriteIntent(wire: z.infer<typeof WireFsWriteIntentSchema>): FsWriteIntent {
  if (wire.kind === 'createIfAbsent') return { kind: 'createIfAbsent' }
  return { kind: 'replaceIfVersion', version: FsVersion(wire.version) }
}

/** Zod schema validating {@link FsWriteOutcome}. */
export const WireFsWriteOutcomeSchema = z.object({
  operation: z.enum(['create', 'update']),
  version: z.string().min(1),
  before: z.string().nullable(),
  after: z.string(),
})

/**
 * Convert a wire write outcome into a branded {@link FsWriteOutcome}.
 * @param wire - validated wire write outcome.
 * @returns branded {@link FsWriteOutcome}.
 */
export function wireToFsWriteOutcome(wire: z.infer<typeof WireFsWriteOutcomeSchema>): FsWriteOutcome {
  return {
    operation: wire.operation,
    version: FsVersion(wire.version),
    before: wire.before,
    after: wire.after,
  }
}

/** Zod schema validating {@link FsWriteBytesOutcome}. */
export const WireFsWriteBytesOutcomeSchema = z.object({
  operation: z.enum(['create', 'update']),
  version: z.string().min(1),
})

/**
 * Convert a wire write-bytes outcome into a branded {@link FsWriteBytesOutcome}.
 * @param wire - validated wire binary write outcome.
 * @returns branded {@link FsWriteBytesOutcome}.
 */
export function wireToFsWriteBytesOutcome(
  wire: z.infer<typeof WireFsWriteBytesOutcomeSchema>,
): FsWriteBytesOutcome {
  return {
    operation: wire.operation,
    version: FsVersion(wire.version),
  }
}

/** Zod schema validating {@link FsEditRequest}. */
export const WireFsEditRequestSchema = z.object({
  oldString: z.string().min(1),
  newString: z.string(),
  replaceAll: z.boolean().default(false),
})

/**
 * Convert a wire edit request into {@link FsEditRequest}.
 * @param wire - validated wire edit request.
 * @returns structured {@link FsEditRequest}.
 */
export function wireToFsEditRequest(wire: z.infer<typeof WireFsEditRequestSchema>): FsEditRequest {
  return {
    oldString: wire.oldString,
    newString: wire.newString,
    replaceAll: wire.replaceAll,
  }
}

/** Zod schema validating {@link FsEditOutcome}. */
export const WireFsEditOutcomeSchema = z.object({
  version: z.string().min(1),
  before: z.string(),
  after: z.string(),
})

/**
 * Convert a wire edit outcome into a branded {@link FsEditOutcome}.
 * @param wire - validated wire edit outcome.
 * @returns branded {@link FsEditOutcome}.
 */
export function wireToFsEditOutcome(wire: z.infer<typeof WireFsEditOutcomeSchema>): FsEditOutcome {
  return {
    version: FsVersion(wire.version),
    before: wire.before,
    after: wire.after,
  }
}

/** Zod schema validating {@link FsDeleteOutcome}. */
export const WireFsDeleteOutcomeSchema = z.object({
  before: z.string().nullable(),
})

/**
 * Convert a wire delete outcome into {@link FsDeleteOutcome}.
 * @param wire - validated wire delete outcome.
 * @returns {@link FsDeleteOutcome}.
 */
export function wireToFsDeleteOutcome(wire: z.infer<typeof WireFsDeleteOutcomeSchema>): FsDeleteOutcome {
  return { before: wire.before }
}

const FsErrorCodeSchema = z.enum(FS_ERROR_CODES)

/** Zod schema validating {@link FsMoveOutcome}. */
export const WireFsMoveOutcomeSchema = z.discriminatedUnion('sourceDeleted', [
  z.object({
    sourceBefore: z.string().nullable(),
    destination: WireFsWriteOutcomeSchema,
    sourceDeleted: z.literal(true),
  }),
  z.object({
    sourceBefore: z.string().nullable(),
    destination: WireFsWriteOutcomeSchema,
    sourceDeleted: z.literal(false),
    sourceFailure: z.object({
      code: FsErrorCodeSchema,
      message: z.string(),
    }),
  }),
])

/**
 * Convert a wire move outcome into a branded {@link FsMoveOutcome}.
 * @param wire - validated wire move outcome.
 * @returns branded {@link FsMoveOutcome}.
 */
export function wireToFsMoveOutcome(wire: z.infer<typeof WireFsMoveOutcomeSchema>): FsMoveOutcome {
  if (wire.sourceDeleted) {
    return {
      sourceBefore: wire.sourceBefore,
      destination: wireToFsWriteOutcome(wire.destination),
      sourceDeleted: true,
    }
  }
  return {
    sourceBefore: wire.sourceBefore,
    destination: wireToFsWriteOutcome(wire.destination),
    sourceDeleted: false,
    sourceFailure: wire.sourceFailure,
  }
}

/** Zod schema validating a wire RPC error payload (either {@link FsErrorCode} or {@link DeviceErrorCode}). */
export const WireRpcErrorSchema = z.object({
  domain: z.enum(['fs', 'device']),
  code: z.string().min(1),
  message: z.string(),
})

/** Structured wire representation of an RPC failure. */
export type WireRpcError = z.infer<typeof WireRpcErrorSchema>

const FS_CODE_SET: ReadonlySet<string> = new Set(FS_ERROR_CODES)
const DEVICE_CODE_SET: ReadonlySet<string> = new Set(DEVICE_ERROR_CODES)

/**
 * Serialize a thrown {@link FsError}, {@link DeviceError}, or generic error
 * into a structured {@link WireRpcError}.
 * @param err - error caught inside an RPC handler.
 * @returns wire-safe error descriptor.
 */
export function errorToWire(err: unknown): WireRpcError {
  if (err instanceof FsError) {
    return { domain: 'fs', code: err.code, message: err.message }
  }
  if (err instanceof DeviceError) {
    return { domain: 'device', code: err.code, message: err.message }
  }
  const message = err instanceof Error ? err.message : String(err)
  return { domain: 'device', code: 'DEVICE_INTERNAL_ERROR', message }
}

/**
 * Reconstruct a typed {@link FsError} or {@link DeviceError} from a received
 * {@link WireRpcError}, defaulting unknown codes safely.
 * @param wire - structured wire error received from the peer.
 * @returns typed error instance.
 */
export function wireToError(wire: WireRpcError): FsError | DeviceError {
  if (wire.domain === 'fs' && FS_CODE_SET.has(wire.code)) {
    return new FsError(wire.message, wire.code as FsErrorCode)
  }
  if (wire.domain === 'device' && DEVICE_CODE_SET.has(wire.code)) {
    return new DeviceError(wire.message, wire.code as DeviceErrorCode)
  }
  return new DeviceError(wire.message, 'DEVICE_INTERNAL_ERROR')
}

/** HTTP POST `/api/device-tunnel/pair` request body sent by a local runner. */
export const PairExchangeRequestSchema = z.object({
  pairingCode: z.string().min(1),
  deviceName: z.string().min(1).max(128),
  platform: DevicePlatformSchema,
  arch: z.string().min(1).max(32),
  runnerVersion: z.string().min(1).max(64),
  roots: z.array(DeviceRootInfoSchema).min(1),
  capabilities: DeviceCapabilitiesSchema,
})

/** HTTP POST `/api/device-tunnel/pair` response body returned by the cloud hub. */
export const PairExchangeResponseSchema = z.object({
  deviceId: z.string().min(1),
  deviceToken: z.string().min(1),
  tunnelPath: z.string().min(1),
  ownerAccountId: z.string().min(1),
})

/** Optional per-call filesystem sandbox fence forwarded to the runner. */
export const WireSandboxPolicySchema = z.object({
  mode: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  workspaceRoot: z.string().min(1),
})

/** Serializable patch hunk matching `@deepseek-ai/dsh-fs-patch`'s `PatchHunk`. */
export const WirePatchHunkSchema = z.object({
  lineNumber: z.number().int().positive(),
  context: z.string().optional(),
  oldLines: z.array(z.string()),
  newLines: z.array(z.string()),
  isEndOfFile: z.boolean(),
})

/** RPC method parameter and result schemas for `roots.*`, `fs.*`, and `proc.*`. */
export const DEVICE_RPC_SCHEMAS = {
  'roots.list': {
    params: z.object({}),
    result: z.object({
      roots: z.array(DeviceRootInfoSchema),
    }),
  },
  'roots.browse': {
    params: z.object({
      path: z.string().min(1),
    }),
    result: z.object({
      path: z.string().min(1),
      entries: z.array(
        z.object({
          name: z.string().min(1),
          path: z.string().min(1),
          type: z.enum(['file', 'directory', 'other']),
        }),
      ),
    }),
  },
  'fs.resolve': {
    params: z.object({
      path: z.string().min(1),
      cwd: z.string().min(1).optional(),
    }),
    result: z.object({
      target: WireFsTargetSchema,
      processPath: z.string().min(1),
    }),
  },
  'fs.stat': {
    params: z.object({
      target: WireFsTargetSchema,
    }),
    result: z.object({
      info: WireFsInfoSchema.nullable(),
    }),
  },
  'fs.lstat': {
    params: z.object({
      path: z.string().min(1),
      cwd: z.string().min(1).optional(),
    }),
    result: z.object({
      info: WireFsPathInfoSchema.nullable(),
    }),
  },
  'fs.readText': {
    params: z.object({
      target: WireFsTargetSchema,
    }),
    result: z.object({
      text: z.string(),
    }),
  },
  'fs.readBytes': {
    params: z.object({
      target: WireFsTargetSchema,
      maxBytes: z.number().int().nonnegative(),
    }),
    result: z.object({
      base64: z.string(),
    }),
  },
  'fs.readByteRange': {
    params: z.object({
      target: WireFsTargetSchema,
      offset: z.number().int().nonnegative(),
      length: z.number().int().nonnegative(),
    }),
    result: z.object({
      base64: z.string(),
    }),
  },
  'fs.listDir': {
    params: z.object({
      target: WireFsTargetSchema,
    }),
    result: z.object({
      entries: z.array(WireFsDirEntrySchema),
    }),
  },
  'fs.writeText': {
    params: z.object({
      target: WireFsTargetSchema,
      content: z.string(),
      expected: WireFsWriteIntentSchema.optional(),
      sandboxPolicy: WireSandboxPolicySchema.optional(),
    }),
    result: z.object({
      outcome: WireFsWriteOutcomeSchema,
    }),
  },
  'fs.writeBytes': {
    params: z.object({
      target: WireFsTargetSchema,
      base64: z.string(),
      expected: WireFsWriteIntentSchema.optional(),
      sandboxPolicy: WireSandboxPolicySchema.optional(),
    }),
    result: z.object({
      outcome: WireFsWriteBytesOutcomeSchema,
    }),
  },
  'fs.editText': {
    params: z.object({
      target: WireFsTargetSchema,
      edit: WireFsEditRequestSchema,
      expectedVersion: z.string().min(1).optional(),
      sandboxPolicy: WireSandboxPolicySchema.optional(),
    }),
    result: z.object({
      outcome: WireFsEditOutcomeSchema,
    }),
  },
  'fs.patchText': {
    params: z.object({
      target: WireFsTargetSchema,
      hunks: z.array(WirePatchHunkSchema),
      expectedVersion: z.string().min(1).optional(),
      sandboxPolicy: WireSandboxPolicySchema.optional(),
    }),
    result: z.object({
      outcome: WireFsEditOutcomeSchema,
    }),
  },
  'fs.deleteFile': {
    params: z.object({
      target: WireFsTargetSchema,
      expectedVersion: z.string().min(1).optional(),
      sandboxPolicy: WireSandboxPolicySchema.optional(),
    }),
    result: z.object({
      outcome: WireFsDeleteOutcomeSchema,
    }),
  },
  'fs.moveFile': {
    params: z.object({
      from: WireFsTargetSchema,
      to: WireFsTargetSchema,
      hunks: z.array(WirePatchHunkSchema).optional(),
      expectedFromVersion: z.string().min(1).optional(),
      expectedTo: WireFsWriteIntentSchema.optional(),
      sandboxPolicy: WireSandboxPolicySchema.optional(),
    }),
    result: z.object({
      outcome: WireFsMoveOutcomeSchema,
    }),
  },
  'proc.resolveExecutable': {
    params: z.object({
      command: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
    }),
    result: z.object({
      path: z.string().min(1),
    }),
  },
  'proc.spawn': {
    params: z.object({
      argv: z.array(z.string()).min(1),
      cwd: z.string().min(1),
      stdinMode: z.enum(['ignore', 'pipe', 'data']),
      stdinData: z.string().optional(),
      stdoutStreamId: z.string().min(1),
      stderrStreamId: z.string().min(1),
      graceMs: z.number().int().positive(),
      env: z.record(z.string(), z.union([z.string(), z.null()])).optional(),
    }),
    result: z.object({
      procId: z.string().min(1),
      pid: z.number().int().positive().nullable(),
    }),
  },
  'proc.stdin': {
    params: z.object({
      procId: z.string().min(1),
      base64: z.string().optional(),
      eof: z.boolean().optional(),
    }),
    result: z.object({
      ok: z.literal(true),
    }),
  },
  'proc.terminate': {
    params: z.object({
      procId: z.string().min(1),
      graceMs: z.number().int().positive().optional(),
    }),
    result: z.object({
      ok: z.literal(true),
    }),
  },
  'proc.wait': {
    params: z.object({
      procId: z.string().min(1),
    }),
    result: z.object({
      exitCode: z.number().int().nullable(),
      signal: z.string().nullable(),
    }),
  },
  'roots.search': {
    params: z.object({
      root: z.string().min(1),
      query: z.string(),
      maxResults: z.number().int().positive(),
      maxEntries: z.number().int().positive(),
      excludedDirectories: z.array(z.string()),
    }),
    result: z.object({
      candidates: z.array(z.object({
        path: z.string().min(1),
        kind: z.enum(['file', 'directory']),
      })),
    }),
  },
  'fs.watch': {
    params: z.object({
      target: WireFsTargetSchema,
    }),
    result: z.object({
      watchId: z.string().min(1),
    }),
  },
  'fs.unwatch': {
    params: z.object({
      watchId: z.string().min(1),
    }),
    result: z.object({
      ok: z.literal(true),
    }),
  },
  'term.environment': {
    params: z.object({}),
    result: z.object({
      platform: z.enum(['posix', 'windows']),
      defaultShell: z.string().min(1).optional(),
    }),
  },
  'term.spawn': {
    params: z.object({
      argv: z.array(z.string()).min(1),
      cwd: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
      cols: z.number().int().positive(),
      rows: z.number().int().positive(),
      terminalType: z.string().min(1),
      shellActivity: z.boolean().optional(),
      graceMs: z.number().int().positive(),
      outputStreamId: z.string().min(1),
    }),
    result: z.object({
      termId: z.string().min(1),
      pid: z.number().int(),
    }),
  },
  'term.write': {
    params: z.object({
      termId: z.string().min(1),
      data: z.string(),
    }),
    result: z.object({
      ok: z.literal(true),
    }),
  },
  'term.resize': {
    params: z.object({
      termId: z.string().min(1),
      cols: z.number().int().positive(),
      rows: z.number().int().positive(),
    }),
    result: z.object({
      ok: z.literal(true),
    }),
  },
  'term.inspectForeground': {
    params: z.object({
      termId: z.string().min(1),
    }),
    result: z.object({
      foreground: z.object({
        processGroupId: z.number().int(),
        inputWaiting: z.boolean(),
      }).nullable(),
    }),
  },
  'term.inspectActivity': {
    params: z.object({
      termId: z.string().min(1),
    }),
    result: z.object({
      activity: z.object({
        state: z.enum(['idle', 'busy', 'unknown']),
        revision: z.number().int().nonnegative(),
      }),
    }),
  },
  'term.signalForeground': {
    params: z.object({
      termId: z.string().min(1),
      signal: z.enum(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGTSTP', 'SIGHUP']),
    }),
    result: z.object({
      processGroupId: z.number().int(),
    }),
  },
  'term.terminate': {
    params: z.object({
      termId: z.string().min(1),
    }),
    result: z.object({
      ok: z.literal(true),
    }),
  },
  'term.wait': {
    params: z.object({
      termId: z.string().min(1),
    }),
    result: z.object({
      exitCode: z.number().int().nullable(),
      signal: z.string().nullable(),
    }),
  },
  'mcp.servers.list': {
    params: z.object({}),
    result: z.object({
      servers: z.array(z.object({
        name: z.string().min(1),
        connected: z.boolean(),
        toolCount: z.number().int().nonnegative(),
      })),
    }),
  },
  'mcp.tools.list': {
    params: z.object({
      server: z.string().min(1).optional(),
    }),
    result: z.object({
      tools: z.array(z.object({
        server: z.string().min(1),
        name: z.string().min(1),
        description: z.string().optional(),
        inputSchema: z.record(z.string(), z.unknown()),
      })),
    }),
  },
  'mcp.tools.call': {
    params: z.object({
      server: z.string().min(1),
      tool: z.string().min(1),
      arguments: z.record(z.string(), z.unknown()).optional(),
    }),
    result: z.object({
      isError: z.boolean(),
      content: z.array(z.unknown()),
    }),
  },
} as const

/** Union of all supported RPC method names. */
export type DeviceRpcMethod = keyof typeof DEVICE_RPC_SCHEMAS

/** Parameter type for a given {@link DeviceRpcMethod}. */
export type DeviceRpcParams<M extends DeviceRpcMethod> = z.infer<(typeof DEVICE_RPC_SCHEMAS)[M]['params']>

/** Result type for a given {@link DeviceRpcMethod}. */
export type DeviceRpcResult<M extends DeviceRpcMethod> = z.infer<(typeof DEVICE_RPC_SCHEMAS)[M]['result']>
