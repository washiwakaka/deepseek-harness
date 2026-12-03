import { describe, expect, it } from 'vitest'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  decideRoomSendRoute,
  hasCustomTargetWorkspace,
  parseMentionModelRoute,
  roomAccessOf,
} from '../src/client/send-routing.ts'

function listWithOccupants(sessionId: string, occupants?: readonly string[]): SessionListState {
  const projectionsBySession: SessionListState['projectionsBySession'] = occupants === undefined
    ? {}
    : {
      [sessionId]: {
        phase: 'ready',
        values: { collaboration: { occupants } },
      } as never,
    }
  return {
    ids: [sessionId as SessionId],
    byId: {},
    phase: 'ready',
    projectionsBySession,
  }
}

describe('collaboration send routing', () => {
  it('classifies room occupancy, creator role, and multi-human status', () => {
    expect(roomAccessOf(listWithOccupants('s1'), 's1', 'alice')).toEqual({
      occupants: [],
      isCreator: true,
      isMultiHuman: false,
    })
    expect(roomAccessOf(listWithOccupants('s1', ['alice']), 's1', 'alice')).toEqual({
      occupants: ['alice'],
      isCreator: true,
      isMultiHuman: false,
    })
    expect(roomAccessOf(listWithOccupants('s1', ['alice']), 's1', 'admin')).toEqual({
      occupants: ['alice'],
      isCreator: false,
      isMultiHuman: false,
    })
    expect(roomAccessOf(listWithOccupants('s1', ['alice', 'bob']), 's1', 'alice')).toEqual({
      occupants: ['alice', 'bob'],
      isCreator: true,
      isMultiHuman: true,
    })
    expect(roomAccessOf(listWithOccupants('s1', ['alice', 'bob']), 's1', 'bob')).toEqual({
      occupants: ['alice', 'bob'],
      isCreator: false,
      isMultiHuman: true,
    })
    expect(roomAccessOf(listWithOccupants('s1', ['alice', 'bob']), 's1', undefined)).toEqual({
      occupants: ['alice', 'bob'],
      isCreator: false,
      isMultiHuman: true,
    })
  })

  it('detects custom target Workspaces relative to the room Workspace', () => {
    const workspaces = {
      items: [
        { workspaceId: 'ws-a', title: 'Alpha', path: '/repos/alpha', sessionIds: ['room-1'] },
        { workspaceId: 'ws-b', title: 'Beta', path: '/repos/beta', sessionIds: [] },
      ],
    }
    expect(hasCustomTargetWorkspace(workspaces, 'room-1', undefined)).toBe(false)
    expect(hasCustomTargetWorkspace(workspaces, 'room-1', '')).toBe(false)
    expect(hasCustomTargetWorkspace(workspaces, 'room-1', 'ws-a')).toBe(false)
    expect(hasCustomTargetWorkspace(workspaces, 'room-1', 'ws-b')).toBe(true)
    expect(hasCustomTargetWorkspace(workspaces, 'room-unattached', 'ws-a')).toBe(true)
  })

  it('parses Settings model route ids', () => {
    expect(parseMentionModelRoute('deepseek/deepseek-chat')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(parseMentionModelRoute('openrouter/deepseek/deepseek-r1')).toEqual({
      provider: 'openrouter',
      model: 'deepseek/deepseek-r1',
    })
    expect(parseMentionModelRoute('plain-actor')).toBeUndefined()
    expect(parseMentionModelRoute('/leading')).toBeUndefined()
    expect(parseMentionModelRoute('trailing/')).toBeUndefined()
  })

  it('routes solo creator, multi-human creator, and invited member sends per unified scheme', () => {
    const base = {
      isCreator: true,
      isMultiHuman: false,
      humanMentions: [],
      modelMentions: [],
      activeMainModelId: 'deepseek/deepseek-chat',
      activeMainModelKnown: true,
      hasCustomWorkspace: false,
    }
    // Solo creator: plain -> direct
    expect(decideRoomSendRoute(base)).toEqual({ kind: 'direct' })
    // Solo creator: @mainModel -> direct
    expect(decideRoomSendRoute({ ...base, modelMentions: ['deepseek/deepseek-chat'] })).toEqual({ kind: 'direct' })
    // Solo creator: @otherModel -> branch (room-post)
    expect(decideRoomSendRoute({ ...base, modelMentions: ['qwen/qwen3.7-plus'] })).toEqual({ kind: 'room-post' })
    // Solo creator: multiple models -> branch
    expect(decideRoomSendRoute({
      ...base,
      modelMentions: ['deepseek/deepseek-chat', 'qwen/qwen3.7-plus'],
    })).toEqual({ kind: 'room-post' })
    // Solo creator: @mainModel + custom target workspace -> branch
    expect(decideRoomSendRoute({
      ...base,
      modelMentions: ['deepseek/deepseek-chat'],
      hasCustomWorkspace: true,
    })).toEqual({ kind: 'room-post' })
    // Solo creator: @human invite -> room-post
    expect(decideRoomSendRoute({ ...base, humanMentions: ['bob'] })).toEqual({ kind: 'room-post' })
    expect(decideRoomSendRoute({
      ...base,
      humanMentions: ['bob'],
      modelMentions: ['deepseek/deepseek-chat'],
    })).toEqual({ kind: 'room-post' })

    // Creator when room has no routable main model yet:
    // single Settings @model -> select-and-direct
    expect(decideRoomSendRoute({
      ...base,
      activeMainModelId: undefined,
      activeMainModelKnown: true,
      modelMentions: ['qwen/qwen3.7-plus'],
    })).toEqual({ kind: 'select-and-direct', provider: 'qwen', model: 'qwen3.7-plus' })
    // non-route static actor -> room-post
    expect(decideRoomSendRoute({
      ...base,
      activeMainModelId: undefined,
      activeMainModelKnown: true,
      modelMentions: ['static-ai'],
    })).toEqual({ kind: 'room-post' })
    // model state unresolved -> safe fallback to room-post
    expect(decideRoomSendRoute({
      ...base,
      activeMainModelId: undefined,
      activeMainModelKnown: false,
      modelMentions: ['qwen/qwen3.7-plus'],
    })).toEqual({ kind: 'room-post' })

    // Multi-human creator: plain -> room-post (human peer chat)
    expect(decideRoomSendRoute({ ...base, isMultiHuman: true })).toEqual({ kind: 'room-post' })
    // Multi-human creator: @mainModel -> direct reply in room
    expect(decideRoomSendRoute({
      ...base,
      isMultiHuman: true,
      modelMentions: ['deepseek/deepseek-chat'],
    })).toEqual({ kind: 'direct' })
    // Multi-human creator: @otherModel -> branch
    expect(decideRoomSendRoute({
      ...base,
      isMultiHuman: true,
      modelMentions: ['qwen/qwen3.7-plus'],
    })).toEqual({ kind: 'room-post' })
    // Multi-human creator: @mainModel + custom workspace -> branch
    expect(decideRoomSendRoute({
      ...base,
      isMultiHuman: true,
      modelMentions: ['deepseek/deepseek-chat'],
      hasCustomWorkspace: true,
    })).toEqual({ kind: 'room-post' })

    // Invited member (non-creator): plain and @mainModel both route to room-post
    expect(decideRoomSendRoute({ ...base, isCreator: false, isMultiHuman: true })).toEqual({ kind: 'room-post' })
    expect(decideRoomSendRoute({
      ...base,
      isCreator: false,
      isMultiHuman: true,
      modelMentions: ['deepseek/deepseek-chat'],
    })).toEqual({ kind: 'room-post' })
  })
})
