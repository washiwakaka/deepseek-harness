/** Host remoteAccess policy for overlay `local-identity` browsers. */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { ActorId } from './types.ts'
import type {
  RemoteAccessAction,
  RemoteAccessBinding,
  RemoteAccessPolicy,
  RemoteAccessRequest,
  RemoteAccessRole,
} from '@deepseek-ai/dsh-api-remote-access/types'
import type { IdentityCapability, LocalIdentityPrincipal } from '@deepseek-ai/dsh-experimental-identity'

/** Occupancy fields the policy reads from a live room projection. */
export interface RoomOccupancy {
  readonly occupants: readonly string[]
  readonly children: Readonly<Record<string, string>>
  readonly childOwners: Readonly<Record<string, string>>
  /**
   * Whether the Session header marks a root conversation (no parent, not
   * seeded). Only root Sessions may be claimed as rooms; `undefined` keeps
   * the pre-header behavior for hand-built facts.
   */
  readonly root?: boolean
  /**
   * True once this Session has ever had occupants or room messages, so an
   * emptied historical room is never opened back up for strangers to claim.
   */
  readonly everOccupied?: boolean
  /**
   * True when the room has real activity (room messages, user messages, opened
   * branches, or more than one occupant) rather than being an untouched
   * single-occupant blank draft. Untouched blank drafts do not expose an
   * otherwise inaccessible Workspace; `undefined` keeps pre-flag behavior for
   * hand-built facts.
   */
  readonly hasActivity?: boolean
}

/** Account fields the policy reads from `ctx.identity`. */
export interface LocalIdentityPolicyAccount {
  readonly id: string
  readonly admin: boolean
  readonly seedAdmin?: boolean
  readonly capabilities?: readonly IdentityCapability[]
}

/** Workspace fields the policy reads from `ctx.workspaceRegistry`. */
export interface ListedWorkspace {
  readonly id: WorkspaceId
  /** Session ids attached to this Workspace. */
  readonly sessionIds: readonly SessionId[]
  /** Account ids that explicitly created or opened this Workspace through the Host. */
  readonly ownerIds?: readonly string[]
}

/** Synchronous Host state the overlay session policy reads. */
export interface LocalIdentityAccessFacts {
  /**
   * Account bound to one browser-session Peer.
   * @param browserSessionId - cookie Peer id on the principal.
   */
  accountForBrowserSession(browserSessionId: string): LocalIdentityPolicyAccount | undefined
  /** Live and persisted room ids the occupancy cache still knows. */
  listedSessions(): readonly SessionId[]
  /**
   * Collaboration occupancy for one listed Session.
   * @param sessionId - id from {@link listedSessions}.
   * @returns occupancy, or `undefined` when neither the live journal nor the cache has it.
   */
  occupancy(sessionId: SessionId): RoomOccupancy | undefined
  /** Registered Remote endpoints and forwarded events for full-capability `seedAdmin` accounts. */
  fullGlobalActions?: () => readonly RemoteAccessAction[]
  /**
   * Durable Workspaces known to the Host registry. Admins see every Workspace;
   * ordinary accounts see only Workspaces that contain a Session they can read
   * or that they explicitly created or opened.
   */
  listedWorkspaces?: () => readonly ListedWorkspace[]
}

/** Calls an unsigned browser may make so the account chip and an empty Session list still load. */
const UNSIGNED_GLOBAL_ACTIONS: readonly RemoteAccessAction[] = [
  'identity/listMethods',
  'identity/registerPassword',
  'identity/loginPassword',
  'identity/logout',
  'identity/currentAccount',
  'identity/status',
  'session/list',
  'session/control',
  'desktopFiles/canOpen',
  'models/catalog',
  'llm/listProviders',
  'llm/listConfigurableProviders',
  'productAnalytics/enabled',
  'productAnalytics/report',
  'productAnalytics/watchPolicy',
  'workspace/follow',
]

const SESSION_EVENTS: readonly RemoteAccessAction[] = [
  'event:api-session/activity',
  'event:api-session/added',
  'event:api-session/error',
  'event:api-session/removed',
  'event:api-session/status',
]

const SESSION_READ_ACTIONS: readonly RemoteAccessAction[] = [
  'session/list',
  'session/search',
  'session/control',
  'session/follow',
  'session/events',
  'session/observeEvent',
  'session/observeProjections',
  'session/observeState',
  'session/page',
  'session/projections',
  'session/state',
  'session/wait',
  'commands/list',
  'collaboration/branchInfo',
  'goals/get',
  'messageFeedback/list',
  'sessionStatus/follow',
  'skills/list',
  'toolResults/watch',
  'workspace/follow',
  ...SESSION_EVENTS,
]

const SESSION_WRITE_ACTIONS: readonly RemoteAccessAction[] = [
  // `session/create` also names its reuse-candidate Session as a resource:
  // an occupant may name a Session they write (a room still reads blank
  // until its first turn), and the Host revalidates blankness and Workspace
  // membership before reusing it.
  'session/create',
  'session/prompt',
  'session/cancel',
  'session/rename',
  'session/fork',
  'session/attachment',
  'session/updateQueue',
  'session/selectModel',
  'commands/execute',
  'goals/create',
  'goals/edit',
  'goals/pause',
  'goals/resume',
  'goals/complete',
  'goals/clear',
  'messageFeedback/put',
  'messageFeedback/delete',
  'sessionFeedback/record',
  'sessionStatus/mark',
  'permissionPresets/set',
  'subagents/prompt',
  'subagents/interruptByUser',
  'subagents/selectModelByUser',
  'actionCards/act',
  'userQuestions/answer',
  'userQuestions/attachWait',
  'fileUploads/upload',
  'collaboration/postMessage',
  'collaboration/postBranchMessage',
  'collaboration/publish',
  'collaboration/setBranchWorkspace',
  'collaboration/claimRoom',
  'collaboration/sendWithRoom',
  'collaboration/admitRoomContext',
  'collaboration/leaveRoom',
  'collaboration/removeOccupant',
  'agentTeams/setEnabled',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/pinSession',
  'workspace/unpinSession',
  'workspace/insertSessionBefore',
]

const SIGNED_GLOBAL_ACTIONS: readonly RemoteAccessAction[] = [
  'identity/listLines',
  'identity/listCatalogModels',
  'identity/joinLine',
  'identity/leaveLine',
  'identity/setLineModels',
  'identity/setActiveLine',
  'identity/changePassword',
  'session/create',
  'models/initializeDefaultModel',
  'llm/discoverModels',
  'sessionStatus/follow',
  'sessionStatus/mark',
  'permissionPresets/catalog',
  'permissionPresets/set',
  'pluginRecommendations/describe',
  'web/listProviders',
  'speech/catalog',
  'speech/follow',
  'speech/prepare',
  'speech/cancelPreparation',
  'speech/transcribe',
  'workspace/follow',
  'collaboration/listActors',
  'collaboration/listMentionModels',
  'device/follow',
  'device/listDevices',
  'device/createPairingCode',
  'device/revokeDevice',
  'device/browseDeviceRoots',
  'device/createDeviceWorkspace',
  'device/createCloudWorkspace',
  'device/listWorkspaceBindings',
  'device/unbindWorkspace',
  'pluginInventory/list',
  'pluginEvents/follow',
  'pluginRegistryProbe/fastest',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/installBundle',
  'pluginManager/removeBundle',
  'pluginManager/setPluginEnabled',
  'pluginManager/setBundleEnabled',
  'pluginManager/listVersions',
  'pluginManager/updateBundle',
  'pluginManager/registries',
  'pluginManager/inspect',
  'pluginManager/waitForInstall',
  'pluginManager/cancelInstall',
  'pluginManager/readBundleDetail',
  'pluginManager/listVersionExemptions',
  'pluginManager/setVersionExemption',
  'pluginMarket/search',
  'pluginMarket/listIndexes',
  'pluginMarket/readEntryDetail',
  'settings/describe',
  'settings/update',
  'settings/mutate',
  'settings/replace',
  'event:commands/change',
  'event:goal/activation-changed',
  'event:llm/adapters-updated',
  'event:llm/models-updated',
  'event:permission-presets/catalog-changed',
  'event:plugin-manager/changed',
  'event:plugin-manager/install-log',
  'event:plugin-manager/install-state',
  'event:plugin-manager/update-state',
  'event:plugin-market/changed',
  'event:settings/document-updated',
]

const ADMIN_GLOBAL_ACTIONS: readonly RemoteAccessAction[] = [
  'identity/listAccounts',
  'identity/setAccountAdmin',
  'identity/resetPassword',
  'identity/setAccountDisabled',
  'identity/createLine',
  'identity/renameLine',
  'identity/deleteLine',
  'workspace/create',
  'workspace/initializeDefault',
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/archiveAllSessions',
  'directoryPicker/list',
  'directoryPicker/pick',
  'directoryPicker/createDirectory',
]

const SEED_ADMIN_GLOBAL_ACTIONS: readonly RemoteAccessAction[] = [
  'identity/setAccountCapabilities',
  'settings/openSettingsDocument',
  'settings/openAgentPresetDirectory',
  'credentials/describe',
  'credentials/set',
  'credentials/unset',
  'pluginMarket/setIndexes',
]

const CAPABILITY_GLOBAL_ACTIONS: Readonly<Record<IdentityCapability, readonly RemoteAccessAction[]>> = {
  workspace: [
    'workspace/follow',
    'workspace/create',
    'workspace/initializeDefault',
    'workspace/rename',
    'workspace/delete',
    'workspace/insertBefore',
    'workspace/insertSessionBefore',
    'workspace/archiveSession',
    'workspace/archiveAllSessions',
    'workspace/unarchiveSession',
    'workspace/pinSession',
    'workspace/unpinSession',
    'directoryPicker/list',
    'directoryPicker/pick',
    'directoryPicker/createDirectory',
    'workspaceFiles/list',
    'workspaceFiles/read',
    'workspaceFiles/readBytes',
    'workspaceFiles/search',
    'workspaceFiles/stat',
    'workspaceFiles/changes',
    'desktopFiles/open',
    'desktopFiles/applications',
    'fileReferences/list',
    'sessionReferenceResolver/candidates',
  ],
  terminal: [
    'terminal/attach',
    'terminal/close',
    'terminal/create',
    'terminal/environment',
    'terminal/list',
    'terminal/rename',
    'terminal/retain',
    'terminal/shells',
    'terminal/watch',
    'job/follow',
    'job/kill',
    'job/list',
  ],
  mcp: [
    'mcpManager/probe',
    'mcpManager/restart',
    'mcpManager/watch',
    'connectors/watchServers',
    'connectors/saveServer',
    'connectors/removeServer',
    'connectors/setServerEnabled',
    'connectorAccounts/watch',
    'connectorAccounts/start',
    'connectorAccounts/cancel',
    'agentPresets/list',
    'agentPresets/read',
    'agentPresets/select',
    'schedule/catalog',
    'schedule/create',
    'schedule/deliveryLimits',
    'schedule/deleteInactive',
    'schedule/edit',
    'schedule/history',
    'schedule/list',
    'schedule/run',
    'schedule/view',
    'event:agent-preset/selected',
    'event:schedule/changed',
  ],
  cordis: [
    'dynamicCordisRunner/getClientCode',
    'dynamicCordisRunner/inventory',
    'dynamicCordisRunner/invoke',
    'dynamicCordisRunner/reportClientGuardFailure',
    'dynamicCordisRunner/reportRenderFailure',
    'dynamicCordisRunner/resolveInspectQuery',
    'dynamicCordisRunner/resolveRequestRun',
    'dynamicCordisRunner/runHostHalf',
    'dynamicCordisRunner/settleUserRun',
    'dynamicCordisRunner/stopFromPanel',
    'dynamicCordisRunner/syncInspectManifest',
    'dynamicCordisRunner/undefineFromPanel',
    'event:cordis/request-run',
    'event:cordis/request-run-resolved',
    'event:cordis/dynamic-package',
    'event:cordis/dynamic-retract',
    'event:cordis/inspect-query',
    'event:cordis/inspect-query-resolved',
  ],
}

const CAPABILITY_SESSION_ACTIONS: Readonly<Record<IdentityCapability, readonly RemoteAccessAction[]>> = {
  workspace: [
    'workspace/insertSessionBefore',
    'workspace/archiveSession',
    'workspace/unarchiveSession',
    'workspace/pinSession',
    'workspace/unpinSession',
    'workspaceFiles/list',
    'workspaceFiles/read',
    'workspaceFiles/readBytes',
    'workspaceFiles/search',
    'workspaceFiles/stat',
    'workspaceFiles/changes',
    'fileReferences/list',
    'sessionReferenceResolver/candidates',
  ],
  terminal: [
    'terminal/attach',
    'terminal/close',
    'terminal/create',
    'terminal/environment',
    'terminal/list',
    'terminal/rename',
    'terminal/retain',
    'terminal/shells',
    'terminal/watch',
    'job/follow',
    'job/kill',
    'job/list',
  ],
  mcp: [
    'agentPresets/select',
  ],
  cordis: [
    'dynamicCordisRunner/reportClientGuardFailure',
    'dynamicCordisRunner/reportRenderFailure',
    'dynamicCordisRunner/resolveInspectQuery',
    'dynamicCordisRunner/runHostHalf',
    'dynamicCordisRunner/settleUserRun',
    'dynamicCordisRunner/stopFromPanel',
    'dynamicCordisRunner/undefineFromPanel',
  ],
}

const SIGNED_WORKSPACE_ACTIONS: readonly RemoteAccessAction[] = [
  'session/create',
  'workspace/follow',
  'collaboration/postMessage',
  'collaboration/postBranchMessage',
  'collaboration/setBranchWorkspace',
]

const WORKSPACE_ACTIONS: readonly RemoteAccessAction[] = [
  ...SIGNED_WORKSPACE_ACTIONS,
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
]

function uniqueActions(list: readonly RemoteAccessAction[]): readonly RemoteAccessAction[] {
  const seen = new Set<RemoteAccessAction>()
  const actions: RemoteAccessAction[] = []
  for (const action of list) {
    if (seen.has(action)) continue
    seen.add(action)
    actions.push(action)
  }
  return actions
}

/** Workspace-resource actions for accounts granted the Workspace capability. */
const FULL_WORKSPACE_ACTIONS: readonly RemoteAccessAction[] = uniqueActions([
  ...WORKSPACE_ACTIONS,
  ...CAPABILITY_GLOBAL_ACTIONS.workspace,
])

const SESSION_OCCUPANT_ACTIONS: readonly RemoteAccessAction[] = [
  ...SESSION_READ_ACTIONS,
  ...SESSION_WRITE_ACTIONS,
]

/**
 * Leftover empty rooms stay off list/follow/prompt for ordinary members.
 * Claim and the first room post both admit the signed-in account, so Gateway
 * must allow `postMessage` here or an admin's read binding would swallow the
 * claim and block the creator.
 */
const UNCLAIMED_ACTIONS: readonly RemoteAccessAction[] = [
  'collaboration/claimRoom',
  'collaboration/postMessage',
  'collaboration/sendWithRoom',
  'collaboration/admitRoomContext',
]

const UNSIGNED_GLOBAL: RemoteAccessRole<'global'> = {
  name: 'identity:unsigned-global',
  resource: 'global',
  actions: UNSIGNED_GLOBAL_ACTIONS,
}

/**
 * Build the overlay session ACL. Unsigned browsers get identity plus an empty
 * Session list. Occupants read and write their rooms and own branches, and a
 * branch owner keeps the same write and owner control over sub-branches they
 * open from inside a branch, at any depth. The
 * first occupant is the creator and receives every session-scoped Host action
 * on that room and their own branches, regardless of role or granted
 * capabilities. Admins read every listed Session and write only rooms they occupy. A Config
 * `seedAdmin` gets full Host global and workspace capabilities while session
 * writes stay on occupied rooms. Signed-in accounts may `session/create` on
 * listed Workspaces. `workspace`-capable accounts and seed admins receive
 * every workspace-scoped Host action on those Workspaces; other admins may
 * add, rename, and delete. Occupants pin or archive Sessions they occupy.
 * Occupants may set Agent Teams mode on rooms they write. Unclaimed rooms
 * expose `collaboration/claimRoom` and the first room post, including when
 * an admin also has a read binding.
 * @param facts - identity map, listed Sessions, occupancy, and Host catalogs.
 * @returns a `remoteAccess` policy for `local-identity`.
 */
export function createLocalIdentityAccessPolicy(
  facts: LocalIdentityAccessFacts,
): RemoteAccessPolicy<LocalIdentityPrincipal> {
  return {
    bindings(principal) {
      const account = facts.accountForBrowserSession(principal.browserSessionId)
      const bindings: RemoteAccessBinding[] = [{
        role: account === undefined
          ? UNSIGNED_GLOBAL
          : {
            name: account.seedAdmin ? 'identity:seed-admin-global' : 'identity:signed-global',
            resource: 'global',
            actions: signedGlobalActions(account, facts.fullGlobalActions),
          },
        resource: { kind: 'global' },
      }]
      if (account === undefined) return bindings
      const actor = ActorId(account.id)
      const listed = facts.listedSessions()
      const childOf = new Set<string>()
      for (const sessionId of listed) {
        const room = facts.occupancy(sessionId)
        if (room === undefined) continue
        for (const child of Object.values(room.children)) childOf.add(child)
      }
      const writeIds = new Set<string>()
      const creatorIds = new Set<string>()
      const readIds = new Set<string>()
      const workspaceVisibleSessionIds = new Set<string>()
      const claimIds = new Set<string>()
      for (const sessionId of listed) {
        if (childOf.has(sessionId)) continue
        const room = facts.occupancy(sessionId)
        if (room === undefined) {
          // Occupancy is unknown: the Session may be a subagent child, a
          // branch, or any other non-room conversation. Never offer a claim
          // for a Session the collaboration service has not seen as a room.
          if (account.admin) readIds.add(sessionId)
          continue
        }
        if (isOccupant(actor, room)) {
          readIds.add(sessionId)
          writeIds.add(sessionId)
          if (room.hasActivity !== false) workspaceVisibleSessionIds.add(sessionId)
          const created = isCreator(actor, room)
          if (created) creatorIds.add(sessionId)
          for (const child of ownedChildren(actor, room)) {
            readIds.add(child)
            writeIds.add(child)
            workspaceVisibleSessionIds.add(child)
            // The human who opened a branch owns that Session: they receive
            // every session-scoped action on it, exactly like a room creator
            // on their room. Legacy children without a recorded owner stay
            // creator-scoped so other occupants do not gain full control.
            if (created || room.childOwners[child] === actor) creatorIds.add(child)
          }
          continue
        }
        if (isUnclaimed(room) && room.root !== false) {
          claimIds.add(sessionId)
          if (account.admin) readIds.add(sessionId)
          continue
        }
        if (account.admin) {
          readIds.add(sessionId)
          for (const child of Object.values(room.children)) readIds.add(child)
        }
      }
      // Sub-branches opened from inside a branch hang off the branch's own
      // occupancy record, not the room's. Expand owned children transitively
      // so a branch owner keeps the same control over a sub-branch they
      // opened for cross-checking, at any depth.
      const expandQueue = [...writeIds]
      for (let sessionId = expandQueue.pop(); sessionId !== undefined; sessionId = expandQueue.pop()) {
        const room = facts.occupancy(SessionId(sessionId))
        if (room === undefined) continue
        for (const child of ownedChildren(actor, room)) {
          readIds.add(child)
          workspaceVisibleSessionIds.add(child)
          if (!writeIds.has(child)) {
            writeIds.add(child)
            expandQueue.push(child)
          }
          if (creatorIds.has(sessionId) || room.childOwners[child] === actor) creatorIds.add(child)
        }
      }
      if (account.admin) {
        for (const sessionId of listed) readIds.add(sessionId)
      }
      const workspaceActions = account.seedAdmin || account.capabilities?.includes('workspace') === true
        ? FULL_WORKSPACE_ACTIONS
        : account.admin
          ? WORKSPACE_ACTIONS
          : SIGNED_WORKSPACE_ACTIONS
      const listedWorkspaces = facts.listedWorkspaces?.() ?? []
      const workspaceOfSession = new Map<string, WorkspaceId>()
      const visibleWorkspaceIds = new Set<WorkspaceId>()
      for (const workspace of listedWorkspaces) {
        for (const sessionId of workspace.sessionIds) {
          workspaceOfSession.set(sessionId, workspace.id)
        }
        const visible = account.admin
          || workspace.ownerIds?.includes(account.id) === true
          || workspace.sessionIds.some(sessionId => workspaceVisibleSessionIds.has(sessionId))
        if (!visible) continue
        visibleWorkspaceIds.add(workspace.id)
        bindings.push(workspaceBinding(workspace.id, workspaceActions))
      }
      const canEmitSession = (id: string, requireVisibleWorkspace: boolean): boolean => {
        if (account.admin || !requireVisibleWorkspace) return true
        const workspaceId = workspaceOfSession.get(id)
        return workspaceId === undefined || visibleWorkspaceIds.has(workspaceId)
      }
      for (const id of readIds) {
        if (!canEmitSession(id, !workspaceVisibleSessionIds.has(id))) continue
        bindings.push(sessionBinding(
          SessionId(id),
          writeIds.has(id) ? 'occupant' : 'read',
          occupantSessionActions(account, creatorIds.has(id)),
        ))
      }
      for (const id of claimIds) {
        if (!canEmitSession(id, true)) continue
        bindings.push(sessionBinding(SessionId(id), 'claim', occupantSessionActions(account, false)))
      }
      return bindings
    },
    explain(request: RemoteAccessRequest<LocalIdentityPrincipal>) {
      const account = facts.accountForBrowserSession(request.principal.browserSessionId)
      if (account === undefined) return 'not-signed-in'
      if (request.resources.some(resource => resource.kind === 'global' || resource.kind === 'workspace')) {
        return 'not-allowed'
      }
      return 'not-an-occupant'
    },
  }
}

function signedGlobalActions(
  account: LocalIdentityPolicyAccount,
  fullGlobalActions?: () => readonly RemoteAccessAction[],
): readonly RemoteAccessAction[] {
  const seen = new Set<RemoteAccessAction>()
  const actions: RemoteAccessAction[] = []
  const add = (list: readonly RemoteAccessAction[]) => {
    for (const action of list) {
      if (seen.has(action)) continue
      seen.add(action)
      actions.push(action)
    }
  }
  add(UNSIGNED_GLOBAL_ACTIONS)
  add(SIGNED_GLOBAL_ACTIONS)
  if (account.admin) add(ADMIN_GLOBAL_ACTIONS)
  if (account.seedAdmin) {
    // Seed admin has all permissions from all registered remotes
    if (fullGlobalActions !== undefined) {
      add(fullGlobalActions())
    }
    // Also add all capability groups to ensure complete coverage
    for (const group of Object.values(CAPABILITY_GLOBAL_ACTIONS)) add(group)
    add(SEED_ADMIN_GLOBAL_ACTIONS)
  } else {
    for (const cap of account.capabilities ?? []) {
      add(CAPABILITY_GLOBAL_ACTIONS[cap])
    }
  }
  add(SESSION_EVENTS)
  return actions
}

function occupantSessionActions(
  account: LocalIdentityPolicyAccount,
  asCreator: boolean,
): readonly RemoteAccessAction[] {
  if (asCreator || account.seedAdmin) {
    return uniqueActions([
      ...SESSION_OCCUPANT_ACTIONS,
      ...Object.values(CAPABILITY_SESSION_ACTIONS).flat(),
    ])
  }
  return uniqueActions([
    ...SESSION_OCCUPANT_ACTIONS,
    ...(account.capabilities ?? []).flatMap(cap => CAPABILITY_SESSION_ACTIONS[cap]),
  ])
}

function sessionBinding(
  id: SessionId,
  mode: 'occupant' | 'read' | 'claim',
  occupantActions: readonly RemoteAccessAction[],
): RemoteAccessBinding {
  const actions = mode === 'occupant'
    ? occupantActions
    : mode === 'read'
      ? SESSION_READ_ACTIONS
      : UNCLAIMED_ACTIONS
  return {
    role: {
      name: mode === 'occupant' ? 'identity:session-write' : mode === 'read' ? 'identity:session-read' : 'identity:session-claim',
      resource: 'session',
      actions,
    },
    resource: { kind: 'session', id },
  }
}

function workspaceBinding(
  id: WorkspaceId,
  actions: readonly RemoteAccessAction[],
): RemoteAccessBinding {
  return {
    role: {
      name: 'identity:workspace',
      resource: 'workspace',
      actions,
    },
    resource: { kind: 'workspace', id },
  }
}

function isOccupant(actor: ActorId, room: RoomOccupancy): boolean {
  return room.occupants.includes(actor)
}

function isCreator(actor: ActorId, room: RoomOccupancy): boolean {
  return room.occupants[0] === actor
}

function isUnclaimed(room: RoomOccupancy): boolean {
  return room.occupants.length === 0
    && Object.keys(room.children).length === 0
    && room.everOccupied !== true
}

function ownedChildren(actor: ActorId, room: RoomOccupancy): readonly string[] {
  const ids: string[] = []
  for (const child of Object.values(room.children)) {
    const owner = room.childOwners[child]
    if (owner !== undefined && owner !== actor) continue
    ids.push(child)
  }
  return ids
}
