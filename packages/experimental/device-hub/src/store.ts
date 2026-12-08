/**
 * Durable atomic JSON persistence for paired devices (`devices.json`, mode 0600)
 * and workspace-to-device bindings (`workspace-bindings.json`).
 * @module @deepseek-ai/dsh-experimental-device-hub/store
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DeviceId } from '@deepseek-ai/dsh-experimental-device-protocol'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { DeviceRecord, DeviceWorkspaceBinding } from './types.ts'

const DEVICES_FILE = 'devices.json'
const BINDINGS_FILE = 'workspace-bindings.json'

/**
 * Compute the lowercase hex SHA-256 digest of a raw bearer token.
 * @param token - plaintext device bearer token.
 * @returns 64-character hex digest.
 */
export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Compare a candidate bearer token against a persisted SHA-256 hex digest in constant time.
 * @param token - plaintext token supplied by a connecting runner.
 * @param expectedHash - stored SHA-256 hex digest.
 * @returns true iff the digests match.
 */
export function verifyDeviceToken(token: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashDeviceToken(token), 'hex')
  const expected = Buffer.from(expectedHash, 'hex')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/**
 * Generate a cryptographically random 32-byte URL-safe device bearer token.
 * @returns opaque base64url token string.
 */
export function generateDeviceToken(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * Generate a human-typable one-time pairing code formatted as `DSH-XXXX-XXXX`.
 * Uses an unambiguous uppercase alphanumeric alphabet (omitting O/0/I/1).
 * @returns formatted pairing code string.
 */
export function generatePairingCodeString(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(8)
  let part1 = ''
  let part2 = ''
  for (let i = 0; i < 4; i++) {
    const b1 = bytes.readUInt8(i)
    const b2 = bytes.readUInt8(i + 4)
    part1 += alphabet.charAt(b1 % alphabet.length)
    part2 += alphabet.charAt(b2 % alphabet.length)
  }
  return `DSH-${part1}-${part2}`
}

async function atomicWriteJson(filePath: string, data: unknown, mode?: number): Promise<void> {
  const tmpPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  const payload = `${JSON.stringify(data, null, 2)}\n`
  await writeFile(tmpPath, payload, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) })
  if (mode !== undefined) {
    await chmod(tmpPath, mode)
  }
  await rename(tmpPath, filePath)
}

async function readJsonOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw err
  }
}

/**
 * Disk-backed store for paired devices and workspace bindings under one directory.
 */
export class DeviceHubStore {
  private readonly devices = new Map<DeviceId, DeviceRecord>()
  private readonly bindings = new Map<WorkspaceId, DeviceWorkspaceBinding>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly storeDir: string) {}

  /** Load persisted devices and workspace bindings from disk. */
  async load(): Promise<void> {
    await mkdir(this.storeDir, { recursive: true })
    const rawDevices = await readJsonOrDefault<DeviceRecord[]>(join(this.storeDir, DEVICES_FILE), [])
    this.devices.clear()
    for (const rec of rawDevices) {
      const id = DeviceId(rec.deviceId)
      this.devices.set(id, { ...rec, deviceId: id })
    }

    const rawBindings = await readJsonOrDefault<DeviceWorkspaceBinding[]>(
      join(this.storeDir, BINDINGS_FILE),
      [],
    )
    this.bindings.clear()
    for (const binding of rawBindings) {
      const wsId = WorkspaceId(binding.workspaceId)
      const devId = DeviceId(binding.deviceId)
      this.bindings.set(wsId, { ...binding, workspaceId: wsId, deviceId: devId })
    }
  }

  /**
   * Return a persisted device record by id, if any.
   * @param deviceId - device id to look up.
   * @returns matching persisted device record.
   */
  getDevice(deviceId: DeviceId): DeviceRecord | undefined {
    return this.devices.get(deviceId)
  }

  /**
   * Return all persisted device records, optionally filtered by owner account id.
   * @param ownerAccountId - optional owner filter.
   * @returns matching device records.
   */
  listDevices(ownerAccountId?: string): DeviceRecord[] {
    const all = [...this.devices.values()]
    if (ownerAccountId === undefined) return all
    return all.filter(d => d.ownerAccountId === ownerAccountId)
  }

  /**
   * Insert or update a device record and flush atomically to disk.
   * @param record - device record to persist.
   */
  async saveDevice(record: DeviceRecord): Promise<void> {
    this.devices.set(record.deviceId, record)
    await this.enqueueWrite(async () => {
      await mkdir(this.storeDir, { recursive: true })
      await atomicWriteJson(join(this.storeDir, DEVICES_FILE), [...this.devices.values()], 0o600)
    })
  }

  /**
   * Return the device binding for a workspace, if it is a device workspace.
   * @param workspaceId - workspace id to inspect.
   * @returns persisted binding if present.
   */
  getBinding(workspaceId: WorkspaceId): DeviceWorkspaceBinding | undefined {
    return this.bindings.get(workspaceId)
  }

  /**
   * Return all persisted workspace bindings, optionally filtered by owner account id.
   * @param ownerAccountId - optional owner filter.
   * @returns matching workspace bindings.
   */
  listBindings(ownerAccountId?: string): DeviceWorkspaceBinding[] {
    const all = [...this.bindings.values()]
    if (ownerAccountId === undefined) return all
    return all.filter(b => b.ownerAccountId === ownerAccountId)
  }

  /**
   * Persist a workspace-to-device binding atomically.
   * @param binding - workspace binding record to store.
   */
  async saveBinding(binding: DeviceWorkspaceBinding): Promise<void> {
    this.bindings.set(binding.workspaceId, binding)
    await this.enqueueWrite(async () => {
      await mkdir(this.storeDir, { recursive: true })
      await atomicWriteJson(join(this.storeDir, BINDINGS_FILE), [...this.bindings.values()])
    })
  }

  /**
   * Remove a workspace-to-device binding if present and persist atomically.
   * @param workspaceId - workspace id to remove.
   * @returns `true` if a binding existed and was removed.
   */
  async deleteBinding(workspaceId: WorkspaceId): Promise<boolean> {
    if (!this.bindings.delete(workspaceId)) return false
    await this.enqueueWrite(async () => {
      await mkdir(this.storeDir, { recursive: true })
      await atomicWriteJson(join(this.storeDir, BINDINGS_FILE), [...this.bindings.values()])
    })
    return true
  }

  /** Wait until all queued disk writes have settled cleanly. */
  async flush(): Promise<void> {
    await this.writeQueue
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}
