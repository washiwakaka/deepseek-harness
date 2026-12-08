import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { PeerId, PeerScope, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import IdentityService, { IDENTITY_CLOSED_PROVIDER } from '@deepseek-ai/dsh-experimental-identity'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import CollaborationService, { ActorId } from '../src/index.ts'
import { collaborationProjectionDefinition } from '../src/projection.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  new MemoryCredentials(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-accounts-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(IdentityService, {})
  await ctx.plugin(CollaborationService, { actors: [] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
  const room = await ctx.agentLoop.create(SessionId('room'), { provider: 'mock', model: 'mock' })
  return { ctx, room }
}

function caller(ctx: Context, id: PeerId): Context {
  const peer = {
    id,
    ctx,
    principal: { kind: 'local-identity' as const, browserSessionId: id },
    interactions: 'answer' as const,
    signal: new AbortController().signal,
    dispose: () => Promise.resolve(),
  } satisfies PeerScope
  const invocation: RemoteInvocation = {
    request: { namespace: 'identity', method: 'loginPassword', args: {} },
    service: 'identity',
    peer,
    signal: peer.signal,
    uplink: () => ({ async *[Symbol.asyncIterator]() {} }),
  }
  return ctx.extend({ invocation })
}

function occupantsOf(agent: Agent): readonly string[] {
  let state = collaborationProjectionDefinition.init(agent.session.header, agent.session.inheritedEventCount)
  for (const event of agent.session.snapshotEvents()) {
    state = collaborationProjectionDefinition.apply(state, event)
  }
  return state.occupants
}

describe('collaboration identity posts', () => {
  it('requires the signed-in identity account before posting', async () => {
    const { ctx, room } = await setup()
    await expect(ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hello',
    })).rejects.toMatchObject({ code: 'COLLAB_NOT_SIGNED_IN' })
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.loginPassword('alice', 'password1')
    expect(ctx.collaboration.listActors()).toEqual([
      {
        id: ActorId('alice'),
        kind: 'human',
        name: 'Alice',
        group: '',
        providers: [IDENTITY_CLOSED_PROVIDER],
        models: [IDENTITY_CLOSED_PROVIDER],
      },
    ])
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hello',
    })
    await expect(ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('bob'),
      text: 'nope',
    })).rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED' })
  })

  it('records the signed-in creator when a root Agent starts', async () => {
    const { ctx } = await setup()
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.loginPassword('alice', 'password1')
    const created = await ctx.agentLoop.create(SessionId('owned'), { provider: 'mock', model: 'mock' })
    expect(occupantsOf(created)).toEqual([ActorId('alice')])
  })

  it('names a freshly created Session after its creator, then as a room on first post', async () => {
    const { ctx } = await setup()
    await ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 64, maxTitleBytes: 256 })
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.loginPassword('alice', 'password1')
    const created = await ctx.agentLoop.create(SessionId('named'), { provider: 'mock', model: 'mock' })
    expect(ctx.sessionTitle.get(created.session)).toMatchObject({
      title: 'Alice 的会话',
      source: { kind: 'default' },
    })
    await ctx.collaboration.postMessage(created.session, {
      actorId: ActorId('alice'),
      text: 'hello room',
    })
    expect(ctx.sessionTitle.get(created.session)).toMatchObject({
      title: 'Alice 的协作房间',
      source: { kind: 'default' },
    })
  })

  it('stamps the creating Remote Peer when conversation-created carries its id', async () => {
    const { ctx } = await setup()
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    const alice = caller(ctx, 'peer-alice' as PeerId)
    await alice.identity.loginPassword('alice', 'password1')
    expect(ctx.identity.currentAccount()).toBeUndefined()
    const created = await ctx.agentLoop.create(SessionId('remote-owned'), { provider: 'mock', model: 'mock' })
    expect(occupantsOf(created)).toEqual([])
    await alice.serial('api-session/conversation-created', { agent: created, peerId: 'peer-alice' })
    expect(occupantsOf(created)).toEqual([ActorId('alice')])
  })

  it('keeps occupied rooms in the ACL after the Agent leaves the live registry', async () => {
    const { ctx } = await setup()
    await ctx.plugin(RemoteAccessService)
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    const alice = caller(ctx, 'peer-alice' as PeerId)
    await alice.identity.loginPassword('alice', 'password1')
    const handle = await ctx.agents.create({
      sessionId: SessionId('cold-owned'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await alice.serial('api-session/conversation-created', { agent: handle.agent, peerId: 'peer-alice' })
    const sessionId = handle.agent.session.id
    await handle.dispose()
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    const alicePrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-alice' }
    expect(ctx.remoteAccess.decide({
      principal: alicePrincipal,
      action: 'session/list',
      resources: [{ kind: 'session', id: sessionId }],
    }).kind).toBe('allow')
  })

  it('keeps a persisted room listable after a full Host restart', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-accounts-restart-'))
    roots.push(storageRoot)
    const mount = async () => {
      const ctx = new Context()
      contexts.push(ctx)
      new MemoryCredentials(ctx)
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(IdentityService, {})
      await ctx.plugin(CollaborationService, { actors: [] })
      await ctx.plugin(RemoteAccessService)
      ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
      return ctx
    }
    const first = await mount()
    await first.identity.registerPassword('alice', 'password1', 'Alice')
    await first.identity.loginPassword('alice', 'password1')
    const room = await first.agentLoop.create(SessionId('room'), { provider: 'mock', model: 'mock' })
    await first.collaboration.postMessage(room.session, { actorId: ActorId('alice'), text: 'hello' })
    const roomId = room.session.id
    contexts.splice(contexts.indexOf(first), 1)
    await first.fiber.dispose()

    const second = await mount()
    expect(second.sessions.get(roomId)).toBeUndefined()
    // The in-memory test credential store does not survive the restart; the
    // room occupancy under test lives in the persisted Session log.
    await second.identity.registerPassword('alice', 'password1', 'Alice')
    const alice = caller(second, 'peer-alice' as PeerId)
    await alice.identity.loginPassword('alice', 'password1')
    const alicePrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-alice' }
    expect(second.remoteAccess.decide({
      principal: alicePrincipal,
      action: 'session/list',
      resources: [{ kind: 'session', id: roomId }],
    }).kind).toBe('allow')
    await second.identity.registerPassword('bob', 'password1', 'Bob')
    const bob = caller(second, 'peer-bob' as PeerId)
    await bob.identity.loginPassword('bob', 'password1')
    const bobPrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-bob' }
    expect(second.remoteAccess.decide({
      principal: bobPrincipal,
      action: 'session/list',
      resources: [{ kind: 'session', id: roomId }],
    }).kind).not.toBe('allow')
  })

  it('drops deleted Sessions from the occupancy cache', async () => {
    const { ctx } = await setup()
    await ctx.plugin(RemoteAccessService)
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.loginPassword('alice', 'password1')
    const handle = await ctx.agents.create({
      sessionId: SessionId('prune-room'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await ctx.collaboration.postMessage(handle.agent.session, { actorId: ActorId('alice'), text: 'hello' })
    const roomId = handle.agent.session.id
    await handle.dispose()
    const alice = caller(ctx, 'peer-alice' as PeerId)
    await alice.identity.loginPassword('alice', 'password1')
    const principal = { kind: 'local-identity' as const, browserSessionId: 'peer-alice' }
    expect(ctx.remoteAccess.decide({
      principal,
      action: 'session/list',
      resources: [{ kind: 'session', id: roomId }],
    }).kind).toBe('allow')
    const root = roots[roots.length - 1]!
    for (const entry of readdirSync(root, { recursive: true }).map((name): string => String(name))) {
      if (entry.split(/[\\/]/).at(-1) !== 'prune-room') continue
      rmSync(join(root, entry), { recursive: true, force: true })
    }
    await vi.waitFor(() => {
      expect(ctx.remoteAccess.decide({
        principal,
        action: 'session/list',
        resources: [{ kind: 'session', id: roomId }],
      }).kind).not.toBe('allow')
    })
  })

  it('authorizes session/create on a workspace resource and invalidates ACL on workspace/session changes', async () => {
    const { ctx } = await setup()
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-alpha', sessionIds: [] }],
    })
    await ctx.plugin(RemoteAccessService)
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    const alice = caller(ctx, 'peer-alice' as PeerId)
    await alice.identity.loginPassword('alice', 'password1')
    const alicePrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-alice' }
    expect(ctx.remoteAccess.decide({
      principal: alicePrincipal,
      action: 'session/create',
      resources: [{ kind: 'workspace', id: 'ws-alpha' as never }],
    }).kind).not.toBe('allow')
    ctx.emit('api-workspace/created', { workspaceId: WorkspaceId('ws-alpha'), peerId: 'peer-alice' })
    expect(ctx.remoteAccess.decide({
      principal: alicePrincipal,
      action: 'session/create',
      resources: [{ kind: 'workspace', id: 'ws-alpha' as never }],
    }).kind).toBe('allow')
    const unseeded = await createLiveSession(ctx, { id: SessionId('unseeded-blank') })
    expect(ctx.remoteAccess.decide({
      principal: alicePrincipal,
      action: 'collaboration/postMessage',
      resources: [{ kind: 'session', id: unseeded.id }],
    }).kind).toBe('allow')
    ctx.emit('domain/changed', { domain: 'other', table: '', key: '', operation: 'put', value: {} } as never)
    ctx.emit('domain/changed', { domain: 'workspace', table: '', key: '', operation: 'put', value: {} } as never)
    await ctx.identity.registerPassword('root', 'password1', 'Root')
    const rootCtx = new Context()
    contexts.push(rootCtx)
    new MemoryCredentials(rootCtx)
    await mountAgentLoopTestDependencies(rootCtx)
    const rootStorage = mkdtempSync(join(tmpdir(), 'dsh-collab-seed-'))
    roots.push(rootStorage)
    await rootCtx.plugin(JsonlSessionPersistence, { root: rootStorage })
    await rootCtx.plugin(AgentLoop, { agents: [] })
    await rootCtx.plugin(IdentityService, { admins: ['root'] })
    rootCtx.provide('typert', {
      remotes: { list: () => [{ namespace: 'settings', method: 'describe' }] },
      local: { list: () => [{ namespace: 'llm', method: 'listProviders' }] },
    })
    await rootCtx.plugin(CollaborationService, { actors: [] })
    await rootCtx.plugin(RemoteAccessService)
    await rootCtx.identity.registerPassword('root', 'password1', 'Root')
    const rootPeer = caller(rootCtx, 'peer-root' as PeerId)
    await rootPeer.identity.loginPassword('root', 'password1')
    expect(rootCtx.remoteAccess.decide({
      principal: { kind: 'local-identity', browserSessionId: 'peer-root' },
      action: 'settings/describe',
      resources: [{ kind: 'global' }],
    }).kind).toBe('allow')
    // Locally registered invocations (llm, web, plugin-inventory) are part
    // of the seed admin's full Host access, not just consumer Remotes.
    expect(rootCtx.remoteAccess.decide({
      principal: { kind: 'local-identity', browserSessionId: 'peer-root' },
      action: 'llm/listProviders',
      resources: [{ kind: 'global' }],
    }).kind).toBe('allow')
  })

  it('authorizes session/create naming the creator\'s room and denies another account', async () => {
    const { ctx } = await setup()
    const workspaceSessionIds: SessionId[] = []
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-alpha', sessionIds: workspaceSessionIds }],
    })
    await ctx.plugin(RemoteAccessService)
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    await ctx.identity.loginPassword('alice', 'password1')
    const alice = caller(ctx, 'peer-alice' as PeerId)
    await alice.identity.loginPassword('alice', 'password1')
    // A room still reads blank until its first turn, so starting a Session
    // in its Workspace names it as the reuse candidate.
    ctx.emit('api-workspace/created', { workspaceId: WorkspaceId('ws-alpha'), peerId: 'peer-alice' })
    const room = await ctx.agentLoop.create(SessionId('blank-room'), { provider: 'mock', model: 'mock' })
    workspaceSessionIds.push(room.session.id)
    ctx.remoteAccess.invalidate()
    const resources = [
      { kind: 'workspace', id: 'ws-alpha' as never },
      { kind: 'session', id: room.session.id },
    ] as const
    expect(ctx.remoteAccess.decide({
      principal: { kind: 'local-identity', browserSessionId: 'peer-alice' },
      action: 'session/create',
      resources: [...resources],
    }).kind).toBe('allow')
    const bob = caller(ctx, 'peer-bob' as PeerId)
    await bob.identity.loginPassword('bob', 'password1')
    expect(ctx.remoteAccess.decide({
      principal: { kind: 'local-identity', browserSessionId: 'peer-bob' },
      action: 'session/create',
      resources: [...resources],
    }).kind).not.toBe('allow')
  })

  it('lets the branch owner invoke another model from inside the branch and refuses a fellow occupant', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new MemoryCredentials(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-branch-invoke-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(IdentityService, {})
    await ctx.plugin(CollaborationService, {
      actors: [
        { id: 'model-a', kind: 'ai', name: 'A', provider: 'mock', model: 'mock' },
        { id: 'model-b', kind: 'ai', name: 'B', provider: 'mock', model: 'mock' },
      ],
    })
    ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    await ctx.identity.loginPassword('alice', 'password1')
    const room = await ctx.agentLoop.create(SessionId('invoke-room'), { provider: 'mock', model: 'mock' })
    const posted = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: '@A look, and welcome @Bob',
      mentions: [ActorId('model-a'), ActorId('bob')],
    })
    const branch = ctx.agents.get(posted.childSessionIds[0]!)
    expect(branch).toBeDefined()
    const invoked = await ctx.collaboration.postBranchMessage(branch!.session, {
      actorId: ActorId('alice'),
      text: 'cross-check @B',
      mentions: [ActorId('model-b')],
    })
    expect(invoked.childSessionIds).toHaveLength(1)
    // Bob occupies the room but does not own Alice's branch.
    await expect(ctx.collaboration.postBranchMessage(branch!.session, {
      actorId: ActorId('bob'),
      text: 'me too @B',
      mentions: [ActorId('model-b')],
    })).rejects.toMatchObject({ code: 'COLLAB_ACCESS_DENIED' })
  })

  it('allows Config humans when identity is not loaded', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-config-humans-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(CollaborationService, {
      actors: [{ id: 'alice', kind: 'human', name: 'Alice' }],
    })
    ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
    const room = await ctx.agentLoop.create(SessionId('room'), { provider: 'mock', model: 'mock' })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hello',
    })
  })

  it('blocks disabled identity accounts from fallback Config actors and immediately drops their ACL access', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new MemoryCredentials(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-disabled-acl-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(IdentityService, { admins: ['alice'] })
    // Intentionally include a Config actor with the same id as a registered user (`bob`).
    await ctx.plugin(CollaborationService, {
      actors: [
        { id: 'bob', kind: 'human', name: 'Config Bob' },
        { id: 'guest-bot', kind: 'human', name: 'Config Guest' },
      ],
    })
    await ctx.plugin(RemoteAccessService)
    ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
    await ctx.identity.registerPassword('alice', 'AlicePass1', 'Alice')
    await ctx.identity.registerPassword('bob', 'BobPass123', 'Bob')
    const alicePeer = caller(ctx, 'peer-alice' as PeerId)
    const bobPeer = caller(ctx, 'peer-bob' as PeerId)
    await alicePeer.identity.loginPassword('alice', 'AlicePass1')
    await bobPeer.identity.loginPassword('bob', 'BobPass123')
    await ctx.identity.loginPassword('alice', 'AlicePass1')
    const room = await ctx.agentLoop.create(SessionId('team-room'), { provider: 'mock', model: 'mock' })
    await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hi @bob',
      mentions: [ActorId('bob')],
    })
    // Before disable: no duplicate `bob` in listActors, and Bob can read the room.
    expect(ctx.collaboration.listActors().filter(actor => actor.id === ActorId('bob'))).toHaveLength(1)
    const bobPrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-bob' as PeerId }
    expect(ctx.remoteAccess.decide({
      principal: bobPrincipal,
      action: 'session/list',
      resources: [{ kind: 'session', id: room.session.id }],
    }).kind).toBe('allow')

    // Disable Bob: Config `bob` must not resurrect in listActors or mentions, and Bob's ACL drops immediately.
    await alicePeer.identity.setAccountDisabled('bob', true)
    expect(ctx.collaboration.listActors().some(actor => actor.id === ActorId('bob'))).toBe(false)
    expect(ctx.collaboration.listActors().some(actor => actor.id === ActorId('guest-bot'))).toBe(true)
    await expect(ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'ping @bob',
      mentions: [ActorId('bob')],
    })).rejects.toMatchObject({ code: 'COLLAB_UNKNOWN_ACTOR' })
    expect(ctx.remoteAccess.decide({
      principal: bobPrincipal,
      action: 'session/list',
      resources: [{ kind: 'session', id: room.session.id }],
    }).kind).not.toBe('allow')
    expect(ctx.remoteAccess.decide({
      principal: bobPrincipal,
      action: 'identity/changePassword',
      resources: [{ kind: 'global' }],
    }).kind).not.toBe('allow')

    // Re-enable Bob, log in again, then reset Bob's password: ACL drops immediately again.
    await alicePeer.identity.setAccountDisabled('bob', false)
    await bobPeer.identity.loginPassword('bob', 'BobPass123')
    expect(ctx.remoteAccess.decide({
      principal: bobPrincipal,
      action: 'identity/changePassword',
      resources: [{ kind: 'global' }],
    }).kind).toBe('allow')
    await alicePeer.identity.resetPassword('bob', 'BobReset99')
    expect(ctx.remoteAccess.decide({
      principal: bobPrincipal,
      action: 'identity/changePassword',
      resources: [{ kind: 'global' }],
    }).kind).not.toBe('allow')
  })

  it('scopes non-admin Workspace visibility to @-mentioned rooms and Workspaces they created', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new MemoryCredentials(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-ws-acl-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(IdentityService, { admins: ['admin'] })
    await ctx.plugin(CollaborationService, { actors: [] })
    await ctx.plugin(RemoteAccessService)
    ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
    await ctx.identity.registerPassword('admin', 'AdminPass1', 'Admin')
    await ctx.identity.registerPassword('alice', 'AlicePass1', 'Alice')
    const adminPeer = caller(ctx, 'peer-admin' as PeerId)
    const alicePeer = caller(ctx, 'peer-alice' as PeerId)
    await adminPeer.identity.loginPassword('admin', 'AdminPass1')
    await alicePeer.identity.loginPassword('alice', 'AlicePass1')

    const wsA = WorkspaceId('ws-a')
    const wsB = WorkspaceId('ws-b')
    const wsAlice = WorkspaceId('ws-alice')
    const roomA = await ctx.agentLoop.create(SessionId('room-a'), { provider: 'mock', model: 'mock' })
    const roomB = await ctx.agentLoop.create(SessionId('room-b'), { provider: 'mock', model: 'mock' })
    await adminPeer.serial('api-session/conversation-created', { agent: roomA, peerId: 'peer-admin' })
    await adminPeer.serial('api-session/conversation-created', { agent: roomB, peerId: 'peer-admin' })
    const workspaces = [
      { id: wsA, path: '/tmp/ws-a', title: 'ws-a', sessionIds: [roomA.session.id], createdAt: '', updatedAt: '' },
      { id: wsB, path: '/tmp/ws-b', title: 'ws-b', sessionIds: [roomB.session.id], createdAt: '', updatedAt: '' },
      { id: wsAlice, path: '/tmp/ws-alice', title: 'ws-alice', sessionIds: [], createdAt: '', updatedAt: '' },
    ]
    ctx.provide('workspaceRegistry', { list: () => workspaces } as never)
    ctx.remoteAccess.invalidate()

    const adminPrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-admin' as PeerId }
    const alicePrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-alice' as PeerId }
    const canSeeWorkspace = (principal: typeof alicePrincipal, id: WorkspaceId) =>
      ctx.remoteAccess.decide({ principal, action: 'workspace/follow', resources: [{ kind: 'workspace', id }] }).kind === 'allow'

    // Superadmin sees every Workspace; Alice sees none before being @-mentioned.
    expect(canSeeWorkspace(adminPrincipal, wsA)).toBe(true)
    expect(canSeeWorkspace(adminPrincipal, wsB)).toBe(true)
    expect(canSeeWorkspace(alicePrincipal, wsA)).toBe(false)
    expect(canSeeWorkspace(alicePrincipal, wsB)).toBe(false)
    expect(canSeeWorkspace(alicePrincipal, wsAlice)).toBe(false)

    // Superadmin @Alice in roomA (wsA): Alice now sees wsA only, never wsB.
    await ctx.identity.loginPassword('admin', 'AdminPass1')
    await ctx.collaboration.postMessage(roomA.session, {
      actorId: ActorId('admin'),
      text: 'hi @alice',
      mentions: [ActorId('alice')],
    })
    expect(canSeeWorkspace(alicePrincipal, wsA)).toBe(true)
    expect(canSeeWorkspace(alicePrincipal, wsB)).toBe(false)

    // api-workspace/created ignores absent/unknown peers, records signed owners idempotently, and cleans up on delete.
    ctx.emit('api-workspace/created', { workspaceId: wsAlice })
    ctx.emit('api-workspace/created', { workspaceId: wsAlice, peerId: 'peer-unknown' })
    expect(canSeeWorkspace(alicePrincipal, wsAlice)).toBe(false)
    ctx.emit('api-workspace/created', { workspaceId: wsAlice, peerId: 'peer-alice' })
    ctx.emit('api-workspace/created', { workspaceId: wsAlice, peerId: 'peer-alice' })
    expect(canSeeWorkspace(alicePrincipal, wsAlice)).toBe(true)

    ctx.emit('domain/changed', { domain: 'other', table: 'workspaces', key: String(wsAlice), operation: 'deleted' })
    expect(canSeeWorkspace(alicePrincipal, wsAlice)).toBe(true)
    ctx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: String(wsAlice), operation: 'deleted' })
    expect(canSeeWorkspace(alicePrincipal, wsAlice)).toBe(false)
  })

  it('hides admin Workspaces with only untouched blank drafts after restart and unlocks on real activity', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-blank-draft-'))
    roots.push(storageRoot)

    const wsStale = WorkspaceId('ws-stale')
    const wsActiveRoom = WorkspaceId('ws-active-room')
    const wsActivePrompt = WorkspaceId('ws-active-prompt')
    const staleDraftId = SessionId('stale-draft')
    const activeRoomId = SessionId('active-room')
    const activePromptId = SessionId('active-prompt')

    // First Host boot: create a blank draft, an active collaboration room, and a normal prompt session for Alice.
    const ctx1 = new Context()
    contexts.push(ctx1)
    new MemoryCredentials(ctx1)
    await mountAgentLoopTestDependencies(ctx1)
    await ctx1.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx1.plugin(AgentLoop, { agents: [] })
    await ctx1.plugin(IdentityService, { admins: ['admin'] })
    await ctx1.plugin(CollaborationService, { actors: [] })
    await ctx1.plugin(RemoteAccessService)
    ctx1.llm.registerAdapter(['mock'], new MockAdapter([textResponse('ok')]))
    await ctx1.identity.registerPassword('admin', 'AdminPass1', 'Admin')
    await ctx1.identity.registerPassword('alice', 'AlicePass1', 'Alice')
    const alicePeer1 = caller(ctx1, 'peer-alice-1' as PeerId)
    await alicePeer1.identity.loginPassword('alice', 'AlicePass1')

    const staleDraft = await ctx1.agentLoop.create(staleDraftId, { provider: 'mock', model: 'mock' })
    const activeRoom = await ctx1.agentLoop.create(activeRoomId, { provider: 'mock', model: 'mock' })
    const activePrompt = await ctx1.agentLoop.create(activePromptId, { provider: 'mock', model: 'mock' })
    await alicePeer1.serial('api-session/conversation-created', { agent: staleDraft, peerId: 'peer-alice-1' })
    await alicePeer1.serial('api-session/conversation-created', { agent: activeRoom, peerId: 'peer-alice-1' })
    await alicePeer1.serial('api-session/conversation-created', { agent: activePrompt, peerId: 'peer-alice-1' })

    const workspaces = [
      { id: wsStale, path: '/tmp/ws-stale', title: 'ws-stale', sessionIds: [staleDraftId], createdAt: '', updatedAt: '' },
      { id: wsActiveRoom, path: '/tmp/ws-active-room', title: 'ws-active-room', sessionIds: [activeRoomId], createdAt: '', updatedAt: '' },
      { id: wsActivePrompt, path: '/tmp/ws-active-prompt', title: 'ws-active-prompt', sessionIds: [activePromptId], createdAt: '', updatedAt: '' },
    ]
    ctx1.provide('workspaceRegistry', { list: () => workspaces } as never)
    ctx1.remoteAccess.invalidate()

    const alicePrincipal1 = { kind: 'local-identity' as const, browserSessionId: 'peer-alice-1' as PeerId }
    const canSee1 = (id: WorkspaceId) =>
      ctx1.remoteAccess.decide({ principal: alicePrincipal1, action: 'workspace/follow', resources: [{ kind: 'workspace', id }] }).kind === 'allow'

    // Before any message is sent, none of these unowned Workspaces are visible to Alice.
    expect(canSee1(wsStale)).toBe(false)
    expect(canSee1(wsActiveRoom)).toBe(false)
    expect(canSee1(wsActivePrompt)).toBe(false)

    // Posting a collaboration message unlocks wsActiveRoom immediately.
    await ctx1.identity.loginPassword('alice', 'AlicePass1')
    await ctx1.collaboration.postMessage(activeRoom.session, { actorId: ActorId('alice'), text: 'hello room' })
    expect(canSee1(wsActiveRoom)).toBe(true)
    expect(canSee1(wsStale)).toBe(false)

    // Running a direct user prompt unlocks wsActivePrompt immediately via agent/pre-step.
    activePrompt.followup(createUserMessage({
      content: [{ type: 'text', text: 'hello direct' }],
      source: { kind: 'user' },
    }))
    await activePrompt.whenIdle()
    expect(canSee1(wsActivePrompt)).toBe(true)
    expect(canSee1(wsStale)).toBe(false)

    await ctx1.sessions.flush(staleDraft.session)
    await ctx1.sessions.flush(activeRoom.session)
    await ctx1.sessions.flush(activePrompt.session)

    // Second Host boot: hydrateOccupancy restores hasActivity from persisted JSONL events.
    const ctx2 = new Context()
    contexts.push(ctx2)
    new MemoryCredentials(ctx2)
    await mountAgentLoopTestDependencies(ctx2)
    await ctx2.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx2.plugin(AgentLoop, { agents: [] })
    await ctx2.plugin(IdentityService, { admins: ['admin'] })
    await ctx2.plugin(CollaborationService, { actors: [] })
    await ctx2.plugin(RemoteAccessService)
    ctx2.llm.registerAdapter(['mock'], new MockAdapter([]))
    await ctx2.identity.registerPassword('admin', 'AdminPass1', 'Admin')
    await ctx2.identity.registerPassword('alice', 'AlicePass1', 'Alice')
    const alicePeer2 = caller(ctx2, 'peer-alice-2' as PeerId)
    await alicePeer2.identity.loginPassword('alice', 'AlicePass1')
    ctx2.provide('workspaceRegistry', { list: () => workspaces } as never)
    ctx2.remoteAccess.invalidate()

    const alicePrincipal2 = { kind: 'local-identity' as const, browserSessionId: 'peer-alice-2' as PeerId }
    const canSee2 = (id: WorkspaceId) =>
      ctx2.remoteAccess.decide({ principal: alicePrincipal2, action: 'workspace/follow', resources: [{ kind: 'workspace', id }] }).kind === 'allow'

    expect(canSee2(wsStale)).toBe(false)
    expect(canSee2(wsActiveRoom)).toBe(true)
    expect(canSee2(wsActivePrompt)).toBe(true)
  })

  it('grants branch Session access before attaching the branch to its Workspace', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new MemoryCredentials(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-branch-attach-acl-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(IdentityService, { admins: ['admin'] })
    await ctx.plugin(CollaborationService, {
      actors: [{ id: 'model-a', kind: 'ai', name: 'Model A', provider: 'mock', model: 'mock' }],
    })
    await ctx.plugin(RemoteAccessService)
    ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('done')]))
    await ctx.identity.registerPassword('admin', 'AdminPass1', 'Admin')
    await ctx.identity.registerPassword('alice', 'AlicePass1', 'Alice')
    const alicePeer = caller(ctx, 'peer-alice' as PeerId)
    await alicePeer.identity.loginPassword('alice', 'AlicePass1')
    await ctx.identity.loginPassword('alice', 'AlicePass1')

    const room = await ctx.agentLoop.create(SessionId('room-main'), { provider: 'mock', model: 'mock' })
    await alicePeer.serial('api-session/conversation-created', { agent: room, peerId: 'peer-alice' })

    const wsId = WorkspaceId('ws-alice')
    const sessionIds: SessionId[] = [room.session.id]
    const allowedAtAttach: boolean[] = []
    const alicePrincipal = { kind: 'local-identity' as const, browserSessionId: 'peer-alice' as PeerId }
    const workspace = {
      id: wsId,
      path: '/tmp/ws-alice',
      title: 'ws-alice',
      get sessionIds() { return sessionIds },
      createdAt: '',
      updatedAt: '',
      async attachSession(id: SessionId) {
        if (!sessionIds.includes(id)) sessionIds.push(id)
        allowedAtAttach.push(ctx.remoteAccess.decide({
          principal: alicePrincipal,
          action: 'workspace/follow',
          resources: [{ kind: 'session', id }],
        }).kind === 'allow')
      },
      async insertSessionBefore() {},
    }
    ctx.provide('workspaceRegistry', { list: () => [workspace] } as never)
    ctx.emit('api-workspace/created', { workspaceId: wsId, peerId: 'peer-alice' })

    const { childSessionIds } = await ctx.collaboration.postMessage(room.session, {
      actorId: ActorId('alice'),
      text: 'hi @model-a',
      mentions: [ActorId('model-a')],
    })
    expect(childSessionIds).toHaveLength(1)
    expect(allowedAtAttach).toEqual([true])
  })
})
