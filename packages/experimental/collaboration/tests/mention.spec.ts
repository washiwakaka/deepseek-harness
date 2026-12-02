import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import CollaborationService, {
  ActorId,
  COLLABORATION_MENTION_INSTRUCTION,
  CollaborationError,
  ROOM_ASSISTANT_LABEL,
  ROOM_USER_LABEL,
  branchTitle,
} from '../src/index.ts'
import { childOf, collaborationProjectionDefinition } from '../src/projection.ts'
import type { CollaborationProjectionState } from '../src/projection.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function stubService(ctx: Context, name: 'sessionTitle' | 'workspaceRegistry' | 'workingDirectory', value: object): void {
  const existing = ctx.get(name)
  if (existing === undefined) {
    ctx.provide(name, value as never)
    return
  }
  for (const [key, next] of Object.entries(value)) {
    vi.spyOn(existing as never as Record<string, (...args: never[]) => unknown>, key)
      .mockImplementation(next as never)
  }
}

const roster = [
  { id: 'alice', kind: 'human' as const, name: 'Alice' },
  { id: 'bob', kind: 'human' as const, name: 'Bob' },
  { id: 'model-a', kind: 'ai' as const, name: 'A', provider: 'mock', model: 'mock' },
  { id: 'model-b', kind: 'ai' as const, name: 'B', provider: 'mock', model: 'mock' },
]

async function mountCollab(storageRoot: string, script: ConstructorParameters<typeof MockAdapter>[0]) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(CollaborationService, { actors: roster })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  return ctx
}

async function setupAt(storageRoot: string, script: ConstructorParameters<typeof MockAdapter>[0]) {
  const ctx = await mountCollab(storageRoot, script)
  const room = await ctx.agentLoop.create(SessionId('room'), { provider: 'mock', model: 'mock' })
  return { ctx, room }
}

async function setup(script: ConstructorParameters<typeof MockAdapter>[0]) {
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-mention-'))
  roots.push(storageRoot)
  return setupAt(storageRoot, script)
}

function send(agent: Awaited<ReturnType<typeof setup>>['room'], text: string): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }))
}

function project(session: {
  header: Parameters<typeof collaborationProjectionDefinition.init>[0]
  inheritedEventCount: Parameters<typeof collaborationProjectionDefinition.init>[1]
  snapshotEvents: () => readonly { type: string }[]
}): CollaborationProjectionState {
  let state = collaborationProjectionDefinition.init(session.header, session.inheritedEventCount)
  for (const event of session.snapshotEvents()) {
    state = collaborationProjectionDefinition.apply(state, event as never)
  }
  if (state.failure !== undefined) throw new Error(state.failure)
  return state
}

function childFor(
  session: Parameters<typeof project>[0],
  owner: string,
  actor: string,
): SessionId | undefined {
  return childOf(project(session), ActorId(owner), ActorId(actor))
}

describe('collaboration mentions', () => {
  it('forks A once, compiles prior lines, keeps the reply on the branch, and deltas the next @', async () => {
    const { ctx, room } = await setup([
      textResponse('A first'),
      textResponse('A second'),
    ])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hello',
    })
    const first = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A please look',
      mentions: [ActorId('model-a')],
    })
    const afterFirst = project(room.session)
    expect(Object.keys(afterFirst.children)).toHaveLength(1)
    const childId = childOf(afterFirst, ActorId('alice'), ActorId('model-a'))
    expect(first.childSessionIds).toEqual([childId])
    expect(childId).toBeDefined()
    const child = ctx.agents.get(childId!)
    expect(child).toBeDefined()
    await child!.whenIdle()
    const firstTask = child!.session.deriveMessages().find(message => message.role === 'user')
    expect(firstTask?.content).toEqual([{
      type: 'text',
      text: `${COLLABORATION_MENTION_INSTRUCTION.replace('{name}', 'A')}\n\n[Alice] hello\n[Alice] @A please look`,
    }])
    expect(afterFirst.messages.map(message => message.text)).toEqual([
      'hello',
      '@A please look',
    ])
    await ctx.collaboration.publishFromChild(child!.session, ActorId('alice'))
    expect(project(room.session).messages.map(message => message.text)).toEqual([
      'hello',
      '@A please look',
      'A first',
    ])
    expect(room.session.snapshotEvents().some(event => event.type === 'tool/call')).toBe(false)

    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'more context',
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A again',
      mentions: [ActorId('model-a')],
    })
    await child!.whenIdle()
    const afterSecond = project(room.session)
    expect(Object.keys(afterSecond.children)).toEqual(Object.keys(afterFirst.children))
    const userTurns = child!.session.deriveMessages().filter(message => message.role === 'user')
    expect(userTurns).toHaveLength(2)
    expect(userTurns[1]?.content).toEqual([{
      type: 'text',
      text: `${COLLABORATION_MENTION_INSTRUCTION.replace('{name}', 'A')}\n\n[Alice] more context\n[Alice] @A again`,
    }])
    expect(afterSecond.messages.map(message => message.text)).toEqual([
      'hello',
      '@A please look',
      'A first',
      'more context',
      '@A again',
    ])
    await ctx.collaboration.publishFromChild(child!.session, ActorId('alice'))
    const published = project(room.session)
    expect(published.messages.map(message => message.text)).toEqual([
      'hello',
      '@A please look',
      'A first',
      'more context',
      '@A again',
      'A second',
    ])
    expect(published.messages.at(-1)).toMatchObject({
      kind: 'ai',
      name: 'A',
      text: 'A second',
    })
  })

  it('puts room-Agent user and assistant turns into the first mention task', async () => {
    const { ctx, room } = await setup([
      textResponse('room answered'),
      textResponse('A first'),
    ])
    send(room, 'please help')
    await room.whenIdle()
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A please look',
      mentions: [ActorId('model-a')],
    })
    const childId = childFor(room.session, 'alice', 'model-a')
    const child = ctx.agents.get(childId!)
    await child!.whenIdle()
    const mentionTask = child!.session.deriveMessages().find(
      message => message.role === 'user' && message.source.kind === 'collaboration-mention',
    )
    expect(mentionTask?.content).toEqual([{
      type: 'text',
      text: `${COLLABORATION_MENTION_INSTRUCTION.replace('{name}', 'A')}\n\n[${ROOM_USER_LABEL}] please help\n[${ROOM_ASSISTANT_LABEL}] room answered\n[Alice] @A please look`,
    }])
  })

  it('gives B the full room-visible transcript including the published A reply', async () => {
    const { ctx, room } = await setup([
      textResponse('A first'),
      textResponse('B first'),
    ])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const childA = ctx.agents.get(childFor(room.session, 'alice', 'model-a')!)
    await childA!.whenIdle()
    expect(project(room.session).messages.map(message => message.text)).toEqual(['@A'])
    await ctx.collaboration.publishFromChild(childA!.session, ActorId('alice'))
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@B',
      mentions: [ActorId('model-b')],
    })
    const state = project(room.session)
    expect(Object.keys(state.children)).toHaveLength(2)
    const childB = ctx.agents.get(childOf(state, ActorId('alice'), ActorId('model-b'))!)
    const task = childB!.session.deriveMessages().find(message => message.role === 'user')
    expect(task?.content).toEqual([{
      type: 'text',
      text: `${COLLABORATION_MENTION_INSTRUCTION.replace('{name}', 'B')}\n\n[Alice] @A\n[A] A first\n[Alice] @B`,
    }])
    expect(childB!.session.snapshotEvents().some(event => event.type === 'tool/call')).toBe(false)
  })

  it('invokes a Settings catalog route on a child Agent', async () => {
    const { ctx, room } = await setup([textResponse('from catalog')])
    vi.spyOn(ctx.llm, 'listProviders').mockReturnValue([{ id: 'mock', name: 'Mock' }])
    vi.spyOn(ctx.llm, 'listModels').mockResolvedValue([{
      provider: 'mock',
      id: 'mock',
      name: 'Mock',
    }])
    const posted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@Mock look',
      mentions: [ActorId('mock/mock')],
    })
    const state = project(room.session)
    const childId = childOf(state, ActorId('alice'), ActorId('mock/mock'))
    expect(posted.childSessionIds).toEqual([childId])
    expect(childId).toBeDefined()
    const child = ctx.agents.get(childId!)
    expect(child?.options).toMatchObject({ provider: 'mock', model: 'mock' })
    await child!.whenIdle()
    expect(project(room.session).messages.map(message => message.text)).not.toContain('from catalog')
    await ctx.collaboration.publishFromChild(child!.session, ActorId('alice'))
    expect(project(room.session).messages.map(message => message.text)).toContain('from catalog')
  })

  it('invites a mentioned human without starting an AI branch', async () => {
    const { ctx, room } = await setup([])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@Bob look',
      mentions: [ActorId('bob')],
    })
    const state = project(room.session)
    expect(state.occupants).toEqual([ActorId('alice'), ActorId('bob')])
    expect(state.children).toEqual({})
    expect(state.messages[0]?.mentions).toEqual([ActorId('bob')])
  })

  it('gives each human a private child for the same model and refuses another occupant publishing it', async () => {
    const { ctx, room } = await setup([
      textResponse('from bob'),
      textResponse('from alice'),
    ])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@Bob look',
      mentions: [ActorId('bob')],
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const state = project(room.session)
    const bobChild = childOf(state, ActorId('bob'), ActorId('model-a'))
    const aliceChild = childOf(state, ActorId('alice'), ActorId('model-a'))
    expect(bobChild).toBeDefined()
    expect(aliceChild).toBeDefined()
    expect(aliceChild).not.toBe(bobChild)
    expect(state.childOwners[bobChild!]).toBe(ActorId('bob'))
    expect(state.childOwners[aliceChild!]).toBe(ActorId('alice'))
    const bobAgent = ctx.agents.get(bobChild!)
    expect(bobAgent).toBeDefined()
    await expect(ctx.collaboration.publishFromChild(bobAgent!.session, ActorId('alice')))
      .rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED' })
  })

  it('refuses publish on the room Session', async () => {
    const { ctx, room } = await setup([])
    await expect(ctx.collaboration.publishFromChild(room.session, ActorId('alice'))).rejects.toThrow(/not a collaboration branch/)
  })

  it('names a branch after its model and owner, and attaches it under the room', async () => {
    expect(branchTitle('Qwen-Plus')).toBe('Qwen-Plus 分叉')
    expect(branchTitle('Qwen-Plus', '  ')).toBe('Qwen-Plus 分叉')
    expect(branchTitle('Qwen-Plus', 'Alice')).toBe('Qwen-Plus 分叉 · Alice')
    const { ctx, room } = await setup([
      textResponse('A first'),
      textResponse('A second'),
      textResponse('A third'),
      textResponse('A fourth'),
    ])
    const rename = vi.fn()
    const attachSession = vi.fn(async () => {})
    const insertSessionBefore = vi.fn(async () => {})
    let titleOf = (session: { id: string }) => session.id === room.session.id
      ? { title: 'Design review', source: { kind: 'user' as const } }
      : undefined
    stubService(ctx, 'sessionTitle', {
      get: (session: { id: string }) => titleOf(session),
      rename,
    })
    stubService(ctx, 'workspaceRegistry', {
      list: () => [{ sessionIds: [room.session.id], attachSession, insertSessionBefore }],
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const childId = childFor(room.session, 'alice', 'model-a')
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ id: childId }), 'A 分叉 · Alice')
    expect(attachSession).toHaveBeenCalledWith(childId)
    expect(insertSessionBefore).toHaveBeenCalledWith(childId, undefined)
    expect(ctx.agents.get(childId!)?.session.header.parentSession).toBe(room.session.id)
    expect(ctx.agents.get(childId!)?.session.header.origin).toBeUndefined()
    rename.mockClear()
    titleOf = (session: { id: string }) => session.id === room.session.id
      ? { title: 'Design review', source: { kind: 'user' as const } }
      : { title: 'A 分叉 · Alice', source: { kind: 'user' as const } }
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A again',
      mentions: [ActorId('model-a')],
    })
    expect(rename).not.toHaveBeenCalled()
    rename.mockClear()
    titleOf = (session: { id: string }) => session.id === room.session.id
      ? { title: 'Design review', source: { kind: 'user' as const } }
      : { title: 'Compiled dump', source: { kind: 'provider' as const, provider: 'llm' as never } } as never
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A dump',
      mentions: [ActorId('model-a')],
    })
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ id: childId }), 'A 分叉 · Alice')
    rename.mockClear()
    titleOf = (session: { id: string }) => session.id === room.session.id
      ? { title: 'Design review', source: { kind: 'user' as const } }
      : { title: 'My notes', source: { kind: 'user' as const } }
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A again',
      mentions: [ActorId('model-a')],
    })
    expect(rename).not.toHaveBeenCalled()
  })

  it('opens a new child when the same model is mentioned from a second room', async () => {
    const { ctx, room } = await setup([
      textResponse('A in first'),
      textResponse('A in second'),
    ])
    const other = await ctx.agentLoop.create(SessionId('room-two'), { provider: 'mock', model: 'mock' })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    await ctx.collaboration.postMessage(other.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const first = childFor(room.session, 'alice', 'model-a')
    const second = childFor(other.session, 'alice', 'model-a')
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    expect(ctx.agents.get(first!)?.session.header.parentSession).toBe(room.session.id)
    expect(ctx.agents.get(second!)?.session.header.parentSession).toBe(other.session.id)
  })

  it('cold-resumes the persisted AI child after the Host process restarts', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-resume-'))
    roots.push(storageRoot)
    const first = await setupAt(storageRoot, [
      textResponse('A first'),
      textResponse('A after restart'),
    ])
    await first.ctx.collaboration.postMessage(first.room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const childId = childFor(first.room.session, 'alice', 'model-a')
    expect(childId).toBeDefined()
    const roomId = first.room.session.id
    const firstIndex = contexts.indexOf(first.ctx)
    if (firstIndex >= 0) contexts.splice(firstIndex, 1)
    await first.ctx.fiber.dispose()
    const ctx2 = await mountCollab(storageRoot, [textResponse('A after restart')])
    expect(ctx2.agents.get(childId!)).toBeUndefined()
    const insertSessionBefore = vi.fn(async () => {})
    stubService(ctx2, 'workspaceRegistry', {
      list: () => [{
        sessionIds: [childId!],
        attachSession: async () => {},
        insertSessionBefore,
      }],
    })
    const room = (await ctx2.agents.resume({ resumeSessionId: roomId })).agent
    await ctx2.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A again',
      mentions: [ActorId('model-a')],
    })
    expect(childFor(room.session, 'alice', 'model-a')).toBe(childId)
    expect(insertSessionBefore).not.toHaveBeenCalled()
    const live = ctx2.agents.get(childId!)
    expect(live).toBeDefined()
    await live!.whenIdle()
    const userTurns = live!.session.deriveMessages().filter(message => message.role === 'user')
    expect(userTurns).toHaveLength(2)
  })

  it('re-derives the branch owner name from the room record when a cold child is named again', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-resume-name-'))
    roots.push(storageRoot)
    const first = await setupAt(storageRoot, [textResponse('A first')])
    await first.ctx.collaboration.postMessage(first.room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const childId = childFor(first.room.session, 'alice', 'model-a')
    expect(childId).toBeDefined()
    const roomId = first.room.session.id
    const firstIndex = contexts.indexOf(first.ctx)
    if (firstIndex >= 0) contexts.splice(firstIndex, 1)
    await first.ctx.fiber.dispose()
    const ctx2 = await mountCollab(storageRoot, [textResponse('A after restart')])
    const rename = vi.fn()
    stubService(ctx2, 'sessionTitle', {
      get: () => undefined,
      rename,
    })
    const room = (await ctx2.agents.resume({ resumeSessionId: roomId })).agent
    await ctx2.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A again',
      mentions: [ActorId('model-a')],
    })
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ id: childId }), 'A 分叉 · Alice')
  })

  it('reports a persisted child that cannot resume as a failed mention instead of failing the post', async () => {
    const { ctx, room } = await setup([textResponse('A first')])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    vi.spyOn(ctx.agents, 'get').mockReturnValue(undefined)
    vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new Error('missing log'))
    const posted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A again',
      mentions: [ActorId('model-a')],
    })
    expect(posted.childSessionIds).toEqual([])
    expect(posted.failedActorIds).toEqual([ActorId('model-a')])
  })

  it('places the branch after the room when the Workspace already lists the child', async () => {
    const { ctx, room } = await setup([textResponse('A first')])
    const sessionIds: SessionId[] = [room.session.id]
    const insertSessionBefore = vi.fn(async () => {})
    stubService(ctx, 'workspaceRegistry', {
      list: () => [{
        get sessionIds() {
          return sessionIds
        },
        attachSession: async (id: SessionId) => {
          if (!sessionIds.includes(id)) sessionIds.unshift(id)
        },
        insertSessionBefore,
      }],
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })
    const childId = childFor(room.session, 'alice', 'model-a')
    expect(insertSessionBefore).toHaveBeenCalledWith(childId, undefined)
    expect(insertSessionBefore).toHaveBeenCalledTimes(1)
  })

  it('keeps the room post when branch title or workspace attach fails', async () => {
    const { ctx, room } = await setup([textResponse('A first')])
    stubService(ctx, 'sessionTitle', {
      get: () => ({ title: 'Room' }),
      rename: () => { throw new Error('title invalid') },
    })
    stubService(ctx, 'workspaceRegistry', {
      list: () => [{
        sessionIds: [room.session.id],
        attachSession: async () => { throw new Error('cwd mismatch') },
        insertSessionBefore: async () => { throw new Error('not accounted') },
      }],
    })
    await expect(ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })).resolves.toMatchObject({ childSessionIds: [expect.any(String)] })
  })

  it('keeps the room post when workspace order fails after attach', async () => {
    const { ctx, room } = await setup([textResponse('A first')])
    const attachSession = vi.fn(async () => {})
    stubService(ctx, 'workspaceRegistry', {
      list: () => [{
        sessionIds: [room.session.id],
        attachSession,
        insertSessionBefore: async () => { throw new Error('not accounted') },
      }],
    })
    await expect(ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A',
      mentions: [ActorId('model-a')],
    })).resolves.toMatchObject({ childSessionIds: [expect.any(String)] })
    expect(attachSession).toHaveBeenCalled()
  })
})

describe('collaboration branch invokes', () => {
  async function setupBranch(script: ConstructorParameters<typeof MockAdapter>[0]) {
    const { ctx, room } = await setup(script)
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hello',
    })
    const posted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A please look',
      mentions: [ActorId('model-a')],
    })
    const branch = ctx.agents.get(posted.childSessionIds[0]!)
    expect(branch).toBeDefined()
    await branch!.whenIdle()
    return { ctx, room, branch: branch! }
  }

  it('forks a sub-branch from inside a branch, deltas the next invoke, and publishes back to the branch', async () => {
    const { ctx, room, branch } = await setupBranch([
      textResponse('A first'),
      textResponse('B verdict'),
      textResponse('B second'),
    ])
    const invoked = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'cross-check this @B',
      mentions: [ActorId('model-b')],
    })
    expect(invoked.failedActorIds).toEqual([])
    const subId = invoked.childSessionIds[0]!
    const sub = ctx.agents.get(subId)
    expect(sub).toBeDefined()
    await sub!.whenIdle()
    expect(ctx.collaboration.branchOf(sub!.session)).toEqual({
      roomId: branch.session.id,
      actorId: ActorId('model-b'),
      ownerId: ActorId('alice'),
    })
    // Only the sub-branch's own reply is publishable from it; the parent
    // branch's reply is inherited and stays off the list.
    const ownReplyIds = (session: typeof branch.session) => session.snapshotEvents().flatMap(event =>
      event.type === 'assistant/message' && event.seq >= session.inheritedEventCount
        ? [event.data.message.id]
        : [])
    const verdictId = sub!.session.snapshotEvents().flatMap(event =>
      event.type === 'assistant/message'
      && event.data.message.content.some(block => block.type === 'text' && block.text === 'B verdict')
        ? [event.data.message.id]
        : [])[0]
    expect(ctx.collaboration.branchReplyIds(sub!.session)).toEqual([verdictId])
    expect(ctx.collaboration.branchReplyIds(sub!.session))
      .not.toContain(ownReplyIds(branch.session)[0])
    expect(ctx.collaboration.branchReplyIds(branch.session)).toEqual(ownReplyIds(branch.session))

    const firstTask = sub!.session.deriveMessages().find(message =>
      message.role === 'user'
      && message.content.some(block => block.type === 'text' && block.text.startsWith('You are B')))
    expect(firstTask?.content).toEqual([{
      type: 'text',
      text: `${COLLABORATION_MENTION_INSTRUCTION.replace('{name}', 'B')}\n\n[Alice] hello\n[Alice] @A please look\n[Assistant] A first\n[Alice] cross-check this @B`,
    }])

    // The reply stays on the sub-branch until its owner publishes it to the
    // branch; the room never sees it.
    await ctx.collaboration.publishFromChild(sub!.session, ActorId('alice'))
    const branchState = project(branch.session)
    expect(branchState.messages.map(message => message.text)).toContain('B verdict')
    expect(project(room.session).messages.map(message => message.text)).not.toContain('B verdict')
    await expect(ctx.collaboration.publishFromChild(sub!.session, ActorId('alice')))
      .rejects.toMatchObject({ code: 'COLLAB_ALREADY_PUBLISHED' })

    const again = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'once more @B',
      mentions: [ActorId('model-b')],
    })
    expect(again.childSessionIds).toEqual([subId])
    await sub!.whenIdle()
    const tasks = sub!.session.deriveMessages()
      .filter(message => message.role === 'user')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .filter(text => text.startsWith('You are B'))
    expect(tasks).toHaveLength(2)
    expect(tasks[1]).toContain('[Alice] once more @B')
    expect(tasks[1]).not.toContain('hello')
    expect(tasks[1]).not.toContain('A first')
  })

  it('reports a sub-branch that cannot resume as failed instead of failing the branch post', async () => {
    const { ctx, branch } = await setupBranch([
      textResponse('A first'),
      textResponse('B verdict'),
    ])
    await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'check @B',
      mentions: [ActorId('model-b')],
    })
    vi.spyOn(ctx.agents, 'get').mockReturnValue(undefined)
    vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new Error('missing log'))
    const again = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'again @B',
      mentions: [ActorId('model-b')],
    })
    expect(again.childSessionIds).toEqual([])
    expect(again.failedActorIds).toEqual([ActorId('model-b')])
  })

  it('refuses branch invokes from non-owners, human mentions, and non-branch Sessions', async () => {
    const { ctx, room, branch } = await setupBranch([textResponse('A first')])
    await expect(ctx.collaboration.postBranchMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'not a branch',
      mentions: [ActorId('model-b')],
    })).rejects.toMatchObject({ code: 'COLLAB_NOT_BRANCH' })
    await expect(ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('bob'),
      text: 'not my branch',
      mentions: [ActorId('model-b')],
    })).rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED' })
    await expect(ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'hi @Bob',
      mentions: [ActorId('bob')],
    })).rejects.toMatchObject({ code: 'COLLAB_INVALID_ARGUMENT' })

    const plain = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'note for the branch',
    })
    expect(plain).toEqual({ childSessionIds: [], failedActorIds: [] })
    expect(project(branch.session).messages.map(message => message.text)).toContain('note for the branch')
  })

  it('admits any parent occupant from a legacy branch without a recorded owner', async () => {
    const { ctx, room } = await setup([
      textResponse('legacy reply'),
      textResponse('B reply'),
    ])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hello',
    })
    // A legacy branch: a seeded fork carrying a mention source, but no
    // branch-opened event recording its owner on the room.
    const events = room.session.snapshotEvents()
    const boundary = events.at(-1)!.seq
    const legacy = await ctx.agents.create({
      sessionId: SessionId('legacy-branch'),
      seed: buildForkSeed(events, boundary),
      inheritedEventCount: SessionLogOffset(boundary + 1),
      meta: { isSeeded: true, parentSession: room.session.id },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    legacy.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'legacy task' }],
      source: {
        kind: 'collaboration-mention',
        roomId: room.session.id,
        actorId: ActorId('model-a'),
        throughSeq: boundary,
      },
    }))
    await legacy.agent.whenIdle()
    const invoked = await ctx.collaboration.postBranchMessage(legacy.agent.session, {
      actorId: ActorId('alice'),
      text: 'cross-check @B',
      mentions: [ActorId('model-b')],
    })
    expect(invoked.childSessionIds).toHaveLength(1)
    // Bob never joined the room, so the legacy fallback refuses him.
    await expect(ctx.collaboration.postBranchMessage(legacy.agent.session, {
      actorId: ActorId('bob'),
      text: 'me too @B',
      mentions: [ActorId('model-b')],
    })).rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED' })
    await legacy.dispose()
  })

  it('nests one more level from a sub-branch', async () => {
    const { ctx, branch } = await setupBranch([
      textResponse('A first'),
      textResponse('B verdict'),
      textResponse('A cross-check'),
    ])
    const invoked = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('alice'),
      text: 'check @B',
      mentions: [ActorId('model-b')],
    })
    const sub = ctx.agents.get(invoked.childSessionIds[0]!)
    await sub!.whenIdle()
    const nested = await ctx.collaboration.postBranchMessage(sub!.session, {
      actorId: ActorId('alice'),
      text: 'and you @A',
      mentions: [ActorId('model-a')],
    })
    expect(nested.failedActorIds).toEqual([])
    const grandchild = ctx.agents.get(nested.childSessionIds[0]!)
    expect(grandchild).toBeDefined()
    await grandchild!.whenIdle()
    expect(ctx.collaboration.branchOf(grandchild!.session)).toEqual({
      roomId: sub!.session.id,
      actorId: ActorId('model-a'),
      ownerId: ActorId('alice'),
    })
  })
})

describe('collaboration default titles', () => {
  async function setupWithTitles(script: ConstructorParameters<typeof MockAdapter>[0]) {
    const base = await setup(script)
    await base.ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 64, maxTitleBytes: 256 })
    return base
  }

  it('upgrades the default session title to the room title on claim', async () => {
    const { ctx, room } = await setupWithTitles([])
    ctx.sessionTitle.initialize(room.session, 'Alice 的会话')
    await ctx.collaboration.claimRoom(room.session, ActorId('alice'))
    expect(ctx.sessionTitle.get(room.session)).toMatchObject({
      title: 'Alice 的协作房间',
      source: { kind: 'default' },
    })
  })

  it('names the room on its first post and the branch after model and owner', async () => {
    const { ctx, room } = await setupWithTitles([textResponse('A reply')])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'first post',
    })
    expect(ctx.sessionTitle.get(room.session)).toMatchObject({
      title: 'Alice 的协作房间',
      source: { kind: 'default' },
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A look',
      mentions: [ActorId('model-a')],
    })
    const childId = childFor(room.session, 'alice', 'model-a')
    const child = ctx.agents.get(childId!)
    expect(child).toBeDefined()
    expect(ctx.sessionTitle.get(child!.session)?.title).toBe('A 分叉 · Alice')
  })

  it('keeps the creator in the room title when another occupant posts', async () => {
    const { ctx, room } = await setupWithTitles([])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@Bob welcome',
      mentions: [ActorId('bob')],
    })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: 'thanks',
    })
    expect(ctx.sessionTitle.get(room.session)?.title).toBe('Alice 的协作房间')
  })

  it('does not rename a room the user already named', async () => {
    const { ctx, room } = await setupWithTitles([])
    await ctx.collaboration.claimRoom(room.session, ActorId('alice'))
    ctx.sessionTitle.rename(room.session, 'Release war room')
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'status',
    })
    expect(ctx.sessionTitle.get(room.session)?.title).toBe('Release war room')
  })
})

describe('cross-workspace collaboration branches', () => {
  it('opens branches in chosen target Workspaces, reuses per (owner, model, workspace), and publishes back', async () => {
    const { ctx, room } = await setup([
      textResponse('Frontend plan ready'),
      textResponse('Backend plan ready'),
      textResponse('Frontend updated'),
    ])
    const docsId = brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-docs')
    const feId = brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-fe')
    const beId = brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-be')
    const docsDir = mkdtempSync(join(tmpdir(), 'dsh-collab-docs-'))
    const feDir = mkdtempSync(join(tmpdir(), 'dsh-collab-fe-'))
    const beDir = mkdtempSync(join(tmpdir(), 'dsh-collab-be-'))
    roots.push(docsDir, feDir, beDir)
    const attached = new Map<string, string[]>([
      [docsId, [room.session.id]],
      [feId, []],
      [beId, []],
    ])
    const makeWorkspace = (id: import('@deepseek-ai/dsh-workspace').WorkspaceId, path: string) => ({
      id,
      path,
      title: id,
      get sessionIds() { return attached.get(id) ?? [] },
      attachSession: vi.fn(async (sid: SessionId) => {
        const list = attached.get(id)!
        if (!list.includes(sid)) list.push(sid)
      }),
      insertSessionBefore: vi.fn(async () => {}),
    })
    const workspaces = new Map([
      [docsId, makeWorkspace(docsId, docsDir)],
      [feId, makeWorkspace(feId, feDir)],
      [beId, makeWorkspace(beId, beDir)],
    ])
    stubService(ctx, 'workspaceRegistry', {
      list: () => [...workspaces.values()],
      get: (id: import('@deepseek-ai/dsh-workspace').WorkspaceId) => workspaces.get(id),
    })

    // Alice invites Bob and posts PRD in docs workspace.
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'PRD v1 @Bob',
      mentions: [ActorId('bob')],
    })

    // Bob opens a branch targeting the frontend workspace.
    const fePosted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: '@A implement login UI',
      mentions: [ActorId('model-a')],
      workspaceId: feId,
    })
    expect(fePosted.childSessionIds).toHaveLength(1)
    const feChildId = fePosted.childSessionIds[0]!
    const feChild = ctx.agents.get(feChildId)!
    expect(feChild.session.header.cwd).toBe(feDir)
    expect(attached.get(feId)).toContain(feChildId)
    expect(attached.get(docsId)).not.toContain(feChildId)

    // Bob opens a second branch from the same room targeting the backend workspace.
    const bePosted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: '@A implement login API',
      mentions: [ActorId('model-a')],
      workspaceId: beId,
    })
    const beChildId = bePosted.childSessionIds[0]!
    expect(beChildId).not.toBe(feChildId)
    expect(ctx.agents.get(beChildId)!.session.header.cwd).toBe(beDir)
    expect(attached.get(beId)).toContain(beChildId)

    // Re-mentioning with feId reuses Bob's frontend branch rather than minting a third branch.
    const feAgain = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: '@A add validation',
      mentions: [ActorId('model-a')],
      workspaceId: feId,
    })
    expect(feAgain.childSessionIds).toEqual([feChildId])

    // Publishing from the cross-workspace branch still posts back to Alice's docs room.
    await vi.waitFor(() => {
      expect(ctx.collaboration.branchReplyIds(feChild.session).length).toBeGreaterThan(0)
    })
    await ctx.collaboration.publishFromChild(feChild.session, ActorId('bob'))
    const roomState = project(room.session)
    expect(roomState.childWorkspaces[feChildId]).toBe(feId)
    expect(roomState.childWorkspaces[beChildId]).toBe(beId)
    expect(Object.values(roomState.messageBranches).flat()).toContain(feChildId)
    expect(roomState.messages.some(m => m.kind === 'ai' && m.branchSessionId === feChildId)).toBe(true)

    // Unknown workspace rejects before writing a room line.
    const beforeCount = roomState.messages.length
    await expect(ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: 'bad ws',
      workspaceId: brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-missing'),
    })).rejects.toMatchObject({ code: 'COLLAB_INVALID_ARGUMENT' })
    expect(project(room.session).messages.length).toBe(beforeCount)
  })

  it('lets the branch owner switch an existing branch working directory and blocks others', async () => {
    const { ctx, room } = await setup([textResponse('ok')])
    const feId = brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-fe')
    const beId = brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-be')
    const feDir = mkdtempSync(join(tmpdir(), 'dsh-collab-switch-fe-'))
    const beDir = mkdtempSync(join(tmpdir(), 'dsh-collab-switch-be-'))
    roots.push(feDir, beDir)
    const workspaces = new Map([
      [feId, { id: feId, path: feDir, title: 'FE', sessionIds: [], attachSession: vi.fn(async () => {}), insertSessionBefore: vi.fn(async () => {}) }],
      [beId, { id: beId, path: beDir, title: 'BE', sessionIds: [], attachSession: vi.fn(async () => {}), insertSessionBefore: vi.fn(async () => {}) }],
    ])
    stubService(ctx, 'workspaceRegistry', {
      list: () => [...workspaces.values()],
      get: (id: import('@deepseek-ai/dsh-workspace').WorkspaceId) => workspaces.get(id),
    })
    const activeDirs = new Map<string, string>()
    let setOverride: ((agent: { session: { id: string } }, path: string, signal?: AbortSignal) => Promise<string>) | undefined
    const setDir = vi.fn(async (agent: { session: { id: string } }, path: string, signal?: AbortSignal) => {
      if (setOverride !== undefined) return await setOverride(agent, path, signal)
      activeDirs.set(agent.session.id, path)
      return path
    })
    stubService(ctx, 'workingDirectory', {
      get: (session: { id: string }) => activeDirs.get(session.id),
      set: setDir,
    })

    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hi @Bob',
      mentions: [ActorId('bob')],
    })
    const posted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: '@A work in fe',
      mentions: [ActorId('model-a')],
      workspaceId: feId,
    })
    const branch = ctx.agents.get(posted.childSessionIds[0]!)!
    expect(ctx.collaboration.branchWorkingDirectory(branch.session)).toEqual({
      cwd: feDir,
      workspaceId: feId,
    })

    // Alice (room creator, not branch owner) cannot move Bob's branch.
    await expect(ctx.collaboration.setBranchWorkspace(branch, ActorId('alice'), beId))
      .rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED' })

    // Room itself is not a branch.
    await expect(ctx.collaboration.setBranchWorkspace(room, ActorId('alice'), beId))
      .rejects.toMatchObject({ code: 'COLLAB_NOT_BRANCH' })

    // Bob switches his branch to the backend workspace.
    const moved = await ctx.collaboration.setBranchWorkspace(branch, ActorId('bob'), beId)
    expect(moved).toEqual({ workspaceId: beId, cwd: beDir })
    expect(setDir).toHaveBeenCalledWith(branch, beDir, undefined)
    expect(ctx.collaboration.branchWorkingDirectory(branch.session)).toEqual({
      cwd: beDir,
      workspaceId: beId,
    })

    // A sub-branch opened from the switched branch inherits the active backend
    // directory (not the stale header cwd), and an explicit target workspace
    // overrides any inherited directory change.
    const subDefault = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('bob'),
      text: '@B follow active dir',
      mentions: [ActorId('model-b')],
    })
    const subDefaultAgent = ctx.agents.get(subDefault.childSessionIds[0]!)!
    expect(subDefaultAgent.session.header.cwd).toBe(beDir)

    // Simulate branch still listed under feId.sessionIds (original creation
    // attachment) while its active working directory is now beDir.
    ;(workspaces.get(feId)!.sessionIds as string[]).push(branch.session.id)

    // Targeting beId (branch's active directory) normalizes to the same key as
    // omitting workspaceId, reusing subDefault instead of creating a duplicate.
    const subSameAsActive = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('bob'),
      text: '@B explicit current dir',
      mentions: [ActorId('model-b')],
      workspaceId: beId,
    })
    expect(subSameAsActive.childSessionIds).toEqual(subDefault.childSessionIds)

    // Simulate inherited workspace-root/change still pointing to beDir on the new child.
    setDir.mockClear()
    const subTarget = await ctx.collaboration.postBranchMessage(branch.session, {
      actorId: ActorId('bob'),
      text: '@A jump back to fe',
      mentions: [ActorId('model-a')],
      workspaceId: feId,
    })
    const subTargetAgent = ctx.agents.get(subTarget.childSessionIds[0]!)!
    expect(subTargetAgent.session.header.cwd).toBe(feDir)
    expect(setDir).toHaveBeenCalledWith(subTargetAgent, feDir)
    expect(project(branch.session).childWorkspaces[subTargetAgent.id]).toBe(feId)
    expect(ctx.collaboration.branchWorkingDirectory(subTargetAgent.session)).toEqual({
      cwd: feDir,
      workspaceId: feId,
    })

    // Unknown workspace rejects setBranchWorkspace.
    await expect(ctx.collaboration.setBranchWorkspace(
      branch,
      ActorId('bob'),
      brandString<import('@deepseek-ai/dsh-workspace').WorkspaceId>('ws-missing'),
    )).rejects.toMatchObject({ code: 'COLLAB_INVALID_ARGUMENT' })

    // workingDirectory.set failures wrap plain errors, rethrow CollaborationError, and honor abort.
    setOverride = async () => { throw new Error('disk offline') }
    await expect(ctx.collaboration.setBranchWorkspace(branch, ActorId('bob'), feId))
      .rejects.toMatchObject({ code: 'COLLAB_INVALID_ARGUMENT', message: 'disk offline' })

    setOverride = async () => { throw new CollaborationError('custom deny', 'COLLAB_ACCESS_DENIED') }
    await expect(ctx.collaboration.setBranchWorkspace(branch, ActorId('bob'), feId))
      .rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED', message: 'custom deny' })

    const abort = new AbortController()
    setOverride = async () => {
      abort.abort()
      throw new Error('aborted')
    }
    await expect(ctx.collaboration.setBranchWorkspace(branch, ActorId('bob'), feId, abort.signal))
      .rejects.toThrow('aborted')

    // Missing workingDirectory service rejects cleanly.
    const origGet = ctx.get.bind(ctx)
    ctx.get = ((key: string) => (key === 'workingDirectory' ? undefined : origGet(key as never))) as typeof ctx.get
    await expect(ctx.collaboration.setBranchWorkspace(branch, ActorId('bob'), feId))
      .rejects.toMatchObject({ code: 'COLLAB_INVALID_ARGUMENT' })
  })

  it('opens a fresh sub-branch when mentioning a model that already has a sibling branch on the parent room', async () => {
    const { ctx, room } = await setup([
      textResponse('room A reply'),
      textResponse('room B reply'),
      textResponse('sub A cross-check'),
    ])
    // Open model-a on the root room first, then model-b on the same room so
    // model-b inherits the room's branch-opened event for model-a.
    const firstA = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A initial take',
      mentions: [ActorId('model-a')],
    })
    const roomBranchA = ctx.agents.get(firstA.childSessionIds[0]!)!
    await roomBranchA.whenIdle()

    const firstB = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@B second take',
      mentions: [ActorId('model-b')],
    })
    const roomBranchB = ctx.agents.get(firstB.childSessionIds[0]!)!
    await roomBranchB.whenIdle()

    // Mentioning @model-a inside roomBranchB must open a new sub-branch under
    // roomBranchB rather than reusing or hijacking roomBranchA.
    const nestedA = await ctx.collaboration.postBranchMessage(roomBranchB.session, {
      actorId: ActorId('alice'),
      text: '@A cross-check B',
      mentions: [ActorId('model-a')],
    })
    expect(nestedA.failedActorIds).toEqual([])
    const subBranchA = ctx.agents.get(nestedA.childSessionIds[0]!)!
    await subBranchA.whenIdle()
    expect(subBranchA.id).not.toBe(roomBranchA.id)
    expect(ctx.collaboration.branchOf(subBranchA.session)).toEqual({
      roomId: roomBranchB.id,
      actorId: ActorId('model-a'),
      ownerId: ActorId('alice'),
    })
    // roomBranchA remains parented to the root room and publishes back to it.
    expect(ctx.collaboration.branchOf(roomBranchA.session)).toEqual({
      roomId: room.session.id,
      actorId: ActorId('model-a'),
      ownerId: ActorId('alice'),
    })
    await ctx.collaboration.publishFromChild(subBranchA.session, ActorId('alice'))
    await ctx.collaboration.publishFromChild(roomBranchA.session, ActorId('alice'))
    expect(project(roomBranchB.session).messages.map(m => m.text)).toContain('sub A cross-check')
    expect(project(room.session).messages.map(m => m.text)).toContain('room A reply')
    expect(project(room.session).messages.map(m => m.text)).not.toContain('sub A cross-check')
  })
})
