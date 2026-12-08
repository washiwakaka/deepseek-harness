/**
 * Multiplexed WebSocket wire frame definitions, validation, and serialization
 * for the reverse tunnel between a local device runner and the cloud host.
 * @module @deepseek-ai/dsh-experimental-device-protocol/frames
 */

import { z } from 'zod'
import { WireRpcErrorSchema } from './rpc.ts'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceCapabilitiesSchema,
  DeviceError,
  DevicePlatformSchema,
  DeviceRootInfoSchema,
} from './types.ts'

/** Runner-to-hub handshake frame authenticating and advertising capabilities. */
export const HelloFrameSchema = z.object({
  type: z.literal('hello'),
  protocolVersion: z.number().int().positive(),
  deviceId: z.string().min(1),
  deviceToken: z.string().min(1),
  deviceName: z.string().min(1).max(128),
  platform: DevicePlatformSchema,
  arch: z.string().min(1).max(32),
  runnerVersion: z.string().min(1).max(64),
  roots: z.array(DeviceRootInfoSchema).min(1),
  capabilities: DeviceCapabilitiesSchema,
})

/** Hub-to-runner handshake acknowledgement with heartbeat lease timing. */
export const HelloAckFrameSchema = z.object({
  type: z.literal('hello.ack'),
  protocolVersion: z.literal(DEVICE_PROTOCOL_VERSION),
  deviceId: z.string().min(1),
  heartbeatIntervalMs: z.number().int().positive(),
  leaseTimeoutMs: z.number().int().positive(),
})

/** Heartbeat probe sent by either peer. */
export const PingFrameSchema = z.object({
  type: z.literal('ping'),
  ts: z.number().int().nonnegative(),
})

/** Heartbeat response echoing the probe timestamp. */
export const PongFrameSchema = z.object({
  type: z.literal('pong'),
  ts: z.number().int().nonnegative(),
})

/** Runner-to-hub notification when authorized roots change at runtime. */
export const RootsUpdatedFrameSchema = z.object({
  type: z.literal('roots.updated'),
  roots: z.array(DeviceRootInfoSchema).min(1),
})

/** Hub-to-runner RPC invocation frame. */
export const RpcRequestFrameSchema = z.object({
  type: z.literal('rpc.req'),
  reqId: z.string().min(1),
  method: z.string().min(1),
  params: z.unknown(),
})

/** Runner-to-hub RPC settlement frame carrying either a result or structured error. */
export const RpcResponseFrameSchema = z.discriminatedUnion('ok', [
  z.object({
    type: z.literal('rpc.res'),
    reqId: z.string().min(1),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    type: z.literal('rpc.res'),
    reqId: z.string().min(1),
    ok: z.literal(false),
    error: WireRpcErrorSchema,
  }),
])

/** Hub-to-runner cancellation notice for an in-flight RPC request. */
export const RpcCancelFrameSchema = z.object({
  type: z.literal('rpc.cancel'),
  reqId: z.string().min(1),
})

/** Data chunk belonging to an open multiplexed stream (e.g., subprocess stdout/stderr). */
export const StreamDataFrameSchema = z.object({
  type: z.literal('stream.data'),
  streamId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  base64: z.string(),
})

/** End-of-stream marker closing one multiplexed stream. */
export const StreamEndFrameSchema = z.object({
  type: z.literal('stream.end'),
  streamId: z.string().min(1),
  error: WireRpcErrorSchema.optional(),
})

/** Runner-to-hub filesystem watch invalidation or terminal error frame. */
export const WatchEventFrameSchema = z.object({
  type: z.literal('watch.event'),
  watchId: z.string().min(1),
  error: WireRpcErrorSchema.optional(),
})

/** Complete discriminated union of all device tunnel wire frames. */
export const TunnelFrameSchema = z.union([
  HelloFrameSchema,
  HelloAckFrameSchema,
  PingFrameSchema,
  PongFrameSchema,
  RootsUpdatedFrameSchema,
  RpcRequestFrameSchema,
  RpcResponseFrameSchema,
  RpcCancelFrameSchema,
  StreamDataFrameSchema,
  StreamEndFrameSchema,
  WatchEventFrameSchema,
])

/** Any validated device tunnel wire frame. */
export type TunnelFrame = z.infer<typeof TunnelFrameSchema>

/**
 * Serialize a validated {@link TunnelFrame} to a JSON WebSocket text payload.
 * @param frame - wire frame to serialize.
 * @returns JSON string ready to transmit over WebSocket.
 */
export function encodeTunnelFrame(frame: TunnelFrame): string {
  return JSON.stringify(frame)
}

/**
 * Parse and validate an incoming WebSocket text payload into a {@link TunnelFrame}.
 * @param raw - raw JSON text received from the socket.
 * @returns validated wire frame.
 * @throws {DeviceError} with code `DEVICE_RPC_INVALID` when JSON or schema validation fails.
 */
export function parseTunnelFrame(raw: string): TunnelFrame {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new DeviceError(
      `Malformed JSON in device tunnel frame: ${String(err)}`,
      'DEVICE_RPC_INVALID',
      { cause: err },
    )
  }
  const result = TunnelFrameSchema.safeParse(parsed)
  if (!result.success) {
    throw new DeviceError(
      `Invalid device tunnel frame: ${result.error.issues.map(i => i.message).join('; ')}`,
      'DEVICE_RPC_INVALID',
    )
  }
  return result.data
}
