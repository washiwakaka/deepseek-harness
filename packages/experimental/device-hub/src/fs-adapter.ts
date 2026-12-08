/**
 * Remote filesystem adapter forwarding `FileSystem` calls over a live
 * {@link DeviceConnection} to a developer's local runner.
 * @module @deepseek-ai/dsh-experimental-device-hub/fs-adapter
 */

import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsMoveOutcome,
  FsPathInfo,
  FsTarget,
  FsVersion,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import {
  containsPlatformPath,
  fileUrlForPlatformPath,
  wireToFsDeleteOutcome,
  wireToFsDirEntry,
  wireToFsEditOutcome,
  wireToFsInfo,
  wireToFsMoveOutcome,
  wireToFsPathInfo,
  wireToFsTarget,
  wireToFsWriteBytesOutcome,
  wireToFsWriteOutcome,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceConnection } from './connection.ts'

function toWireSandboxPolicy(
  policy: SandboxExecutionPolicy | undefined,
): { mode: SandboxMode; workspaceRoot: string } | undefined {
  if (!policy) return undefined
  return { mode: policy.mode, workspaceRoot: policy.workspaceRoot }
}

function serializeHunks(hunks: readonly PatchHunk[]) {
  return hunks.map(h => ({
    lineNumber: h.lineNumber,
    ...(h.context !== undefined ? { context: h.context } : {}),
    oldLines: [...h.oldLines],
    newLines: [...h.newLines],
    isEndOfFile: h.isEndOfFile,
  }))
}

const MAX_CACHED_PROCESS_PATHS = 8192

/**
 * Per-device remote filesystem adapter matching the full `FileSystem` contract.
 * Caches `targetKey -> processPath` from `resolve()` so synchronous `processPath()`
 * and `fileUrl()` work across OS mismatches (e.g., Linux cloud host -> macOS/Windows runner).
 */
export class DeviceFileSystemAdapter {
  private readonly processPaths = new Map<string, string>()
  /** Maximum number of `targetKey -> processPath` entries retained in memory. */
  maxCachedProcessPaths: number = MAX_CACHED_PROCESS_PATHS

  constructor(private readonly getConnection: () => DeviceConnection) {}

  private rememberProcessPath(targetKey: string, processPath: string): void {
    if (this.processPaths.size >= this.maxCachedProcessPaths && !this.processPaths.has(targetKey)) {
      for (const oldest of this.processPaths.keys()) {
        this.processPaths.delete(oldest)
        break
      }
    }
    this.processPaths.set(targetKey, processPath)
  }

  /** Remote runners always confine mutations to their authorized workspace roots. */
  get sandboxMode(): SandboxMode {
    return 'workspace-write'
  }

  /**
   * Watch one remote directory or file target over the reverse tunnel for invalidations.
   * @param target - filesystem target to watch.
   * @param changed - callback invoked on change or watch failure.
   * @param signal - abort signal cancelling initial watch registration.
   * @returns async disposer stopping the remote watcher.
   */
  async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    signal.throwIfAborted()
    const conn = this.getConnection()
    const res = await conn.call('fs.watch', { target }, signal)
    const watchId = res.watchId
    let closed = false
    const unregister = conn.registerWatch(watchId, (err) => {
      if (err) {
        closed = true
        unregister()
      }
      changed(err)
    })
    return async () => {
      if (closed) return
      closed = true
      unregister()
      if (!conn.closed) {
        await conn.call('fs.unwatch', { watchId }).catch(() => undefined)
      }
    }
  }

  /**
   * Resolve a path on the remote runner into a stable {@link FsTarget}.
   * @param path - absolute or relative path string.
   * @param opts - optional base directory and abort signal.
   * @returns resolved remote {@link FsTarget}.
   */
  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const conn = this.getConnection()
    const res = await conn.call(
      'fs.resolve',
      { path, ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}) },
      opts?.signal,
    )
    const target = wireToFsTarget(res.target)
    this.rememberProcessPath(target.targetKey, res.processPath)
    return target
  }

  /**
   * Return the remote OS absolute path corresponding to a resolved target.
   * @param target - previously resolved filesystem target.
   * @returns remote OS path string.
   */
  processPath(target: FsTarget): string {
    return this.processPaths.get(target.targetKey) ?? target.displayPath
  }

  /**
   * Cloud host files are never directly readable inside the remote developer device.
   * @param hostPath - cloud host filesystem path.
   * @returns always `undefined`.
   */
  processPathFromHostPath(hostPath: string): string | undefined {
    void hostPath
    return undefined
  }

  /**
   * Encode a remote target into a canonical `file:` URI using the runner's OS rules.
   * @param target - resolved remote target.
   * @returns encoded `file://` URL string.
   */
  fileUrl(target: FsTarget): string {
    const conn = this.getConnection()
    return fileUrlForPlatformPath(conn.platform, this.processPath(target))
  }

  /**
   * Test canonical containment using the runner's OS path normalization rules.
   * @param parent - candidate ancestor target.
   * @param child - candidate descendant target.
   * @returns `true` if `child` lies at or beneath `parent`.
   */
  contains(parent: FsTarget, child: FsTarget): boolean {
    const conn = this.getConnection()
    return containsPlatformPath(conn.platform, this.processPath(parent), this.processPath(child))
  }

  /**
   * Return target metadata from the runner, or `undefined` if absent.
   * @param target - resolved target to stat.
   * @param signal - optional cancellation signal.
   * @returns metadata or `undefined` when missing.
   */
  async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const res = await this.getConnection().call('fs.stat', { target }, signal)
    return res.info === null ? undefined : wireToFsInfo(res.info)
  }

  /**
   * Return path metadata without following a final symlink, or `undefined` if absent.
   * @param path - path string to inspect.
   * @param opts - optional working directory.
   * @param signal - optional cancellation signal.
   * @returns path metadata or `undefined` when missing.
   */
  async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const res = await this.getConnection().call(
      'fs.lstat',
      { path, ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}) },
      signal,
    )
    return res.info === null ? undefined : wireToFsPathInfo(res.info)
  }

  /**
   * Read a UTF-8 regular file from the remote runner.
   * @param target - resolved file target.
   * @param signal - optional cancellation signal.
   * @returns decoded UTF-8 text content.
   */
  async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const res = await this.getConnection().call('fs.readText', { target }, signal)
    return res.text
  }

  /**
   * Stream a UTF-8 regular file as decoded chunks from the remote runner.
   * @param target - resolved file target.
   * @param signal - optional cancellation signal.
   * @returns async iterable yielding UTF-8 text chunks.
   */
  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const text = await this.readText(target, signal)
    return {
      [Symbol.asyncIterator](): AsyncIterator<string> {
        let emitted = text.length === 0
        return {
          next(): Promise<IteratorResult<string>> {
            if (emitted) return Promise.resolve({ value: undefined, done: true })
            emitted = true
            return Promise.resolve({ value: text, done: false })
          },
        }
      },
    }
  }

  /**
   * Read raw bytes of a regular file from the remote runner, bounded by `maxBytes`.
   * @param target - resolved file target.
   * @param signal - optional cancellation signal.
   * @param maxBytes - maximum allowed byte length.
   * @returns raw file bytes.
   */
  async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const res = await this.getConnection().call('fs.readBytes', { target, maxBytes }, signal)
    return new Uint8Array(Buffer.from(res.base64, 'base64'))
  }

  /**
   * Read a bounded byte slice `[offset, offset + length)` from a remote file.
   * @param target - resolved file target.
   * @param range - starting byte offset and maximum byte length.
   * @param signal - optional cancellation signal.
   * @returns raw byte slice.
   */
  async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const res = await this.getConnection().call(
      'fs.readByteRange',
      { target, offset: range.offset, length: range.length },
      signal,
    )
    return new Uint8Array(Buffer.from(res.base64, 'base64'))
  }

  /**
   * List direct directory entries on the remote runner in stable order.
   * @param target - resolved directory target.
   * @param signal - optional cancellation signal.
   * @returns array of directory entries.
   */
  async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const res = await this.getConnection().call('fs.listDir', { target }, signal)
    return res.entries.map((entry) => {
      const converted = wireToFsDirEntry(entry)
      this.rememberProcessPath(converted.target.targetKey, converted.target.displayPath)
      return converted
    })
  }

  /**
   * Atomically write UTF-8 text on the remote runner.
   * @param target - resolved destination target.
   * @param content - UTF-8 text to write.
   * @param expected - optional optimistic concurrency guard.
   * @param signal - optional cancellation signal.
   * @param sandboxPolicy - optional sandbox execution policy.
   * @returns write outcome including new version.
   */
  async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const policy = toWireSandboxPolicy(sandboxPolicy)
    const res = await this.getConnection().call(
      'fs.writeText',
      {
        target,
        content,
        ...(expected !== undefined ? { expected } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      },
      signal,
    )
    return wireToFsWriteOutcome(res.outcome)
  }

  /**
   * Atomically write raw bytes on the remote runner.
   * @param target - resolved destination target.
   * @param data - raw byte payload to write.
   * @param expected - optional optimistic concurrency guard.
   * @param signal - optional cancellation signal.
   * @param sandboxPolicy - optional sandbox execution policy.
   * @returns binary write outcome including new version.
   */
  async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const policy = toWireSandboxPolicy(sandboxPolicy)
    const res = await this.getConnection().call(
      'fs.writeBytes',
      {
        target,
        base64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
        ...(expected !== undefined ? { expected } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      },
      signal,
    )
    return wireToFsWriteBytesOutcome(res.outcome)
  }

  /**
   * Atomically apply a literal edit on the remote runner.
   * @param target - resolved file target.
   * @param edit - literal replacement specification.
   * @param expected - optional expected version guard.
   * @param signal - optional cancellation signal.
   * @param sandboxPolicy - optional sandbox execution policy.
   * @returns edit outcome with before/after snapshots and version.
   */
  async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const policy = toWireSandboxPolicy(sandboxPolicy)
    const res = await this.getConnection().call(
      'fs.editText',
      {
        target,
        edit,
        ...(expected !== undefined ? { expectedVersion: expected.version } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      },
      signal,
    )
    return wireToFsEditOutcome(res.outcome)
  }

  /**
   * Atomically apply parsed patch hunks on the remote runner.
   * @param target - resolved file target.
   * @param hunks - unified patch hunks to apply.
   * @param expected - optional expected version guard.
   * @param signal - optional cancellation signal.
   * @param sandboxPolicy - optional sandbox execution policy.
   * @returns edit outcome with before/after snapshots and version.
   */
  async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const policy = toWireSandboxPolicy(sandboxPolicy)
    const res = await this.getConnection().call(
      'fs.patchText',
      {
        target,
        hunks: serializeHunks(hunks),
        ...(expected !== undefined ? { expectedVersion: expected.version } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      },
      signal,
    )
    return wireToFsEditOutcome(res.outcome)
  }

  /**
   * Atomically delete a regular file on the remote runner.
   * @param target - resolved file target to remove.
   * @param expected - optional expected version guard.
   * @param signal - optional cancellation signal.
   * @param sandboxPolicy - optional sandbox execution policy.
   * @returns delete outcome capturing previous text if any.
   */
  async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const policy = toWireSandboxPolicy(sandboxPolicy)
    const res = await this.getConnection().call(
      'fs.deleteFile',
      {
        target,
        ...(expected !== undefined ? { expectedVersion: expected.version } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      },
      signal,
    )
    return wireToFsDeleteOutcome(res.outcome)
  }

  /**
   * Atomically move (and optionally patch) a file on the remote runner.
   * @param source - resolved source file target.
   * @param destination - resolved destination file target.
   * @param options - optional patch hunks and concurrency guards.
   * @param signal - optional cancellation signal.
   * @param sandboxPolicy - optional sandbox execution policy.
   * @returns move outcome reporting destination write and source deletion status.
   */
  async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[]
      expectedSource?: { version: FsVersion }
      expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const policy = toWireSandboxPolicy(sandboxPolicy)
    const res = await this.getConnection().call(
      'fs.moveFile',
      {
        from: source,
        to: destination,
        ...(options.hunks !== undefined ? { hunks: serializeHunks(options.hunks) } : {}),
        ...(options.expectedSource !== undefined ? { expectedFromVersion: options.expectedSource.version } : {}),
        ...(options.expectedDestination !== undefined ? { expectedTo: options.expectedDestination } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
      },
      signal,
    )
    return wireToFsMoveOutcome(res.outcome)
  }
}
