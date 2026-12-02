/** Room state projected incrementally from committed collaboration events. */

import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionEventMap, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionSeq as toSessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import {
  ActorId as toActorId,
  CollaborationMessageId as toMessageId,
} from './types.ts'
import type {
  ActorId,
  ActorKind,
  CollaborationMessage,
  CollaborationMessageId,
  CollaborationProjection,
} from './types.ts'

const nonNegativeSafeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const sessionIdSchema = z.string().min(1).transform(value => brandString<SessionId>(value))
const sessionSeqSchema = nonNegativeSafeInteger.transform(value => toSessionSeq(value))
const actorIdSchema = z.string().min(1).transform(value => toActorId(value))
const workspaceIdSchema = z.string().min(1).transform(value => brandString<WorkspaceId>(value))
const messageIdSchema = z.string().min(1).transform(value => toMessageId(value))
const actorKindSchema = z.enum(['human', 'ai']) satisfies z.ZodType<ActorKind>

const messageSchema = z.object({
  id: messageIdSchema,
  seq: sessionSeqSchema,
  actorId: actorIdSchema,
  kind: actorKindSchema,
  name: z.string().min(1),
  text: z.string(),
  mentions: z.array(actorIdSchema),
  branchSessionId: sessionIdSchema.optional(),
  assistantSeq: sessionSeqSchema.optional(),
}).strict() as z.ZodType<CollaborationMessage>

const collaborationMessageEventSchema = z.object({
  version: z.literal(1),
  id: messageIdSchema,
  actorId: actorIdSchema,
  kind: actorKindSchema,
  name: z.string().min(1),
  text: z.string(),
  mentions: z.array(actorIdSchema),
  branchSessionId: sessionIdSchema.optional(),
  assistantSeq: sessionSeqSchema.optional(),
}).strict() as z.ZodType<SessionEventMap['collaboration/message']>

const branchOpenedEventSchema = z.object({
  version: z.literal(1),
  actorId: actorIdSchema,
  childSessionId: sessionIdSchema,
  baseSeq: sessionSeqSchema,
  ownerId: actorIdSchema.optional(),
  workspaceId: workspaceIdSchema.optional(),
}).strict() as z.ZodType<SessionEventMap['collaboration/branch-opened']>

const actorInvokedEventSchema = z.object({
  version: z.literal(1),
  actorId: actorIdSchema,
  childSessionId: sessionIdSchema,
  throughSeq: sessionSeqSchema,
  ownerId: actorIdSchema.optional(),
  workspaceId: workspaceIdSchema.optional(),
}).strict() as z.ZodType<SessionEventMap['collaboration/actor-invoked']>

/** Children and watermark map key: one human's invoke of one AI, optionally scoped to a Workspace. */
const BRANCH_KEY_SEP = '\x1f'

/**
 * Stable map key for one human's child of one AI occupant, optionally scoped to a target Workspace.
 * @param ownerId - human who mentioned the model.
 * @param actorId - AI occupant.
 * @param workspaceId - target Workspace when distinct from the room's own Workspace.
 * @returns the projection `children` / `watermarks` key.
 */
export function branchKey(ownerId: ActorId, actorId: ActorId, workspaceId?: WorkspaceId): string {
  return workspaceId === undefined
    ? `${ownerId}${BRANCH_KEY_SEP}${actorId}`
    : `${ownerId}${BRANCH_KEY_SEP}${actorId}${BRANCH_KEY_SEP}${workspaceId}`
}

function childKey(
  actorId: ActorId,
  ownerId: ActorId | undefined,
  workspaceId?: WorkspaceId,
): string {
  return ownerId === undefined ? actorId : branchKey(ownerId, actorId, workspaceId)
}

/** Checkpoint-safe room state owned by the projected Session. */
export interface CollaborationProjectionState {
  readonly messages: readonly CollaborationMessage[]
  readonly children: Readonly<Record<string, SessionId>>
  readonly watermarks: Readonly<Record<string, SessionSeq>>
  readonly occupants: readonly ActorId[]
  readonly childOwners: Readonly<Record<string, ActorId>>
  readonly childWorkspaces: Readonly<Record<string, WorkspaceId>>
  readonly messageBranches: Readonly<Record<string, readonly SessionId[]>>
  /** Inherited event prefix length excluded from this Session's own collaboration state. */
  readonly inheritedEventCount: number
  /** True once this Session has ever recorded an occupant, preventing re-claim after emptying. */
  readonly everOccupied: boolean
  readonly failure?: string
}

/**
 * Construct empty room state.
 * @param inheritedEventCount - inherited prefix length for seeded branches; `0` for root rooms.
 * @returns empty collaboration state.
 */
export function emptyCollaborationState(inheritedEventCount = 0): CollaborationProjectionState {
  return {
    messages: [],
    children: {},
    watermarks: {},
    occupants: [],
    childOwners: {},
    childWorkspaces: {},
    messageBranches: {},
    inheritedEventCount,
    everOccupied: false,
  }
}

const occupantEventSchema = z.object({
  version: z.literal(1),
  actorId: actorIdSchema,
}).strict() as z.ZodType<SessionEventMap['collaboration/occupant']>

const collaborationStateSchema = z.object({
  messages: z.array(messageSchema),
  children: z.record(z.string(), sessionIdSchema),
  watermarks: z.record(z.string(), sessionSeqSchema),
  occupants: z.array(actorIdSchema),
  childOwners: z.record(z.string(), actorIdSchema).default({}),
  childWorkspaces: z.record(z.string(), workspaceIdSchema).default({}),
  messageBranches: z.record(z.string(), z.array(sessionIdSchema)).default({}),
  inheritedEventCount: nonNegativeSafeInteger.default(0),
  everOccupied: z.boolean().default(false),
  failure: z.string().optional(),
}).strict() as z.ZodType<CollaborationProjectionState>

const collaborationViewSchema = z.object({
  messages: z.array(messageSchema),
  children: z.record(z.string(), sessionIdSchema),
  watermarks: z.record(z.string(), sessionSeqSchema),
  occupants: z.array(actorIdSchema),
  childOwners: z.record(z.string(), actorIdSchema).default({}),
  childWorkspaces: z.record(z.string(), workspaceIdSchema).default({}),
  messageBranches: z.record(z.string(), z.array(sessionIdSchema)).default({}),
  failure: z.string().optional(),
}).strict() as z.ZodType<CollaborationProjection>

/** Whether one event belongs to the collaboration domain. */
export type CollaborationEventType =
  | 'collaboration/message'
  | 'collaboration/branch-opened'
  | 'collaboration/actor-invoked'
  | 'collaboration/occupant'
  | 'collaboration/occupant-removed'

/** One event owned by the collaboration domain. */
type CollaborationSessionEvent = SessionEvent<CollaborationEventType>

/**
 * Test whether a Session event belongs to the collaboration domain.
 * @param event - candidate Session event.
 * @returns whether the event has a collaboration-owned type.
 */
export function isCollaborationEvent(event: SessionEvent): event is CollaborationSessionEvent {
  return event.type === 'collaboration/message'
    || event.type === 'collaboration/branch-opened'
    || event.type === 'collaboration/actor-invoked'
    || event.type === 'collaboration/occupant'
    || event.type === 'collaboration/occupant-removed'
}

/** Decode one persisted collaboration value and retain the schema failure as its cause. */
function parsePersisted<T>(type: CollaborationEventType, schema: z.ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value)
  } catch (error: unknown) {
    throw new Error(`persisted collaboration ${type} payload is invalid`, { cause: error })
  }
}

function applyProjectionEvent(
  state: CollaborationProjectionState,
  event: SessionEvent,
): CollaborationProjectionState {
  if (state.failure !== undefined) return state
  if (!isCollaborationEvent(event)) return state
  // Seeded branches inherit ancestor messages so sub-branches opened from
  // inside the branch receive the full conversation transcript, while parent
  // occupancy, child maps, watermarks, and branch links stay local to the
  // Session that recorded them.
  if (event.seq < state.inheritedEventCount) {
    if (event.type !== 'collaboration/message') return state
    try {
      return appendMessage(state, event, false)
    } catch (error: unknown) {
      /* v8 ignore next -- the owned transition throws Error instances. */
      return { ...state, failure: error instanceof Error ? error.message : String(error) }
    }
  }
  try {
    return applyCurrentEvent(state, event)
  } catch (error: unknown) {
    /* v8 ignore next -- the owned transition throws Error instances. */
    return { ...state, failure: error instanceof Error ? error.message : String(error) }
  }
}

function withOccupant(
  state: CollaborationProjectionState,
  actorId: ActorId,
): CollaborationProjectionState {
  if (state.occupants.includes(actorId)) {
    return state.everOccupied ? state : { ...state, everOccupied: true }
  }
  return { ...state, occupants: [...state.occupants, actorId], everOccupied: true }
}

function appendMessage(
  state: CollaborationProjectionState,
  event: SessionEvent<'collaboration/message'>,
  recordOccupant: boolean,
): CollaborationProjectionState {
  const data = parsePersisted(event.type, collaborationMessageEventSchema, event.data)
  if (state.messages.some(message => message.id === data.id)) {
    throw new Error(`collaboration message "${data.id}" was posted twice`)
  }
  const message: CollaborationMessage = {
    id: data.id,
    seq: event.seq,
    actorId: data.actorId,
    kind: data.kind,
    name: data.name,
    text: data.text,
    mentions: data.mentions,
    ...data.branchSessionId === undefined ? {} : { branchSessionId: data.branchSessionId },
    ...data.assistantSeq === undefined ? {} : { assistantSeq: data.assistantSeq },
  }
  const next = { ...state, messages: [...state.messages, message] }
  return recordOccupant && data.kind === 'human' ? withOccupant(next, data.actorId) : next
}

function applyCurrentEvent(
  state: CollaborationProjectionState,
  event: CollaborationSessionEvent,
): CollaborationProjectionState {
  switch (event.type) {
    case 'collaboration/message':
      return appendMessage(state, event, true)
    case 'collaboration/occupant': {
      const data = parsePersisted(event.type, occupantEventSchema, event.data)
      return withOccupant(state, data.actorId)
    }
    case 'collaboration/occupant-removed': {
      const data = parsePersisted(event.type, occupantEventSchema, event.data)
      if (!state.occupants.includes(data.actorId)) {
        return state.everOccupied ? state : { ...state, everOccupied: true }
      }
      return {
        ...state,
        occupants: state.occupants.filter(id => id !== data.actorId),
        everOccupied: true,
      }
    }
    case 'collaboration/branch-opened': {
      const data = parsePersisted(event.type, branchOpenedEventSchema, event.data)
      const key = childKey(data.actorId, data.ownerId, data.workspaceId)
      if (state.children[key] !== undefined) {
        throw new Error(`collaboration child for "${key}" was opened twice`)
      }
      return {
        ...state,
        children: { ...state.children, [key]: data.childSessionId },
        ...data.ownerId === undefined
          ? {}
          : { childOwners: { ...state.childOwners, [data.childSessionId]: data.ownerId } },
        ...data.workspaceId === undefined
          ? {}
          : { childWorkspaces: { ...state.childWorkspaces, [data.childSessionId]: data.workspaceId } },
      }
    }
    case 'collaboration/actor-invoked': {
      const data = parsePersisted(event.type, actorInvokedEventSchema, event.data)
      const key = childKey(data.actorId, data.ownerId, data.workspaceId)
      const child = state.children[key]
      if (child === undefined) {
        throw new Error(`collaboration actor "${key}" was invoked before a child opened`)
      }
      if (child !== data.childSessionId) {
        throw new Error(`collaboration actor "${key}" invoked a different child`)
      }
      const seqKey = String(data.throughSeq)
      const existing = state.messageBranches[seqKey] ?? []
      const branches = existing.includes(data.childSessionId)
        ? existing
        : [...existing, data.childSessionId]
      return {
        ...state,
        watermarks: { ...state.watermarks, [key]: data.throughSeq },
        messageBranches: { ...state.messageBranches, [seqKey]: branches },
      }
    }
    /* v8 ignore next 2 -- CollaborationEventType is closed and every member is handled above. */
    default:
      return state
  }
}

/**
 * Durable client view of one room state.
 * @param state - current room state.
 * @returns the wire view, including any projection failure.
 */
export function collaborationProjectionView(state: CollaborationProjectionState): CollaborationProjection {
  return {
    messages: state.messages,
    children: state.children,
    watermarks: state.watermarks,
    occupants: state.occupants,
    childOwners: state.childOwners,
    childWorkspaces: state.childWorkspaces,
    messageBranches: state.messageBranches,
    ...state.failure === undefined ? {} : { failure: state.failure },
  }
}

/** Room projection selected by the projected Session identity. */
export const collaborationProjectionDefinition = {
  key: 'collaboration',
  stateVersion: 5,
  stateSchema: collaborationStateSchema,
  init: (_header, inheritedEventCount) => emptyCollaborationState(Number(inheritedEventCount)),
  apply: applyProjectionEvent,
  wire: { viewSchema: collaborationViewSchema, view: collaborationProjectionView },
} satisfies ProjectionDefinition<'collaboration', CollaborationProjectionState>

/**
 * Latest compiled-through seq for one human's invoke of one AI occupant, if any.
 * @param state - current room state.
 * @param ownerId - human who mentioned the model.
 * @param actorId - AI occupant.
 * @param workspaceId - target Workspace when distinct from the room's own Workspace.
 * @returns the watermark seq, or `undefined` when that occupant has never been invoked by this human.
 */
export function watermarkOf(
  state: CollaborationProjectionState,
  ownerId: ActorId,
  actorId: ActorId,
  workspaceId?: WorkspaceId,
): SessionSeq | undefined {
  if (workspaceId !== undefined) {
    return state.watermarks[branchKey(ownerId, actorId, workspaceId)]
  }
  return state.watermarks[branchKey(ownerId, actorId)] ?? state.watermarks[actorId]
}

/**
 * Persistent child Session for one human's invoke of one AI occupant, if any.
 * @param state - current room state.
 * @param ownerId - human who mentioned the model.
 * @param actorId - AI occupant.
 * @param workspaceId - target Workspace when distinct from the room's own Workspace.
 * @returns the child Session identity, or `undefined` before this human's first invoke.
 */
export function childOf(
  state: CollaborationProjectionState,
  ownerId: ActorId,
  actorId: ActorId,
  workspaceId?: WorkspaceId,
): SessionId | undefined {
  if (workspaceId !== undefined) {
    return state.children[branchKey(ownerId, actorId, workspaceId)]
  }
  const owned = state.children[branchKey(ownerId, actorId)]
  if (owned !== undefined) return owned
  const shared = state.children[actorId]
  if (shared === undefined) return undefined
  const recorded = state.childOwners[shared]
  if (recorded !== undefined && recorded !== ownerId) return undefined
  return shared
}

export type { CollaborationMessageId }
