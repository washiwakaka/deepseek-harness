import { describe, expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  admitRoomContext,
  branchInfoOf,
  claimRoom,
  firstHumanId,
  isNoHumanPostError,
  leaveRoom,
  postBranchDraft,
  postErrorText,
  postRoomDraft,
  publishFromChild,
  removeOccupant,
  sendWithRoom,
  setBranchWorkspace,
  type CollaborationRemote,
} from '../src/client/post-draft.ts'

const sessionId = 'sess-1' as SessionId

function remote(overrides: Partial<CollaborationRemote> = {}): CollaborationRemote {
  return {
    listActors: vi.fn(async () => ({
      ok: true as const,
      value: [
        { id: 'alice', kind: 'human' as const, name: 'Alice' },
        { id: 'model-a', kind: 'ai' as const, name: 'A' },
      ],
    })),
    listMentionModels: vi.fn(async () => ({ ok: true as const, value: [] })),
    postMessage: vi.fn(async () => ({ ok: true as const, value: { childSessionIds: [] } })),
    postBranchMessage: vi.fn(async () => ({ ok: true as const, value: { childSessionIds: [] } })),
    publish: vi.fn(async () => ({ ok: true as const })),
    branchInfo: vi.fn(async () => ({ ok: true as const, value: null })),
    leaveRoom: vi.fn(async () => ({ ok: true as const })),
    removeOccupant: vi.fn(async () => ({ ok: true as const })),
    admitRoomContext: vi.fn(async () => ({ ok: true as const })),
    sendWithRoom: vi.fn(async () => ({ ok: true as const })),
    claimRoom: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  }
}

describe('postRoomDraft', () => {
  it('selects the first human occupant id', () => {
    expect(firstHumanId([
      { id: 'model-a', kind: 'ai', name: 'A' },
      { id: 'bob', kind: 'human', name: 'Bob' },
    ])).toBe('bob')
    expect(firstHumanId([{ id: 'model-a', kind: 'ai', name: 'A' }])).toBeUndefined()
  })

  it('posts as the first human', async () => {
    const api = remote()
    await postRoomDraft(api, sessionId, 'hello')
    expect(api.postMessage).toHaveBeenCalledWith(sessionId, { actorId: 'alice', text: 'hello' })
  })

  it('posts as the supplied human without listing occupants', async () => {
    const api = remote()
    await postRoomDraft(api, sessionId, 'hello', 'bob')
    expect(api.listActors).not.toHaveBeenCalled()
    expect(api.postMessage).toHaveBeenCalledWith(sessionId, { actorId: 'bob', text: 'hello' })
  })

  it('wakes the named AI occupant', async () => {
    const api = remote()
    await postRoomDraft(api, sessionId, 'hello', 'alice', ['model-a'])
    expect(api.postMessage).toHaveBeenCalledWith(sessionId, {
      actorId: 'alice',
      text: 'hello',
      mentions: ['model-a'],
    })
  })

  it('omits an empty mentions list', async () => {
    const api = remote()
    await postRoomDraft(api, sessionId, 'hello', 'alice', [])
    expect(api.postMessage).toHaveBeenCalledWith(sessionId, { actorId: 'alice', text: 'hello' })
  })

  it('throws when listing occupants fails', async () => {
    const error = new Error('list failed')
    const api = remote({ listActors: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(postRoomDraft(api, sessionId, 'hello')).rejects.toBe(error)
  })

  it('throws invalid-argument when no human occupant exists', async () => {
    const api = remote({
      listActors: vi.fn(async () => ({
        ok: true as const,
        value: [{ id: 'model-a', kind: 'ai' as const, name: 'A' }],
      })),
    })
    await expect(postRoomDraft(api, sessionId, 'hello')).rejects.toSatisfy(isNoHumanPostError)
    expect(api.postMessage).not.toHaveBeenCalled()
  })

  it('posts inside a branch through the branch endpoint', async () => {
    const api = remote()
    await postBranchDraft(api, sessionId, 'cross-check', 'alice', ['model-a'])
    expect(api.postBranchMessage).toHaveBeenCalledWith(sessionId, {
      actorId: 'alice',
      text: 'cross-check',
      mentions: ['model-a'],
    })
    expect(api.postMessage).not.toHaveBeenCalled()
  })

  it('returns started and failed sub-branches from a branch post', async () => {
    const api = remote({
      postBranchMessage: vi.fn(async () => ({
        ok: true as const,
        value: { childSessionIds: ['sub-1'], failedActorIds: ['model-b'] },
      })),
    })
    await expect(postBranchDraft(api, sessionId, 'check', 'alice', ['model-a']))
      .resolves.toEqual({ childSessionIds: ['sub-1'], failedActorIds: ['model-b'] })
  })

  it('admits room context on the current Session', async () => {
    const api = remote()
    await admitRoomContext(api, sessionId, 'alice')
    expect(api.admitRoomContext).toHaveBeenCalledWith(sessionId, 'alice')
  })

  it('throws when admit is refused', async () => {
    const error = new RemoteError('collaboration/failed', 'flush failed', { reason: 'flush failed' })
    const api = remote({ admitRoomContext: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(admitRoomContext(api, sessionId, 'alice')).rejects.toBe(error)
  })

  it('sends the draft after admitting room context', async () => {
    const api = remote()
    await sendWithRoom(api, sessionId, 'what did Alice say?', 'alice')
    expect(api.sendWithRoom).toHaveBeenCalledWith(sessionId, 'what did Alice say?', 'alice')
  })

  it('throws when send with room is refused', async () => {
    const error = new RemoteError('collaboration/failed', 'flush failed', { reason: 'flush failed' })
    const api = remote({ sendWithRoom: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(sendWithRoom(api, sessionId, 'hello', 'alice')).rejects.toBe(error)
  })

  it('publishes the current branch onto the room', async () => {
    const api = remote()
    await publishFromChild(api, sessionId, 'alice')
    expect(api.publish).toHaveBeenCalledWith(sessionId, 'alice', undefined, undefined)
  })

  it('publishes a selected reply and reads branch ownership', async () => {
    const api = remote({
      branchInfo: vi.fn(async () => ({
        ok: true as const,
        value: { roomId: 'room-1', actorId: 'model-a', replyIds: ['msg-7'] },
      })),
    })
    await publishFromChild(api, sessionId, 'alice', { assistantSeq: 42 })
    expect(api.publish).toHaveBeenCalledWith(sessionId, 'alice', 42, undefined)
    await publishFromChild(api, sessionId, 'alice', { assistantMessageId: 'msg-7' })
    expect(api.publish).toHaveBeenCalledWith(sessionId, 'alice', undefined, 'msg-7')
    await expect(branchInfoOf(api, sessionId)).resolves.toEqual({ roomId: 'room-1', actorId: 'model-a', replyIds: ['msg-7'] })
    const notBranch = remote()
    await expect(branchInfoOf(notBranch, sessionId)).resolves.toBeUndefined()
    const refused = remote({
      branchInfo: vi.fn(async () => ({ ok: false as const, error: new Error('offline') })),
    })
    await expect(branchInfoOf(refused, sessionId)).resolves.toBeUndefined()
  })

  it('leaves and removes occupants through the Remote', async () => {
    const api = remote()
    await leaveRoom(api, sessionId, 'bob')
    expect(api.leaveRoom).toHaveBeenCalledWith(sessionId, 'bob')
    await removeOccupant(api, sessionId, 'alice', 'bob')
    expect(api.removeOccupant).toHaveBeenCalledWith(sessionId, 'alice', 'bob')
    const error = new Error('nope')
    const refused = remote({ leaveRoom: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(leaveRoom(refused, sessionId, 'bob')).rejects.toBe(error)
    const refusedRemove = remote({ removeOccupant: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(removeOccupant(refusedRemove, sessionId, 'alice', 'bob')).rejects.toBe(error)
  })

  it('throws when publish is refused', async () => {
    const error = new RemoteError('collaboration/invalid-argument', 'not a branch', { reason: 'not a branch' })
    const api = remote({ publish: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(publishFromChild(api, sessionId, 'alice')).rejects.toBe(error)
  })

  it('treats a void post result as no opened branches', async () => {
    const api = remote({
      postMessage: vi.fn(async () => ({ ok: true as const, value: undefined as never })),
    })
    await expect(postRoomDraft(api, sessionId, 'hello', 'alice')).resolves.toEqual({ childSessionIds: [], failedActorIds: [] })
  })

  it('throws when the post is refused', async () => {
    const error = new RemoteError('collaboration/failed', 'flush failed', { reason: 'flush failed' })
    const api = remote({ postMessage: vi.fn(async () => ({ ok: false as const, error })) })
    await expect(postRoomDraft(api, sessionId, 'hello')).rejects.toBe(error)
    expect(isNoHumanPostError(error)).toBe(false)
    expect(isNoHumanPostError(new Error('no human occupant'))).toBe(false)
  })

  it('switches branch workspace and reports missing or refused Remote calls', async () => {
    const unsupported = remote()
    await expect(setBranchWorkspace(unsupported, sessionId, 'alice', 'ws-fe'))
      .rejects.toMatchObject({ code: 'collaboration/failed' })
    const moved = remote({
      setBranchWorkspace: vi.fn(async () => ({ ok: true as const, value: { workspaceId: 'ws-fe', cwd: '/fe' } })),
    })
    await expect(setBranchWorkspace(moved, sessionId, 'alice', 'ws-fe'))
      .resolves.toEqual({ workspaceId: 'ws-fe', cwd: '/fe' })
    const refusedError = new RemoteError('collaboration/forbidden', 'denied', { actorId: 'bob' })
    const refused = remote({
      setBranchWorkspace: vi.fn(async () => ({ ok: false as const, error: refusedError })),
    })
    await expect(setBranchWorkspace(refused, sessionId, 'bob', 'ws-fe')).rejects.toBe(refusedError)
  })

  it('claims an unclaimed room and surfaces claimRoom failures', async () => {
    const okApi = remote({ claimRoom: vi.fn(async () => ({ ok: true as const, value: undefined })) })
    await expect(claimRoom(okApi, sessionId, 'alice')).resolves.toBeUndefined()
    const claimErr = new RemoteError('collaboration/forbidden', 'already claimed', { actorId: 'alice' })
    const errApi = remote({ claimRoom: vi.fn(async () => ({ ok: false as const, error: claimErr })) })
    await expect(claimRoom(errApi, sessionId, 'alice')).rejects.toBe(claimErr)
  })

  it('formats postErrorText for missing-human, RemoteError, Error, and unknown rejections', () => {
    expect(postErrorText(
      new RemoteError('collaboration/invalid-argument', 'no human occupant', { reason: 'no human occupant' }),
      'fallback',
      'no-human',
    )).toBe('no-human')
    expect(postErrorText(
      new RemoteError('collaboration/failed', 'busy', { reason: 'busy' }),
      'fallback',
      'no-human',
    )).toBe('busy')
    expect(postErrorText(new Error('network'), 'fallback', 'no-human')).toBe('network')
    expect(postErrorText(42, 'fallback', 'no-human')).toBe('fallback')
  })
})
