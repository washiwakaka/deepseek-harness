/** Chat Definition for an in-flight AI child started by `collaboration/actor-invoked`. */

import type {
  ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-experimental-collaboration/types'

/** Chat payload for one AI occupant's thinking row. */
export interface CollaborationThinkingChatData {
  readonly actorId: string
  readonly running: boolean
  readonly childSessionId?: string
  readonly ownerId?: string
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** In-flight mention child until that branch finishes or publishes a room line. */
    'collaboration-thinking': CollaborationThinkingChatData
  }
}

interface CollaborationThinkingState extends CollaborationThinkingChatData {
  readonly seq: number
}

function thinkId(key: string): string {
  return `think:${key}`
}

/**
 * Show a room thinking row from the moment an AI occupant is invoked until
 * that branch finishes running or publishes a room line. Each invoked branch
 * gets its own id so concurrent or multi-owner mentions never collide.
 */
export const collaborationThinkingDefinition: ConversationNodeDefinition<CollaborationThinkingState> = {
  kind: 'collaboration-thinking',
  target: 'chat',
  match: (event) => {
    if (event.type === 'collaboration/actor-invoked') {
      const childId = event.data.childSessionId
      return { id: thinkId(String(childId ?? event.data.actorId)), role: 'start' }
    }
    if (event.type === 'collaboration/message' && event.data.kind === 'ai') {
      const key = event.data.branchSessionId ?? event.data.actorId
      return { id: thinkId(String(key)), role: 'update' }
    }
    return null
  },
  start: (_context, match) => {
    if (match.event.type !== 'collaboration/actor-invoked') {
      throw new Error('collaboration-thinking start requires collaboration/actor-invoked')
    }
    return {
      seq: match.event.seq,
      actorId: String(match.event.data.actorId),
      running: true,
      ...match.event.data.childSessionId === undefined
        ? {}
        : { childSessionId: String(match.event.data.childSessionId) },
      ...match.event.data.ownerId === undefined
        ? {}
        : { ownerId: String(match.event.data.ownerId) },
    }
  },
  update: (context, match) => {
    if (match.event.type === 'collaboration/actor-invoked') {
      return {
        seq: match.event.seq,
        actorId: String(match.event.data.actorId),
        running: true,
        ...match.event.data.childSessionId === undefined
          ? {}
          : { childSessionId: String(match.event.data.childSessionId) },
        ...match.event.data.ownerId === undefined
          ? {}
          : { ownerId: String(match.event.data.ownerId) },
      }
    }
    if (match.event.type === 'collaboration/message' && match.event.data.kind === 'ai') {
      return { ...context.state, running: false }
    }
    return context.state
  },
  buildViewNode: (context) => {
    if (context.state === undefined || !context.state.running) return null
    return {
      key: context.key,
      kind: 'collaboration-thinking',
      id: context.id,
      target: 'chat',
      anchorSeq: context.state.seq,
      location: context.start?.location ?? { kind: 'unresolved' },
      visibility: 'visible',
      data: {
        actorId: context.state.actorId,
        running: true,
        ...context.state.childSessionId === undefined
          ? {}
          : { childSessionId: context.state.childSessionId },
        ...context.state.ownerId === undefined
          ? {}
          : { ownerId: context.state.ownerId },
      },
    }
  },
}
