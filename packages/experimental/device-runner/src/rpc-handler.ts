/**
 * Local RPC dispatcher executing validated `roots.*`, `fs.*`, and `proc.*`
 * frames inside an isolated Cordis context hosting `@deepseek-ai/dsh-fs-local`
 * and `@deepseek-ai/dsh-subprocess-local`, guarded by {@link RunnerRootFence}.
 * @module @deepseek-ai/dsh-experimental-device-runner/rpc-handler
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { resolveRgPath } from '@deepseek-ai/dsh-util-ripgrep'
import {
  DEVICE_RPC_SCHEMAS,
  DeviceError,
  containsPlatformPath,
  errorToWire,
  wireToFsTarget,
  wireToFsWriteIntent,
} from '@deepseek-ai/dsh-experimental-device-protocol'
import type { DeviceRpcMethod, TunnelFrame } from '@deepseek-ai/dsh-experimental-device-protocol'
import { RunnerMcpRelay } from './mcp-relay.ts'
import type { DeviceMcpServerConfig } from './mcp-relay.ts'
import { canonicalizeCandidatePath } from './root-fence.ts'
import type { RunnerRootFence } from './root-fence.ts'

/** Active subprocess record owned by the runner until exit or tunnel disconnect. */
interface ManagedProc {
  readonly handle: SubprocessHandle
  readonly stdoutDone: Promise<void>
  readonly stderrDone: Promise<void>
}

/** Active interactive PTY terminal record owned by the runner until exit or tunnel disconnect. */
interface ManagedTerminal {
  readonly handle: SubprocessTerminalHandle
  readonly outputDone: Promise<void>
}

interface SearchCandidate {
  readonly path: string
  readonly kind: 'file' | 'directory'
}

function rankSearchCandidate(candidate: SearchCandidate, queryLower: string): number {
  const pathLower = candidate.path.toLowerCase()
  const baseLower = pathLower.slice(pathLower.lastIndexOf('/') + 1)
  if (queryLower.length === 0) return candidate.kind === 'file' ? 2 : 1
  if (baseLower === queryLower) return 100
  if (baseLower.startsWith(queryLower)) return 80
  if (pathLower.startsWith(queryLower)) return 70
  if (baseLower.includes(queryLower)) return 50
  if (pathLower.includes(queryLower)) return 30
  return 0
}

async function searchDirectoryEntries(
  root: string,
  query: string,
  maxResults: number,
  maxEntries: number,
  excludedDirectories: readonly string[],
  signal: AbortSignal,
): Promise<SearchCandidate[]> {
  const excluded = new Set(excludedDirectories)
  let frontier: string[] = [root]
  const indexed: SearchCandidate[] = []

  walk: while (frontier.length > 0 && indexed.length < maxEntries && !signal.aborted) {
    const nextFrontier: string[] = []
    for (const current of frontier) {
      let dirents
      try {
        dirents = await readdir(current, { withFileTypes: true })
      } catch (err) {
        void err
        continue
      }
      for (const d of dirents) {
        if (indexed.length >= maxEntries) break walk
        if (d.isSymbolicLink()) continue
        if (d.isDirectory() && excluded.has(d.name)) continue
        const fullPath = join(current, d.name)
        const relPath = relative(root, fullPath).split(sep).join('/')
        if (d.isDirectory()) {
          indexed.push({ path: relPath, kind: 'directory' })
          nextFrontier.push(fullPath)
        } else {
          indexed.push({ path: relPath, kind: 'file' })
        }
      }
    }
    frontier = nextFrontier
  }

  const queryLower = query.trim().toLowerCase()
  const scored: Array<{ candidate: SearchCandidate; score: number }> = []
  for (const candidate of indexed) {
    const score = rankSearchCandidate(candidate, queryLower)
    if (score > 0) scored.push({ candidate, score })
  }
  scored.sort((a, b) => b.score - a.score || a.candidate.path.localeCompare(b.candidate.path))
  return scored.slice(0, maxResults).map(entry => entry.candidate)
}

function pumpReadableStream(
  stream: NodeJS.ReadableStream,
  streamId: string,
  sendFrame: (frame: TunnelFrame) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let seq = 0
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      sendFrame({ type: 'stream.end', streamId })
      resolve()
    }
    stream.on('data', (chunk: Buffer) => {
      sendFrame({
        type: 'stream.data',
        streamId,
        seq: seq++,
        base64: chunk.toString('base64'),
      })
    })
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
  })
}

const PACKAGED_RG_BASENAME = /^(?:.*-)?rg(?:\.exe)?$/iu

async function resolveRemappedArgv(argv: readonly string[]): Promise<readonly string[]> {
  const first = argv[0] as string
  const leaf = basename(first.replace(/\\/g, '/'))
  if (!PACKAGED_RG_BASENAME.test(leaf) || existsSync(first)) {
    return argv
  }
  const localRg = await resolveRgPath()
  return [localRg, ...argv.slice(1)]
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function fromWireSandboxPolicy(
  raw: { mode: 'read-only' | 'workspace-write' | 'danger-full-access'; workspaceRoot: string } | undefined,
): SandboxExecutionPolicy | undefined {
  if (!raw) return undefined
  return { mode: raw.mode, workspaceRoot: raw.workspaceRoot }
}

/**
 * Stateful local execution engine mounted per runner instance.
 * Owns one isolated local Cordis context (`LocalFileSystem` + `LocalSubprocessRuntime`)
 * and tracks every remote-spawned subprocess, interactive terminal, filesystem watcher,
 * and local stdio MCP process so disconnect cleans them up immediately.
 */
export class RunnerRpcExecutor {
  private readonly localCtx = new Context()
  private readonly activeProcs = new Map<string, ManagedProc>()
  private readonly activeTerminals = new Map<string, ManagedTerminal>()
  private readonly activeWatchers = new Map<string, () => Promise<void>>()
  private readonly mcpRelay: RunnerMcpRelay
  private started = false

  constructor(
    private readonly fence: RunnerRootFence,
    mcpServers?: Readonly<Record<string, DeviceMcpServerConfig>>,
  ) {
    this.mcpRelay = new RunnerMcpRelay(mcpServers)
  }

  /** Configured local stdio MCP server names exported in handshake capabilities. */
  get mcpServerNames(): string[] {
    return this.mcpRelay.serverNames
  }

  /** Initialize the local filesystem and subprocess services. */
  async start(): Promise<void> {
    if (this.started) return
    await this.localCtx.plugin(LocalFileSystem)
    await this.localCtx.plugin(LocalSubprocessRuntime)
    this.started = true
  }

  /** Terminate all active processes, terminals, watchers, and MCP relays immediately (e.g., on disconnect). */
  async terminateAllProcesses(): Promise<void> {
    const procs = [...this.activeProcs.values()]
    this.activeProcs.clear()
    for (const proc of procs) {
      proc.handle.terminate()
    }
    const terminals = [...this.activeTerminals.values()]
    this.activeTerminals.clear()
    const watchers = [...this.activeWatchers.values()]
    this.activeWatchers.clear()
    await Promise.all([
      ...procs.map(proc => proc.handle.waitForExit()),
      ...terminals.map(term => term.handle.terminate()),
      ...watchers.map(close => close()),
      this.mcpRelay.dispose(),
    ])
  }

  /** Dispose the underlying Cordis context and all managed processes. */
  async dispose(): Promise<void> {
    await this.terminateAllProcesses()
    if (this.started) {
      this.started = false
      await this.localCtx.fiber.dispose()
    }
  }

  /**
   * Dispatch one incoming RPC method against the local filesystem/subprocess runtime.
   * @param method - RPC method name received in `rpc.req`.
   * @param rawParams - unvalidated JSON parameters.
   * @param sendFrame - callback used by `proc.spawn` to stream stdout/stderr frames.
   * @param signal - cancellation signal triggered by `rpc.cancel` or tunnel disconnect.
   * @returns validated result payload matching `DEVICE_RPC_SCHEMAS[method].result`.
   */
  async execute(
    method: string,
    rawParams: unknown,
    sendFrame: (frame: TunnelFrame) => void,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!(method in DEVICE_RPC_SCHEMAS)) {
      throw new DeviceError(`Unknown device RPC method '${method}'.`, 'DEVICE_RPC_INVALID')
    }
    const typedMethod = method as DeviceRpcMethod
    const parsed = DEVICE_RPC_SCHEMAS[typedMethod].params.safeParse(rawParams)
    if (!parsed.success) {
      throw new DeviceError(
        `Invalid params for '${method}': ${parsed.error.issues.map(i => i.message).join('; ')}`,
        'DEVICE_RPC_INVALID',
      )
    }

    const fs = this.localCtx.fs
    const subprocess = this.localCtx.subprocess
    const defaultRoot = this.fence.roots[0]?.path

    switch (typedMethod) {
      case 'roots.list':
        return { roots: [...this.fence.roots] }

      case 'roots.browse': {
        const params = DEVICE_RPC_SCHEMAS['roots.browse'].params.parse(rawParams)
        const dir = await this.fence.assertAuthorized(params.path)
        const dirents = await readdir(dir, { withFileTypes: true })
        const entries = dirents
          .map(d => ({
            name: d.name,
            path: join(dir, d.name),
            type: d.isDirectory() ? ('directory' as const) : d.isFile() ? ('file' as const) : ('other' as const),
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
        return { path: dir, entries }
      }

      case 'fs.resolve': {
        const params = DEVICE_RPC_SCHEMAS['fs.resolve'].params.parse(rawParams)
        const cwd = params.cwd !== undefined ? await this.fence.assertAuthorized(params.cwd) : defaultRoot
        const authorized = await this.fence.assertAuthorized(params.path, cwd)
        const target = await fs.resolve(authorized, { signal })
        const procPath = fs.processPath(target)
        await this.fence.assertAuthorized(procPath)
        return { target, processPath: procPath }
      }

      case 'fs.stat': {
        const params = DEVICE_RPC_SCHEMAS['fs.stat'].params.parse(rawParams)
        await this.fence.assertAuthorized(params.target.targetKey)
        const info = await fs.stat(wireToFsTarget(params.target), signal)
        return { info: info ?? null }
      }

      case 'fs.lstat': {
        const params = DEVICE_RPC_SCHEMAS['fs.lstat'].params.parse(rawParams)
        const cwd = params.cwd !== undefined ? await this.fence.assertAuthorized(params.cwd) : defaultRoot
        const authorized = await this.fence.assertAuthorizedWithoutFollowingLeaf(params.path, cwd)
        const info = await fs.lstat(authorized, undefined, signal)
        return { info: info ?? null }
      }

      case 'fs.readText': {
        const params = DEVICE_RPC_SCHEMAS['fs.readText'].params.parse(rawParams)
        await this.fence.assertAuthorized(params.target.targetKey)
        const text = await fs.readText(wireToFsTarget(params.target), signal)
        return { text }
      }

      case 'fs.readBytes': {
        const params = DEVICE_RPC_SCHEMAS['fs.readBytes'].params.parse(rawParams)
        await this.fence.assertAuthorized(params.target.targetKey)
        const bytes = await fs.readBytes(wireToFsTarget(params.target), signal, params.maxBytes)
        return { base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') }
      }

      case 'fs.readByteRange': {
        const params = DEVICE_RPC_SCHEMAS['fs.readByteRange'].params.parse(rawParams)
        await this.fence.assertAuthorized(params.target.targetKey)
        const bytes = await fs.readByteRange(
          wireToFsTarget(params.target),
          { offset: params.offset, length: params.length },
          signal,
        )
        return { base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') }
      }

      case 'fs.listDir': {
        const params = DEVICE_RPC_SCHEMAS['fs.listDir'].params.parse(rawParams)
        await this.fence.assertAuthorized(params.target.targetKey)
        const entries = await fs.listDir(wireToFsTarget(params.target), signal)
        return { entries }
      }

      case 'fs.writeText': {
        const params = DEVICE_RPC_SCHEMAS['fs.writeText'].params.parse(rawParams)
        const canonical = await this.fence.assertAuthorized(params.target.targetKey)
        const policy = fromWireSandboxPolicy(params.sandboxPolicy)
        await this.assertSandboxWriteAllowed(canonical, policy)
        const outcome = await fs.writeText(
          wireToFsTarget(params.target),
          params.content,
          params.expected ? wireToFsWriteIntent(params.expected) : undefined,
          signal,
          policy,
        )
        return { outcome }
      }

      case 'fs.writeBytes': {
        const params = DEVICE_RPC_SCHEMAS['fs.writeBytes'].params.parse(rawParams)
        const canonical = await this.fence.assertAuthorized(params.target.targetKey)
        const policy = fromWireSandboxPolicy(params.sandboxPolicy)
        await this.assertSandboxWriteAllowed(canonical, policy)
        const data = new Uint8Array(Buffer.from(params.base64, 'base64'))
        const outcome = await fs.writeBytes(
          wireToFsTarget(params.target),
          data,
          params.expected ? wireToFsWriteIntent(params.expected) : undefined,
          signal,
          policy,
        )
        return { outcome }
      }

      case 'fs.editText': {
        const params = DEVICE_RPC_SCHEMAS['fs.editText'].params.parse(rawParams)
        const canonical = await this.fence.assertAuthorized(params.target.targetKey)
        const policy = fromWireSandboxPolicy(params.sandboxPolicy)
        await this.assertSandboxWriteAllowed(canonical, policy)
        const outcome = await fs.editText(
          wireToFsTarget(params.target),
          params.edit,
          params.expectedVersion !== undefined ? { version: FsVersion(params.expectedVersion) } : undefined,
          signal,
          policy,
        )
        return { outcome }
      }

      case 'fs.patchText': {
        const params = DEVICE_RPC_SCHEMAS['fs.patchText'].params.parse(rawParams)
        const canonical = await this.fence.assertAuthorized(params.target.targetKey)
        const policy = fromWireSandboxPolicy(params.sandboxPolicy)
        await this.assertSandboxWriteAllowed(canonical, policy)
        const outcome = await fs.patchText(
          wireToFsTarget(params.target),
          params.hunks.map(h => ({
            lineNumber: h.lineNumber,
            ...(h.context !== undefined ? { context: h.context } : {}),
            oldLines: h.oldLines,
            newLines: h.newLines,
            isEndOfFile: h.isEndOfFile,
          })),
          params.expectedVersion !== undefined ? { version: FsVersion(params.expectedVersion) } : undefined,
          signal,
          policy,
        )
        return { outcome }
      }

      case 'fs.deleteFile': {
        const params = DEVICE_RPC_SCHEMAS['fs.deleteFile'].params.parse(rawParams)
        const canonical = await this.fence.assertAuthorized(params.target.targetKey)
        const policy = fromWireSandboxPolicy(params.sandboxPolicy)
        await this.assertSandboxWriteAllowed(canonical, policy)
        const outcome = await fs.deleteFile(
          wireToFsTarget(params.target),
          params.expectedVersion !== undefined ? { version: FsVersion(params.expectedVersion) } : undefined,
          signal,
          policy,
        )
        return { outcome }
      }

      case 'fs.moveFile': {
        const params = DEVICE_RPC_SCHEMAS['fs.moveFile'].params.parse(rawParams)
        const canonicalFrom = await this.fence.assertAuthorized(params.from.targetKey)
        const canonicalTo = await this.fence.assertAuthorized(params.to.targetKey)
        const policy = fromWireSandboxPolicy(params.sandboxPolicy)
        await this.assertSandboxWriteAllowed(canonicalFrom, policy)
        await this.assertSandboxWriteAllowed(canonicalTo, policy)
        const outcome = await fs.moveFile(
          wireToFsTarget(params.from),
          wireToFsTarget(params.to),
          {
            ...(params.hunks !== undefined
              ? {
                hunks: params.hunks.map(h => ({
                  lineNumber: h.lineNumber,
                  ...(h.context !== undefined ? { context: h.context } : {}),
                  oldLines: h.oldLines,
                  newLines: h.newLines,
                  isEndOfFile: h.isEndOfFile,
                })),
              }
              : {}),
            ...(params.expectedFromVersion !== undefined
              ? { expectedSource: { version: FsVersion(params.expectedFromVersion) } }
              : {}),
            ...(params.expectedTo !== undefined
              ? { expectedDestination: wireToFsWriteIntent(params.expectedTo) }
              : {}),
          },
          signal,
          policy,
        )
        return { outcome }
      }

      case 'proc.resolveExecutable': {
        const params = DEVICE_RPC_SCHEMAS['proc.resolveExecutable'].params.parse(rawParams)
        const resolved = await subprocess.resolveExecutable(params.command, params.env, signal)
        return { path: resolved }
      }

      case 'proc.spawn': {
        const params = DEVICE_RPC_SCHEMAS['proc.spawn'].params.parse(rawParams)
        const authorizedCwd = await this.fence.assertAuthorized(params.cwd)
        const stdinDisposition =
          params.stdinMode === 'ignore'
            ? 'ignore'
            : params.stdinMode === 'pipe'
              ? 'pipe'
              : { data: params.stdinData ?? '' }

        const env: NodeJS.ProcessEnv | undefined = params.env
          ? Object.fromEntries(
            Object.entries(params.env).map(([k, v]) => [k, v === null ? undefined : v]),
          )
          : undefined

        if (signal.aborted) {
          throw new DeviceError('Process spawn was aborted.', 'DEVICE_ABORTED')
        }
        const remappedArgv = await resolveRemappedArgv(params.argv)
        const handle = subprocess.spawn({
          argv: remappedArgv,
          cwd: authorizedCwd,
          stdio: {
            stdin: stdinDisposition,
            stdout: 'pipe',
            stderr: 'pipe',
          },
          graceMs: params.graceMs,
          env,
        })

        const procId = randomUUID()
        const stdoutDone = pumpReadableStream(handle.stdout as NodeJS.ReadableStream, params.stdoutStreamId, sendFrame)
        const stderrDone = pumpReadableStream(handle.stderr as NodeJS.ReadableStream, params.stderrStreamId, sendFrame)
        this.activeProcs.set(procId, { handle, stdoutDone, stderrDone })
        return { procId, pid: null }
      }

      case 'proc.stdin': {
        const params = DEVICE_RPC_SCHEMAS['proc.stdin'].params.parse(rawParams)
        const proc = this.activeProcs.get(params.procId)
        if (!proc) {
          throw new DeviceError(`Process '${params.procId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        if (proc.handle.stdin) {
          if (params.base64 !== undefined) {
            proc.handle.stdin.write(Buffer.from(params.base64, 'base64'))
          }
          if (params.eof) {
            proc.handle.stdin.end()
          }
        }
        return { ok: true as const }
      }

      case 'proc.terminate': {
        const params = DEVICE_RPC_SCHEMAS['proc.terminate'].params.parse(rawParams)
        const proc = this.activeProcs.get(params.procId)
        if (!proc) {
          return { ok: true as const }
        }
        proc.handle.terminate()
        return { ok: true as const }
      }

      case 'proc.wait': {
        const params = DEVICE_RPC_SCHEMAS['proc.wait'].params.parse(rawParams)
        const proc = this.activeProcs.get(params.procId)
        if (!proc) {
          throw new DeviceError(`Process '${params.procId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        const onAbort = (): void => {
          proc.handle.terminate()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          if (signal.aborted) {
            proc.handle.terminate()
            throw new DeviceError(`Process '${params.procId}' wait aborted.`, 'DEVICE_ABORTED')
          }
          const outcome = await proc.handle.done
          await Promise.all([proc.stdoutDone, proc.stderrDone])
          return {
            exitCode: outcome.exitCode,
            signal: outcome.signal,
          }
        } finally {
          signal.removeEventListener('abort', onAbort)
          this.activeProcs.delete(params.procId)
        }
      }

      case 'roots.search': {
        const params = DEVICE_RPC_SCHEMAS['roots.search'].params.parse(rawParams)
        const dir = await this.fence.assertAuthorized(params.root)
        const candidates = await searchDirectoryEntries(
          dir,
          params.query,
          params.maxResults,
          params.maxEntries,
          params.excludedDirectories,
          signal,
        )
        return { candidates }
      }

      case 'fs.watch': {
        const params = DEVICE_RPC_SCHEMAS['fs.watch'].params.parse(rawParams)
        await this.fence.assertAuthorized(params.target.targetKey)
        const watchId = randomUUID()
        const unwatch = await fs.watch(
          wireToFsTarget(params.target),
          (err) => {
            if (err) {
              this.activeWatchers.delete(watchId)
              sendFrame({ type: 'watch.event', watchId, error: errorToWire(err) })
            } else {
              sendFrame({ type: 'watch.event', watchId })
            }
          },
          signal,
        )
        if (signal.aborted) {
          await unwatch()
          throw new DeviceError('Watch registration was aborted.', 'DEVICE_ABORTED')
        }
        const closeWatcher = async (): Promise<void> => {
          this.activeWatchers.delete(watchId)
          await unwatch()
        }
        this.activeWatchers.set(watchId, closeWatcher)
        return { watchId }
      }

      case 'fs.unwatch': {
        const params = DEVICE_RPC_SCHEMAS['fs.unwatch'].params.parse(rawParams)
        const close = this.activeWatchers.get(params.watchId)
        if (close) {
          await close()
        }
        return { ok: true as const }
      }

      case 'term.environment': {
        const env = await subprocess.terminalEnvironment(signal)
        return {
          platform: env.platform,
          ...(env.defaultShell !== undefined ? { defaultShell: env.defaultShell } : {}),
        }
      }

      case 'term.spawn': {
        const params = DEVICE_RPC_SCHEMAS['term.spawn'].params.parse(rawParams)
        const authorizedCwd = await this.fence.assertAuthorized(params.cwd)
        if (signal.aborted) {
          throw new DeviceError('Terminal spawn was aborted.', 'DEVICE_ABORTED')
        }
        const handle = await subprocess.spawnTerminal({
          argv: params.argv,
          cwd: authorizedCwd,
          ...(params.env !== undefined ? { env: { ...params.env } } : {}),
          cols: params.cols,
          rows: params.rows,
          terminalType: params.terminalType,
          shellActivity: params.shellActivity,
          graceMs: params.graceMs,
          signal,
        })
        if (isSignalAborted(signal)) {
          await handle.terminate()
          throw new DeviceError('Terminal spawn was aborted.', 'DEVICE_ABORTED')
        }
        const termId = randomUUID()
        const outputDone = pumpReadableStream(handle.output as NodeJS.ReadableStream, params.outputStreamId, sendFrame)
        this.activeTerminals.set(termId, { handle, outputDone })
        return { termId, pid: handle.pid }
      }

      case 'term.write': {
        const params = DEVICE_RPC_SCHEMAS['term.write'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          throw new DeviceError(`Terminal '${params.termId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        await term.handle.write(params.data)
        return { ok: true as const }
      }

      case 'term.resize': {
        const params = DEVICE_RPC_SCHEMAS['term.resize'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          throw new DeviceError(`Terminal '${params.termId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        await term.handle.resize(params.cols, params.rows)
        return { ok: true as const }
      }

      case 'term.inspectForeground': {
        const params = DEVICE_RPC_SCHEMAS['term.inspectForeground'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          throw new DeviceError(`Terminal '${params.termId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        const foreground = await term.handle.inspectForeground()
        return { foreground: foreground ?? null }
      }

      case 'term.inspectActivity': {
        const params = DEVICE_RPC_SCHEMAS['term.inspectActivity'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          throw new DeviceError(`Terminal '${params.termId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        const activity = await term.handle.inspectActivity()
        return { activity }
      }

      case 'term.signalForeground': {
        const params = DEVICE_RPC_SCHEMAS['term.signalForeground'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          throw new DeviceError(`Terminal '${params.termId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        const processGroupId = await term.handle.signalForeground(params.signal)
        return { processGroupId }
      }

      case 'term.terminate': {
        const params = DEVICE_RPC_SCHEMAS['term.terminate'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          return { ok: true as const }
        }
        await term.handle.terminate()
        return { ok: true as const }
      }

      case 'term.wait': {
        const params = DEVICE_RPC_SCHEMAS['term.wait'].params.parse(rawParams)
        const term = this.activeTerminals.get(params.termId)
        if (!term) {
          throw new DeviceError(`Terminal '${params.termId}' not found.`, 'DEVICE_PROCESS_NOT_FOUND')
        }
        const onAbort = (): void => {
          void term.handle.terminate()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          if (signal.aborted) {
            await term.handle.terminate()
            throw new DeviceError(`Terminal '${params.termId}' wait aborted.`, 'DEVICE_ABORTED')
          }
          const outcome = await term.handle.done
          await term.outputDone
          return {
            exitCode: outcome.exitCode,
            signal: outcome.signal,
          }
        } finally {
          signal.removeEventListener('abort', onAbort)
          this.activeTerminals.delete(params.termId)
        }
      }

      case 'mcp.servers.list': {
        return { servers: this.mcpRelay.listServers() }
      }

      case 'mcp.tools.list': {
        const params = DEVICE_RPC_SCHEMAS['mcp.tools.list'].params.parse(rawParams)
        const tools = await this.mcpRelay.listTools(params.server, signal)
        return { tools }
      }

      case 'mcp.tools.call': {
        const params = DEVICE_RPC_SCHEMAS['mcp.tools.call'].params.parse(rawParams)
        return await this.mcpRelay.callTool(params.server, params.tool, params.arguments, signal)
      }
    }
  }

  private async assertSandboxWriteAllowed(
    canonicalTarget: string,
    policy: SandboxExecutionPolicy | undefined,
  ): Promise<void> {
    if (!policy) return
    if (policy.mode === 'read-only') {
      throw new FsError('Write denied: session sandbox policy is read-only.', 'FS_SANDBOX_DENIED')
    }
    if (policy.mode !== 'workspace-write') return
    const allowedRoots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
    for (const root of allowedRoots) {
      const canonicalRoot = await canonicalizeCandidatePath(root)
      if (containsPlatformPath(this.fence.platform, canonicalRoot, canonicalTarget)) {
        return
      }
    }
    throw new FsError(
      `Write denied: '${canonicalTarget}' is outside workspace root '${policy.workspaceRoot}'.`,
      'FS_SANDBOX_DENIED',
    )
  }
}
