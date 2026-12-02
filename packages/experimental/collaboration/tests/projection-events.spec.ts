import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEventMap, SessionEventType } from '@deepseek-ai/dsh-session'
import { childOf, collaborationProjectionDefinition, collaborationProjectionView, watermarkOf } from '../src/projection.ts'
import { ActorId, CollaborationMessageId } from '../src/types.ts'

function event<T extends Extract<SessionEventType, `collaboration/${string}`>>(
  type: T,
  data: SessionEventMap[T],
  seq: SessionSeq,
) {
  return { type, data, seq, time: Number(seq) }
}

function project(events: readonly { type: string; seq: SessionSeq; time: number; data: object }[]) {
  let state = collaborationProjectionDefinition.init({
    version: SESSION_FORMAT_VERSION,
    id: SessionId('room'),
    createdAt: 0,
    isSeeded: false,
  }, SessionLogOffset(0))
  for (const next of events) state = collaborationProjectionDefinition.apply(state, next as never)
  return state
}

describe('collaboration projection events', () => {
  it('returns the same state reference for unrelated events', () => {
    const empty = project([])
    const next = collaborationProjectionDefinition.apply(empty, {
      type: 'turn/start',
      data: { turn: 1 },
      seq: SessionSeq(0),
      time: 0,
    } as never)
    expect(next).toBe(empty)
  })

  it('records messages, children, and watermarks in order', () => {
    const actor = ActorId('model-a')
    const child = SessionId('child-a')
    const state = project([
      event('collaboration/message', {
        version: 1,
        id: CollaborationMessageId('m1'),
        actorId: ActorId('alice'),
        kind: 'human',
        name: 'Alice',
        text: '@A',
        mentions: [actor],
      }, SessionSeq(0)),
      event('collaboration/branch-opened', {
        version: 1,
        actorId: actor,
        childSessionId: child,
        baseSeq: SessionSeq(0),
      }, SessionSeq(1)),
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: actor,
        childSessionId: child,
        throughSeq: SessionSeq(0),
      }, SessionSeq(2)),
    ])
    expect(state.failure).toBeUndefined()
    expect(state.messages).toHaveLength(1)
    expect(state.occupants).toEqual([ActorId('alice')])
    expect(state.children[actor]).toBe(child)
    expect(state.watermarks[actor]).toBe(0)
    expect(state.childOwners).toEqual({})
  })

  it('keeps a private child per mentioning human', () => {
    const actor = ActorId('model-a')
    const aliceChild = SessionId('child-alice')
    const bobChild = SessionId('child-bob')
    const state = project([
      event('collaboration/branch-opened', {
        version: 1,
        actorId: actor,
        ownerId: ActorId('alice'),
        childSessionId: aliceChild,
        baseSeq: SessionSeq(0),
      }, SessionSeq(0)),
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: actor,
        ownerId: ActorId('alice'),
        childSessionId: aliceChild,
        throughSeq: SessionSeq(0),
      }, SessionSeq(1)),
      event('collaboration/branch-opened', {
        version: 1,
        actorId: actor,
        ownerId: ActorId('bob'),
        childSessionId: bobChild,
        baseSeq: SessionSeq(2),
      }, SessionSeq(2)),
    ])
    expect(state.failure).toBeUndefined()
    expect(state.childOwners).toEqual({
      [aliceChild]: ActorId('alice'),
      [bobChild]: ActorId('bob'),
    })
    expect(state.children[actor]).toBeUndefined()
    expect(childOf(state, ActorId('alice'), actor)).toBe(aliceChild)
    expect(childOf(state, ActorId('bob'), actor)).toBe(bobChild)
  })

  it('records occupant invites without duplicating the creator', () => {
    const state = project([
      event('collaboration/occupant', { version: 1, actorId: ActorId('alice') }, SessionSeq(0)),
      event('collaboration/message', {
        version: 1,
        id: CollaborationMessageId('m1'),
        actorId: ActorId('alice'),
        kind: 'human',
        name: 'Alice',
        text: '@Bob',
        mentions: [ActorId('bob')],
      }, SessionSeq(1)),
      event('collaboration/occupant', { version: 1, actorId: ActorId('bob') }, SessionSeq(2)),
    ])
    expect(state.occupants).toEqual([ActorId('alice'), ActorId('bob')])
  })

  it('removes occupants and ignores removals of non-occupants', () => {
    const removed = project([
      event('collaboration/occupant', { version: 1, actorId: ActorId('alice') }, SessionSeq(0)),
      event('collaboration/occupant', { version: 1, actorId: ActorId('bob') }, SessionSeq(1)),
      event('collaboration/occupant-removed', { version: 1, actorId: ActorId('bob') }, SessionSeq(2)),
      event('collaboration/occupant-removed', { version: 1, actorId: ActorId('carol') }, SessionSeq(3)),
    ])
    expect(removed.occupants).toEqual([ActorId('alice')])
  })

  it('fails duplicate messages, duplicate children, and invoke-before-open', () => {
    const actor = ActorId('model-a')
    const message = event('collaboration/message', {
      version: 1,
      id: CollaborationMessageId('m1'),
      actorId: ActorId('alice'),
      kind: 'human',
      name: 'Alice',
      text: 'hi',
      mentions: [],
    }, SessionSeq(0))
    expect(project([message, message]).failure).toMatch(/posted twice/)
    expect(project([
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: actor,
        childSessionId: SessionId('child'),
        throughSeq: SessionSeq(0),
      }, SessionSeq(0)),
    ]).failure).toMatch(/before a child opened/)
    expect(project([
      event('collaboration/branch-opened', {
        version: 1,
        actorId: actor,
        childSessionId: SessionId('child-a'),
        baseSeq: SessionSeq(0),
      }, SessionSeq(0)),
      event('collaboration/branch-opened', {
        version: 1,
        actorId: actor,
        childSessionId: SessionId('child-b'),
        baseSeq: SessionSeq(0),
      }, SessionSeq(1)),
    ]).failure).toMatch(/opened twice/)
    expect(project([
      event('collaboration/branch-opened', {
        version: 1,
        actorId: actor,
        childSessionId: SessionId('child-a'),
        baseSeq: SessionSeq(0),
      }, SessionSeq(0)),
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: actor,
        childSessionId: SessionId('child-b'),
        throughSeq: SessionSeq(0),
      }, SessionSeq(1)),
    ]).failure).toMatch(/different child/)
  })

  it('fails an invalid persisted payload', () => {
    const state = project([{
      type: 'collaboration/message',
      seq: SessionSeq(0),
      time: 0,
      data: { version: 2 },
    } as never])
    expect(state.failure).toMatch(/payload is invalid/)
  })

  it('keeps a failed state reference for later events', () => {
    const failed = project([
      event('collaboration/message', {
        version: 1,
        id: CollaborationMessageId('m1'),
        actorId: ActorId('alice'),
        kind: 'human',
        name: 'Alice',
        text: 'hi',
        mentions: [],
      }, SessionSeq(0)),
      event('collaboration/message', {
        version: 1,
        id: CollaborationMessageId('m1'),
        actorId: ActorId('alice'),
        kind: 'human',
        name: 'Alice',
        text: 'hi',
        mentions: [],
      }, SessionSeq(1)),
    ])
    expect(failed.failure).toBeDefined()
    const later = collaborationProjectionDefinition.apply(failed, event('collaboration/message', {
      version: 1,
      id: CollaborationMessageId('m2'),
      actorId: ActorId('bob'),
      kind: 'human',
      name: 'Bob',
      text: 'later',
      mentions: [],
    }, SessionSeq(2)))
    expect(later).toBe(failed)
  })

  it('projects the client view including occupants and optional failure', () => {
    const ok = project([])
    expect(collaborationProjectionView(ok)).toEqual({
      messages: [],
      children: {},
      watermarks: {},
      occupants: [],
      childOwners: {},
      childWorkspaces: {},
      messageBranches: {},
    })
    expect(collaborationProjectionView({ ...ok, failure: 'bad' }).failure).toBe('bad')
  })

  it('tracks workspace-scoped branches and message-to-branch links', () => {
    const fe = brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-fe')
    const state = project([
      event('collaboration/branch-opened', {
        version: 1,
        actorId: ActorId('model-a'),
        ownerId: ActorId('bob'),
        workspaceId: fe,
        childSessionId: SessionId('child-fe'),
        baseSeq: SessionSeq(1),
      }, SessionSeq(2)),
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: ActorId('model-a'),
        ownerId: ActorId('bob'),
        workspaceId: fe,
        childSessionId: SessionId('child-fe'),
        throughSeq: SessionSeq(1),
      }, SessionSeq(3)),
      // Re-invoking the same child for the same message keeps messageBranches deduplicated.
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: ActorId('model-a'),
        ownerId: ActorId('bob'),
        workspaceId: fe,
        childSessionId: SessionId('child-fe'),
        throughSeq: SessionSeq(1),
      }, SessionSeq(4)),
    ])
    expect(state.childWorkspaces[SessionId('child-fe')]).toBe(fe)
    expect(state.messageBranches['1']).toEqual([SessionId('child-fe')])
    expect(childOf(state, ActorId('bob'), ActorId('model-a'), fe)).toBe(SessionId('child-fe'))
    expect(childOf(state, ActorId('bob'), ActorId('model-a'))).toBeUndefined()
    expect(watermarkOf(state, ActorId('bob'), ActorId('model-a'), fe)).toBe(SessionSeq(1))
  })

  it('keeps inherited messages for sub-branch context while ignoring inherited occupancy and branch maps', () => {
    let state = collaborationProjectionDefinition.init({
      version: SESSION_FORMAT_VERSION,
      id: SessionId('branch-b'),
      createdAt: 0,
      isSeeded: true,
    }, SessionLogOffset(5))
    const inherited = [
      event('collaboration/occupant', { version: 1, actorId: ActorId('alice') }, SessionSeq(0)),
      event('collaboration/message', {
        version: 1,
        id: CollaborationMessageId('m-room'),
        actorId: ActorId('alice'),
        kind: 'human',
        name: 'Alice',
        text: 'room context',
        mentions: [ActorId('model-a')],
      }, SessionSeq(1)),
      event('collaboration/branch-opened', {
        version: 1,
        actorId: ActorId('model-a'),
        ownerId: ActorId('alice'),
        childSessionId: SessionId('room-child-a'),
        baseSeq: SessionSeq(1),
      }, SessionSeq(2)),
      event('collaboration/actor-invoked', {
        version: 1,
        actorId: ActorId('model-a'),
        ownerId: ActorId('alice'),
        childSessionId: SessionId('room-child-a'),
        throughSeq: SessionSeq(1),
      }, SessionSeq(3)),
      event('collaboration/occupant-removed', { version: 1, actorId: ActorId('alice') }, SessionSeq(4)),
    ]
    for (const next of inherited) state = collaborationProjectionDefinition.apply(state, next as never)
    expect(state.failure).toBeUndefined()
    expect(state.messages.map(m => m.text)).toEqual(['room context'])
    expect(state.occupants).toEqual([])
    expect(state.everOccupied).toBe(false)
    expect(state.children).toEqual({})
    expect(state.watermarks).toEqual({})
    expect(state.childOwners).toEqual({})
    expect(state.messageBranches).toEqual({})
    // Inherited duplicate message still triggers a clean projection failure.
    const dup = collaborationProjectionDefinition.apply(state, inherited[1] as never)
    expect(dup.failure).toMatch(/posted twice/)
  })

  it('marks everOccupied permanently after occupants leave', () => {
    const state = project([
      event('collaboration/occupant', { version: 1, actorId: ActorId('alice') }, SessionSeq(0)),
      event('collaboration/occupant-removed', { version: 1, actorId: ActorId('alice') }, SessionSeq(1)),
    ])
    expect(state.occupants).toEqual([])
    expect(state.everOccupied).toBe(true)
    const removedUnknown = project([
      event('collaboration/occupant-removed', { version: 1, actorId: ActorId('ghost') }, SessionSeq(0)),
    ])
    expect(removedUnknown.everOccupied).toBe(true)
  })
})
