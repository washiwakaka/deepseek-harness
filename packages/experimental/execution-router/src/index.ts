/**
 * Cloud execution router Cordis service (`ctx.executionRouter`):
 * - Provides routing `ctx.fs`, `ctx.subprocess`, and `ctx.sandbox` backed by
 *   `AsyncLocalStorage` so each tool call transparently runs on its session's
 *   paired developer device (or host fallback outside device workspaces).
 * - Maps `'working-directory/access'` and `working-directory:current` prompt
 *   context to the paired device's `remoteRoot`, and suppresses cloud host
 *   placeholder paths in pure cloud workspaces.
 * - Automatically hides local filesystem/shell tools on pure cloud workspaces
 *   via scoped `agent.ctx.tools.restrict({ deny })`.
 * - Hard-denies write/exec tools on a developer's paired device when triggered
 *   by a non-owner guest in a collaboration room or branch.
 * - Contributes a factual execution-environment section to `ctx.systemPrompt`.
 * @module @deepseek-ai/dsh-experimental-execution-router
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-experimental-collaboration'
import type { DeviceWorkspaceBinding } from '@deepseek-ai/dsh-experimental-device-hub'
import type {} from '@deepseek-ai/dsh-experimental-identity'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { DeviceError } from '@deepseek-ai/dsh-experimental-device-protocol'
import {
  DEFAULT_GUEST_FORBIDDEN_TOOLS,
  DEFAULT_LOCAL_ONLY_TOOLS,
  runWithExecutionRoute,
} from './context.ts'
import type { ExecutionRouteContext } from './context.ts'
import { RoutingFileReferenceService } from './routing-file-references.ts'
import { RoutingFileSystem } from './routing-fs.ts'
import { RoutingSandboxProvider } from './routing-sandbox.ts'
import { RoutingSubprocessRuntime } from './routing-subprocess.ts'

/** Configuration for {@link ExecutionRouterService}. */
export interface ExecutionRouterConfig {
  /** Mount {@link RoutingFileSystem} as `ctx.fs`. @default true */
  provideFs?: boolean
  /** Mount {@link RoutingSubprocessRuntime} as `ctx.subprocess`. @default true */
  provideSubprocess?: boolean
  /** Mount {@link RoutingSandboxProvider} as `ctx.sandbox`. @default true */
  provideSandbox?: boolean
  /** Mount {@link RoutingFileReferenceService} as `ctx.fileReferences`. @default true */
  provideFileReferences?: boolean
  /** Hide local filesystem/shell tools automatically in pure cloud workspaces. @default true */
  hideLocalToolsInCloudWorkspaces?: boolean
  /** Allow non-owner collaboration guests to run read-only local tools (`read`/`glob`/`grep`) on a device workspace. @default true */
  allowGuestReadOnOwnerDevice?: boolean
  /** Override the list of local-only tool names hidden in pure cloud workspaces. */
  localOnlyTools?: string[]
  /** Override the list of mutating/exec tool names hard-denied for non-owner guests. */
  guestForbiddenTools?: string[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Per-session execution router switching cloud workspaces and paired devices. */
    executionRouter: ExecutionRouterService
  }
}

const roomActorStateSchema = zod.object({
  occupants: zod.array(zod.string()),
  lastHumanActorId: zod.string().nullable(),
})

type RoomActorProjectionState = zod.infer<typeof roomActorStateSchema>
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/**
 * Cordis plugin coordinating per-session device routing, cloud workspace tool
 * pruning, working-directory mapping, collaboration guest ACLs, and system prompt facts.
 */
export class ExecutionRouterService extends Service {
  static readonly inject = ['deviceHub']

  static readonly Config: z<ExecutionRouterConfig> = z.object({
    provideFs: z.boolean().default(true).description('Register RoutingFileSystem as ctx.fs'),
    provideSubprocess: z.boolean().default(true).description('Register RoutingSubprocessRuntime as ctx.subprocess'),
    provideSandbox: z.boolean().default(true).description('Register RoutingSandboxProvider as ctx.sandbox'),
    provideFileReferences: z
      .boolean()
      .default(true)
      .description('Register RoutingFileReferenceService as ctx.fileReferences'),
    hideLocalToolsInCloudWorkspaces: z
      .boolean()
      .default(true)
      .description('Hide local filesystem and shell tools in pure cloud workspaces'),
    allowGuestReadOnOwnerDevice: z
      .boolean()
      .default(true)
      .description('Allow non-owner collaboration room guests read-only access on a device workspace'),
    localOnlyTools: z
      .array(z.string())
      .default([...DEFAULT_LOCAL_ONLY_TOOLS])
      .description('Local tool names hidden automatically in pure cloud workspaces'),
    guestForbiddenTools: z
      .array(z.string())
      .default([...DEFAULT_GUEST_FORBIDDEN_TOOLS])
      .description('Mutating or command-execution tool names hard-denied to non-owner guests'),
  })

  private readonly provideFs: boolean
  private readonly provideSubprocess: boolean
  private readonly provideSandbox: boolean
  private readonly provideFileReferences: boolean
  private readonly hideLocalToolsInCloudWorkspaces: boolean
  private readonly allowGuestReadOnOwnerDevice: boolean
  private readonly localOnlyTools: ReadonlySet<string>
  private readonly guestForbiddenTools: ReadonlySet<string>
  private readonly lastTurnActorBySession = new Map<SessionId, string>()
  private roomActorProjection: ProjectionHandle<RoomActorProjectionState> | undefined

  constructor(ctx: Context, config: ExecutionRouterConfig) {
    super(ctx, 'executionRouter')
    this.provideFs = Boolean(config.provideFs)
    this.provideSubprocess = Boolean(config.provideSubprocess)
    this.provideSandbox = Boolean(config.provideSandbox)
    this.provideFileReferences = Boolean(config.provideFileReferences)
    this.hideLocalToolsInCloudWorkspaces = Boolean(config.hideLocalToolsInCloudWorkspaces)
    this.allowGuestReadOnOwnerDevice = Boolean(config.allowGuestReadOnOwnerDevice)
    this.localOnlyTools = new Set(config.localOnlyTools)
    this.guestForbiddenTools = new Set(config.guestForbiddenTools)
  }

  /** Mount routing capability providers and attach session/tool/prompt listeners. */
  async [Service.init](): Promise<void> {
    if (this.provideFs) {
      await this.ctx.plugin(RoutingFileSystem)
    }
    if (this.provideSubprocess) {
      await this.ctx.plugin(RoutingSubprocessRuntime, {
        hideLocalToolsInCloudWorkspaces: this.hideLocalToolsInCloudWorkspaces,
      })
    }
    if (this.provideSandbox) {
      await this.ctx.plugin(RoutingSandboxProvider)
    }
    if (this.provideFileReferences) {
      await this.ctx.plugin(RoutingFileReferenceService, {
        hideLocalToolsInCloudWorkspaces: this.hideLocalToolsInCloudWorkspaces,
        allowGuestReadOnOwnerDevice: this.allowGuestReadOnOwnerDevice,
      })
    }

    this.registerWorkingDirectoryHook()
    this.registerRoomActorProjection()
    this.registerActorTrackingHooks()
    this.registerToolHooks()
    this.registerDeviceMcpTools()
    this.registerAgentCreationHook()
    this.registerSystemPromptSection()
  }

  /**
   * Walk `session.header.parentSession` links to locate the originating root
   * session for subagents so device bindings and guest ACLs stay inherited.
   * @param session - active session (root or delegated subagent).
   * @returns root resident session, or `session` itself when no parent is resident.
   */
  resolveRootSession(session: Session): Session {
    const sessions = this.ctx.get('sessions')
    if (!sessions || session.header.parentSession === undefined) {
      return session
    }
    const visited = new Set<SessionId>([session.id])
    let current = session
    while (current.header.parentSession !== undefined && !visited.has(current.header.parentSession)) {
      const parent = sessions.get(current.header.parentSession)
      if (!parent) break
      visited.add(parent.id)
      current = parent
    }
    return current
  }

  /**
   * Resolve the workspace id, optional device binding, and cloud placeholder
   * roots for a given session. Matches by `workspaceRegistry` membership or
   * canonical `cwd`, and falls back to scanning bindings directly when
   * `workspaceRegistry` is absent.
   * @param session - target session to inspect.
   * @returns resolved {@link ExecutionRouteContext}.
   */
  resolveSessionBinding(session: Session): ExecutionRouteContext {
    const rootSession = this.resolveRootSession(session)
    const registry = this.ctx.get('workspaceRegistry')
    const sessionCwd = session.header.cwd
    let resolvedWorkspaceId: WorkspaceId | undefined
    let binding: DeviceWorkspaceBinding | undefined
    const placeholderSet = new Set<string>()

    if (sessionCwd !== undefined) {
      placeholderSet.add(sessionCwd)
    }
    if (rootSession.header.cwd !== undefined) {
      placeholderSet.add(rootSession.header.cwd)
    }
    const workingDir = this.ctx.get('workingDirectory')
    if (workingDir) {
      placeholderSet.add(workingDir.get(session))
    }

    if (registry) {
      const workspaces = registry.list()
      const matched =
        workspaces.find(ws => ws.sessionIds.includes(session.id) || ws.sessionIds.includes(rootSession.id))
        ?? (sessionCwd !== undefined ? workspaces.find(ws => ws.path === sessionCwd) : undefined)
      if (matched) {
        resolvedWorkspaceId = matched.id
        placeholderSet.add(matched.path)
        binding = this.ctx.deviceHub.getWorkspaceBinding(matched.id)
      }
    }
    if (resolvedWorkspaceId === undefined && !binding && sessionCwd !== undefined) {
      const direct = this.ctx.deviceHub.listWorkspaceBindings().find(b => b.remoteRoot === sessionCwd)
      if (direct) {
        resolvedWorkspaceId = direct.workspaceId
        binding = direct
      }
    }

    // Never silently mount the room owner's paired device onto a guest's private collaboration branch.
    if (binding) {
      const collab = this.ctx.get('collaboration')
      const branch = collab?.branchOf(session) ?? collab?.branchOf(rootSession)
      if (branch?.ownerId !== undefined && String(branch.ownerId) !== binding.ownerAccountId) {
        return { workspaceId: resolvedWorkspaceId, binding: undefined }
      }
    }

    const placeholderRoots = binding
      ? [...placeholderSet].filter(dir => dir !== binding.remoteRoot)
      : undefined

    return {
      ...(resolvedWorkspaceId !== undefined ? { workspaceId: resolvedWorkspaceId } : {}),
      ...(binding !== undefined ? { binding } : {}),
      ...(placeholderRoots && placeholderRoots.length > 0 ? { placeholderRoots } : {}),
    }
  }

  /**
   * Determine the human account id responsible for a tool invocation, if known.
   * Checks collaboration branch ownership first, then the latest recorded
   * turn actor (captured on inbox insertion or human room post), and finally
   * the signed-in identity account on the current call stack.
   * @param agent - executing agent.
   * @returns account id string or `undefined` when unauthenticated/host-local.
   */
  resolveTriggeringAccountId(agent: Agent): string | undefined {
    const targetSession = this.resolveRootSession(agent.session)
    const collab = this.ctx.get('collaboration')
    if (collab) {
      const branch = collab.branchOf(agent.session) ?? collab.branchOf(targetSession)
      if (branch?.ownerId !== undefined) {
        return String(branch.ownerId)
      }
    }
    const recorded =
      this.lastTurnActorBySession.get(agent.session.id)
      ?? this.lastTurnActorBySession.get(targetSession.id)
    if (recorded !== undefined) {
      return recorded
    }
    const lastHumanRoomActor = this.findLastHumanCollaborationActor(targetSession)
    if (lastHumanRoomActor !== undefined) {
      return lastHumanRoomActor
    }
    const identity = this.ctx.get('identity')
    const current = identity?.currentAccount()
    return current ? String(current.id) : undefined
  }

  /**
   * Check whether a tool call on a device-bound workspace is allowed for the triggering actor.
   * @param toolName - invoked tool name.
   * @param binding - active workspace-to-device binding.
   * @param actorAccountId - human account id triggering the call, if known.
   * @param hasNonOwnerRoomMember - when true and `actorAccountId` is unknown, fail closed on mutating/exec tools.
   * @returns denial reason string when forbidden, or `undefined` when permitted.
   */
  evaluateGuestDevicePolicy(
    toolName: string,
    binding: DeviceWorkspaceBinding,
    actorAccountId: string | undefined,
    hasNonOwnerRoomMember: boolean = false,
  ): string | undefined {
    if (actorAccountId === binding.ownerAccountId) {
      return undefined
    }
    if (actorAccountId === undefined && !hasNonOwnerRoomMember) {
      return undefined
    }
    if (this.guestForbiddenTools.has(toolName)) {
      return `Tool "${toolName}" is denied: only the device owner (${binding.ownerAccountId}) may write files or run commands on this paired device.`
    }
    if (!this.allowGuestReadOnOwnerDevice && this.localOnlyTools.has(toolName)) {
      return `Tool "${toolName}" is denied: guest read access to the owner's paired device is disabled by host policy.`
    }
    return undefined
  }

  /**
   * Render the execution-environment system prompt section for a session.
   * @param session - session whose prompt is being assembled.
   * @returns factual environment guidance text, or empty string if no session.
   */
  renderEnvironmentPrompt(session: Session | undefined): string {
    if (!session) return ''
    const { binding } = this.resolveSessionBinding(session)
    if (!binding) {
      if (!this.hideLocalToolsInCloudWorkspaces) return ''
      return [
        '## Execution Environment',
        '- Workspace mode: Pure Cloud Workspace (no local repository or developer device attached).',
        '- Local filesystem and shell tools are disabled in this workspace. Use the available cloud tools, MCP integrations, web tools, and uploaded attachments.',
      ].join('\n')
    }

    const device = this.ctx.deviceHub.getDevice(binding.deviceId)
    const online = this.ctx.deviceHub.isDeviceOnline(binding.deviceId)
    const deviceLabel = device ? `${device.deviceName} (${device.platform}/${device.arch})` : `${binding.deviceId} (${binding.platform})`
    const shellLine =
      device?.capabilities.shell === 'bash'
        ? `- Shell: POSIX bash (${device.capabilities.bashPath ?? 'bash'}).`
        : device?.capabilities.shell === 'pwsh'
          ? `- Shell: PowerShell (${device.capabilities.pwshPath ?? 'pwsh'}).`
          : '- Shell: unavailable on this device (only filesystem operations are available).'
    const mcpServers = device?.capabilities.mcpServers ?? []
    const mcpLine =
      mcpServers.length > 0
        ? [`- Local private MCP servers: ${mcpServers.join(', ')} (use device_mcp_list / device_mcp_call).`]
        : []

    return [
      '## Execution Environment',
      `- Workspace mode: Paired Local Developer Device (${online ? 'online' : 'OFFLINE'}).`,
      `- Target device: ${deviceLabel}.`,
      `- Authorized remote workspace root: ${binding.remoteRoot}`,
      shellLine,
      ...mcpLine,
      ...(online
        ? []
        : ['- Notice: The paired device is currently offline. Local file and command tools will fail until the developer reconnects their local runner.']),
    ].join('\n')
  }

  private findLastHumanCollaborationActor(session: Session): string | undefined {
    const state = this.roomActorProjection?.stateOf(session)
    return state?.lastHumanActorId ?? undefined
  }

  private hasNonOwnerCollaborationMember(session: Session, ownerAccountId: string): boolean {
    const state = this.roomActorProjection?.stateOf(session)
    if (!state) return false
    return state.occupants.some(id => id !== ownerAccountId)
  }

  private registerRoomActorProjection(): void {
    this.ctx.inject(['sessionProjections'], async (projCtx) => {
      const handle = await projCtx.sessionProjections.register<'executionRouterRoomActors', RoomActorProjectionState>({
        key: 'executionRouterRoomActors',
        stateVersion: 1,
        stateSchema: roomActorStateSchema,
        init: (): RoomActorProjectionState => ({ occupants: [], lastHumanActorId: null }),
        apply: (state: RoomActorProjectionState, event): RoomActorProjectionState => {
          if (event.type === 'collaboration/occupant') {
            const id = String(event.data.actorId)
            return state.occupants.includes(id)
              ? state
              : { ...state, occupants: [...state.occupants, id] }
          }
          if (event.type === 'collaboration/occupant-removed') {
            const id = String(event.data.actorId)
            return state.occupants.includes(id)
              ? { ...state, occupants: state.occupants.filter(item => item !== id) }
              : state
          }
          if (event.type === 'collaboration/message' && event.data.kind === 'human') {
            const id = String(event.data.actorId)
            const occupants = state.occupants.includes(id) ? state.occupants : [...state.occupants, id]
            return { occupants, lastHumanActorId: id }
          }
          return state
        },
      })
      this.roomActorProjection = handle
      projCtx.effect(() => () => {
        this.roomActorProjection = undefined
      }, 'execution-router: clear room actor projection')
    })
  }

  private registerWorkingDirectoryHook(): void {
    this.ctx.on('working-directory/access', async (request, next) => {
      const { binding } = this.resolveSessionBinding(request.agent.session)
      if (binding) {
        return binding.remoteRoot
      }
      return await next()
    })
  }

  private registerActorTrackingHooks(): void {
    this.ctx.on('agent/inbox/inserted', ({ agent }) => {
      const current = this.ctx.get('identity')?.currentAccount()
      if (current) {
        this.lastTurnActorBySession.set(agent.session.id, String(current.id))
      } else {
        this.lastTurnActorBySession.delete(agent.session.id)
      }
    })
    this.ctx.on('agent/disposed', ({ agent }) => {
      this.lastTurnActorBySession.delete(agent.session.id)
    })
  }

  private registerToolHooks(): void {
    this.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.agent) {
        const { binding } = this.resolveSessionBinding(exec.agent.session)
        if (!binding) {
          if (this.hideLocalToolsInCloudWorkspaces && this.localOnlyTools.has(exec.name)) {
            return {
              kind: 'deny',
              reason: `Tool "${exec.name}" is unavailable in a Pure Cloud Workspace (no paired local device attached to this session).`,
            }
          }
          return await next()
        }
        const rootSession = this.resolveRootSession(exec.agent.session)
        const unresolvedSubagent =
          exec.agent.session.header.origin === 'subagent' && rootSession === exec.agent.session
        const actorAccountId = this.resolveTriggeringAccountId(exec.agent)
        const hasNonOwner =
          unresolvedSubagent
          || this.hasNonOwnerCollaborationMember(rootSession, binding.ownerAccountId)
        const denial = this.evaluateGuestDevicePolicy(exec.name, binding, actorAccountId, hasNonOwner)
        if (denial !== undefined) {
          return { kind: 'deny', reason: denial }
        }
        if (this.localOnlyTools.has(exec.name) && !this.ctx.deviceHub.isDeviceOnline(binding.deviceId)) {
          return {
            kind: 'deny',
            reason: `Paired device "${binding.deviceId}" is currently offline. Reconnect your local device runner to use "${exec.name}".`,
          }
        }
      }
      return await next()
    })

    this.ctx.on('tools/execute', async (exec, next) => {
      if (!exec.agent) {
        return await next()
      }
      const route = this.resolveSessionBinding(exec.agent.session)
      if (!route.binding) {
        return await next()
      }
      return await runWithExecutionRoute(route, next)
    })
  }

  private registerDeviceMcpTools(): void {
    this.ctx.inject(['tools'], (toolCtx) => {
      toolCtx.tools.register(
        defineTool({
          name: 'device_mcp_list',
          description: 'List private local stdio MCP tools exposed by the paired developer device attached to this session.',
          parameters: {
            server: {
              type: 'string',
              description: 'Optional local MCP server name filter.',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                tools: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      server: { type: 'string', required: true },
                      name: { type: 'string', required: true },
                      description: { type: 'string' },
                      inputSchema: { type: 'json', required: true },
                    },
                  },
                },
              },
            },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          isConcurrencySafe: () => true,
          execute: async (args, exec) => {
            const binding = exec.agent ? this.resolveSessionBinding(exec.agent.session).binding : undefined
            if (!binding) {
              throw new DeviceError('No paired developer device is bound to this session.', 'DEVICE_ACCESS_DENIED')
            }
            const tools = await this.ctx.deviceHub.listDeviceMcpTools(binding.deviceId, args.server, exec.signal)
            return {
              tools: tools.map(tool => ({
                server: tool.server,
                name: tool.name,
                ...(tool.description !== undefined ? { description: tool.description } : {}),
                inputSchema: JSON.parse(JSON.stringify(tool.inputSchema)) as JsonValue,
              })),
            }
          },
        }),
      )

      toolCtx.tools.register(
        defineTool({
          name: 'device_mcp_call',
          description: 'Invoke a tool on a private local stdio MCP server running on the paired developer device.',
          parameters: {
            server: {
              type: 'string',
              required: true,
              description: 'Configured local MCP server name on the paired device.',
            },
            tool: {
              type: 'string',
              required: true,
              description: 'MCP tool name to invoke.',
            },
            arguments: {
              type: 'object',
              additionalProperties: true,
              description: 'Optional JSON arguments passed to the local MCP tool.',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                isError: { type: 'boolean', required: true },
                content: { type: 'array', required: true },
              },
            },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args, exec) => {
            const binding = exec.agent ? this.resolveSessionBinding(exec.agent.session).binding : undefined
            if (!binding) {
              throw new DeviceError('No paired developer device is bound to this session.', 'DEVICE_ACCESS_DENIED')
            }
            const res = await this.ctx.deviceHub.callDeviceMcpTool(
              binding.deviceId,
              args.server,
              args.tool,
              args.arguments,
              exec.signal,
            )
            return {
              isError: res.isError,
              content: JSON.parse(JSON.stringify(res.content)) as JsonValue[],
            }
          },
        }),
      )
    })
  }

  private registerAgentCreationHook(): void {
    this.ctx.on('agent/created', ({ agent }) => {
      const scopedPrompt = agent.ctx.get('systemPrompt')
      if (scopedPrompt) {
        // Shadow global `working-directory:current` and `sandbox:policy` providers on
        // the agent's own layer so both `assemble()` and `refreshContext()` dynamically
        // reflect the current session's binding (including collaboration branches whose
        // ownership event is appended immediately after `agents.create()`).
        scopedPrompt.context({
          name: 'working-directory:current',
          order: scopedPrompt.getContextOrder('WORKING_DIRECTORY'),
          required: false,
          interpolate: false,
          text: () => {
            const { binding } = this.resolveSessionBinding(agent.session)
            if (binding) {
              return `Current working directory: ${JSON.stringify(binding.remoteRoot)}.`
            }
            if (this.hideLocalToolsInCloudWorkspaces) return ''
            const wd = this.ctx.get('workingDirectory')
            const dir = wd ? wd.get(agent.session) : agent.session.header.cwd
            return dir !== undefined ? `Current working directory: ${JSON.stringify(dir)}.` : ''
          },
        })
        scopedPrompt.context({
          name: 'sandbox:policy',
          order: scopedPrompt.getContextOrder('SANDBOX_POLICY'),
          required: false,
          interpolate: false,
          text: () => {
            const { binding } = this.resolveSessionBinding(agent.session)
            if (binding) {
              return `Current DSH file policy: paired developer device workspace-write confined to authorized remote root ${JSON.stringify(binding.remoteRoot)}.`
            }
            return ''
          },
        })
      }

      // Register a per-agent prepend listener after all host services (including
      // working-directory, whose async [Service.init] registers its own prepend hook
      // after ctx.fs becomes available) so execution-router always runs outermost.
      agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembly = await next()
        return this.applyWorkingDirectoryPromptContext(assembly, context.session ?? context.agent?.session)
      }, { prepend: true })

      const { binding } = this.resolveSessionBinding(agent.session)
      const tools = agent.ctx.get('tools')
      if (!tools) return
      let visibleNames: Set<string>
      try {
        visibleNames = new Set(tools.getAll(agent).map(def => def.name))
      } catch (err) {
        void err
        return
      }

      if (!binding) {
        if (!this.hideLocalToolsInCloudWorkspaces) return
        const deny = [...this.localOnlyTools].filter(name => visibleNames.has(name))
        if (deny.length > 0) {
          tools.restrict({ deny })
        }
        return
      }

      const device = this.ctx.deviceHub.getDevice(binding.deviceId)
      const deviceDeny: string[] = []
      if (device) {
        if (device.capabilities.shell === 'bash') {
          deviceDeny.push('pwsh')
        } else if (device.capabilities.shell === 'pwsh') {
          deviceDeny.push('bash')
        } else {
          deviceDeny.push('bash', 'pwsh')
        }
        if (!device.capabilities.mcpServers || device.capabilities.mcpServers.length === 0) {
          deviceDeny.push('device_mcp_list', 'device_mcp_call')
        }
      }
      const filteredDeny = deviceDeny.filter(name => visibleNames.has(name))
      if (filteredDeny.length > 0) {
        tools.restrict({ deny: filteredDeny })
      }
    })
  }

  private applyWorkingDirectoryPromptContext(
    assembly: PromptPresentation,
    session: Session | undefined,
  ): PromptPresentation {
    if (!session) return assembly
    const { binding, placeholderRoots } = this.resolveSessionBinding(session)
    if (binding) {
      const text = `Current working directory: ${JSON.stringify(binding.remoteRoot)}.`
      const existing = assembly.contexts.find(entry => entry.name === 'working-directory:current')
      if (existing) {
        existing.text = text
        existing.interpolate = false
      } else {
        assembly.contexts.unshift({ name: 'working-directory:current', text, interpolate: false })
      }
      if (placeholderRoots !== undefined) {
        const sandboxPolicy = assembly.contexts.find(entry => entry.name === 'sandbox:policy')
        if (sandboxPolicy) {
          let rewritten = sandboxPolicy.text
          for (const placeholder of placeholderRoots) {
            rewritten = rewritten.replaceAll(placeholder, binding.remoteRoot)
          }
          sandboxPolicy.text = rewritten
        }
      }
      return assembly
    }

    if (this.hideLocalToolsInCloudWorkspaces) {
      assembly.contexts = assembly.contexts.filter(
        entry => entry.name !== 'working-directory:current' && entry.name !== 'sandbox:policy',
      )
    }
    return assembly
  }

  private registerSystemPromptSection(): void {
    this.ctx.inject(['systemPrompt'], (promptCtx) => {
      promptCtx.systemPrompt.section({
        name: 'execution-router/environment',
        order: 150,
        interpolate: false,
        text: context => this.renderEnvironmentPrompt(context.session),
      })
      promptCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembly = await next()
        return this.applyWorkingDirectoryPromptContext(assembly, context.session ?? context.agent?.session)
      }, { prepend: true })
    })
  }
}

export default ExecutionRouterService
