/**
 * Remote subprocess adapter forwarding `SubprocessRuntime` operations over a
 * live {@link DeviceConnection} to a developer's local runner.
 * @module @deepseek-ai/dsh-experimental-device-hub/subprocess-adapter
 */

import { randomUUID } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'
import {
  SubprocessError,
  SubprocessExecutableNotFoundError,
} from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessCollect,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputMode,
  SubprocessOutputRead,
  SubprocessOutputReader,
  SubprocessSpawnSpec,
  SubprocessTerminalActivity,
  SubprocessTerminalEnvironment,
  SubprocessTerminalForeground,
  SubprocessTerminalHandle,
  SubprocessTerminalSignal,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import type { DeviceConnection, TunnelStreamSink } from './connection.ts'

/** Bounded tail-ring buffer implementing {@link SubprocessOutputReader}. */
class BoundedTailBuffer implements SubprocessOutputReader {
  private buffer: Buffer = Buffer.alloc(0)
  private totalBytes = 0

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.totalBytes += chunk.length
    if (this.maxBytes <= 0) {
      this.buffer = Buffer.alloc(0)
      return
    }
    const combined = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    this.buffer = combined.length > this.maxBytes ? combined.subarray(combined.length - this.maxBytes) : combined
  }

  readFrom(fromByte: number): SubprocessOutputRead {
    const startOffset = this.totalBytes - this.buffer.length
    if (fromByte < startOffset) {
      return {
        text: this.buffer.toString('utf8'),
        nextOffset: this.totalBytes,
        lossy: true,
      }
    }
    const sliceOffset = Math.min(fromByte - startOffset, this.buffer.length)
    return {
      text: this.buffer.subarray(sliceOffset).toString('utf8'),
      nextOffset: this.totalBytes,
      lossy: false,
    }
  }
}

function isCollectMode(mode: SubprocessOutputMode): mode is SubprocessCollect {
  return typeof mode === 'object'
}

function serializeEnv(env: NodeJS.ProcessEnv): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(env)) {
    out[key] = value === undefined ? null : value
  }
  return out
}

function fireAndForget(promise: Promise<unknown>): void {
  void promise.catch(() => undefined)
}

/**
 * Per-device remote subprocess adapter matching the `SubprocessRuntime` contract.
 * Supports non-interactive command execution (`bash` / `pwsh`) with live
 * stdout/stderr streaming, bounded collected tail readers, piped stdin,
 * abort/terminate escalation, and interactive PTY terminals (`spawnTerminal`).
 */
export class DeviceSubprocessAdapter {
  constructor(private readonly getConnection: () => DeviceConnection) {}

  /**
   * Resolve one executable name or absolute path on the remote developer device.
   * @param command - executable name or path to resolve.
   * @param env - optional environment map overrides.
   * @param signal - optional cancellation signal.
   * @returns resolved absolute executable path on the device.
   */
  async resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    const conn = this.getConnection()
    try {
      const res = await conn.call(
        'proc.resolveExecutable',
        { command, ...(env !== undefined ? { env: { ...env } } : {}) },
        signal,
      )
      return res.path
    } catch (err) {
      throw new SubprocessExecutableNotFoundError((err as Error).message, { cause: err })
    }
  }

  /**
   * Report the remote runner's OS family and preferred login/default shell.
   * Queries `term.environment` on the live runner with a safe capability fallback.
   * @param signal - optional cancellation signal.
   * @returns remote terminal environment description.
   */
  async terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    signal?.throwIfAborted()
    const conn = this.getConnection()
    if (conn.capabilities.pty) {
      try {
        const env = await conn.call('term.environment', {}, signal)
        return {
          platform: env.platform,
          ...(env.defaultShell !== undefined ? { defaultShell: env.defaultShell } : {}),
        }
      } catch (err) {
        if (signal?.aborted) throw err
      }
    }
    const fallbackShell = conn.capabilities.bashPath ?? conn.capabilities.pwshPath
    return {
      platform: conn.platform === 'win32' ? 'windows' : 'posix',
      ...(fallbackShell !== undefined ? { defaultShell: fallbackShell } : {}),
    }
  }

  /**
   * Spawn one managed subprocess on the remote developer device.
   * Validates spec synchronously and returns a live {@link SubprocessHandle} immediately.
   * @param spec - resolved subprocess spawn specification.
   * @returns live handle streaming stdout/stderr and completion status.
   */
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (spec.signal?.aborted) {
      throw new SubprocessError('Subprocess spawn was pre-aborted.', 'SUBPROCESS_SPAWN_FAILED')
    }
    const firstArg = spec.argv.at(0)
    if (firstArg === undefined || firstArg.length === 0) {
      throw new SubprocessError('Subprocess spawn requires a non-empty argv[0].', 'SUBPROCESS_INVALID_ARGV')
    }
    const conn = this.getConnection()
    const stdoutStreamId = `stdout-${randomUUID()}`
    const stderrStreamId = `stderr-${randomUUID()}`

    const stdoutPass = spec.stdio.stdout === 'pipe' ? new PassThrough() : undefined
    const stderrPass = spec.stdio.stderr === 'pipe' ? new PassThrough() : undefined
    const stdoutCollector = isCollectMode(spec.stdio.stdout) ? new BoundedTailBuffer(spec.stdio.stdout.maxBytes) : undefined
    const stderrCollector = isCollectMode(spec.stdio.stderr) ? new BoundedTailBuffer(spec.stdio.stderr.maxBytes) : undefined

    const makeSink = (pass: PassThrough | undefined, collector: BoundedTailBuffer | undefined): TunnelStreamSink => ({
      onData(chunk) {
        collector?.append(chunk)
        pass?.write(chunk)
      },
      onEnd(err) {
        if (!pass) return
        if (err) {
          pass.destroy(err)
        } else {
          pass.end()
        }
      },
    })

    const unregisterStdout = conn.registerStream(stdoutStreamId, makeSink(stdoutPass, stdoutCollector))
    const unregisterStderr = conn.registerStream(stderrStreamId, makeSink(stderrPass, stderrCollector))

    const state = {
      procId: undefined as string | undefined,
      terminated: false,
      settled: false,
    }
    const pendingStdin: Array<{ base64?: string; eof?: boolean }> = []

    const flushPendingStdin = (): void => {
      if (!state.procId || state.settled) return
      const activeId = state.procId
      for (const item of pendingStdin.splice(0)) {
        fireAndForget(conn.call('proc.stdin', { procId: activeId, ...item }))
      }
    }

    const sendTerminate = (): void => {
      if (state.terminated) return
      state.terminated = true
      if (!state.procId || state.settled) return
      fireAndForget(conn.call('proc.terminate', { procId: state.procId, graceMs: spec.graceMs }))
    }

    let stdinStream: Writable | undefined
    if (spec.stdio.stdin === 'pipe') {
      stdinStream = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          pendingStdin.push({ base64: chunk.toString('base64') })
          flushPendingStdin()
          callback()
        },
        final(callback) {
          pendingStdin.push({ eof: true })
          flushPendingStdin()
          callback()
        },
      })
    }

    const onAbort = (): void => {
      sendTerminate()
    }
    spec.signal?.addEventListener('abort', onAbort, { once: true })

    const stdinMode =
      spec.stdio.stdin === 'ignore'
        ? 'ignore'
        : spec.stdio.stdin === 'pipe'
          ? 'pipe'
          : 'data'
    const stdinData = typeof spec.stdio.stdin === 'object' ? spec.stdio.stdin.data : undefined

    const done: Promise<SubprocessOutcome> = (async () => {
      try {
        const spawned = await conn.call('proc.spawn', {
          argv: [...spec.argv],
          cwd: spec.cwd,
          stdinMode,
          ...(stdinData !== undefined ? { stdinData } : {}),
          stdoutStreamId,
          stderrStreamId,
          graceMs: spec.graceMs,
          ...(spec.env !== undefined ? { env: serializeEnv(spec.env) } : {}),
        })
        state.procId = spawned.procId
        flushPendingStdin()
        if (state.terminated) {
          fireAndForget(conn.call('proc.terminate', { procId: state.procId, graceMs: spec.graceMs }))
        }
        const waited = await conn.call('proc.wait', { procId: state.procId }, undefined, { timeoutMs: 0 })
        return {
          exitCode: waited.exitCode,
          signal: waited.signal as NodeJS.Signals | null,
        }
      } finally {
        state.settled = true
        spec.signal?.removeEventListener('abort', onAbort)
        unregisterStdout()
        unregisterStderr()
        stdoutPass?.end()
        stderrPass?.end()
      }
    })()

    return {
      stdin: stdinStream,
      stdout: stdoutPass,
      stderr: stderrPass,
      control: undefined,
      collected: {
        ...(stdoutCollector !== undefined ? { stdout: stdoutCollector } : {}),
        ...(stderrCollector !== undefined ? { stderr: stderrCollector } : {}),
      },
      done,
      terminate: sendTerminate,
      async waitForExit(signal?: AbortSignal): Promise<boolean> {
        if (signal?.aborted) return false
        if (!signal) {
          await done.then(
            () => undefined,
            () => undefined,
          )
          return true
        }
        return await new Promise<boolean>((resolve) => {
          const onWaitAbort = (): void => {
            resolve(false)
          }
          signal.addEventListener('abort', onWaitAbort, { once: true })
          void done.then(
            () => {
              signal.removeEventListener('abort', onWaitAbort)
              resolve(true)
            },
            () => {
              signal.removeEventListener('abort', onWaitAbort)
              resolve(true)
            },
          )
        })
      },
    }
  }

  /**
   * Spawn an interactive PTY terminal session on the remote developer device over the reverse tunnel.
   * @param spec - requested terminal spawn specification.
   * @returns live remote {@link SubprocessTerminalHandle} streaming PTY I/O and activity.
   */
  async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    if (spec.signal?.aborted) {
      throw new SubprocessError('Terminal spawn was pre-aborted.', 'SUBPROCESS_SPAWN_FAILED')
    }
    const firstArg = spec.argv.at(0)
    if (firstArg === undefined || firstArg.length === 0) {
      throw new SubprocessError('Terminal spawn requires a non-empty argv[0].', 'SUBPROCESS_INVALID_ARGV')
    }
    const conn = this.getConnection()
    if (!conn.capabilities.pty) {
      throw new SubprocessError(
        'Paired device runner does not advertise interactive PTY support.',
        'SUBPROCESS_PTY_UNAVAILABLE',
      )
    }
    const outputStreamId = `term-${randomUUID()}`
    const outputPass = new PassThrough()

    const unregisterOutput = conn.registerStream(outputStreamId, {
      onData(chunk) {
        outputPass.write(chunk)
      },
      onEnd(err) {
        if (err) {
          outputPass.destroy(err)
        } else {
          outputPass.end()
        }
      },
    })

    let spawned: { termId: string; pid: number }
    try {
      spawned = await conn.call(
        'term.spawn',
        {
          argv: [...spec.argv],
          cwd: spec.cwd,
          ...(spec.env !== undefined ? { env: { ...spec.env } } : {}),
          cols: spec.cols,
          rows: spec.rows,
          terminalType: spec.terminalType,
          ...(spec.shellActivity !== undefined ? { shellActivity: spec.shellActivity } : {}),
          graceMs: spec.graceMs,
          outputStreamId,
        },
        spec.signal,
      )
    } catch (err) {
      unregisterOutput()
      outputPass.end()
      throw err
    }

    const termId = spawned.termId
    const done: Promise<SubprocessOutcome> = (async () => {
      try {
        const waited = await conn.call('term.wait', { termId }, undefined, { timeoutMs: 0 })
        return {
          exitCode: waited.exitCode,
          signal: waited.signal as NodeJS.Signals | null,
        }
      } finally {
        unregisterOutput()
        outputPass.end()
      }
    })()

    return {
      pid: spawned.pid,
      output: outputPass,
      done,
      async write(data: string): Promise<void> {
        await conn.call('term.write', { termId, data })
      },
      async resize(cols: number, rows: number): Promise<void> {
        await conn.call('term.resize', { termId, cols, rows })
      },
      async inspectForeground(): Promise<SubprocessTerminalForeground | undefined> {
        const res = await conn.call('term.inspectForeground', { termId })
        return res.foreground ?? undefined
      },
      async inspectActivity(): Promise<SubprocessTerminalActivity> {
        const res = await conn.call('term.inspectActivity', { termId })
        return res.activity
      },
      async signalForeground(signal: SubprocessTerminalSignal): Promise<number> {
        const res = await conn.call('term.signalForeground', { termId, signal })
        return res.processGroupId
      },
      async terminate(): Promise<void> {
        if (!conn.closed) {
          await conn.call('term.terminate', { termId }).catch(() => undefined)
        }
        await done.then(
          () => undefined,
          () => undefined,
        )
      },
    }
  }
}
