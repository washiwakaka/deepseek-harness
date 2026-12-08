import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RunnerMcpRelay,
  RunnerRootFence,
  RunnerRpcExecutor,
  canonicalizeAuthorizedRoots,
  detectRunnerBash,
} from '@deepseek-ai/dsh-experimental-device-runner/runner'
import type { TunnelFrame } from '@deepseek-ai/dsh-experimental-device-protocol'

const MOCK_MCP_SERVER_SCRIPT = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write('\\n');
    process.stdout.write('not-json-noise\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notify' }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99999, result: {} }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    if (process.env.MCP_EMPTY_TOOLS === '1') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: '', description: 'ignored' },
          { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
          { name: 'plain', inputSchema: null },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (name === 'fail') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom' } }) + '\\n');
      return;
    }
    if (name === 'fail-no-msg') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000 } }) + '\\n');
      return;
    }
    if (name === 'hang') {
      return;
    }
    if (name === 'exit-now') {
      process.exit(1);
    }
    if (name === 'non-array') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: 'bad' } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { isError: false, content: [{ type: 'text', text: 'ECHO:' + JSON.stringify(msg.params?.arguments ?? {}) }] },
    }) + '\\n');
  }
});
`

describe('Phase 2 device-runner capabilities (pwsh, roots.search, fs.watch, PTY, local stdio MCP)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('detects Windows pwsh fallback and explicit DSH_RUNNER_PWSH override', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-pwsh-detect-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const fakePwsh = join(dir, 'pwsh.exe')
    const fakeBash = join(dir, 'bash.exe')
    await writeFile(fakePwsh, '#!/bin/sh\necho pwsh\n', 'utf8')
    await chmod(fakePwsh, 0o755)

    const pwshOnly = await detectRunnerBash('win32', {
      PATH: dir,
      ProgramFiles: join(dir, 'nope1'),
      'ProgramFiles(x86)': join(dir, 'nope2'),
      SystemRoot: join(dir, 'nope3'),
    })
    expect(pwshOnly).toEqual({ shell: 'pwsh', pwshPath: fakePwsh })

    const explicitPwsh = await detectRunnerBash('win32', {
      DSH_RUNNER_PWSH: fakePwsh,
      PATH: '',
      ProgramFiles: join(dir, 'nope1'),
      'ProgramFiles(x86)': join(dir, 'nope2'),
      SystemRoot: join(dir, 'nope3'),
    })
    expect(explicitPwsh).toEqual({ shell: 'pwsh', pwshPath: fakePwsh })

    await writeFile(fakeBash, '#!/bin/sh\necho bash\n', 'utf8')
    await chmod(fakeBash, 0o755)
    const both = await detectRunnerBash('win32', {
      DSH_RUNNER_BASH: fakeBash,
      DSH_RUNNER_PWSH: fakePwsh,
      PATH: '',
      ProgramFiles: join(dir, 'nope1'),
      'ProgramFiles(x86)': join(dir, 'nope2'),
      SystemRoot: join(dir, 'nope3'),
    })
    expect(both).toEqual({ shell: 'bash', bashPath: fakeBash, pwshPath: fakePwsh })
  })

  it('exercises RunnerMcpRelay discovery, invocation, errors, aborts, exit, and dispose', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-relay-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const scriptPath = join(dir, 'mock-mcp.cjs')
    await writeFile(scriptPath, MOCK_MCP_SERVER_SCRIPT, 'utf8')

    const relay = new RunnerMcpRelay({
      mock: { command: process.execPath, args: [scriptPath], env: { MCP_TEST: '1' }, cwd: dir },
      empty: { command: process.execPath, args: [scriptPath], env: { MCP_EMPTY_TOOLS: '1' } },
      bad: { command: join(dir, 'non-existent-binary-xyz') },
    })
    cleanups.push(() => relay.dispose())

    expect(relay.serverNames).toEqual(['mock', 'empty', 'bad'])
    expect(relay.listServers()).toEqual([
      { name: 'mock', connected: false, toolCount: 0 },
      { name: 'empty', connected: false, toolCount: 0 },
      { name: 'bad', connected: false, toolCount: 0 },
    ])
    expect(await relay.listTools('empty')).toEqual([])

    const tools = await relay.listTools('mock')
    expect(tools).toEqual([
      {
        server: 'mock',
        name: 'echo',
        description: 'Echo text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
      {
        server: 'mock',
        name: 'plain',
        inputSchema: { type: 'object', properties: {} },
      },
    ])
    expect(relay.listServers()[0]).toEqual({ name: 'mock', connected: true, toolCount: 2 })

    const res = await relay.callTool('mock', 'echo', { text: 'hello' })
    expect(res).toEqual({
      isError: false,
      content: [{ type: 'text', text: 'ECHO:{"text":"hello"}' }],
    })
    const nonArr = await relay.callTool('mock', 'non-array')
    expect(nonArr).toEqual({ isError: true, content: [] })

    await expect(relay.callTool('mock', 'fail')).rejects.toThrow('boom')
    await expect(relay.callTool('mock', 'fail-no-msg')).rejects.toThrow('Local MCP server error.')
    await expect(relay.callTool('unknown-srv', 'echo')).rejects.toThrow('not configured')

    // Pre-aborted and mid-flight abort
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(relay.callTool('mock', 'echo', {}, preAborted.signal)).rejects.toThrow('aborted')

    const midAbort = new AbortController()
    const hangPromise = relay.callTool('mock', 'hang', {}, midAbort.signal)
    await new Promise(resolve => setTimeout(resolve, 20))
    midAbort.abort()
    await expect(hangPromise).rejects.toThrow('aborted')

    // Process exit rejects pending request and clears live client
    await expect(relay.callTool('mock', 'exit-now')).rejects.toThrow('exited')

    // Spawn error rejects cleanly
    await expect(relay.listTools('bad')).rejects.toThrow('failed')

    // Reconnect and verify dispose rejects in-flight call cleanly
    await relay.listTools('mock')
    const disposeHang = relay.callTool('mock', 'hang')
    await new Promise(resolve => setTimeout(resolve, 20))
    await relay.dispose()
    await expect(disposeHang).rejects.toThrow('disposed')
  })

  it('exercises roots.search, fs.watch/unwatch, term.*, and mcp.* RPCs in RunnerRpcExecutor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-rpc-p2-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const scriptPath = join(dir, 'mock-mcp.cjs')
    await writeFile(scriptPath, MOCK_MCP_SERVER_SCRIPT, 'utf8')

    await mkdir(join(dir, 'src'))
    await mkdir(join(dir, 'node_modules'))
    await mkdir(join(dir, 'unreadable'))
    await writeFile(join(dir, 'src', 'index.ts'), 'export const x = 1\n', 'utf8')
    await writeFile(join(dir, 'src', 'index-helper.ts'), 'export const y = 2\n', 'utf8')
    await writeFile(join(dir, 'src', 'my-index.ts'), 'export const z = 3\n', 'utf8')
    await writeFile(join(dir, 'node_modules', 'ignored.js'), '', 'utf8')
    await symlink(join(dir, 'src', 'index.ts'), join(dir, 'src', 'link.ts'))
    await chmod(join(dir, 'unreadable'), 0o000)
    cleanups.push(() => chmod(join(dir, 'unreadable'), 0o755).catch(() => undefined))

    const roots = await canonicalizeAuthorizedRoots([{ path: dir }])
    const fence = new RunnerRootFence('darwin', roots)
    const executor = new RunnerRpcExecutor(fence, {
      mock: { command: process.execPath, args: [scriptPath] },
    })
    await executor.start()
    cleanups.push(() => executor.dispose())

    expect(executor.mcpServerNames).toEqual(['mock'])
    const frames: TunnelFrame[] = []
    const sendFrame = (frame: TunnelFrame): void => {
      frames.push(frame)
    }
    const signal = new AbortController().signal

    // roots.search ranking across empty, exact, prefix, path prefix, basename includes, path includes, no match
    const emptyRes = (await executor.execute(
      'roots.search',
      { root: roots[0]!.path, query: '', maxResults: 20, maxEntries: 100, excludedDirectories: ['node_modules'] },
      sendFrame,
      signal,
    )) as { candidates: Array<{ path: string; kind: string }> }
    expect(emptyRes.candidates.some(c => c.path === 'src/index.ts')).toBe(true)
    expect(emptyRes.candidates.some(c => c.path.includes('node_modules'))).toBe(false)

    const exactRes = (await executor.execute(
      'roots.search',
      { root: roots[0]!.path, query: 'index.ts', maxResults: 5, maxEntries: 100, excludedDirectories: ['node_modules'] },
      sendFrame,
      signal,
    )) as { candidates: Array<{ path: string }> }
    expect(exactRes.candidates[0]?.path).toBe('src/index.ts')

    const prefixRes = (await executor.execute(
      'roots.search',
      { root: roots[0]!.path, query: 'index', maxResults: 5, maxEntries: 100, excludedDirectories: ['node_modules'] },
      sendFrame,
      signal,
    )) as { candidates: Array<{ path: string }> }
    expect(prefixRes.candidates.map(c => c.path)).toContain('src/index-helper.ts')
    expect(prefixRes.candidates.map(c => c.path)).toContain('src/my-index.ts')

    const pathPrefixRes = (await executor.execute(
      'roots.search',
      { root: roots[0]!.path, query: 'src/index', maxResults: 5, maxEntries: 100, excludedDirectories: ['node_modules'] },
      sendFrame,
      signal,
    )) as { candidates: Array<{ path: string }> }
    expect(pathPrefixRes.candidates.length).toBeGreaterThan(0)

    const pathIncludesRes = (await executor.execute(
      'roots.search',
      { root: roots[0]!.path, query: 'rc/my', maxResults: 5, maxEntries: 100, excludedDirectories: ['node_modules'] },
      sendFrame,
      signal,
    )) as { candidates: Array<{ path: string }> }
    expect(pathIncludesRes.candidates[0]?.path).toBe('src/my-index.ts')

    const noMatchRes = (await executor.execute(
      'roots.search',
      { root: roots[0]!.path, query: 'zzzz-missing', maxResults: 5, maxEntries: 2, excludedDirectories: ['node_modules'] },
      sendFrame,
      signal,
    )) as { candidates: Array<{ path: string }> }
    expect(noMatchRes.candidates).toEqual([])

    // fs.watch / fs.unwatch
    const resolvedDir = (await executor.execute('fs.resolve', { path: join(roots[0]!.path, 'src') }, sendFrame, signal)) as {
      target: { targetKey: string; displayPath: string }
    }
    const watchRes = (await executor.execute('fs.watch', { target: resolvedDir.target }, sendFrame, signal)) as {
      watchId: string
    }
    await writeFile(join(dir, 'src', 'touched.ts'), 'export const t = 1\n', 'utf8')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(frames.some(f => f.type === 'watch.event' && f.watchId === watchRes.watchId)).toBe(true)
    await executor.execute('fs.unwatch', { watchId: watchRes.watchId }, sendFrame, signal)
    await executor.execute('fs.unwatch', { watchId: 'non-existent-watch' }, sendFrame, signal)

    // term.* RPCs
    const termEnv = (await executor.execute('term.environment', {}, sendFrame, signal)) as { platform: string }
    expect(termEnv.platform).toBe('posix')

    const abortedSignal = new AbortController()
    abortedSignal.abort()
    await expect(
      executor.execute(
        'term.spawn',
        {
          argv: ['/bin/sh'],
          cwd: roots[0]!.path,
          cols: 80,
          rows: 24,
          terminalType: 'xterm-256color',
          graceMs: 1000,
          outputStreamId: 'out-aborted',
        },
        sendFrame,
        abortedSignal.signal,
      ),
    ).rejects.toThrow('aborted')

    // Missing termId errors across all term.* verbs
    await expect(executor.execute('term.write', { termId: 'missing', data: 'x' }, sendFrame, signal)).rejects.toThrow('not found')
    await expect(executor.execute('term.resize', { termId: 'missing', cols: 80, rows: 24 }, sendFrame, signal)).rejects.toThrow('not found')
    await expect(executor.execute('term.inspectForeground', { termId: 'missing' }, sendFrame, signal)).rejects.toThrow('not found')
    await expect(executor.execute('term.inspectActivity', { termId: 'missing' }, sendFrame, signal)).rejects.toThrow('not found')
    await expect(executor.execute('term.signalForeground', { termId: 'missing', signal: 'SIGINT' }, sendFrame, signal)).rejects.toThrow('not found')
    await expect(executor.execute('term.wait', { termId: 'missing' }, sendFrame, signal)).rejects.toThrow('not found')
    expect(await executor.execute('term.terminate', { termId: 'missing' }, sendFrame, signal)).toEqual({ ok: true })

    // Live interactive PTY session: spawn -> write -> resize -> inspect -> signal -> exit
    const spawned = (await executor.execute(
      'term.spawn',
      {
        argv: ['/bin/sh'],
        cwd: roots[0]!.path,
        env: { DSH_TERM_TEST: '1' },
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        shellActivity: true,
        graceMs: 1500,
        outputStreamId: 'term-stream-1',
      },
      sendFrame,
      signal,
    )) as { termId: string; pid: number }
    expect(spawned.pid).toBeGreaterThan(0)
    await executor.execute('term.resize', { termId: spawned.termId, cols: 100, rows: 30 }, sendFrame, signal)
    const activity = (await executor.execute('term.inspectActivity', { termId: spawned.termId }, sendFrame, signal)) as {
      activity: { state: string; revision: number }
    }
    expect(['idle', 'busy', 'unknown']).toContain(activity.activity.state)
    const fg = await executor.execute('term.inspectForeground', { termId: spawned.termId }, sendFrame, signal)
    expect(fg).toHaveProperty('foreground')
    await executor.execute('term.signalForeground', { termId: spawned.termId, signal: 'SIGINT' }, sendFrame, signal)
    await executor.execute('term.write', { termId: spawned.termId, data: 'echo TERM_DONE\nexit 0\n' }, sendFrame, signal)
    const waited = (await executor.execute('term.wait', { termId: spawned.termId }, sendFrame, signal)) as {
      exitCode: number | null
    }
    expect(waited.exitCode).toBe(0)

    // Pre-aborted and mid-wait abort + term.terminate + terminateAllProcesses cleanup
    const spawned2 = (await executor.execute(
      'term.spawn',
      {
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: roots[0]!.path,
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 500,
        outputStreamId: 'term-stream-2',
      },
      sendFrame,
      signal,
    )) as { termId: string }
    await expect(executor.execute('term.wait', { termId: spawned2.termId }, sendFrame, abortedSignal.signal)).rejects.toThrow('aborted')

    const spawned3 = (await executor.execute(
      'term.spawn',
      {
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: roots[0]!.path,
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 500,
        outputStreamId: 'term-stream-3',
      },
      sendFrame,
      signal,
    )) as { termId: string }
    const waitAbortAc = new AbortController()
    const waitPromise = executor.execute('term.wait', { termId: spawned3.termId }, sendFrame, waitAbortAc.signal)
    setTimeout(() => {
      waitAbortAc.abort()
    }, 50)
    await waitPromise

    const spawned4 = (await executor.execute(
      'term.spawn',
      {
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: roots[0]!.path,
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 500,
        outputStreamId: 'term-stream-4',
      },
      sendFrame,
      signal,
    )) as { termId: string }
    await executor.execute('term.terminate', { termId: spawned4.termId }, sendFrame, signal)

    // Also spawn a terminal + watcher and verify terminateAllProcesses cleans them both up
    await executor.execute('fs.watch', { target: resolvedDir.target }, sendFrame, signal)
    await executor.execute(
      'term.spawn',
      {
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: roots[0]!.path,
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 500,
        outputStreamId: 'term-stream-5',
      },
      sendFrame,
      signal,
    )

    // mcp.* RPCs
    const servers = (await executor.execute('mcp.servers.list', {}, sendFrame, signal)) as {
      servers: Array<{ name: string }>
    }
    expect(servers.servers.map(s => s.name)).toEqual(['mock'])
    const mcpTools = (await executor.execute('mcp.tools.list', {}, sendFrame, signal)) as {
      tools: Array<{ name: string }>
    }
    expect(mcpTools.tools.some(t => t.name === 'echo')).toBe(true)
    const mcpCall = (await executor.execute(
      'mcp.tools.call',
      { server: 'mock', tool: 'echo', arguments: { ok: true } },
      sendFrame,
      signal,
    )) as { isError: boolean; content: Array<{ text: string }> }
    expect(mcpCall.isError).toBe(false)
    expect(mcpCall.content[0]?.text).toContain('"ok":true')

    // Also cover fs.watch error callback, term.environment without defaultShell, and null foreground
    type LocalCtxInternals = {
      fs: { watch: (...a: unknown[]) => unknown }
      subprocess: {
        terminalEnvironment: (...a: unknown[]) => unknown
        spawnTerminal: (...a: unknown[]) => unknown
      }
    }
    const localCtx = Reflect.get(executor, 'localCtx') as LocalCtxInternals
    const origWatch = localCtx.fs.watch.bind(localCtx.fs)
    let capturedWatchCb: ((err?: Error) => void) | undefined
    localCtx.fs.watch = (async (_target: unknown, cb: (err?: Error) => void) => {
      capturedWatchCb = cb
      return async () => undefined
    }) as never
    const watchErrRes = (await executor.execute('fs.watch', { target: resolvedDir.target }, sendFrame, signal)) as { watchId: string }
    capturedWatchCb?.(new Error('inotify limit'))
    expect(frames.some(f => f.type === 'watch.event' && f.watchId === watchErrRes.watchId && f.error !== undefined)).toBe(true)
    localCtx.fs.watch = origWatch

    const origTermEnv = localCtx.subprocess.terminalEnvironment.bind(localCtx.subprocess)
    localCtx.subprocess.terminalEnvironment = async () => ({ platform: 'posix' as const })
    expect(await executor.execute('term.environment', {}, sendFrame, signal)).toEqual({ platform: 'posix' })
    localCtx.subprocess.terminalEnvironment = origTermEnv

    type TermMap = Map<string, { handle: { inspectForeground: () => Promise<unknown> } }>
    const activeTerms = Reflect.get(executor, 'activeTerminals') as TermMap
    const spawnedFgNull = (await executor.execute(
      'term.spawn',
      {
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: roots[0]!.path,
        cols: 80,
        rows: 24,
        terminalType: 'xterm-256color',
        graceMs: 500,
        outputStreamId: 'term-stream-fgnull',
      },
      sendFrame,
      signal,
    )) as { termId: string }
    const termEntry = activeTerms.get(spawnedFgNull.termId)!
    termEntry.handle.inspectForeground = async () => undefined
    expect(await executor.execute('term.inspectForeground', { termId: spawnedFgNull.termId }, sendFrame, signal)).toEqual({ foreground: null })

    // Cross-host packaged ripgrep remapping: nonexistent cloud host rg path transparently resolves to local packaged rg
    const rgSpawned = (await executor.execute(
      'proc.spawn',
      {
        argv: ['/cloud-host-only/nonexistent/rg', '--files', 'src'],
        cwd: roots[0]!.path,
        stdinMode: 'ignore',
        stdoutStreamId: 'rg-remap-out',
        stderrStreamId: 'rg-remap-err',
        graceMs: 1000,
      },
      sendFrame,
      signal,
    )) as { procId: string }
    const rgWaited = (await executor.execute('proc.wait', { procId: rgSpawned.procId }, sendFrame, signal)) as {
      exitCode: number | null
    }
    expect(rgWaited.exitCode).toBe(0)
    const rgOutput = frames
      .filter((f): f is Extract<TunnelFrame, { type: 'stream.data' }> => f.type === 'stream.data' && f.streamId === 'rg-remap-out')
      .map(f => Buffer.from(f.base64, 'base64').toString('utf8'))
      .join('')
    expect(rgOutput).toContain('index.ts')

    // Post-await abort cleanup for fs.watch and term.spawn (prevents leaked local watchers / PTY shells)
    const watchAbort = new AbortController()
    let unwatchedAfterAbort = false
    localCtx.fs.watch = async () => {
      watchAbort.abort()
      return async () => {
        unwatchedAfterAbort = true
      }
    }
    await expect(
      executor.execute('fs.watch', { target: resolvedDir.target }, sendFrame, watchAbort.signal),
    ).rejects.toMatchObject({ code: 'DEVICE_ABORTED' })
    expect(unwatchedAfterAbort).toBe(true)
    localCtx.fs.watch = origWatch

    const termAbort = new AbortController()
    let termTerminatedAfterAbort = false
    const origSpawnTerm = localCtx.subprocess.spawnTerminal.bind(localCtx.subprocess)
    localCtx.subprocess.spawnTerminal = async () => {
      termAbort.abort()
      return {
        pid: 1,
        output: { on: () => undefined, once: () => undefined },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate: async () => {
          termTerminatedAfterAbort = true
        },
      }
    }
    await expect(
      executor.execute(
        'term.spawn',
        {
          argv: ['/bin/sh'],
          cwd: roots[0]!.path,
          cols: 80,
          rows: 24,
          terminalType: 'xterm-256color',
          graceMs: 500,
          outputStreamId: 'term-abort-post',
        },
        sendFrame,
        termAbort.signal,
      ),
    ).rejects.toMatchObject({ code: 'DEVICE_ABORTED' })
    expect(termTerminatedAfterAbort).toBe(true)
    localCtx.subprocess.spawnTerminal = origSpawnTerm

    await executor.terminateAllProcesses()
  })

  it('RunnerMcpRelay deduplicates concurrent initialization and cleans up failed initialize', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-p2-mcp-race-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const slowInitScript = join(dir, 'slow-mcp.cjs')
    await writeFile(
      slowInitScript,
      `
const rl = require('node:readline').createInterface({ input: process.stdin });
let initCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    initCount += 1;
    process.stderr.write('x'.repeat(128 * 1024));
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) + '\\n');
    }, 30);
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: false, content: [{ type: 'text', text: 'inits=' + initCount }] } }) + '\\n');
  }
});
`,
      'utf8',
    )
    const failInitScript = join(dir, 'fail-init-mcp.cjs')
    await writeFile(
      failInitScript,
      `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'init boom' } }) + '\\n');
  }
});
`,
      'utf8',
    )
    const relay = new RunnerMcpRelay({
      slow: { command: process.execPath, args: [slowInitScript] },
      bad: { command: process.execPath, args: [failInitScript] },
    })
    cleanups.push(() => relay.dispose())

    const [a, b] = await Promise.all([
      relay.callTool('slow', 'ping', {}),
      relay.callTool('slow', 'ping', {}),
    ])
    expect(a.content).toEqual([{ type: 'text', text: 'inits=1' }])
    expect(b.content).toEqual([{ type: 'text', text: 'inits=1' }])

    // Trigger stdin error handler safely on live client to keep broken-pipe tolerance covered
    const liveClients = Reflect.get(relay, 'clients') as Map<string, { child: { stdin: { emit: (e: string, err: Error) => void } } }>
    liveClients.get('slow')?.child.stdin.emit('error', new Error('EPIPE'))

    await expect(relay.callTool('bad', 'ping', {})).rejects.toThrow('init boom')
    expect(relay.listServers().find(s => s.name === 'bad')?.connected).toBe(false)
  })
})
