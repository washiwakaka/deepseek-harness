/** Post the composer draft through the collaboration Remote as a chosen human occupant. */

import type {
  CollaborationActorRow,
  CollaborationPostRequest,
} from '@deepseek-ai/dsh-experimental-api-collaboration/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'

/** Client collaboration namespace used to list occupants and append a room line. */
export interface CollaborationRemote {
  listActors(): Promise<{ ok: true; value: readonly CollaborationActorRow[] } | { ok: false; error: Error }>
  listMentionModels(
    actorId: string,
  ): Promise<{ ok: true; value: readonly CollaborationActorRow[] } | { ok: false; error: Error }>
  postMessage(
    sessionId: SessionId,
    request: CollaborationPostRequest,
  ): Promise<
    | { ok: true; value?: { childSessionIds?: readonly string[]; failedActorIds?: readonly string[] } }
    | { ok: false; error: Error }
  >
  postBranchMessage(
    sessionId: SessionId,
    request: CollaborationPostRequest,
  ): Promise<
    | { ok: true; value?: { childSessionIds?: readonly string[]; failedActorIds?: readonly string[] } }
    | { ok: false; error: Error }
  >
  publish(
    sessionId: SessionId,
    actorId: string,
    assistantSeq?: number,
    assistantMessageId?: string,
  ): Promise<{ ok: true } | { ok: false; error: Error }>
  branchInfo(
    sessionId: SessionId,
  ): Promise<
    | {
      ok: true
      value: {
        roomId: string
        actorId: string
        ownerId?: string
        replyIds: readonly string[]
        cwd?: string
        workspaceId?: string
      } | null
    }
    | { ok: false; error: Error }
  >
  setBranchWorkspace?(
    sessionId: SessionId,
    actorId: string,
    workspaceId: string,
  ): Promise<{ ok: true; value: { workspaceId: string; cwd: string } } | { ok: false; error: Error }>
  leaveRoom(
    sessionId: SessionId,
    actorId: string,
  ): Promise<{ ok: true } | { ok: false; error: Error }>
  removeOccupant(
    sessionId: SessionId,
    actorId: string,
    targetId: string,
  ): Promise<{ ok: true } | { ok: false; error: Error }>
  admitRoomContext(
    sessionId: SessionId,
    actorId: string,
  ): Promise<{ ok: true } | { ok: false; error: Error }>
  sendWithRoom(
    sessionId: SessionId,
    text: string,
    actorId: string,
  ): Promise<{ ok: true } | { ok: false; error: Error }>
  claimRoom(
    sessionId: SessionId,
    actorId: string,
  ): Promise<{ ok: true } | { ok: false; error: Error }>
}

/**
 * Config id of the first human occupant.
 * @param actors - roster from `listActors`, in Config order.
 * @returns the first human id, or `undefined` when the roster has none.
 */
export function firstHumanId(actors: readonly CollaborationActorRow[]): string | undefined {
  return actors.find(actor => actor.kind === 'human')?.id
}

/**
 * Append one unmentioned room line as a human occupant.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - room Session whose Agent the Remote resolves.
 * @param text - non-empty room body.
 * @param actorId - test author; omitted uses the first human from `listActors`.
 * @param mentions - optional AI occupant ids to wake; omitted posts without a child turn.
 * @param workspaceId - optional target Workspace id for branches opened by this post.
 * @returns started branch Session ids and mentioned AI ids whose branch failed to start.
 * @throws the Remote failure, or `collaboration/invalid-argument` when no human occupant exists.
 */
export async function postRoomDraft(
  remote: CollaborationRemote,
  sessionId: SessionId,
  text: string,
  actorId?: string,
  mentions?: readonly string[],
  workspaceId?: string,
): Promise<{ childSessionIds: readonly string[]; failedActorIds: readonly string[] }> {
  return await dispatchPost(remote, (id, request) => remote.postMessage(id, request), sessionId, text, actorId, mentions, workspaceId)
}

/**
 * Append one line inside a mention branch as its owner.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - branch Session whose owner is posting.
 * @param text - non-empty branch body.
 * @param actorId - branch owner; omitted uses the first human from `listActors`.
 * @param mentions - optional AI occupant ids to wake in sub-branches.
 * @param workspaceId - optional target Workspace id for newly opened sub-branches.
 * @returns started sub-branch Session ids and mentioned AI ids whose sub-branch failed to start.
 * @throws the Remote failure, or `collaboration/invalid-argument` when no human occupant exists.
 */
export async function postBranchDraft(
  remote: CollaborationRemote,
  sessionId: SessionId,
  text: string,
  actorId?: string,
  mentions?: readonly string[],
  workspaceId?: string,
): Promise<{ childSessionIds: readonly string[]; failedActorIds: readonly string[] }> {
  return await dispatchPost(remote, (id, request) => remote.postBranchMessage(id, request), sessionId, text, actorId, mentions, workspaceId)
}

async function dispatchPost(
  remote: CollaborationRemote,
  call: CollaborationRemote['postMessage'],
  sessionId: SessionId,
  text: string,
  actorId?: string,
  mentions?: readonly string[],
  workspaceId?: string,
): Promise<{ childSessionIds: readonly string[]; failedActorIds: readonly string[] }> {
  let authorId = actorId
  if (authorId === undefined) {
    const actors = await remote.listActors()
    if (!actors.ok) throw actors.error
    authorId = firstHumanId(actors.value)
  }
  if (authorId === undefined) {
    throw new RemoteError('collaboration/invalid-argument', 'no human occupant', { reason: 'no human occupant' })
  }
  const posted = await call(sessionId, {
    actorId: authorId,
    text,
    ...mentions !== undefined && mentions.length > 0 ? { mentions } : {},
    ...workspaceId !== undefined && workspaceId !== '' ? { workspaceId } : {},
  })
  if (!posted.ok) throw posted.error
  return {
    childSessionIds: posted.value?.childSessionIds ?? [],
    failedActorIds: posted.value?.failedActorIds ?? [],
  }
}

/**
 * Copy one assistant reply from the current branch onto its room.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - branch Session.
 * @param actorId - human occupant publishing from the branch.
 * @param target - reply to publish by seq or message id; omitted publishes the latest reply.
 * @throws the Remote failure.
 */
export async function publishFromChild(
  remote: CollaborationRemote,
  sessionId: SessionId,
  actorId: string,
  target?: { readonly assistantSeq?: number; readonly assistantMessageId?: string },
): Promise<void> {
  const published = await remote.publish(sessionId, actorId, target?.assistantSeq, target?.assistantMessageId)
  if (!published.ok) throw published.error
}

/**
 * Ask the Host whether this Session is a mention branch.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - candidate branch Session.
 * @returns the owning room, AI occupant, and the branch's own reply ids, or `undefined` when it is not a branch or the call failed.
 */
export async function branchInfoOf(
  remote: CollaborationRemote,
  sessionId: SessionId,
): Promise<{
  roomId: string
  actorId: string
  ownerId?: string
  replyIds: readonly string[]
  cwd?: string
  workspaceId?: string
} | undefined> {
  const info = await remote.branchInfo(sessionId)
  if (!info.ok) return undefined
  return info.value ?? undefined
}

/**
 * Switch a mention branch's active working directory to a registered Workspace.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - branch Session.
 * @param actorId - branch owner performing the switch.
 * @param workspaceId - registered target Workspace id.
 * @returns the updated Workspace id and canonical working directory.
 * @throws the Remote failure.
 */
export async function setBranchWorkspace(
  remote: CollaborationRemote,
  sessionId: SessionId,
  actorId: string,
  workspaceId: string,
): Promise<{ workspaceId: string; cwd: string }> {
  if (remote.setBranchWorkspace === undefined) {
    throw new RemoteError('collaboration/failed', 'branch workspace switching is not available', {
      reason: 'branch workspace switching is not available',
    })
  }
  const moved = await remote.setBranchWorkspace(sessionId, actorId, workspaceId)
  if (!moved.ok) throw moved.error
  return moved.value
}

/**
 * Remove the calling human from this room.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - room Session.
 * @param actorId - human leaving the room.
 * @throws the Remote failure.
 */
export async function leaveRoom(
  remote: CollaborationRemote,
  sessionId: SessionId,
  actorId: string,
): Promise<void> {
  const left = await remote.leaveRoom(sessionId, actorId)
  if (!left.ok) throw left.error
}

/**
 * Remove one occupant from this room; the Host only allows the room creator.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - room Session.
 * @param actorId - room creator performing the removal.
 * @param targetId - occupant to remove.
 * @throws the Remote failure.
 */
export async function removeOccupant(
  remote: CollaborationRemote,
  sessionId: SessionId,
  actorId: string,
  targetId: string,
): Promise<void> {
  const removed = await remote.removeOccupant(sessionId, actorId, targetId)
  if (!removed.ok) throw removed.error
}

/**
 * Log the uncompiled room delta onto the current Session. Does not followup.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - room Session whose Agent the Remote resolves.
 * @param actorId - human occupant admitting the delta.
 * @returns after the Host flushes the context message, or immediately when the delta is empty.
 * @throws the Remote failure.
 */
export async function admitRoomContext(
  remote: CollaborationRemote,
  sessionId: SessionId,
  actorId: string,
): Promise<void> {
  const admitted = await remote.admitRoomContext(sessionId, actorId)
  if (!admitted.ok) throw admitted.error
}

/**
 * Admit uncompiled room lines and followup the room Agent with the composer draft.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - room Session whose Agent the Remote resolves.
 * @param text - non-empty composer draft.
 * @param actorId - human occupant sending from the room.
 * @returns after the Host accepts the followup.
 * @throws the Remote failure.
 */
export async function sendWithRoom(
  remote: CollaborationRemote,
  sessionId: SessionId,
  text: string,
  actorId: string,
): Promise<void> {
  const sent = await remote.sendWithRoom(sessionId, text, actorId)
  if (!sent.ok) throw sent.error
}

/**
 * Record this human as creator when the room has no occupants yet.
 * @param remote - mounted `collaboration` namespace.
 * @param sessionId - room Session.
 * @param actorId - claiming human.
 * @throws the Remote failure.
 */
export async function claimRoom(
  remote: CollaborationRemote,
  sessionId: SessionId,
  actorId: string,
): Promise<void> {
  const claimed = await remote.claimRoom(sessionId, actorId)
  if (!claimed.ok) throw claimed.error
}

/**
 * Whether `postRoomDraft` rejected because the Config roster has no human occupant.
 * @param error - rejection from `postRoomDraft`.
 * @returns true only for the Remote `no human occupant` invalid-argument failure.
 */
export function isNoHumanPostError(error: unknown): boolean {
  const remote = remoteErrorOf(error)
  return remote !== undefined
    && remote.code === 'collaboration/invalid-argument'
    && remote.details.reason === 'no human occupant'
}

/**
 * Localized failure message for a room post, branch mention, or publish rejection.
 * @param reason - thrown rejection from a collaboration Remote call.
 * @param fallback - generic localized failure copy when `reason` has no message.
 * @param noHuman - localized copy when the roster has no human occupant.
 * @returns user-visible failure copy.
 */
export function postErrorText(reason: unknown, fallback: string, noHuman: string): string {
  if (isNoHumanPostError(reason)) return noHuman
  const remote = remoteErrorOf(reason)
  if (remote !== undefined) return remote.message
  return reason instanceof Error ? reason.message : fallback
}
