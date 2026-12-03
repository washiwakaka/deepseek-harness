import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { apply, inject } from '../src/client/index.ts'
import { mountCollaborationUi } from '../src/client/mount.ts'
import { apply as nodeApply } from '../src/index.ts'
import { RoomBadge } from '../src/client/RoomBadge.tsx'
import { RoomMessageView } from '../src/client/RoomMessageView.tsx'
import { RoomPostButton } from '../src/client/RoomPostButton.tsx'
import { BranchPublishAction } from '../src/client/BranchPublishAction.tsx'
import { RoomRowMark } from '../src/client/RoomRowMark.tsx'
import { RoomThinkingStatus } from '../src/client/RoomThinkingStatus.tsx'
import { RoomThinkingView } from '../src/client/RoomThinkingView.tsx'
import { collaborationMessageDefinition } from '../src/client/message-definition.ts'
import { collaborationThinkingDefinition } from '../src/client/thinking-definition.ts'

const REMOTE: TypertRemoteContribution = { package: '@deepseek-ai/dsh-experimental-api-collaboration', descriptors: [] }

function stubSessions(overrides: {
  getSnapshot?: () => unknown
  subscribe?: (listener: () => void) => () => void
  scope?: (sessionId: SessionId) => unknown
  binding?: (sessionId: SessionId) => unknown
} = {}) {
  return {
    list: {
      getSnapshot: overrides.getSnapshot ?? (() => ({
        ids: [],
        byId: {},
        phase: 'ready' as const,
        projectionsBySession: {},
      })),
      subscribe: overrides.subscribe ?? (() => () => {}),
    },
    ...(overrides.scope !== undefined ? { scope: overrides.scope } : {}),
    ...(overrides.binding !== undefined ? { binding: overrides.binding } : {}),
  }
}

interface BenchOptions {
  occupantsBySession?: Record<string, readonly string[]>
  byId?: Record<string, unknown>
  scope?: (sessionId: SessionId) => unknown
  binding?: (sessionId: SessionId) => unknown
  modelDirectories?: {
    directoryFor: (sessionId: SessionId) => {
      store: {
        getSnapshot: () => {
          status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
          current: { provider: string; model: string } | null
          routable: boolean | null
        }
      }
      load: () => Promise<{
        status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
        current: { provider: string; model: string } | null
        routable: boolean | null
      }>
      select: (selection: { provider: string; model: string }) => Promise<
        { ok: true; value: undefined } | { ok: false; error: Error }
      >
    }
  }
  workspaces?: {
    list: {
      getSnapshot: () => {
        items: readonly { workspaceId: string; title: string; path: string; sessionIds: readonly string[] }[]
      }
      subscribe: (listener: () => void) => () => void
    }
  }
}

async function bench(options: BenchOptions = {}) {
  const ctx = new Context()
  const unmount = vi.fn(async () => {})
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount(contribution: TypertRemoteContribution) {
      expect(contribution).toBe(REMOTE)
      return unmount
    }
  }
  new Remote()
  const listActors = vi.fn(async () => ({
    ok: true as const,
    value: [
      { id: 'alice', kind: 'human' as const, name: 'Alice' },
      { id: 'bob', kind: 'human' as const, name: 'Bob' },
    ],
  }))
  const listMentionModels = vi.fn(async (actorId: string): Promise<
    | { ok: true; value: readonly { id: string; kind: 'ai'; name: string }[] }
    | { ok: false; error: Error }
  > => ({
    ok: true,
    value: actorId === 'bob'
      ? [{ id: 'deepseek-official/deepseek-chat', kind: 'ai' as const, name: 'DeepSeek Chat' }]
      : [{ id: 'qwen-token-plan/qwen-plus', kind: 'ai' as const, name: 'Qwen-Plus' }],
  }))
  const postMessage = vi.fn(async (_sessionId: SessionId, request: { mentions?: readonly string[] }): Promise<
    | { ok: true; value: { childSessionIds: string[] } }
    | { ok: false; error: RemoteError }
  > => ({
    ok: true,
    value: { childSessionIds: request.mentions !== undefined && request.mentions.length > 0 ? ['child-a'] : [] },
  }))
  const postBranchMessage = vi.fn(async (_sessionId: SessionId, request: { mentions?: readonly string[] }): Promise<
    | { ok: true; value: { childSessionIds: string[] } }
    | { ok: false; error: RemoteError }
  > => ({
    ok: true,
    value: { childSessionIds: request.mentions !== undefined && request.mentions.length > 0 ? ['sub-a'] : [] },
  }))
  const sendWithRoom = vi.fn(async () => ({ ok: true as const }))
  const publish = vi.fn(async () => ({ ok: true as const }))
  const branchInfo = vi.fn(async (sessionId: string): Promise<{
    ok: true
    value: {
      roomId: string
      actorId: string
      ownerId?: string
      replyIds: string[]
      cwd?: string
      workspaceId?: string
    } | null
  }> => ({
    ok: true as const,
    value: sessionId === 'child-a' ? { roomId: 'sess-1', actorId: 'model-a', replyIds: ['msg-1'] } : null,
  }))
  const leaveRoom = vi.fn(async () => ({ ok: true as const }))
  const removeOccupantRemote = vi.fn(async () => ({ ok: true as const }))
  const setBranchWorkspaceRemote = vi.fn(async (_sessionId: SessionId, _actorId: string, workspaceId: string) => ({
    ok: true as const,
    value: { workspaceId, cwd: `/repos/${workspaceId}` },
  }))
  const openSession = vi.fn()
  const filterSessions = vi.fn((visible: (id: SessionId, list: {
    ids: string[]
    byId: Record<string, unknown>
    phase: 'ready'
    projectionsBySession: Record<string, unknown>
  }) => boolean) => {
    visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
    return () => {}
  })
  const startSession = vi.fn()
  const clearSession = vi.fn()
  const claimRoom = vi.fn(async () => ({ ok: true as const }))
  let mentionSource: InputTriggerSource | undefined
  ctx.provide('remote.collaboration', {
    listActors,
    listMentionModels,
    postMessage,
    postBranchMessage,
    sendWithRoom,
    publish,
    branchInfo,
    leaveRoom,
    removeOccupant: removeOccupantRemote,
    setBranchWorkspace: setBranchWorkspaceRemote,
    claimRoom,
  })
  const registered: unknown[] = []
  ctx.provide('uiConversation', {
    events: {
      register: (definition: unknown) => {
        registered.push(definition)
        return () => {}
      },
    },
  })
  ctx.provide('locale', new LocaleRuntime(ctx))
  ctx.provide('uiWorkspace', { openSession, filterSessions, startSession, clearSession })
  const projectionsBySession = Object.fromEntries(
    Object.entries(options.occupantsBySession ?? {}).map(([sessionId, occupants]) => [
      sessionId,
      { phase: 'ready' as const, values: { collaboration: { occupants } } },
    ]),
  )
  ctx.provide('sessions', stubSessions({
    getSnapshot: () => ({
      ids: [...new Set([...Object.keys(projectionsBySession), ...Object.keys(options.byId ?? {})])],
      byId: options.byId ?? {},
      phase: 'ready' as const,
      projectionsBySession,
    }),
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    ...(options.binding !== undefined ? { binding: options.binding } : {}),
  }))
  if (options.modelDirectories !== undefined) {
    ctx.provide('modelDirectories' as never, options.modelDirectories as never)
  }
  if (options.workspaces !== undefined) {
    ctx.provide('workspaces' as never, options.workspaces as never)
  }
  ctx.provide('inputTriggers', {
    registerSource: (source: InputTriggerSource) => {
      mentionSource = source
      return () => { mentionSource = undefined }
    },
  })
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.header.leading': { kind: 'single', scope: 'root' },
      'conversation.chat.node': { kind: 'keyed', scope: 'session' },
      'conversation.input.right': { kind: 'list', scope: 'session' },
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
      'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      'sidebar.session.row.trailing': { kind: 'list', scope: 'root', inline: true },
    },
  } as never, () => null)
  let dispose: (() => Promise<void>) | undefined
  const fiber = ctx.plugin({
    inject: [...inject],
    apply: async (plugin: Context) => {
      dispose = await mountCollaborationUi(plugin, REMOTE)
    },
  })
  await fiber.await()
  if (dispose === undefined) throw new Error('mount did not return a disposer')
  return {
    ctx, fiber, registered, dispose, unmount, listActors, listMentionModels,
    postMessage, postBranchMessage, sendWithRoom, publish, branchInfo, leaveRoom,
    removeOccupantRemote, setBranchWorkspaceRemote, openSession, mentionSource: () => mentionSource,
  }
}

describe('collaboration-room browser plugin', () => {
  it('registers a disposable header badge, Chat row, composer button, and Conversation Definition', async () => {
    const b = await bench()
    expect(inject).toEqual(['remote', 'uiConversation', 'slots', 'locale', 'inputTriggers', 'uiWorkspace', 'sessions'])
    expect(b.registered).toContain(collaborationMessageDefinition)
    expect(b.registered).toContain(collaborationThinkingDefinition)
    const badge = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    expect(badge).toMatchObject({ locale: 'collaboration-room' })
    const row = b.ctx.slots.entries('conversation.chat.node')
      .find(entry => entry.component === RoomMessageView)
    expect(row).toMatchObject({
      options: { key: 'collaboration-message' },
      locale: 'collaboration-room',
    })
    const post = b.ctx.slots.entries('conversation.input.right')
      .find(entry => entry.component === RoomPostButton)
    expect(post).toMatchObject({
      options: { id: 'collaboration-room-post', order: 0 },
      locale: 'collaboration-room',
    })
    const thinkingRow = b.ctx.slots.entries('conversation.chat.node')
      .find(entry => entry.component === RoomThinkingView)
    expect(thinkingRow).toMatchObject({
      options: { key: 'collaboration-thinking' },
      locale: 'collaboration-room',
    })
    const thinkingDock = b.ctx.slots.entries('conversation.composer.dock')
      .find(entry => entry.component === RoomThinkingStatus)
    expect(thinkingDock).toMatchObject({
      options: { id: 'collaboration-thinking', order: -20 },
      locale: 'collaboration-room',
    })
    const t = b.ctx.locale.bind('collaboration-room')
    expect(t('send')).toBe('Post to room')
    expect(t('actor.aria')).toBe('Choose which human posts to the room')
    expect(t('thinking')).toBe('Deep diving')
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => unknown } } }
    const rowInjected = row?.inject?.() as { hooks: { actors: { getSnapshot: () => unknown } } }
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot()).toEqual({
        actors: [
          { id: 'alice', kind: 'human', name: 'Alice' },
          { id: 'bob', kind: 'human', name: 'Bob' },
        ],
        mentionModels: [
          { id: 'qwen-token-plan/qwen-plus', kind: 'ai', name: 'Qwen-Plus' },
        ],
        selectedHumanId: 'alice',
        selectedAiId: undefined,
        thinking: false,
        branchIds: [],
        localAccounts: false,
        selectedWorkspaceId: undefined,
        canCreateWorkspace: true,
      })
    })
    expect(rowInjected.hooks.actors.getSnapshot()).toEqual(injected.hooks.actors.getSnapshot())
    expect(thinkingRow?.inject?.()).toEqual({ hooks: { actors: injected.hooks.actors, sessions: b.ctx.sessions.list } })
    expect(thinkingDock?.inject?.()).toEqual({ hooks: { actors: injected.hooks.actors } })

    await b.dispose()
    expect(b.unmount).toHaveBeenCalled()
    expect(b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)).toBeUndefined()
    expect(b.ctx.slots.entries('conversation.input.right')
      .find(entry => entry.component === RoomPostButton)).toBeUndefined()
  })

  it('routes an ordinary Send with a model chip to the room post', async () => {
    const b = await bench()
    const badge = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { mentionModels: unknown[] } } } }
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels).toHaveLength(1)
    })
    const settled = await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'qwen-token-plan/qwen-plus look',
      draft: '@Qwen-Plus look',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(settled).toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', {
      actorId: 'alice',
      text: '@Qwen-Plus look',
      mentions: ['qwen-token-plan/qwen-plus'],
    })
    // Solo creator plain text passes through to the main Agent directly.
    const soloPlain = await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'plain hello',
      draft: 'plain hello',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(soloPlain).toBeUndefined()
    expect(b.postMessage).toHaveBeenCalledTimes(1)
    await b.dispose()

    // Once another human is in the room, plain text posts as human room chat.
    const multi = await bench({ occupantsBySession: { 'sess-1': ['alice', 'bob'] } })
    const plainRoomPost = await multi.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'plain hello',
      draft: 'plain hello',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(plainRoomPost).toEqual({ kind: 'success' })
    expect(multi.postMessage).toHaveBeenLastCalledWith('sess-1', {
      actorId: 'alice',
      text: 'plain hello',
    })
    await multi.dispose()
  })

  it('passes attachments, remembered branches, and blank drafts through before-send', async () => {
    const b = await bench()
    const send = (request: Record<string, unknown>) => b.ctx.serial('conversation/before-send', request as never)
    const withChip = {
      sessionId: 'sess-1',
      text: 'qwen-token-plan/qwen-plus look',
      draft: '@Qwen-Plus look',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      mode: 'queue',
    }
    await expect(send({ ...withChip, attachmentCount: 2 })).resolves.toEqual({
      kind: 'error',
      text: 'Attachments are not supported in collaboration room posts yet — remove attachments to send.',
    })
    // Solo creator plain text with attachments passes straight through to the main Agent.
    await expect(send({
      sessionId: 'sess-1', text: 'plain with image', draft: 'plain with image',
      occurrences: [], attachmentCount: 2, mode: 'queue',
    })).resolves.toBeUndefined()
    expect(b.postMessage).not.toHaveBeenCalled()
    await expect(send({ ...withChip, attachmentCount: 0, draft: '   ', text: '   ' })).resolves.toBeUndefined()
    expect(b.postMessage).not.toHaveBeenCalled()
    await expect(send({ ...withChip, attachmentCount: 0 })).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledTimes(1)
    // The post remembered child-a as a branch; a Send there with a model chip
    // invokes a sub-branch instead of prompting the branch Agent, while a
    // Send without one keeps the ordinary path.
    await expect(send({ ...withChip, sessionId: 'child-a', attachmentCount: 0 })).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledTimes(1)
    expect(b.postBranchMessage).toHaveBeenCalledWith('child-a', {
      actorId: 'alice',
      text: '@Qwen-Plus look',
      mentions: ['qwen-token-plan/qwen-plus'],
    })
    await expect(send({ ...withChip, sessionId: 'child-a', attachmentCount: 1 })).resolves.toEqual({
      kind: 'error',
      text: 'Attachments are not supported in collaboration room posts yet — remove attachments to send.',
    })
    await expect(send({ ...withChip, sessionId: 'child-a', attachmentCount: 0, draft: '   ', text: '   ' }))
      .resolves.toBeUndefined()
    await expect(send({
      sessionId: 'child-a', text: 'plain follow-up', draft: 'plain follow-up',
      occurrences: [], attachmentCount: 0, mode: 'queue',
    })).resolves.toBeUndefined()
    expect(b.postBranchMessage).toHaveBeenCalledTimes(1)
    // A human chip inside a branch is refused with an explanation instead of
    // falling through to the branch Agent as a plain prompt.
    await expect(send({
      sessionId: 'child-a', text: 'bob look', draft: '@Bob look',
      occurrences: [{ source: 'models', ref: 'bob' }], attachmentCount: 0, mode: 'queue',
    })).resolves.toEqual({
      kind: 'error',
      text: "People can't be mentioned inside a branch — post to the room to reach them.",
    })
    expect(b.postBranchMessage).toHaveBeenCalledTimes(1)
    b.postBranchMessage.mockImplementationOnce(async () => ({
      ok: true as const,
      value: { childSessionIds: [], failedActorIds: ['model-a'] },
    }))
    await expect(send({ ...withChip, sessionId: 'child-a', attachmentCount: 0 })).resolves.toMatchObject({
      kind: 'success',
      text: expect.stringContaining('model-a'),
    })
    b.postBranchMessage.mockImplementationOnce(async () => ({
      ok: false as const,
      error: new RemoteError('collaboration/failed', 'down', { reason: 'down' }),
    }))
    await expect(send({ ...withChip, sessionId: 'child-a', attachmentCount: 0 })).resolves.toEqual({
      kind: 'error',
      text: 'down',
    })
    b.postMessage.mockImplementationOnce(async () => ({
      ok: false as const,
      error: new RemoteError('collaboration/failed', 'down', { reason: 'down' }),
    }))
    await expect(send({ ...withChip, attachmentCount: 0 })).resolves.toEqual({
      kind: 'error',
      text: 'down',
    })
    await b.dispose()
  })

  it('wires branch info, member removal, leave, and per-reply publish through the mount', async () => {
    const b = await bench()
    const badge = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const badgeInjected = badge?.inject?.() as {
      selectHuman: (id: string) => void
      leave: (sessionId: string) => Promise<void>
      removeOccupant: (sessionId: string, targetId: string) => Promise<void>
      hooks: { actors: { getSnapshot: () => { selectedHumanId?: string } } }
    }
    await vi.waitFor(() => {
      expect(badgeInjected.hooks.actors.getSnapshot().selectedHumanId).toBe('alice')
    })
    await badgeInjected.leave('sess-1')
    expect(b.leaveRoom).toHaveBeenCalledWith('sess-1', 'alice')
    await badgeInjected.removeOccupant('sess-1', 'bob')
    expect(b.removeOccupantRemote).toHaveBeenCalledWith('sess-1', 'alice', 'bob')
    const store = badgeInjected.hooks.actors as unknown as { clearHuman: () => void }
    store.clearHuman()
    await badgeInjected.leave('sess-1')
    expect(b.leaveRoom).toHaveBeenCalledTimes(1)
    badgeInjected.selectHuman('alice')

    const post = b.ctx.slots.entries('conversation.input.right')
      .find(entry => entry.component === RoomPostButton)
    const postInjected = post?.inject?.('sess-1' as SessionId as never) as {
      branchInfo: (sessionId: string) => Promise<{ branch: boolean; owned: boolean }>
    }
    await expect(postInjected.branchInfo('child-a')).resolves.toEqual({ branch: true, owned: false })
    await expect(postInjected.branchInfo('sess-1')).resolves.toEqual({ branch: false, owned: false })
    b.postMessage.mockImplementationOnce(async () => ({
      ok: true as const,
      value: { childSessionIds: [], failedActorIds: ['model-a'] },
    }))
    await expect(b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'hi',
      draft: 'hi',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    } as never)).resolves.toMatchObject({ kind: 'success', text: expect.stringContaining('model-a') })

    const action = b.ctx.slots.entries('conversation.chat.assistant-actions')
      .find(entry => entry.component === BranchPublishAction)
    expect(action).toMatchObject({ options: { id: 'collaboration-publish-reply', order: 20 } })
    const actionInjected = action?.inject?.('sess-1' as SessionId as never) as {
      publishReply: (messageId: string) => Promise<void>
      branchInfo: (sessionId: string, messageId: string) => Promise<{ branch: boolean; ownReply: boolean; owned: boolean }>
    }
    await actionInjected.publishReply('msg-7')
    expect(b.publish).toHaveBeenCalledWith('sess-1', 'alice', undefined, 'msg-7')
    await expect(actionInjected.branchInfo('child-a', 'msg-1')).resolves.toEqual({ branch: true, ownReply: true, owned: false })
    await expect(actionInjected.branchInfo('child-a', 'msg-other')).resolves.toEqual({ branch: true, ownReply: false, owned: false })
    await expect(actionInjected.branchInfo('sess-1', 'msg-1')).resolves.toEqual({ branch: false, ownReply: false, owned: false })

    const rowMark = b.ctx.slots.entries('sidebar.session.row.trailing')
      .find(entry => entry.component === RoomRowMark)
    expect(rowMark).toMatchObject({ options: { id: 'collaboration-room-mark', order: 20 } })
    const rowMarkInjected = rowMark?.inject?.() as { hooks: { sessions: unknown } }
    expect(rowMarkInjected.hooks.sessions).toBeDefined()
    await b.dispose()
  })

  it('restores the last session for a human after switching away', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    let mainId: string | undefined = 'room-1'
    const claimRoom = vi.fn(async () => ({ ok: true as const }))
    const clearSession = vi.fn(() => { mainId = undefined })
    const openSession = vi.fn((id: SessionId) => { mainId = id })
    const catalog = () => ({
      ids: ['room-1'],
      byId: {
        'room-1': {
          id: 'room-1',
          displayTitle: 'room',
          running: false,
          retainedBy: { mainView: mainId === 'room-1' ? 1 : 0 },
          blank: true,
          updatedAt: 0,
        },
      },
      phase: 'ready' as const,
      projectionsBySession: {
        'room-1': {
          state: 'ready' as const,
          error: null,
          values: { collaboration: { occupants: ['alice'], children: {} } },
        },
      },
    })
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [
          { id: 'alice', kind: 'human' as const, name: 'Alice' },
          { id: 'bob', kind: 'human' as const, name: 'Bob' },
        ],
      })),
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      claimRoom,
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession,
      filterSessions: vi.fn(() => () => {}),
      startSession: vi.fn(),
      clearSession,
    })
    ctx.provide('sessions', stubSessions({ getSnapshot: catalog }))
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    await vi.waitFor(() => {
      const roster = ctx.slots.entries('conversation.header.leading')
        .find(entry => entry.component === RoomBadge)
        ?.inject?.() as { hooks: { actors: { getSnapshot: () => { selectedHumanId: string | undefined } } } }
      expect(roster.hooks.actors.getSnapshot().selectedHumanId).toBe('alice')
    })
    expect(claimRoom).not.toHaveBeenCalled()
    const injected = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
      ?.inject?.() as { selectHuman: (id: string) => void }
    injected.selectHuman('bob')
    expect(clearSession).toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
    injected.selectHuman('alice')
    expect(openSession).toHaveBeenCalledWith('room-1')
    await fiber.dispose()
  })

  it('keeps the restored session when it is already open', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    let mainId: string | undefined = 'room-1'
    const openSession = vi.fn((id: SessionId) => { mainId = id })
    const catalog = () => ({
      ids: ['room-1'],
      byId: {
        'room-1': {
          id: 'room-1',
          displayTitle: 'room',
          running: false,
          retainedBy: { mainView: mainId === 'room-1' ? 1 : 0 },
          blank: false,
          updatedAt: 0,
        },
      },
      phase: 'ready' as const,
      projectionsBySession: {
        'room-1': {
          state: 'ready' as const,
          error: null,
          values: { collaboration: { occupants: ['alice', 'bob'], children: {} } },
        },
      },
    })
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [
          { id: 'alice', kind: 'human' as const, name: 'Alice' },
          { id: 'bob', kind: 'human' as const, name: 'Bob' },
        ],
      })),
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      claimRoom: vi.fn(async () => ({ ok: true as const })),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession,
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('room-1' as SessionId, catalog())
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(() => { mainId = undefined }),
    })
    ctx.provide('sessions', stubSessions({ getSnapshot: catalog }))
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    await vi.waitFor(() => {
      const roster = ctx.slots.entries('conversation.header.leading')
        .find(entry => entry.component === RoomBadge)
        ?.inject?.() as { hooks: { actors: { getSnapshot: () => { selectedHumanId: string | undefined } } } }
      expect(roster.hooks.actors.getSnapshot().selectedHumanId).toBe('alice')
    })
    const injected = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
      ?.inject?.() as { selectHuman: (id: string) => void }
    injected.selectHuman('bob')
    mainId = 'room-1'
    injected.selectHuman('alice')
    expect(openSession).not.toHaveBeenCalled()
    await fiber.dispose()
  })

  it('leaves the roster empty when listActors returns not ok', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    const listActors = vi.fn(async () => ({
      ok: false as const,
      error: new Error('offline'),
    }))
    const publish = vi.fn()
    const sendWithRoom = vi.fn()
    ctx.provide('remote.collaboration', {
      listActors,
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      branchInfo: vi.fn(async () => ({ ok: true as const, value: null })),
      publish,
      sendWithRoom,
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    await vi.waitFor(() => { expect(listActors).toHaveBeenCalled() })
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => unknown } } }
    expect(injected.hooks.actors.getSnapshot()).toEqual({
      actors: [],
      mentionModels: [],
      selectedHumanId: undefined,
      selectedAiId: undefined,
      thinking: false,
      branchIds: [],
      localAccounts: false,
      selectedWorkspaceId: undefined,
      canCreateWorkspace: true,
    })
    const post = ctx.slots.entries('conversation.input.right')
      .find(entry => entry.component === RoomPostButton)
      ?.inject?.('sess-1' as SessionId as never) as {
      publish: () => Promise<void>
    }
    await post.publish()
    await expect(ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'hello',
      draft: 'hello',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)).resolves.toMatchObject({ kind: 'error', text: expect.stringContaining('human') })
    expect(publish).not.toHaveBeenCalled()
    expect(sendWithRoom).not.toHaveBeenCalled()
    await fiber.dispose()
  })

  it('leaves the roster empty when listActors fails', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    const listActors = vi.fn(async () => {
      throw new Error('offline')
    })
    ctx.provide('remote.collaboration', {
      listActors,
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    await vi.waitFor(() => { expect(listActors).toHaveBeenCalled() })
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => unknown } } }
    expect(injected.hooks.actors.getSnapshot()).toEqual({
      actors: [],
      mentionModels: [],
      selectedHumanId: undefined,
      selectedAiId: undefined,
      thinking: false,
      branchIds: [],
      localAccounts: false,
      selectedWorkspaceId: undefined,
      canCreateWorkspace: true,
    })
    await fiber.dispose()
  })

  it('ignores a late listActors result after dispose', async () => {
    let settle: ((result: { ok: true; value: readonly { id: string; kind: 'human'; name: string }[] }) => void) | undefined
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    const listActors = vi.fn(() => new Promise<{ ok: true; value: readonly { id: string; kind: 'human'; name: string }[] }>((resolve) => {
      settle = resolve
    }))
    ctx.provide('remote.collaboration', {
      listActors,
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    let dispose: (() => Promise<void>) | undefined
    const fiber = ctx.plugin({
      inject: [...inject],
      apply: async (plugin: Context) => { dispose = await mountCollaborationUi(plugin, REMOTE) },
    })
    await fiber.await()
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => unknown } } }
    await dispose?.()
    settle?.({ ok: true, value: [{ id: 'alice', kind: 'human', name: 'Alice' }] })
    await Promise.resolve()
    expect(injected.hooks.actors.getSnapshot()).toEqual({
      actors: [],
      mentionModels: [],
      selectedHumanId: undefined,
      selectedAiId: undefined,
      thinking: false,
      branchIds: [],
      localAccounts: false,
      selectedWorkspaceId: undefined,
      canCreateWorkspace: true,
    })
  })

  it('ignores a late listActors rejection after dispose', async () => {
    let fail: ((error: Error) => void) | undefined
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    const listActors = vi.fn(() => new Promise<never>((_resolve, reject) => { fail = reject }))
    ctx.provide('remote.collaboration', {
      listActors,
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    let dispose: (() => Promise<void>) | undefined
    const fiber = ctx.plugin({
      inject: [...inject],
      apply: async (plugin: Context) => { dispose = await mountCollaborationUi(plugin, REMOTE) },
    })
    await fiber.await()
    await dispose?.()
    fail?.(new Error('offline'))
    await Promise.resolve()
  })

  it('leaves mention models empty when listMentionModels rejects while mounted', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    const listMentionModels = vi.fn(async () => {
      throw new Error('offline')
    })
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [{ id: 'alice', kind: 'human' as const, name: 'Alice' }],
      })),
      listMentionModels,
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    await vi.waitFor(() => { expect(listMentionModels).toHaveBeenCalled() })
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { mentionModels: unknown } } } }
    expect(injected.hooks.actors.getSnapshot().mentionModels).toEqual([])
    await fiber.dispose()
  })

  it('leaves mention models empty when listMentionModels is not ok', async () => {
    const b = await bench()
    b.listMentionModels.mockResolvedValueOnce({ ok: false as const, error: new Error('offline') })
    const badgeSelect = b.ctx.slots.entries('conversation.header.leading')
      .find(candidate => candidate.component === RoomBadge)
    const injected = badgeSelect?.inject?.() as { selectHuman: (id: string) => void }
    injected.selectHuman('bob')
    await vi.waitFor(() => { expect(b.listMentionModels).toHaveBeenCalledWith('bob') })
    const badge = b.ctx.slots.entries('conversation.header.leading')
      .find(candidate => candidate.component === RoomBadge)
    const roster = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { mentionModels: unknown } } } }
    expect(roster.hooks.actors.getSnapshot().mentionModels).toEqual([])
    await b.dispose()
  })

  it('drops a stale listMentionModels result after switching humans', async () => {
    let settleAlice: ((result: { ok: true; value: readonly { id: string; kind: 'ai'; name: string }[] }) => void) | undefined
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [
          { id: 'alice', kind: 'human' as const, name: 'Alice' },
          { id: 'bob', kind: 'human' as const, name: 'Bob' },
        ],
      })),
      listMentionModels: vi.fn(async (actorId: string) => {
        if (actorId === 'alice') {
          return await new Promise<{ ok: true; value: readonly { id: string; kind: 'ai'; name: string }[] }>((resolve) => {
            settleAlice = resolve
          })
        }
        return {
          ok: true as const,
          value: [{ id: 'deepseek-official/deepseek-chat', kind: 'ai' as const, name: 'DeepSeek Chat' }],
        }
      }),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    await vi.waitFor(() => { expect(settleAlice).toBeDefined() })
    const badgeSelect = ctx.slots.entries('conversation.header.leading')
      .find(candidate => candidate.component === RoomBadge)
    const injected = badgeSelect?.inject?.() as { selectHuman: (id: string) => void }
    injected.selectHuman('bob')
    await vi.waitFor(() => {
      const badge = ctx.slots.entries('conversation.header.leading')
        .find(candidate => candidate.component === RoomBadge)
      const roster = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { mentionModels: { name: string }[] } } } }
      expect(roster.hooks.actors.getSnapshot().mentionModels.map(model => model.name)).toEqual(['DeepSeek Chat'])
    })
    settleAlice?.({ ok: true, value: [{ id: 'qwen-token-plan/qwen-plus', kind: 'ai', name: 'Qwen-Plus' }] })
    await Promise.resolve()
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(candidate => candidate.component === RoomBadge)
    const roster = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { mentionModels: { name: string }[] } } } }
    expect(roster.hooks.actors.getSnapshot().mentionModels.map(model => model.name)).toEqual(['DeepSeek Chat'])
    await fiber.dispose()
  })

  it('ignores a late listMentionModels rejection after dispose', async () => {
    let fail: ((error: Error) => void) | undefined
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [{ id: 'alice', kind: 'human' as const, name: 'Alice' }],
      })),
      listMentionModels: vi.fn(() => new Promise<never>((_resolve, reject) => { fail = reject })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    let dispose: (() => Promise<void>) | undefined
    const fiber = ctx.plugin({
      inject: [...inject],
      apply: async (plugin: Context) => { dispose = await mountCollaborationUi(plugin, REMOTE) },
    })
    await fiber.await()
    await vi.waitFor(() => { expect(fail).toBeDefined() })
    await dispose?.()
    fail?.(new Error('offline'))
    await Promise.resolve()
  })

  it('posts the draft as the first human occupant on the current Session', async () => {
    const b = await bench({ occupantsBySession: { 'sess-1': ['alice', 'bob'] } })
    const entry = b.ctx.slots.entries('conversation.input.right')
      .find(candidate => candidate.component === RoomPostButton)
    const injected = entry?.inject?.('sess-1' as SessionId as never) as {
      publish: () => Promise<void>
    }
    const badgeSelect = b.ctx.slots.entries('conversation.header.leading')
      .find(candidate => candidate.component === RoomBadge)
    const badge = badgeSelect?.inject?.() as { selectHuman: (id: string) => void }
    await vi.waitFor(() => {
      const badge = b.ctx.slots.entries('conversation.header.leading')
        .find(candidate => candidate.component === RoomBadge)
      const roster = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { selectedHumanId: string | undefined } } } }
      expect(roster.hooks.actors.getSnapshot().selectedHumanId).toBe('alice')
    })
    await injected.publish()
    expect(b.publish).toHaveBeenCalledWith('sess-1', 'alice', undefined, undefined)
    await expect(b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'hello room',
      draft: 'hello room',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', { actorId: 'alice', text: 'hello room' })
    const source = b.mentionSource()
    await vi.waitFor(async () => {
      const listed = await source!.candidates({ sessionId: 'sess-1' as SessionId }, {
        query: '',
        quoted: false,
        position: 'inline',
        drilled: false,
        signal: new AbortController().signal,
      })
      expect(listed.some(item => item.name === 'Qwen-Plus')).toBe(true)
    })
    const qwen = (await source!.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '',
      quoted: false,
      position: 'inline',
      drilled: false,
      signal: new AbortController().signal,
    })).find(item => item.name === 'Qwen-Plus')
    source!.onPick({
      candidate: qwen!,
      session: { sessionId: 'sess-1' as SessionId },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })
    await expect(b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'still a room line',
      draft: 'still a room line',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', { actorId: 'alice', text: 'still a room line' })
    await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: '@Qwen-Plus look',
      draft: '@Qwen-Plus look',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    badge.selectHuman('bob')
    await vi.waitFor(() => {
      const roster = badgeSelect?.inject?.() as { hooks: { actors: { getSnapshot: () => { mentionModels: readonly { id: string }[] } } } }
      expect(roster.hooks.actors.getSnapshot().mentionModels.some(m => m.id === 'deepseek-official/deepseek-chat')).toBe(true)
    })
    await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'from bob',
      draft: 'from bob',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', { actorId: 'bob', text: 'from bob' })
    await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: '@DeepSeek Chat look',
      draft: '@DeepSeek Chat look',
      occurrences: [{ source: 'models', ref: 'deepseek-official/deepseek-chat' }],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', {
      actorId: 'bob',
      text: '@DeepSeek Chat look',
      mentions: ['deepseek-official/deepseek-chat'],
    })
    expect(b.openSession).not.toHaveBeenCalledWith('child-a')
    expect(source).toMatchObject({ trigger: '@', name: 'models', order: -10 })
    await vi.waitFor(async () => {
      const listed = await source!.candidates({ sessionId: 'sess-1' as SessionId }, {
        query: '',
        quoted: false,
        position: 'inline',
        drilled: false,
        signal: new AbortController().signal,
      })
      expect(listed.map(item => item.name)).toEqual(['Alice', 'DeepSeek Chat'])
    })
    const models = await source!.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '',
      quoted: false,
      position: 'inline',
      drilled: false,
      signal: new AbortController().signal,
    })
    source!.onPick({
      candidate: models.find(item => item.name === 'DeepSeek Chat')!,
      session: { sessionId: 'sess-1' as SessionId },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })
    await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'wake a',
      draft: 'wake a',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', {
      actorId: 'bob',
      text: 'wake a',
    })
    await b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'via chips',
      draft: 'via chips',
      occurrences: [{ source: 'models', ref: 'deepseek-official/deepseek-chat' }],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', {
      actorId: 'bob',
      text: 'via chips',
      mentions: ['deepseek-official/deepseek-chat'],
    })
    await b.dispose()
  })

  it('withdraws the Remote mount when registration fails', async () => {
    const ctx = new Context()
    const unmount = vi.fn(async () => {})
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return unmount }
    }
    new Remote()
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({ ok: true as const, value: [] })),
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    vi.spyOn(ctx.slots, 'inject').mockImplementationOnce(() => { throw new Error('slot failed') })
    const fiber = ctx.plugin({ inject: [...inject], apply: (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await expect(fiber).rejects.toThrow('slot failed')
    expect(unmount).toHaveBeenCalled()
  })

  it('surfaces a refused post as an error outcome from before-send', async () => {
    const b = await bench({ occupantsBySession: { 'sess-1': ['alice', 'bob'] } })
    b.postMessage.mockResolvedValueOnce({
      ok: false as const,
      error: new RemoteError('collaboration/failed', 'flush failed', { reason: 'flush failed' }),
    })
    await expect(b.ctx.serial('conversation/before-send', {
      sessionId: 'sess-1',
      text: 'hello',
      draft: 'hello',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    } as never)).resolves.toEqual({ kind: 'error', text: 'flush failed' })
    await b.dispose()
  })

  it('keeps the Host half inert', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })

  it('apply mounts the generated Remote contribution', async () => {
    const ctx = new Context()
    const unmount = vi.fn(async () => {})
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount(contribution: TypertRemoteContribution) {
        expect(contribution.package).toBe('@deepseek-ai/dsh-experimental-api-collaboration')
        return unmount
      }
    }
    new Remote()
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({ ok: true as const, value: [] })),
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn((visible: (id: SessionId, list: unknown) => boolean) => {
        visible('x' as SessionId, { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
        return () => {}
      }),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(ctx.slots.entries('conversation.input.right')
      .find(entry => entry.component === RoomPostButton)).toBeDefined()
    await fiber.dispose()
  })

  it('forwards selectedWorkspaceId on post and before-send, and switches branch workspace from the header', async () => {
    const b = await bench()
    const postEntry = b.ctx.slots.entries('conversation.input.right')
      .find(entry => entry.component === RoomPostButton)
    const badgeEntry = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const postInjected = postEntry?.inject?.('room-1' as SessionId as never) as {
      selectWorkspace: (id: string | undefined) => void
      post: (text: string, mentions: readonly string[]) => Promise<void>
    }
    const badgeInjected = badgeEntry?.inject?.() as {
      branchInfo: (sessionId: string) => Promise<{
        roomId: string
        actorId: string
        ownerId?: string
        cwd?: string
        workspaceId?: string
      } | undefined>
      setBranchWorkspace: (sessionId: string, workspaceId: string) => Promise<{ workspaceId: string; cwd: string } | undefined>
    }
    await vi.waitFor(() => { expect(b.listMentionModels).toHaveBeenCalled() })
    b.branchInfo.mockResolvedValueOnce({
      ok: true,
      value: { roomId: 'room-1', actorId: 'model-a', ownerId: 'alice', replyIds: [], cwd: '/repos/ws-fe', workspaceId: 'ws-fe' },
    })
    expect(await badgeInjected.branchInfo('child-a')).toEqual({
      roomId: 'room-1',
      actorId: 'model-a',
      ownerId: 'alice',
      cwd: '/repos/ws-fe',
      workspaceId: 'ws-fe',
    })
    postInjected.selectWorkspace('ws-fe')
    await b.ctx.serial('conversation/before-send', {
      sessionId: 'room-1',
      text: '@Qwen build',
      draft: '@Qwen build',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    } as never)
    expect(b.postMessage).toHaveBeenCalledWith('room-1', {
      actorId: 'alice',
      text: '@Qwen build',
      mentions: ['qwen-token-plan/qwen-plus'],
      workspaceId: 'ws-fe',
    })
    const moved = await badgeInjected.setBranchWorkspace('child-a', 'ws-be')
    expect(moved).toEqual({ workspaceId: 'ws-be', cwd: '/repos/ws-be' })
    expect(b.setBranchWorkspaceRemote).toHaveBeenCalledWith('child-a', 'alice', 'ws-be')
    await b.dispose()
  })

  it('derives canCreateWorkspace from identitySession account capabilities and admin flags', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new Remote()
    const listeners = new Set<() => void>()
    let currentAccount: { id: string; admin?: boolean; seedAdmin?: boolean; capabilities?: readonly string[] } | undefined
    const identitySession = {
      getSnapshot: () => ({ current: currentAccount }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const pushIdentity = (next: typeof currentAccount) => {
      currentAccount = next
      for (const listener of listeners) listener()
    }
    ctx.provide('identitySession', identitySession)
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [{ id: 'alice', kind: 'human' as const, name: 'Alice' }],
      })),
      listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
      postMessage: vi.fn(),
      admitRoomContext: vi.fn(),
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn(() => () => {}),
      startSession: vi.fn(),
      clearSession: vi.fn(),
    })
    ctx.provide('sessions', stubSessions())
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as { hooks: { actors: { getSnapshot: () => { canCreateWorkspace?: boolean } } } }
    // Unsigned account cannot create workspaces.
    expect(injected.hooks.actors.getSnapshot().canCreateWorkspace).toBe(false)
    // Ordinary member without workspace capability cannot create workspaces.
    pushIdentity({ id: 'alice', admin: false, seedAdmin: false, capabilities: [] })
    expect(injected.hooks.actors.getSnapshot().canCreateWorkspace).toBe(false)
    // Member granted workspace capability can create workspaces.
    pushIdentity({ id: 'alice', admin: false, seedAdmin: false, capabilities: ['workspace'] })
    expect(injected.hooks.actors.getSnapshot().canCreateWorkspace).toBe(true)
    // Admin can create workspaces even without explicit workspace capability.
    pushIdentity({ id: 'alice', admin: true, seedAdmin: false, capabilities: [] })
    expect(injected.hooks.actors.getSnapshot().canCreateWorkspace).toBe(true)
    // Seed admin can create workspaces.
    pushIdentity({ id: 'alice', admin: false, seedAdmin: true, capabilities: [] })
    expect(injected.hooks.actors.getSnapshot().canCreateWorkspace).toBe(true)
    // Signing out immediately revokes workspace creation.
    pushIdentity(undefined)
    expect(injected.hooks.actors.getSnapshot().canCreateWorkspace).toBe(false)
    // Unsigned setBranchWorkspace is a safe no-op returning undefined.
    const badgeInjected = badge?.inject?.() as {
      setBranchWorkspace: (sessionId: string, workspaceId: string) => Promise<unknown>
      hooks: { workspaceList: { getSnapshot: () => { items: readonly unknown[] }; subscribe: (l: () => void) => () => void } }
    }
    expect(await badgeInjected.setBranchWorkspace('child-a', 'ws-fe')).toBeUndefined()
    // Without ctx.workspaces mounted, the observable falls back to an empty snapshot.
    expect(badgeInjected.hooks.workspaceList.getSnapshot()).toEqual({ items: [] })
    badgeInjected.hooks.workspaceList.subscribe(() => {})()
    await fiber.dispose()
  })

  it('reloads mention models when business line, allowlist, or LLM catalog changes, and clears screen on logout', async () => {
    const ctx = new Context()
    const eventListeners = new Map<string, Set<() => void>>()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
      $on(event: string, listener: () => void) {
        const set = eventListeners.get(event) ?? new Set()
        set.add(listener)
        eventListeners.set(event, set)
        return () => { set.delete(listener) }
      }
    }
    new Remote()
    type IdentitySnap = {
      current?: {
        id: string
        activeLineId?: string | null
        memberships?: readonly { readonly lineId: string; readonly modelIds: readonly string[] }[]
      }
    }
    let identitySnap: IdentitySnap = {
      current: { id: 'alice', activeLineId: null, memberships: [] },
    }
    const idListeners = new Set<() => void>()
    const pushIdentity = (next: IdentitySnap) => {
      identitySnap = next
      for (const listener of [...idListeners]) listener()
    }
    ctx.provide('identitySession' as never, {
      getSnapshot: () => identitySnap,
      subscribe: (listener: () => void) => {
        idListeners.add(listener)
        return () => { idListeners.delete(listener) }
      },
    } as never)
    const listMentionModels = vi.fn(async () => ({
      ok: true as const,
      value: identitySnap.current?.activeLineId === 'core'
        ? [{ id: 'p/m1', kind: 'ai' as const, name: 'M1' }]
        : [],
    }))
    ctx.provide('remote.collaboration', {
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [{ id: 'alice', kind: 'human' as const, name: 'Alice' }],
      })),
      listMentionModels,
    })
    ctx.provide('uiConversation', { events: { register: () => () => {} } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    const clearSession = vi.fn()
    ctx.provide('uiWorkspace', {
      openSession: vi.fn(),
      filterSessions: vi.fn(() => () => {}),
      startSession: vi.fn(),
      clearSession,
    })
    ctx.provide('sessions', stubSessions({
      getSnapshot: () => ({
        ids: ['room-1'],
        byId: {
          'room-1': {
            id: 'room-1',
            displayTitle: 'room',
            running: false,
            retainedBy: { mainView: 1 },
            blank: false,
            updatedAt: 0,
          },
        },
        phase: 'ready' as const,
        projectionsBySession: {},
      }),
    }))
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.header.leading': { kind: 'single', scope: 'root' },
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.composer.dock': { kind: 'list', scope: 'session' },
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)
    const fiber = ctx.plugin({ inject: [...inject], apply: async (plugin: Context) => mountCollaborationUi(plugin, REMOTE) })
    await fiber.await()
    const badge = ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badge?.inject?.() as {
      hooks: { actors: { getSnapshot: () => { mentionModels: readonly { id: string }[] } } }
    }
    await vi.waitFor(() => { expect(listMentionModels).toHaveBeenCalledTimes(1) })
    expect(injected.hooks.actors.getSnapshot().mentionModels).toEqual([])

    // Joining/activating a line immediately refreshes mentionModels for the same account.
    pushIdentity({
      current: {
        id: 'alice',
        activeLineId: 'core',
        memberships: [{ lineId: 'core', modelIds: [] }],
      },
    })
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels).toEqual([{ id: 'p/m1', kind: 'ai', name: 'M1' }])
    })
    const callsAfterLine = listMentionModels.mock.calls.length

    // Updating the line model allowlist also refreshes mentionModels.
    pushIdentity({
      current: {
        id: 'alice',
        activeLineId: 'core',
        memberships: [{ lineId: 'core', modelIds: ['p/m1'] }],
      },
    })
    await vi.waitFor(() => {
      expect(listMentionModels.mock.calls.length).toBeGreaterThan(callsAfterLine)
    })
    const callsAfterAllowlist = listMentionModels.mock.calls.length

    // Host LLM catalog updates force a mentionModels reload.
    for (const listener of eventListeners.get('llm/models-updated') ?? []) listener()
    for (const listener of eventListeners.get('llm/adapters-updated') ?? []) listener()
    await vi.waitFor(() => {
      expect(listMentionModels.mock.calls.length).toBeGreaterThan(callsAfterAllowlist)
    })

    // Signing out clears the active screen immediately.
    pushIdentity({})
    expect(clearSession).toHaveBeenCalled()
    await fiber.dispose()
  })

  it('routes creator @mainModel direct via modelDirectories, branches other models and custom workspaces, and keeps invited members on branches', async () => {
    let dirState: {
      status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
      current: { provider: string; model: string } | null
      routable: boolean | null
    } = { status: 'idle', current: null, routable: null }
    const load = vi.fn(async () => {
      dirState = { status: 'ready', current: { provider: 'qwen-token-plan', model: 'qwen-plus' }, routable: true }
      return dirState
    })
    const select = vi.fn(async (selection: { provider: string; model: string }) => {
      dirState = { status: 'ready', current: selection, routable: true }
      return { ok: true as const, value: undefined }
    })
    const workspaces = {
      list: {
        getSnapshot: () => ({
          items: [
            { workspaceId: 'ws-a', title: 'Alpha', path: '/repos/alpha', sessionIds: ['sess-1'] },
            { workspaceId: 'ws-b', title: 'Beta', path: '/repos/beta', sessionIds: [] },
          ],
        }),
        subscribe: () => () => {},
      },
    }
    const b = await bench({
      occupantsBySession: { 'sess-1': ['alice', 'bob'] },
      byId: {
        'sess-sub': { id: 'sess-sub', origin: 'subagent', retainedBy: {} },
        'sess-child': { id: 'sess-child', parentId: 'sess-1', retainedBy: {} },
      },
      scope: () => ({}),
      binding: () => ({
        session: { projections: { faceOf: () => ({ getSnapshot: () => undefined }) } },
      }),
      modelDirectories: {
        directoryFor: () => ({
          store: { getSnapshot: () => dirState },
          load,
          select,
        }),
      },
      workspaces,
    })
    const badgeEntry = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badgeEntry?.inject?.() as {
      hooks: {
        actors: {
          getSnapshot: () => { selectedHumanId: string | undefined; mentionModels: readonly { id: string }[] }
          selectWorkspace: (workspaceId: string | undefined) => void
        }
      }
      selectHuman: (id: string) => void
    }
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels.some(m => m.id === 'qwen-token-plan/qwen-plus')).toBe(true)
    })
    const send = (request: Record<string, unknown>) => b.ctx.serial('conversation/before-send', request as never)

    // Creator @mainModel in multi-human room triggers lazy load() and passes straight through (direct reply).
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus summarize',
      draft: '@Qwen-Plus summarize',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 1,
      mode: 'queue',
    })).resolves.toBeUndefined()
    expect(load).toHaveBeenCalledTimes(1)
    expect(b.postMessage).not.toHaveBeenCalled()

    // Creator @otherModel in multi-human room branches via postMessage.
    dirState = { status: 'ready', current: { provider: 'deepseek-official', model: 'deepseek-chat' }, routable: true }
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus compare',
      draft: '@Qwen-Plus compare',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledWith('sess-1', {
      actorId: 'alice',
      text: '@Qwen-Plus compare',
      mentions: ['qwen-token-plan/qwen-plus'],
    })

    // Creator plain text with attachment in multi-human room posts to room -> rejects attachment.
    await expect(send({
      sessionId: 'sess-1',
      text: 'plain chat',
      draft: 'plain chat',
      occurrences: [],
      attachmentCount: 1,
      mode: 'queue',
    })).resolves.toEqual({
      kind: 'error',
      text: 'Attachments are not supported in collaboration room posts yet — remove attachments to send.',
    })

    // Creator @mainModel with a custom target Workspace branches instead of replying directly.
    dirState = { status: 'ready', current: { provider: 'qwen-token-plan', model: 'qwen-plus' }, routable: true }
    injected.hooks.actors.selectWorkspace('ws-b')
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus inspect beta',
      draft: '@Qwen-Plus inspect beta',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenLastCalledWith('sess-1', {
      actorId: 'alice',
      text: '@Qwen-Plus inspect beta',
      mentions: ['qwen-token-plan/qwen-plus'],
      workspaceId: 'ws-b',
    })

    // Mention menu reflects custom target workspace (all models open a branch).
    const source = b.mentionSource()!
    const customWsItems = await source.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal,
    })
    expect(customWsItems.filter(item => item.section === 'Models').map(item => item.description)).toEqual([
      'Opens a branch',
    ])

    // Clearing target workspace back to room default restores main model pinning and label.
    injected.hooks.actors.selectWorkspace(undefined)
    const defaultWsItems = await source.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal,
    })
    expect(defaultWsItems.filter(item => item.section === 'Models').map(item => ({
      name: item.name,
      description: item.description,
    }))).toEqual([
      { name: 'Qwen-Plus', description: 'Room model · replies here' },
    ])

    // Subagent session gets no mention context override and passes before-send straight through.
    const subagentItems = await source.candidates(
      { sessionId: 'sess-sub' as SessionId },
      { query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(subagentItems.filter(item => item.section === 'Models').map(item => item.description)).toEqual([undefined])
    await expect(send({
      sessionId: 'sess-sub',
      text: 'subagent turn',
      draft: 'subagent turn',
      occurrences: [],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toBeUndefined()

    // Signed-out / empty human roster gets no mention context override.
    const emptyCtx = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)?.inject?.() as {
      hooks: { actors: { set: (actors: readonly { id: string; kind: 'human' | 'ai'; name: string }[]) => void } }
    }
    emptyCtx.hooks.actors.set([])
    const signedOutItems = await source.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal,
    })
    expect(signedOutItems.map(item => ({ name: item.name, description: item.description }))).toEqual([
      { name: 'Qwen-Plus', description: undefined },
    ])
    emptyCtx.hooks.actors.set([
      { id: 'alice', kind: 'human', name: 'Alice' },
      { id: 'bob', kind: 'human', name: 'Bob' },
    ])

    // Branch session (via parentId) tags models as Opens a branch.
    const branchItems = await source.candidates({ sessionId: 'sess-child' as SessionId }, {
      query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal,
    })
    expect(branchItems.filter(item => item.section === 'Models').map(item => item.description)).toEqual([
      'Opens a branch',
    ])

    // Switching to invited member bob: @mainModel branches instead of prompting alice's main Agent.
    injected.selectHuman('bob')
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels.some(m => m.id === 'deepseek-official/deepseek-chat')).toBe(true)
    })
    dirState = { status: 'ready', current: { provider: 'deepseek-official', model: 'deepseek-chat' }, routable: true }
    const bobMenuItems = await source.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal,
    })
    expect(bobMenuItems.filter(item => item.section === 'Models').map(item => item.description)).toEqual([
      'Opens a branch',
    ])
    await expect(send({
      sessionId: 'sess-1',
      text: '@DeepSeek Chat check',
      draft: '@DeepSeek Chat check',
      occurrences: [{ source: 'models', ref: 'deepseek-official/deepseek-chat' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenLastCalledWith('sess-1', {
      actorId: 'bob',
      text: '@DeepSeek Chat check',
      mentions: ['deepseek-official/deepseek-chat'],
    })

    // Error directory status treats main model as unknown (no direct-reply menu override).
    injected.selectHuman('alice')
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels.some(m => m.id === 'qwen-token-plan/qwen-plus')).toBe(true)
    })
    dirState = { status: 'error', current: null, routable: null }
    const errorStatusItems = await source.candidates({ sessionId: 'sess-1' as SessionId }, {
      query: '', quoted: false, position: 'inline', drilled: false, signal: new AbortController().signal,
    })
    expect(errorStatusItems.filter(item => item.section === 'Models').map(item => item.description)).toEqual([
      undefined,
    ])
    await b.dispose()
  })

  it('auto-selects a single mentioned model when the room has no routable main model and reports select failures', async () => {
    let dirState: {
      status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
      current: { provider: string; model: string } | null
      routable: boolean | null
    } = { status: 'ready', current: { provider: 'dead-provider', model: 'dead-model' }, routable: false }
    const select = vi.fn(async (selection: { provider: string; model: string }): Promise<
      { ok: true; value: undefined } | { ok: false; error: Error }
    > => {
      dirState = { status: 'ready', current: selection, routable: true }
      return { ok: true, value: undefined }
    })
    const b = await bench({
      scope: () => ({}),
      binding: () => ({
        session: { projections: { faceOf: () => ({ getSnapshot: () => undefined }) } },
      }),
      modelDirectories: {
        directoryFor: () => ({
          store: { getSnapshot: () => dirState },
          load: async () => dirState,
          select,
        }),
      },
    })
    const badgeEntry = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badgeEntry?.inject?.() as {
      hooks: { actors: { getSnapshot: () => { mentionModels: readonly { id: string }[] } } }
    }
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels.some(m => m.id === 'qwen-token-plan/qwen-plus')).toBe(true)
    })
    const send = (request: Record<string, unknown>) => b.ctx.serial('conversation/before-send', request as never)

    // Non-routable current model -> treated as no active main model -> selectModel then direct reply.
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus start',
      draft: '@Qwen-Plus start',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toBeUndefined()
    expect(select).toHaveBeenCalledWith({ provider: 'qwen-token-plan', model: 'qwen-plus' })
    expect(b.postMessage).not.toHaveBeenCalled()

    // Select failure returns error outcome from before-send.
    dirState = { status: 'ready', current: null, routable: false }
    select.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('session/model-unavailable', 'provider disabled', {
        provider: 'qwen-token-plan',
        model: 'qwen-plus',
      }),
    })
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus retry',
      draft: '@Qwen-Plus retry',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toEqual({ kind: 'error', text: 'provider disabled' })
    await b.dispose()
  })

  it('falls back to the modelSelection projection when modelDirectories is absent', async () => {
    let modelSelectionSnapshot: {
      next?: { provider: string; model: string }
      lastUsed?: { provider: string; model: string }
    } | undefined = {
      next: { provider: 'qwen-token-plan', model: 'qwen-plus' },
    }
    const b = await bench({
      occupantsBySession: { 'sess-1': ['alice', 'bob'] },
      binding: () => ({
        session: {
          projections: {
            faceOf: () => ({ getSnapshot: () => modelSelectionSnapshot }),
          },
        },
      }),
    })
    const badgeEntry = b.ctx.slots.entries('conversation.header.leading')
      .find(entry => entry.component === RoomBadge)
    const injected = badgeEntry?.inject?.() as {
      hooks: { actors: { getSnapshot: () => { mentionModels: readonly { id: string }[] } } }
    }
    await vi.waitFor(() => {
      expect(injected.hooks.actors.getSnapshot().mentionModels.some(m => m.id === 'qwen-token-plan/qwen-plus')).toBe(true)
    })
    const send = (request: Record<string, unknown>) => b.ctx.serial('conversation/before-send', request as never)

    // Matching next projection model -> direct reply.
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus check',
      draft: '@Qwen-Plus check',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toBeUndefined()
    expect(b.postMessage).not.toHaveBeenCalled()

    // Fallback to lastUsed projection model -> direct reply.
    modelSelectionSnapshot = { lastUsed: { provider: 'qwen-token-plan', model: 'qwen-plus' } }
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus check lastUsed',
      draft: '@Qwen-Plus check lastUsed',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toBeUndefined()
    expect(b.postMessage).not.toHaveBeenCalled()

    // Unset projection without modelDirectories -> falls back safely to room-post.
    modelSelectionSnapshot = {}
    await expect(send({
      sessionId: 'sess-1',
      text: '@Qwen-Plus unset',
      draft: '@Qwen-Plus unset',
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
      attachmentCount: 0,
      mode: 'queue',
    })).resolves.toEqual({ kind: 'success' })
    expect(b.postMessage).toHaveBeenCalledTimes(1)
    await b.dispose()
  })
})
