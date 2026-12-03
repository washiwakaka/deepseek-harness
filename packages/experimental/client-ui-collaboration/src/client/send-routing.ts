/** Pure routing rules for collaboration-room composer submissions. */

import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CollaborationWorkspaceSnapshot } from './actor-roster.ts'

/** Room occupancy summary for one root Session relative to the active human. */
export interface RoomRoleSnapshot {
  readonly occupants: readonly string[]
  /** True when the Session has no occupants yet or `humanId` is the creator (`occupants[0]`). */
  readonly isCreator: boolean
  /** True when at least two human occupants are currently in the room. */
  readonly isMultiHuman: boolean
}

/** Inputs that decide whether a root-room Send goes directly to the main Agent or posts to the room. */
export interface RoomSendRoutingInput {
  readonly isCreator: boolean
  readonly isMultiHuman: boolean
  readonly humanMentions: readonly string[]
  readonly modelMentions: readonly string[]
  /** Current routable `{provider}/{model}` of the room Session, if any. */
  readonly activeMainModelId: string | undefined
  /** Whether the Session's current model state was resolved (`false` when unavailable/failed). */
  readonly activeMainModelKnown: boolean
  /** True when the composer selected a target Workspace different from the room's own Workspace. */
  readonly hasCustomWorkspace: boolean
}

/** Chosen delivery path for one root-room composer submission. */
export type RoomSendRoute =
  | { readonly kind: 'direct' }
  | { readonly kind: 'select-and-direct'; readonly provider: string; readonly model: string }
  | { readonly kind: 'room-post' }

/**
 * Inspect one root Session's collaboration occupancy relative to the posting human.
 * @param list - Host Session catalog with collaboration projections.
 * @param sessionId - candidate root Session id.
 * @param humanId - active posting human id.
 * @returns occupancy list, creator flag, and multi-human flag.
 */
export function roomAccessOf(
  list: SessionListState,
  sessionId: string,
  humanId: string | undefined,
): RoomRoleSnapshot {
  const values = list.projectionsBySession[sessionId as SessionId]?.values as
    | { readonly collaboration?: { readonly occupants?: readonly string[] } }
    | undefined
  const occupants = values?.collaboration?.occupants ?? []
  const isMultiHuman = occupants.length >= 2
  if (humanId === undefined) {
    return { occupants, isCreator: false, isMultiHuman }
  }
  const isCreator = occupants.length === 0 || occupants[0] === humanId
  return { occupants, isCreator, isMultiHuman }
}

/**
 * Whether the composer targets a Workspace other than the room's own Workspace.
 * @param workspaces - known Workspaces from the client catalog.
 * @param sessionId - current room Session id.
 * @param selectedWorkspaceId - optional composer target Workspace id.
 * @returns true when a non-room target Workspace is selected.
 */
export function hasCustomTargetWorkspace(
  workspaces: CollaborationWorkspaceSnapshot,
  sessionId: string,
  selectedWorkspaceId: string | undefined,
): boolean {
  if (selectedWorkspaceId === undefined || selectedWorkspaceId === '') return false
  const roomWorkspace = workspaces.items.find(item => item.sessionIds.includes(sessionId))
  return roomWorkspace === undefined || roomWorkspace.workspaceId !== selectedWorkspaceId
}

/**
 * Split a Settings mention id (`{provider}/{model}`) into provider and model.
 * @param id - candidate mention id.
 * @returns provider and model, or `undefined` when `id` is not a Settings route.
 */
export function parseMentionModelRoute(
  id: string,
): { readonly provider: string; readonly model: string } | undefined {
  const slash = id.indexOf('/')
  if (slash <= 0 || slash === id.length - 1) return undefined
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) }
}

/**
 * Decide how a root-room Send executes:
 * - Non-creators always post to the room (branching on `@model`).
 * - Any `@human` mention posts to the room to invite or address peers.
 * - Without `@model`: solo creator prompts the main Agent directly; multi-human room posts plain peer chat.
 * - With a single `@model` by the creator in the room's own Workspace: matches the active main model -> direct reply;
 *   when the Session has no routable main model yet -> select that model and reply directly; any other model -> branch.
 * - Multiple `@model` mentions or an explicit cross-workspace target always open branches.
 * @param input - role, mentions, main model state, and workspace target.
 * @returns direct prompt, select-then-prompt, or room post.
 */
export function decideRoomSendRoute(input: RoomSendRoutingInput): RoomSendRoute {
  if (!input.isCreator) return { kind: 'room-post' }
  if (input.humanMentions.length > 0) return { kind: 'room-post' }
  if (input.modelMentions.length === 0) {
    return input.isMultiHuman ? { kind: 'room-post' } : { kind: 'direct' }
  }
  const targetModelId = input.modelMentions.length === 1 ? input.modelMentions[0] : undefined
  if (targetModelId === undefined || input.hasCustomWorkspace) {
    return { kind: 'room-post' }
  }
  if (input.activeMainModelId !== undefined) {
    return targetModelId === input.activeMainModelId
      ? { kind: 'direct' }
      : { kind: 'room-post' }
  }
  if (input.activeMainModelKnown) {
    const route = parseMentionModelRoute(targetModelId)
    if (route !== undefined) {
      return { kind: 'select-and-direct', provider: route.provider, model: route.model }
    }
  }
  return { kind: 'room-post' }
}
