/**
 * Routing `FileReferenceService` (`ctx.fileReferences`): powers `@` file
 * autocomplete over the reverse device tunnel for paired device workspaces,
 * suppresses host files in pure cloud workspaces, and falls back gracefully
 * when a paired device is offline or the caller is unauthorized.
 * @module @deepseek-ai/dsh-experimental-execution-router/routing-file-references
 */

import { readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import FileReferenceService, {
  FILE_REFERENCE_PROMPT,
  type FileReferenceCandidate,
} from '@deepseek-ai/dsh-file-reference'
import type {} from '@deepseek-ai/dsh-experimental-identity'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { ExecutionRouterService } from './index.ts'

const DEFAULT_MAX_RESULTS = 20
const DEFAULT_MAX_ENTRIES = 50_000
const DEFAULT_EXCLUDED_DIRECTORIES = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
] as const

async function listLocalCandidates(
  root: string,
  query: string,
  maxResults: number,
  maxEntries: number,
  signal: AbortSignal,
): Promise<FileReferenceCandidate[]> {
  const excluded = new Set<string>(DEFAULT_EXCLUDED_DIRECTORIES)
  let frontier: string[] = [root]
  const results: FileReferenceCandidate[] = []
  const queryLower = query.trim().toLowerCase()
  let visited = 0

  walk: while (frontier.length > 0 && visited < maxEntries && !signal.aborted) {
    const nextFrontier: string[] = []
    for (const dir of frontier) {
      let dirents
      try {
        dirents = await readdir(dir, { withFileTypes: true })
      } catch (err) {
        void err
        continue
      }
      for (const d of dirents) {
        if (visited >= maxEntries) break walk
        if (d.isSymbolicLink()) continue
        if (d.isDirectory() && excluded.has(d.name)) continue
        visited += 1
        const fullPath = join(dir, d.name)
        const rel = relative(root, fullPath).split(sep).join('/')
        const matches = queryLower.length === 0 || rel.toLowerCase().includes(queryLower)
        if (d.isDirectory()) {
          if (matches) results.push({ path: rel, kind: 'directory' })
          nextFrontier.push(fullPath)
        } else if (matches) {
          results.push({ path: rel, kind: 'file' })
        }
      }
    }
    frontier = nextFrontier
  }
  results.sort((a, b) => a.path.localeCompare(b.path))
  return results.slice(0, maxResults)
}

/** Configuration for {@link RoutingFileReferenceService}. */
export interface RoutingFileReferenceConfig {
  /** Maximum ranked candidates returned for one `@` query. @default 20 */
  readonly maxResults?: number
  /** Maximum indexed paths scanned per query. @default 50000 */
  readonly maxEntries?: number
  /** Whether pure cloud workspaces return empty candidates instead of host paths. @default true */
  readonly hideLocalToolsInCloudWorkspaces?: boolean
  /** Whether collaboration guests can list read-only files on an owner's paired device. @default true */
  readonly allowGuestReadOnOwnerDevice?: boolean
}

/**
 * Per-session routing `ctx.fileReferences` service forwarding `@` file
 * completion queries to paired local runners over the reverse tunnel.
 */
export class RoutingFileReferenceService extends FileReferenceService {
  static readonly inject = ['deviceHub', 'executionRouter']

  private readonly maxResults: number
  private readonly maxEntries: number
  private readonly hideLocalToolsInCloudWorkspaces: boolean
  private readonly allowGuestReadOnOwnerDevice: boolean

  constructor(ctx: Context, config: RoutingFileReferenceConfig = {}) {
    super(ctx)
    this.maxResults = config.maxResults ?? DEFAULT_MAX_RESULTS
    this.maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.hideLocalToolsInCloudWorkspaces = config.hideLocalToolsInCloudWorkspaces ?? true
    this.allowGuestReadOnOwnerDevice = config.allowGuestReadOnOwnerDevice ?? true

    this.ctx.on('agent/created', ({ agent }) => {
      const prompt = agent.ctx.get('systemPrompt')
      if (!prompt || typeof prompt.section !== 'function' || typeof prompt.getSectionOrder !== 'function') return
      const router: ExecutionRouterService = this.ctx.executionRouter
      const { binding } = router.resolveSessionBinding(agent.session)
      if (!binding && this.hideLocalToolsInCloudWorkspaces) return
      prompt.section({
        name: 'context:file-reference',
        order: prompt.getSectionOrder('FILE_REFERENCE'),
        text: FILE_REFERENCE_PROMPT,
        retirement: 'The instructions for context:file-reference no longer apply.',
      })
    })
  }

  override async list(
    agent: Agent,
    query: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted()
    const router: ExecutionRouterService = this.ctx.executionRouter
    const { binding } = router.resolveSessionBinding(agent.session)
    if (!binding) {
      if (this.hideLocalToolsInCloudWorkspaces) {
        return []
      }
      const wd = this.ctx.get('workingDirectory')
      const cwd = wd ? wd.get(agent.session) : agent.session.header.cwd
      if (!cwd) return []
      return await listLocalCandidates(cwd, query, this.maxResults, this.maxEntries, signal)
    }

    const identity = this.ctx.get('identity')
    if (identity) {
      const caller = identity.currentAccount()
      if (!caller) return []
      if (caller.id !== binding.ownerAccountId && !this.allowGuestReadOnOwnerDevice) {
        return []
      }
    }

    if (!this.ctx.deviceHub.isDeviceOnline(binding.deviceId)) {
      return []
    }
    return await this.ctx.deviceHub.searchDeviceFiles(
      binding.deviceId,
      {
        root: binding.remoteRoot,
        query,
        maxResults: this.maxResults,
        maxEntries: this.maxEntries,
        excludedDirectories: DEFAULT_EXCLUDED_DIRECTORIES,
      },
      signal,
    )
  }
}
