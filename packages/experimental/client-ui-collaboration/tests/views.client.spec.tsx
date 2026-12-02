// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ActorRosterSnapshot } from '../src/client/actor-roster.ts'
import type { CollaborationMessageChatData } from '../src/client/message-definition.ts'
import type { CollaborationThinkingChatData } from '../src/client/thinking-definition.ts'
import { RoomBadge } from '../src/client/RoomBadge.tsx'
import { RoomMessageView } from '../src/client/RoomMessageView.tsx'
import { RoomPostButton } from '../src/client/RoomPostButton.tsx'
import { BranchPublishAction } from '../src/client/BranchPublishAction.tsx'
import { RoomRowMark } from '../src/client/RoomRowMark.tsx'
import { RoomThinkingStatus } from '../src/client/RoomThinkingStatus.tsx'
import { RoomThinkingView } from '../src/client/RoomThinkingView.tsx'

type TestView = (props: Record<string, unknown>) => ReactNode
const Badge = RoomBadge as never as TestView
const MessageView = RoomMessageView as never as TestView
const PostButton = RoomPostButton as never as TestView
const PublishAction = BranchPublishAction as never as TestView
const RowMark = RoomRowMark as never as TestView
const ThinkingStatus = RoomThinkingStatus as never as TestView
const ThinkingView = RoomThinkingView as never as TestView

afterEach(cleanup)

const humans = [
  { id: 'alice', kind: 'human' as const, name: 'Alice' },
  { id: 'bob', kind: 'human' as const, name: 'Bob' },
]

const t = ((key: string, vars?: Record<string, string>) => {
  if (key === 'badge') return 'Collaboration room'
  if (key === 'roster.aria') return `Occupants ${vars?.names ?? ''}`
  if (key === 'message.aria') return `Room message from ${vars?.name ?? ''}`
  if (key === 'send') return 'Post to room'
  if (key === 'send.aria') return 'Post the draft to the collaboration room'
  if (key === 'actor.aria') return 'Choose which human posts to the room'
  if (key === 'prompt') return 'Send with room'
  if (key === 'prompt.aria') return "Send the draft and room transcript to this conversation's model"
  if (key === 'send.failed') return 'Could not post'
  if (key === 'send.noHuman') return 'No human occupant is configured'
  if (key === 'message.from') return `This answer is from ${vars?.name ?? ''}`
  if (key === 'message.ai') return 'AI'
  if (key === 'thinking') return 'Deep diving'
  if (key === 'thinking.aria') return `${vars?.name ?? ''} is thinking`
  if (key === 'publish') return 'Push to room'
  if (key === 'publish.aria') return "Post this branch's latest answer to the collaboration room"
  if (key === 'occupants.aria') return `Room members ${vars?.names ?? ''}`
  if (key === 'occupants.leave') return 'Leave room'
  if (key === 'occupants.remove') return `Remove ${vars?.name ?? ''} from the room`
  if (key === 'publish.reply') return 'Publish this answer to the room'
  if (key === 'publish.replyDone') return 'This answer is on the room'
  if (key === 'publish.branch') return 'Push to branch'
  if (key === 'publish.branchAria') return "Post this branch's latest answer to its parent branch"
  if (key === 'publish.replyBranch') return 'Publish this answer to the parent branch'
  if (key === 'publish.replyBranchDone') return 'This answer is on the parent branch'
  if (key === 'publish.failed') return 'Could not publish'
  return key
}) as never

function roster(
  overrides: Partial<ActorRosterSnapshot> & Pick<ActorRosterSnapshot, 'actors'>,
): ActorRosterSnapshot {
  return {
    mentionModels: [],
    selectedAiId: undefined,
    thinking: false,
    branchIds: [],
    localAccounts: false,
    selectedHumanId: undefined,
    ...overrides,
  }
}

function selectRoster(
  overrides: Partial<ActorRosterSnapshot> & Pick<ActorRosterSnapshot, 'actors'>,
): (select: (snapshot: ActorRosterSnapshot) => ActorRosterSnapshot) => ActorRosterSnapshot {
  return select => select(roster(overrides))
}

function messageNode(data: CollaborationMessageChatData) {
  return {
    key: 'message',
    id: 'message',
    kind: 'collaboration-message' as const,
    target: 'chat' as const,
    anchorSeq: 0,
    location: { kind: 'unresolved' as const },
    visibility: 'visible' as const,
    data,
  }
}

function thinkingNode(data: CollaborationThinkingChatData) {
  return {
    key: 'thinking',
    id: 'thinking',
    kind: 'collaboration-thinking' as const,
    target: 'chat' as const,
    anchorSeq: 0,
    location: { kind: 'unresolved' as const },
    visibility: 'visible' as const,
    data,
  }
}

function inputState(overrides: {
  draft?: string
  phase?: InputState['phase'] | 'running'
  occurrences?: readonly { source: string; ref: string }[]
}): InputState {
  return {
    draft: overrides.draft ?? '',
    attachmentIds: [],
    draftRev: 0,
    phase: overrides.phase === 'running' ? 'sending' : (overrides.phase ?? 'plain'),
    occurrences: (overrides.occurrences ?? []).map((row, occurrenceId) => ({
      occurrenceId,
      source: row.source,
      ref: row.ref,
      offset: 0,
      length: row.ref.length,
      label: row.ref,
      clipboardText: row.ref,
    })),
    queue: [],
  }
}

const emptyList: SessionListState = {
  ids: [],
  byId: {},
  phase: 'ready',
  projectionsBySession: {},
}

function selectList(list: SessionListState = emptyList) {
  return ((select: (state: SessionListState) => unknown) => select(list)) as never
}

function renderPost(overrides: {
  draft?: string
  phase?: 'plain' | 'running'
  selectedHumanId?: string | undefined
  actors?: readonly { id: string; kind: 'human' | 'ai'; name: string }[]
  mentionModels?: readonly { id: string; kind: 'human' | 'ai'; name: string }[]
  occurrences?: readonly { source: string; ref: string }[]
  post?: (text: string, mentions: readonly string[]) => Promise<void>
  promptWithRoom?: (text: string, mentions: readonly string[]) => Promise<void>
  thinking?: (value: boolean) => void
  publish?: () => Promise<void>
  branchInfo?: (sessionId: string) => Promise<boolean>
  sessionId?: string
  branchIds?: readonly string[]
  setDraft?: (value: string) => void
} = {}) {
  const post = overrides.post ?? vi.fn(async () => {})
  const promptWithRoom = overrides.promptWithRoom ?? vi.fn(async () => {})
  const thinking = overrides.thinking ?? vi.fn()
  const publish = overrides.publish ?? vi.fn(async () => {})
  const setDraft = overrides.setDraft ?? vi.fn()
  const actors = overrides.actors ?? humans
  const selectedHumanId = overrides.selectedHumanId === undefined && !('selectedHumanId' in overrides)
    ? 'alice'
    : overrides.selectedHumanId
  render(<PostButton
    t={t}
    useInput={(select: (state: InputState) => InputState) => select(inputState({
      draft: overrides.draft ?? 'hello',
      phase: overrides.phase ?? 'plain',
      occurrences: overrides.occurrences ?? [],
    }))}
    inputActions={{ setDraft } as never}
    sessionId={SessionId(overrides.sessionId ?? 'room')}
    post={post}
    promptWithRoom={promptWithRoom}
    publish={publish}
    branchInfo={overrides.branchInfo ?? vi.fn(async () => false)}
    thinking={thinking}
    useActors={selectRoster({
      actors,
      selectedHumanId,
      mentionModels: overrides.mentionModels ?? [],
      branchIds: overrides.branchIds ?? [],
    })}
    useSessions={selectList()}
  /> as never)
  return { post, promptWithRoom, thinking, publish, setDraft }
}

function renderPublishAction(publishReply: (messageId: string) => Promise<void>) {
  return render(<PublishAction
    t={t}
    messageId="msg-7"
    sessionId={SessionId('child-1')}
    publishReply={publishReply}
    branchInfo={vi.fn(async () => ({ branch: true, ownReply: true }))}
    useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: ['child-1'] })}
    useSessions={selectList()}
  /> as never)
}

describe('collaboration-room views', () => {
  it('renders the header badge copy', () => {
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: [], selectedHumanId: undefined })}

      useSessions={selectList()}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    expect(screen.getByRole('status').textContent).toContain('Collaboration room')
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('renders occupant names from the Host roster', () => {
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({
        actors: [
          { id: 'alice', kind: 'human', name: 'Alice' },
          { id: 'model-a', kind: 'ai', name: 'A' },
        ],
        selectedHumanId: 'alice',
      })}

      useSessions={selectList()}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    expect(screen.getByRole('status', { name: 'Occupants Alice · A' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Choose which human posts to the room' })).toHaveProperty('value', 'alice')
  })

  it('lets the creator remove a member and an occupant leave, surfacing failures', async () => {
    const roomList = {
      ids: [SessionId('room')],
      byId: { [SessionId('room')]: { id: SessionId('room'), retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {
        [SessionId('room')]: {
          state: 'ready',
          error: null,
          values: { collaboration: { occupants: ['alice', 'bob'] } },
        },
      },
    } as never
    const removeOccupant = vi.fn(async () => {})
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList(roomList)}
      leave={vi.fn(async () => {})}
      removeOccupant={removeOccupant}
    /> as never)
    expect(screen.getByRole('button', { name: 'Remove Bob from the room' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Leave room' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Bob from the room' }))
    await vi.waitFor(() => { expect(removeOccupant).toHaveBeenCalledWith(SessionId('room'), 'bob') })
    cleanup()
    const leave = vi.fn()
      .mockRejectedValueOnce(new Error('cannot leave'))
      .mockRejectedValueOnce('offline')
    const renderBadge = () => render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob' })}
      useSessions={selectList(roomList)}
      leave={leave}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    renderBadge()
    fireEvent.click(screen.getByRole('button', { name: 'Leave room' }))
    await vi.waitFor(() => { expect(screen.getByText('cannot leave')).toBeTruthy() })
    cleanup()
    renderBadge()
    fireEvent.click(screen.getByRole('button', { name: 'Leave room' }))
    await vi.waitFor(() => { expect(screen.getByText('Could not post')).toBeTruthy() })
  })

  it('falls back to the first human when none is selected', () => {
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: undefined })}

      useSessions={selectList()}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    expect(screen.getByRole('combobox', { name: 'Choose which human posts to the room' })).toHaveProperty('value', 'alice')
  })

  it('changes the test human from the header badge', () => {
    const selectHuman = vi.fn()
    render(<Badge
      t={t}
      selectHuman={selectHuman}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}

      useSessions={selectList()}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    fireEvent.change(screen.getByRole('combobox', { name: 'Choose which human posts to the room' }), {
      target: { value: 'bob' },
    })
    expect(selectHuman).toHaveBeenCalledWith('bob')
  })

  it('shows the signed-in name instead of the occupant switch', () => {
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({
        actors: [{ id: 'alice', kind: 'human', name: 'Alice' }],
        selectedHumanId: 'alice',
        localAccounts: true,
      })}

      useSessions={selectList()}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText('Alice')).toBeTruthy()
  })

  it('renders a human room line', () => {
    render(<MessageView
      t={t}
      node={messageNode({ actorId: 'alice', name: 'Alice', kind: 'human', text: 'hello' })}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
    /> as never)
    const row = screen.getByRole('group', { name: 'Room message from Alice' })
    expect(row.textContent).toContain('hello')
    expect(row.getAttribute('data-kind')).toBe('human')
    expect(row.parentElement?.getAttribute('data-side')).toBe('self')
  })

  it('places another human on the opposite side', () => {
    render(<MessageView
      t={t}
      node={messageNode({ actorId: 'bob', name: 'Bob', kind: 'human', text: 'from bob' })}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
    /> as never)
    expect(screen.getByRole('group', { name: 'Room message from Bob' }).parentElement?.getAttribute('data-side')).toBe('other')
  })

  it('places an unselected human with other occupants', () => {
    render(<MessageView
      t={t}
      node={messageNode({ actorId: 'alice', name: 'Alice', kind: 'human', text: 'hello' })}
      useActors={selectRoster({ actors: humans, selectedHumanId: undefined })}
    /> as never)
    expect(screen.getByRole('group', { name: 'Room message from Alice' }).parentElement?.getAttribute('data-side')).toBe('other')
  })

  it('renders an AI room line', () => {
    render(<MessageView
      t={t}
      node={messageNode({ actorId: 'model-a', name: 'A', kind: 'ai', text: 'reply' })}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
    /> as never)
    const row = screen.getByRole('group', { name: 'Room message from A' })
    expect(row.getAttribute('data-kind')).toBe('ai')
    expect(row.parentElement?.getAttribute('data-side')).toBe('ai')
    expect(row.textContent).toContain('This answer is from A')
  })

  it('renders a thinking row for an invoked model', () => {
    render(<ThinkingView
      t={t}
      node={thinkingNode({ actorId: 'qwen-token-plan/qwen-plus', running: true })}
      useActors={selectRoster({
        actors: humans,
        mentionModels: [{ id: 'qwen-token-plan/qwen-plus', kind: 'ai', name: 'Qwen-Plus' }],
        selectedHumanId: 'alice',
      })}
    /> as never)
    const row = screen.getByRole('status', { name: 'Qwen-Plus is thinking' })
    expect(row.textContent).toContain('Deep diving')
    expect(row.getAttribute('data-side')).toBe('ai')
  })

  it('falls back to the actor id when the roster has no name', () => {
    render(<ThinkingView
      t={t}
      node={thinkingNode({ actorId: 'missing', running: true })}
      useActors={selectRoster({ actors: humans, mentionModels: [], selectedHumanId: 'alice' })}
    /> as never)
    expect(screen.getByRole('status', { name: 'missing is thinking' })).toBeTruthy()
  })

  it('hides the composer thinking status while idle', () => {
    render(<ThinkingStatus
      t={t}
      useActors={selectRoster({ actors: humans, thinking: false, selectedHumanId: 'alice' })}
    /> as never)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows the composer thinking status while a Remote call is in flight', () => {
    render(<ThinkingStatus
      t={t}
      useActors={selectRoster({ actors: humans, thinking: true, selectedHumanId: 'alice' })}
    /> as never)
    expect(screen.getByRole('status', { name: 'Deep diving' }).textContent).toContain('Deep diving')
  })

  it('posts the trimmed draft and clears it', async () => {
    const { post, setDraft } = renderPost({ draft: '  hello  ' })
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    await vi.waitFor(() => { expect(post).toHaveBeenCalledWith('hello', []) })
    expect(setDraft).toHaveBeenCalledWith('')
  })

  it('treats missing occurrences and mention models as empty', () => {
    render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select({
        ...inputState({ draft: 'hello', phase: 'plain' }),
        occurrences: undefined,
      } as never)}
      inputActions={{ setDraft: vi.fn() } as never}
      sessionId={SessionId('room')}
      post={vi.fn(async () => {})}
      promptWithRoom={vi.fn(async () => {})}
      publish={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => false)}
      thinking={vi.fn()}
      useActors={(select: (snapshot: ActorRosterSnapshot) => unknown) => select({
        actors: humans,
        selectedHumanId: 'alice',
        thinking: false,
        branchIds: [],
        selectedAiId: undefined,
        localAccounts: false,
      } as never)}
      useSessions={selectList()}
    /> as never)
    expect(screen.getByRole('button', { name: 'Post the draft to the collaboration room' })).toBeTruthy()
  })

  it('sends the trimmed draft with room context and clears it', async () => {
    const { promptWithRoom, setDraft, thinking } = renderPost({ draft: '  hello  ' })
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    await vi.waitFor(() => { expect(promptWithRoom).toHaveBeenCalledWith('hello', []) })
    expect(thinking).toHaveBeenCalledWith(true)
    expect(thinking).toHaveBeenCalledWith(false)
    expect(setDraft).toHaveBeenCalledWith('')
  })

  it('passes model chips as mentions on post', async () => {
    const { post } = renderPost({
      draft: '@Qwen-Plus hello',
      mentionModels: [{ id: 'qwen-token-plan/qwen-plus', kind: 'ai', name: 'Qwen-Plus' }],
      occurrences: [
        { source: 'models', ref: 'qwen-token-plan/qwen-plus' },
        { source: 'files', ref: '/tmp/a' },
        { source: 'models', ref: 'alice' },
        { source: 'models', ref: 'qwen-token-plan/qwen-plus' },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    await vi.waitFor(() => {
      expect(post).toHaveBeenCalledWith('@Qwen-Plus hello', ['qwen-token-plan/qwen-plus'])
    })
  })

  it('passes model chips as mentions on send with room', async () => {
    const { promptWithRoom } = renderPost({
      draft: '@Qwen-Plus hello',
      mentionModels: [{ id: 'qwen-token-plan/qwen-plus', kind: 'ai', name: 'Qwen-Plus' }],
      occurrences: [{ source: 'models', ref: 'qwen-token-plan/qwen-plus' }],
    })
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    await vi.waitFor(() => {
      expect(promptWithRoom).toHaveBeenCalledWith('@Qwen-Plus hello', ['qwen-token-plan/qwen-plus'])
    })
  })

  it('keeps the draft when send with room fails', async () => {
    const { setDraft, thinking } = renderPost({
      promptWithRoom: async () => {
        throw new Error('flush failed')
      },
    })
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    await vi.waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('flush failed')
    })
    expect(thinking).toHaveBeenCalledWith(true)
    expect(thinking).toHaveBeenCalledWith(false)
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('ignores a settled post after unmount', async () => {
    let resolvePost: (() => void) | undefined
    const post = vi.fn(() => new Promise<void>((resolve) => { resolvePost = resolve }))
    const setDraft = vi.fn()
    const thinking = vi.fn()
    const view = render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello', phase: 'plain' }))}
      inputActions={{ setDraft } as never}
      post={post}
      promptWithRoom={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => false)}
      thinking={thinking}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList()}
    /> as never)
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    view.unmount()
    expect(thinking).toHaveBeenCalledWith(false)
    resolvePost?.()
    await Promise.resolve()
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('ignores a refused post after unmount', async () => {
    let rejectPost: ((reason: unknown) => void) | undefined
    const post = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectPost = reject }))
    const view = render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello', phase: 'plain' }))}
      inputActions={{ setDraft: vi.fn() } as never}
      post={post}
      promptWithRoom={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => false)}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList()}
    /> as never)
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    view.unmount()
    rejectPost?.(new Error('flush failed'))
    await Promise.resolve()
  })

  it('ignores a settled prompt after unmount', async () => {
    let resolvePrompt: (() => void) | undefined
    const promptWithRoom = vi.fn(() => new Promise<void>((resolve) => { resolvePrompt = resolve }))
    const setDraft = vi.fn()
    const view = render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello', phase: 'plain' }))}
      inputActions={{ setDraft } as never}
      post={vi.fn(async () => {})}
      promptWithRoom={promptWithRoom}
      branchInfo={vi.fn(async () => false)}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList()}
    /> as never)
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    view.unmount()
    resolvePrompt?.()
    await Promise.resolve()
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('publishes the latest branch answer onto the room', async () => {
    const { publish, post } = renderPost({ sessionId: 'child-1', branchIds: ['child-1'] })
    expect(screen.queryByRole('button', { name: 'Post the draft to the collaboration room' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: "Post this branch's latest answer to the collaboration room" }))
    await vi.waitFor(() => { expect(publish).toHaveBeenCalled() })
    expect(post).not.toHaveBeenCalled()
  })

  it('offers publish on a projected owned branch without a remembered id', () => {
    const child = 'child-1'
    render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello', phase: 'plain' }))}
      inputActions={{ setDraft: vi.fn() } as never}
      sessionId={SessionId(child)}
      post={vi.fn(async () => {})}
      promptWithRoom={vi.fn(async () => {})}
      publish={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => false)}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob', branchIds: [] })}
      useSessions={selectList({
        ids: [SessionId('room'), SessionId(child)],
        byId: {},
        phase: 'ready',
        projectionsBySession: {
          [SessionId('room')]: {
            state: 'ready',
            error: null,
            values: {
              collaboration: {
                occupants: ['alice', 'bob'],
                children: { k: SessionId(child) },
                childOwners: { [SessionId(child)]: 'bob' },
                messages: [],
                watermarks: {},
              },
            },
          },
        },
      } as never)}
    /> as never)
    expect(screen.getByRole('button', { name: "Post this branch's latest answer to the collaboration room" })).toBeTruthy()
  })

  it('offers publish after a reload when the Host identifies the Session as a branch', async () => {
    const { publish, post } = renderPost({
      sessionId: 'child-9',
      branchInfo: vi.fn(async () => true),
    })
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: "Post this branch's latest answer to the collaboration room" })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: "Post this branch's latest answer to the collaboration room" }))
    await vi.waitFor(() => { expect(publish).toHaveBeenCalled() })
    expect(post).not.toHaveBeenCalled()
  })

  it('labels publish on a sub-branch as pushing to its parent branch', async () => {
    const publish = vi.fn(async () => {})
    const publishReply = vi.fn(async () => {})
    const list = {
      ids: [SessionId('room'), SessionId('child-1'), SessionId('sub-1')],
      byId: {},
      phase: 'ready',
      projectionsBySession: {
        [SessionId('room')]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice'],
              children: { a: SessionId('child-1') },
              childOwners: { [SessionId('child-1')]: 'alice' },
              messages: [],
              watermarks: {},
            },
          },
        },
        [SessionId('child-1')]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice'],
              children: { b: SessionId('sub-1') },
              childOwners: { [SessionId('sub-1')]: 'alice' },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello', phase: 'plain' }))}
      inputActions={{ setDraft: vi.fn() } as never}
      sessionId={SessionId('sub-1')}
      post={vi.fn(async () => {})}
      promptWithRoom={vi.fn(async () => {})}
      publish={publish}
      branchInfo={vi.fn(async () => false)}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: ['sub-1'] })}
      useSessions={selectList(list)}
    /> as never)
    fireEvent.click(screen.getByRole('button', { name: "Post this branch's latest answer to its parent branch" }))
    await vi.waitFor(() => { expect(publish).toHaveBeenCalled() })
    cleanup()
    render(<PublishAction
      t={t}
      messageId="msg-9"
      sessionId={SessionId('sub-1')}
      publishReply={publishReply}
      branchInfo={vi.fn(async () => ({ branch: true, ownReply: true }))}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: ['sub-1'] })}
      useSessions={selectList(list)}
    /> as never)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the parent branch' }))
    await vi.waitFor(() => { expect(publishReply).toHaveBeenCalledWith('msg-9') })
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: 'This answer is on the parent branch' })).toHaveProperty('disabled', true)
    })
  })

  it('marks only the room row with the multi-person icon', () => {
    const list = {
      ids: [SessionId('room'), SessionId('child-1'), SessionId('plain')],
      byId: {},
      phase: 'ready',
      projectionsBySession: {
        [SessionId('room')]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { a: SessionId('child-1') },
              childOwners: { [SessionId('child-1')]: 'alice' },
              messages: [],
              watermarks: {},
            },
          },
        },
        [SessionId('child-1')]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: {},
              childOwners: {},
              messages: [],
              watermarks: {},
            },
          },
        },
        [SessionId('plain')]: { state: 'ready', error: null, values: {} },
      },
    } as never as SessionListState
    const room = render(<RowMark t={t} sessionId={SessionId('room')} useSessions={selectList(list)} /> as never)
    expect(screen.getByRole('img', { name: 'Collaboration room' })).toBeTruthy()
    room.unmount()
    render(<RowMark t={t} sessionId={SessionId('child-1')} useSessions={selectList(list)} /> as never)
    expect(screen.queryByRole('img', { name: 'Collaboration room' })).toBeNull()
    cleanup()
    render(<RowMark t={t} sessionId={SessionId('plain')} useSessions={selectList(list)} /> as never)
    expect(screen.queryByRole('img', { name: 'Collaboration room' })).toBeNull()
  })

  it('publishes one chosen reply from a branch message action', async () => {
    const publishReply = vi.fn(async () => {})
    render(<PublishAction
      t={t}
      messageId="msg-7"
      sessionId={SessionId('child-1')}
      publishReply={publishReply}
      branchInfo={vi.fn(async () => ({ branch: true, ownReply: true }))}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: ['child-1'] })}
      useSessions={selectList()}
    /> as never)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the room' }))
    await vi.waitFor(() => { expect(publishReply).toHaveBeenCalledWith('msg-7') })
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: 'This answer is on the room' })).toHaveProperty('disabled', true)
    })
  })

  it('treats an already-published reply as published and shows other publish failures', async () => {
    const already = new RemoteError('collaboration/already-published', 'already there', { reason: 'already there' })
    const publishReply = vi.fn()
      .mockRejectedValueOnce(already)
      .mockRejectedValueOnce(new RemoteError('collaboration/failed', 'flush failed', { reason: 'flush failed' }))
      .mockRejectedValueOnce(new Error('boom'))
    const first = renderPublishAction(publishReply)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the room' }))
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: 'This answer is on the room' })).toHaveProperty('disabled', true)
    })
    first.unmount()
    const second = renderPublishAction(publishReply)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the room' }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('flush failed') })
    second.unmount()
    renderPublishAction(publishReply)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the room' }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('Could not publish') })
  })

  it('offers the per-reply publish action after the Host identifies a branch', async () => {
    render(<PublishAction
      t={t}
      messageId="msg-7"
      sessionId={SessionId('child-9')}
      publishReply={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ branch: true, ownReply: true }))}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: [] })}
      useSessions={selectList()}
    /> as never)
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: 'Publish this answer to the room' })).toBeTruthy()
    })
  })

  it('ignores publish outcomes that settle after unmount', async () => {
    let settle: { resolve?: () => void; reject?: (error: Error) => void } = {}
    const publishReply = vi.fn(() => new Promise<void>((resolve, reject) => {
      settle = { resolve, reject }
    }))
    const first = renderPublishAction(publishReply)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the room' }))
    first.unmount()
    settle.resolve?.()
    await Promise.resolve()
    const second = renderPublishAction(publishReply)
    fireEvent.click(await screen.findByRole('button', { name: 'Publish this answer to the room' }))
    second.unmount()
    settle.reject?.(new Error('late'))
    await Promise.resolve()
    expect(publishReply).toHaveBeenCalledTimes(2)
  })

  it('keeps the per-reply publish action off replies inherited from an ancestor', async () => {
    render(<PublishAction
      t={t}
      messageId="msg-inherited"
      sessionId={SessionId('sub-1')}
      publishReply={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ branch: true, ownReply: false }))}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: ['sub-1'] })}
      useSessions={selectList()}
    /> as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByRole('button', { name: 'Publish this answer to the parent branch' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Publish this answer to the room' })).toBeNull()
  })

  it('keeps the per-reply publish action off rooms and survives a failed branch query', async () => {
    render(<PublishAction
      t={t}
      messageId="msg-7"
      sessionId={SessionId('room')}
      publishReply={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => { throw new Error('offline') })}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: [] })}
      useSessions={selectList()}
    /> as never)
    await Promise.resolve()
    expect(screen.queryByRole('button', { name: 'Publish this answer to the room' })).toBeNull()
  })

  it('keeps the per-reply publish action off rooms', async () => {
    render(<PublishAction
      t={t}
      messageId="msg-7"
      sessionId={SessionId('room')}
      publishReply={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ branch: false, ownReply: false }))}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', branchIds: [] })}
      useSessions={selectList()}
    /> as never)
    await Promise.resolve()
    expect(screen.queryByRole('button', { name: 'Publish this answer to the room' })).toBeNull()
  })

  it('survives a failed branch query and surfaces a partial-post warning', async () => {
    const rejected = renderPost({ branchInfo: vi.fn(async () => { throw new Error('offline') }) })
    void rejected
    await Promise.resolve()
    expect(screen.getByRole('button', { name: 'Post the draft to the collaboration room' })).toBeTruthy()
    cleanup()
    renderPost({ post: vi.fn(async () => 'some models could not start' as never) })
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('some models could not start') })
  })

  it('does not post a blank draft', () => {
    const { post, promptWithRoom } = renderPost({ draft: '   ' })
    expect(screen.getByRole('button', { name: 'Post the draft to the collaboration room' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    expect(post).not.toHaveBeenCalled()
    expect(promptWithRoom).not.toHaveBeenCalled()
  })

  it('does not prompt while the conversation is running', () => {
    const { promptWithRoom } = renderPost({ phase: 'running' })
    expect(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    expect(promptWithRoom).not.toHaveBeenCalled()
  })

  it('does not post without a selected human', () => {
    const { post } = renderPost({ selectedHumanId: undefined, actors: [] })
    expect(screen.getByRole('button', { name: 'Post the draft to the collaboration room' })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    expect(post).not.toHaveBeenCalled()
  })

  it('does not post while a human roster has no selection', () => {
    const { post } = renderPost({ selectedHumanId: undefined })
    expect(screen.getByRole('button', { name: 'Post the draft to the collaboration room' })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    expect(post).not.toHaveBeenCalled()
  })

  it('shows a missing-human notice', async () => {
    renderPost({
      post: async () => {
        throw new RemoteError('collaboration/invalid-argument', 'no human occupant', { reason: 'no human occupant' })
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    await vi.waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('No human occupant is configured')
    })
  })

  it('shows a local failure notice and keeps the draft', async () => {
    const { setDraft } = renderPost({
      post: async () => {
        throw new Error('flush failed')
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    await vi.waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('flush failed')
    })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('shows a RemoteError message', async () => {
    renderPost({
      promptWithRoom: async () => {
        throw new RemoteError('collaboration/failed', 'session is busy', { reason: 'session is busy' })
      },
    })
    fireEvent.click(screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }))
    await vi.waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('session is busy')
    })
  })

  it('shows a generic failure when the rejection is not an Error', async () => {
    renderPost({
      post: async () => {
        throw 1
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Post the draft to the collaboration room' }))
    await vi.waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('Could not post')
    })
  })

  it('lets the user choose an existing or newly created folder workspace via workspace.picker', () => {
    const selectWorkspace = vi.fn()
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [SessionId('room')] },
      ],
    }
    const renderFactorySlot = vi.fn((
      name: string,
      input: { open: boolean; onPick: (id: string) => void; onClose: () => void },
    ) => {
      if (name !== 'workspace.picker' || !input.open) return null
      return (
        <div role="menu">
          <button type="button" onClick={() => { input.onPick('ws-new-folder') }}>Add folder</button>
          <button type="button" onClick={() => { input.onPick('ws-docs') }}>Docs</button>
        </div>
      )
    })
    render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello', phase: 'plain' }))}
      inputActions={{ setDraft: vi.fn() }}
      sessionId={SessionId('room')}
      post={vi.fn(async () => {})}
      promptWithRoom={vi.fn(async () => {})}
      publish={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => false)}
      selectWorkspace={selectWorkspace}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList()}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot}
    /> as never)
    const trigger = screen.getByRole('button', { name: 'workspace.targetAria' })
    expect(trigger.textContent).toContain('Docs')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    expect(selectWorkspace).toHaveBeenCalledWith('ws-new-folder')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Docs' }))
    expect(selectWorkspace).toHaveBeenCalledWith(undefined)
  })

  it('switches the active workspace of an owned branch via workspace.picker and reports errors', async () => {
    const branchId = SessionId('child-1')
    const list = {
      ids: [SessionId('room'), branchId],
      byId: { [branchId]: { id: branchId, cwd: '/fe', retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {
        [SessionId('room')]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { k: branchId },
              childOwners: { [branchId]: 'bob' },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [SessionId('room')] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [branchId] },
        { workspaceId: 'ws-be', title: 'Backend', path: '/be', sessionIds: [] },
      ],
    }
    const setBranchWorkspace = vi.fn()
      .mockResolvedValueOnce({ workspaceId: 'ws-be', cwd: '/be' })
      .mockRejectedValueOnce(new Error('missing dir'))
    const renderFactorySlot = vi.fn((
      name: string,
      input: { open: boolean; onPick: (id: string) => void; onClose: () => void },
    ) => {
      if (name !== 'workspace.picker' || !input.open) return null
      return (
        <div role="menu">
          <button type="button" onClick={() => { input.onPick('ws-be') }}>Backend</button>
          <button type="button" onClick={() => { input.onPick('ws-docs') }}>Docs</button>
        </div>
      )
    })
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob', localAccounts: true })}
      useSessions={selectList(list)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ roomId: 'room', actorId: 'model-a', ownerId: 'bob', cwd: '/fe', workspaceId: 'ws-fe' }))}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    const trigger = screen.getByRole('button', { name: 'workspace.branchAria' })
    expect(trigger.textContent).toContain('Frontend')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Backend' }))
    await vi.waitFor(() => {
      expect(setBranchWorkspace).toHaveBeenCalledWith(branchId, 'ws-be')
      expect(trigger.textContent).toContain('Backend')
    })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Docs' }))
    await vi.waitFor(() => {
      expect(screen.getByText('missing dir')).toBeTruthy()
    })
  })

  it('hides the branch workspace switcher for non-owners viewing another member branch', async () => {
    const branchId = SessionId('child-1')
    const list = {
      ids: [SessionId('room'), branchId],
      byId: { [branchId]: { id: branchId, cwd: '/fe', retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {
        [SessionId('room')]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { k: branchId },
              childOwners: { [branchId]: 'bob' },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [SessionId('room')] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [branchId] },
      ],
    }
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true })}
      useSessions={selectList(list)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={() => null}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ roomId: 'room', actorId: 'model-a', ownerId: 'bob', cwd: '/fe', workspaceId: 'ws-fe' }))}
      setBranchWorkspace={vi.fn()}
    /> as never)
    await vi.waitFor(() => {
      expect(screen.queryByRole('button', { name: 'workspace.branchAria' })).toBeNull()
    })
  })

  it('renders branch navigation chips under room messages that opened cross-workspace branches', () => {
    const roomId = SessionId('room')
    const feBranch = SessionId('child-fe')
    const openSession = vi.fn()
    const list = {
      ids: [roomId, feBranch],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: { mainView: 1 } },
        [feBranch]: { id: feBranch, title: 'Qwen 分叉 · Bob', displayTitle: 'Qwen 分叉 · Bob', retainedBy: {} },
      },
      phase: 'ready',
      projectionsBySession: {
        [roomId]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { k: feBranch },
              childOwners: { [feBranch]: 'bob' },
              childWorkspaces: { [feBranch]: 'ws-fe' },
              messageBranches: { '0': [feBranch] },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [feBranch] },
      ],
    }
    render(<MessageView
      t={t}
      node={messageNode({ actorId: 'bob', name: 'Bob', kind: 'human', text: '@Qwen build UI' })}
      openSession={openSession}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob' })}
      useRoomSessions={selectList(list)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
    /> as never)
    const chip = screen.getByRole('button', { name: 'branch.open' })
    expect(chip.textContent).toBe('Qwen 分叉 · Bob · Frontend')
    fireEvent.click(chip)
    expect(openSession).toHaveBeenCalledWith(feBranch)
  })

  it('hides room occupant controls in the header badge while viewing a branch', () => {
    const roomId = SessionId('room')
    const branchId = SessionId('child-1')
    const list = {
      ids: [roomId, branchId],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: {} },
        [branchId]: { id: branchId, parentId: roomId, cwd: '/fe', retainedBy: { mainView: 1 } },
      },
      phase: 'ready',
      projectionsBySession: {
        [roomId]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { k: branchId },
              childOwners: { [branchId]: 'alice' },
              messages: [],
              watermarks: {},
            },
          },
        },
        [branchId]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: {},
              childOwners: {},
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [branchId] },
      ],
    }
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true })}
      useSessions={selectList(list)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={() => null}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ roomId: 'room', actorId: 'model-a', ownerId: 'alice', cwd: '/fe', workspaceId: 'ws-fe' }))}
      setBranchWorkspace={vi.fn()}
    /> as never)
    expect(screen.getByRole('button', { name: 'workspace.branchAria' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove Bob from the room' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Leave room' })).toBeNull()
  })

  it('skips self-referencing chips and does not mislabel same-workspace room branches inside a cross-workspace branch', () => {
    const roomId = SessionId('room')
    const sameWsBranch = SessionId('child-same')
    const crossWsBranch = SessionId('child-fe')
    const list = {
      ids: [roomId, sameWsBranch, crossWsBranch],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: {} },
        [sameWsBranch]: { id: sameWsBranch, parentId: roomId, title: 'Flash 分叉 · Alice', displayTitle: 'Flash 分叉 · Alice', retainedBy: {} },
        [crossWsBranch]: { id: crossWsBranch, parentId: roomId, title: 'Plus 分叉 · Alice', displayTitle: 'Plus 分叉 · Alice', retainedBy: { mainView: 1 } },
      },
      phase: 'ready',
      projectionsBySession: {
        [crossWsBranch]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { a: sameWsBranch, b: crossWsBranch },
              childOwners: { [sameWsBranch]: 'alice', [crossWsBranch]: 'alice' },
              childWorkspaces: { [crossWsBranch]: 'ws-fe' },
              messageBranches: { '0': [sameWsBranch, crossWsBranch] },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId, sameWsBranch] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [crossWsBranch] },
      ],
    }
    render(<MessageView
      t={t}
      node={messageNode({ actorId: 'alice', name: 'Alice', kind: 'human', text: '@Flash check' })}
      openSession={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useRoomSessions={selectList(list)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
    /> as never)
    const chips = screen.getAllByRole('button', { name: 'branch.open' })
    expect(chips.map(el => el.textContent)).toEqual(['Flash 分叉 · Alice'])
  })

  it('clears a switched workspace override when leaving and returning to a branch', async () => {
    const roomId = SessionId('room')
    const branchId = SessionId('child-1')
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [branchId] },
      ],
    }
    const listFor = (activeId: SessionId) => ({
      ids: [roomId, branchId],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: activeId === roomId ? { mainView: 1 } : {} },
        [branchId]: { id: branchId, parentId: roomId, cwd: '/docs', retainedBy: activeId === branchId ? { mainView: 1 } : {} },
      },
      phase: 'ready',
      projectionsBySession: {
        [roomId]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice'],
              children: { k: branchId },
              childOwners: { [branchId]: 'alice' },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never)
    let currentServerWs = { roomId: 'room', actorId: 'model-a', ownerId: 'alice', cwd: '/docs', workspaceId: 'ws-docs' }
    const branchInfo = vi.fn(async (id: string) => (id === branchId ? currentServerWs : undefined))
    const setBranchWorkspace = vi.fn(async () => ({ workspaceId: 'ws-fe', cwd: '/fe' }))
    const renderFactorySlot = (name: string, props: { open?: boolean; allowAdd?: boolean; onPick?: (id: string) => void }) => (
      name === 'workspace.picker' && props.open
        ? <button type="button" data-allow-add={String(props.allowAdd)} onClick={() => { props.onPick?.('ws-fe') }}>Pick FE</button>
        : null
    )
    const { rerender } = render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true, canCreateWorkspace: false })}
      useSessions={selectList(listFor(branchId))}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot as never}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={branchInfo}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    fireEvent.click(screen.getByRole('button', { name: 'workspace.branchAria' }))
    const pickBtn = screen.getByRole('button', { name: 'Pick FE' })
    expect(pickBtn.getAttribute('data-allow-add')).toBe('false')
    fireEvent.click(pickBtn)
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: 'workspace.branchAria' }).textContent).toBe('Frontend')
    })
    // Switch away to the room while another tab moves the branch back to Docs.
    currentServerWs = { roomId: 'room', actorId: 'model-a', ownerId: 'alice', cwd: '/docs', workspaceId: 'ws-docs' }
    rerender(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true, canCreateWorkspace: false })}
      useSessions={selectList(listFor(roomId))}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={branchInfo}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    rerender(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true, canCreateWorkspace: false })}
      useSessions={selectList(listFor(branchId))}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={branchInfo}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: 'workspace.branchAria' }).textContent).toBe('Docs')
    })
  })

  it('resets a deleted selected workspace, disables targeting while unsigned, and forwards allowAdd', async () => {
    const roomId = SessionId('room')
    const selectWorkspace = vi.fn()
    const twoWorkspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [] },
      ],
    }
    const afterDelete = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] },
      ],
    }
    const seenAllowAdd: Array<boolean | undefined> = []
    const renderFactorySlot = (name: string, props: { open?: boolean; allowAdd?: boolean }) => {
      if (name === 'workspace.picker') seenAllowAdd.push(props.allowAdd)
      return null
    }
    const baseProps = {
      t,
      useInput: (select: (state: InputState) => InputState) => select(inputState({ draft: 'hi', phase: 'plain' })),
      inputActions: { setDraft: vi.fn() } as never,
      sessionId: roomId,
      post: vi.fn(async () => {}),
      promptWithRoom: vi.fn(async () => {}),
      publish: vi.fn(async () => {}),
      branchInfo: vi.fn(async () => false),
      selectWorkspace,
      thinking: vi.fn(),
      useSessions: selectList(),
      renderFactorySlot: renderFactorySlot as never,
    }
    const { rerender } = render(<PostButton
      {...baseProps}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', selectedWorkspaceId: 'ws-fe', canCreateWorkspace: false })}
      useWorkspaceList={(select: (snapshot: typeof twoWorkspaces) => unknown) => select(twoWorkspaces)}
    /> as never)
    const wsBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'workspace.targetAria' })
    expect(wsBtn.disabled).toBe(false)
    expect(wsBtn.getAttribute('data-custom')).toBe('true')
    expect(seenAllowAdd.at(-1)).toBe(false)
    // Deleting ws-fe clears the stale selection instead of keeping a dangling id.
    rerender(<PostButton
      {...baseProps}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', selectedWorkspaceId: 'ws-fe', canCreateWorkspace: false })}
      useWorkspaceList={(select: (snapshot: typeof afterDelete) => unknown) => select(afterDelete)}
    /> as never)
    await vi.waitFor(() => {
      expect(selectWorkspace).toHaveBeenCalledWith(undefined)
    })
    expect(wsBtn.getAttribute('data-custom')).toBeNull()
    // Unsigned state disables the target workspace button.
    rerender(<PostButton
      {...baseProps}
      useActors={selectRoster({ actors: humans, selectedHumanId: undefined, localAccounts: true, canCreateWorkspace: false })}
      useWorkspaceList={(select: (snapshot: typeof afterDelete) => unknown) => select(afterDelete)}
    /> as never)
    expect(wsBtn.disabled).toBe(true)
  })

  it('keeps newly created workspace selection before list push, disables empty non-add picker, and handles onClose', async () => {
    const roomId = SessionId('room')
    const selectWorkspace = vi.fn()
    const initialWorkspaces = {
      items: [{ workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] }],
    }
    const emptyWorkspaces = { items: [] }
    let latestClose: (() => void) | undefined
    const renderFactorySlot = (name: string, props: { open?: boolean; onClose?: () => void }) => {
      if (name === 'workspace.picker') latestClose = props.onClose
      return name === 'workspace.picker' && props.open ? <div role="menu">picker</div> : null
    }
    const baseProps = {
      t,
      useInput: (select: (state: InputState) => InputState) => select(inputState({ draft: 'hi', phase: 'plain' })),
      inputActions: { setDraft: vi.fn() } as never,
      sessionId: roomId,
      post: vi.fn(async () => {}),
      promptWithRoom: vi.fn(async () => {}),
      publish: vi.fn(async () => {}),
      branchInfo: vi.fn(async () => false),
      selectWorkspace,
      thinking: vi.fn(),
      useSessions: selectList(),
      renderFactorySlot: renderFactorySlot as never,
    }
    // Newly created ws-new not yet present in workspaceItems must NOT be cleared.
    const { rerender } = render(<PostButton
      {...baseProps}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', selectedWorkspaceId: 'ws-new', canCreateWorkspace: true })}
      useWorkspaceList={(select: (snapshot: typeof initialWorkspaces) => unknown) => select(initialWorkspaces)}
    /> as never)
    expect(selectWorkspace).not.toHaveBeenCalled()
    const wsBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'workspace.targetAria' })
    fireEvent.click(wsBtn)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(wsBtn)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(wsBtn)
    latestClose?.()
    await vi.waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    // With no workspaces and allowAdd=false, the workspace button is disabled so aria-expanded cannot stick.
    rerender(<PostButton
      {...baseProps}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', canCreateWorkspace: false })}
      useWorkspaceList={(select: (snapshot: typeof emptyWorkspaces) => unknown) => select(emptyWorkspaces)}
    /> as never)
    expect(wsBtn.disabled).toBe(true)
  })

  it('guards RoomBadge branch switch concurrency across session changes, handles errors/fallbacks, and disables empty non-add picker', async () => {
    const branchA = SessionId('child-a')
    const branchB = SessionId('child-b')
    const roomId = SessionId('room')
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [branchA, branchB] },
      ],
    }
    const emptyWorkspaces = { items: [] }
    const listFor = (activeId: SessionId, cwd?: string) => ({
      ids: [roomId, branchA, branchB],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: {} },
        [branchA]: { id: branchA, parentId: roomId, cwd, retainedBy: activeId === branchA ? { mainView: 1 } : {} },
        [branchB]: { id: branchB, parentId: roomId, cwd: '/fe', retainedBy: activeId === branchB ? { mainView: 1 } : {} },
      },
      phase: 'ready',
      projectionsBySession: {
        [roomId]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice'],
              children: { a: branchA, b: branchB },
              childOwners: { [branchA]: 'alice', [branchB]: 'alice' },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never)
    let rejectSwitchA!: (err: Error) => void
    const setBranchWorkspace = vi.fn(() => new Promise<{ workspaceId: string; cwd: string }>((_resolve, reject) => {
      rejectSwitchA = reject
    }))
    let latestClose: (() => void) | undefined
    const renderFactorySlot = (name: string, props: { open?: boolean; onPick?: (id: string) => void; onClose?: () => void }) => {
      if (name === 'workspace.picker') latestClose = props.onClose
      return name === 'workspace.picker' && props.open
        ? (
          <div role="menu">
            <button type="button" onClick={() => { props.onPick?.('ws-docs') }}>Pick Docs</button>
            <button type="button" onClick={() => { props.onPick?.('ws-fe') }}>Pick FE</button>
          </div>
        )
        : null
    }
    // 1. Unregistered cwd falls back to basenameOf(cwd) (stripping trailing slashes) and handles branchInfo rejection.
    const { rerender } = render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true, canCreateWorkspace: true })}
      useSessions={selectList(listFor(branchA, '/tmp/custom-repo///'))}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => { throw new Error('offline') })}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    const wsBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'workspace.branchAria' })
    expect(wsBtn.textContent).toBe('custom-repo')

    // 2. Start an in-flight switch on branchA, then switch mainSession to branchB before it settles.
    fireEvent.click(wsBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Pick Docs' }))
    expect(wsBtn.disabled).toBe(true)
    rerender(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true, canCreateWorkspace: true })}
      useSessions={selectList(listFor(branchB, '/fe'))}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
      renderFactorySlot={renderFactorySlot}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ roomId: 'room', actorId: 'model-a', ownerId: 'alice', cwd: '/fe', workspaceId: 'ws-fe' }))}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    // branchB is immediately interactive (not locked by branchA's in-flight request).
    expect(wsBtn.disabled).toBe(false)
    // Late rejection from branchA must not surface an error on branchB.
    rejectSwitchA(new Error('branch A failed'))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByText('branch A failed')).toBeNull()

    // 3. Picking the already-active workspace is a no-op; onClose closes menu; real failure on branchB surfaces error.
    setBranchWorkspace.mockClear()
    fireEvent.click(wsBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Pick FE' }))
    expect(setBranchWorkspace).not.toHaveBeenCalled()
    fireEvent.click(wsBtn)
    expect(screen.getByRole('menu')).toBeTruthy()
    latestClose?.()
    await vi.waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    setBranchWorkspace.mockRejectedValueOnce(new Error('switch boom'))
    fireEvent.click(wsBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Pick Docs' }))
    await vi.waitFor(() => { expect(screen.getByText('switch boom')).toBeTruthy() })

    // 4. Empty workspaces with allowAdd=false disables the button and falls back label when cwd is absent.
    rerender(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice', localAccounts: true, canCreateWorkspace: false })}
      useSessions={selectList(listFor(branchA, undefined))}
      useWorkspaceList={(select: (snapshot: typeof emptyWorkspaces) => unknown) => select(emptyWorkspaces)}
      renderFactorySlot={renderFactorySlot}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ roomId: 'room', actorId: 'model-a', ownerId: 'alice' }))}
      setBranchWorkspace={setBranchWorkspace}
    /> as never)
    expect(wsBtn.disabled).toBe(true)
    expect(wsBtn.textContent).toBe('workspace.branchLabel')
  })

  it('labels nested cross-workspace sub-branches even when targeting the root room workspace, and hides invisible branches', () => {
    const roomId = SessionId('room')
    const branchFe = SessionId('branch-fe')
    const subDocs = SessionId('sub-docs')
    const hiddenOther = SessionId('hidden-bob')
    const workspaces = {
      items: [
        { workspaceId: 'ws-docs', title: 'Docs', path: '/docs', sessionIds: [roomId, subDocs] },
        { workspaceId: 'ws-fe', title: 'Frontend', path: '/fe', sessionIds: [branchFe] },
      ],
    }
    const nestedList = {
      ids: [roomId, branchFe, subDocs],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: {} },
        [branchFe]: { id: branchFe, parentId: roomId, title: 'A 分叉 · Alice', retainedBy: { mainView: 1 } },
        [subDocs]: { id: subDocs, parentId: branchFe, title: 'B 分叉 · Alice', displayTitle: 'B 分叉 · Alice', retainedBy: {} },
      },
      phase: 'ready',
      projectionsBySession: {
        [branchFe]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice', 'bob'],
              children: { k: subDocs, o: hiddenOther },
              childOwners: { [subDocs]: 'alice', [hiddenOther]: 'bob' },
              childWorkspaces: { [subDocs]: 'ws-docs' },
              messageBranches: { '0': [subDocs, hiddenOther] },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    const { rerender } = render(<MessageView
      t={t}
      node={messageNode({ actorId: 'alice', name: 'Alice', kind: 'human', text: '@B check docs' })}
      openSession={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useRoomSessions={selectList(nestedList)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
    /> as never)
    expect(screen.getAllByRole('button', { name: 'branch.open' }).map(el => el.textContent))
      .toEqual(['B 分叉 · Alice · Docs'])

    // Root room legacy branch without recorded childWorkspaces still infers cross-workspace via sessionIds.
    const rootList = {
      ids: [roomId, branchFe],
      byId: {
        [roomId]: { id: roomId, title: 'Docs room', retainedBy: { mainView: 1 } },
        [branchFe]: { id: branchFe, parentId: roomId, title: 'A 分叉 · Alice', retainedBy: {} },
      },
      phase: 'ready',
      projectionsBySession: {
        [roomId]: {
          state: 'ready',
          error: null,
          values: {
            collaboration: {
              occupants: ['alice'],
              children: { k: branchFe },
              childOwners: { [branchFe]: 'alice' },
              messageBranches: { '0': [branchFe] },
              messages: [],
              watermarks: {},
            },
          },
        },
      },
    } as never
    rerender(<MessageView
      t={t}
      node={messageNode({ actorId: 'alice', name: 'Alice', kind: 'human', text: '@A legacy' })}
      openSession={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useRoomSessions={selectList(rootList)}
      useWorkspaceList={(select: (snapshot: typeof workspaces) => unknown) => select(workspaces)}
    /> as never)
    expect(screen.getAllByRole('button', { name: 'branch.open' }).map(el => el.textContent))
      .toEqual(['A 分叉 · Alice · Frontend'])
  })

  it('gates RoomThinkingView by owner and live child running state', () => {
    const childId = SessionId('child-1')
    const runningList = {
      ids: [childId],
      byId: {
        [childId]: { id: childId, running: true, retainedBy: {} },
      },
      phase: 'ready',
      projectionsBySession: {},
    } as never
    const idleList = {
      ids: [childId],
      byId: {
        [childId]: { id: childId, running: false, retainedBy: {} },
      },
      phase: 'ready',
      projectionsBySession: {},
    } as never
    const node = thinkingNode({ actorId: 'model-a', running: true, childSessionId: childId, ownerId: 'alice' } as never)
    const { rerender } = render(<ThinkingView
      t={t}
      node={node}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList(runningList)}
    /> as never)
    expect(screen.getByRole('status')).toBeTruthy()

    // Non-owner does not see someone else's private branch thinking indicator.
    rerender(<ThinkingView
      t={t}
      node={node}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob' })}
      useSessions={selectList(runningList)}
    /> as never)
    expect(screen.queryByRole('status')).toBeNull()

    // Once the child finishes running, the indicator disappears even if never published.
    rerender(<ThinkingView
      t={t}
      node={node}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList(idleList)}
    /> as never)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('hides leave button for solo room creator, disables send-with-room when unsigned, and hides publish on foreign branches', async () => {
    // Solo creator cannot leave their own room.
    const soloRoomId = SessionId('solo-room')
    const soloList = {
      ids: [soloRoomId],
      byId: { [soloRoomId]: { id: soloRoomId, retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {
        [soloRoomId]: {
          state: 'ready',
          error: null,
          values: { collaboration: { occupants: ['alice'], children: {} } },
        },
      },
    } as never
    render(<Badge
      t={t}
      selectHuman={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'alice' })}
      useSessions={selectList(soloList)}
      leave={vi.fn(async () => {})}
      removeOccupant={vi.fn(async () => {})}
    /> as never)
    expect(screen.queryByRole('button', { name: 'Leave room' })).toBeNull()
    cleanup()

    // Unsigned user cannot click Send with room.
    renderPost({ selectedHumanId: undefined, draft: 'hello' })
    expect((screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()

    // Admin viewing another human's branch sees no publish or room-post controls.
    render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello' }))}
      inputActions={{ setDraft: vi.fn() } as never}
      sessionId={SessionId('alice-branch')}
      post={vi.fn(async () => undefined)}
      promptWithRoom={vi.fn(async () => undefined)}
      publish={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ branch: true, owned: false }))}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob' })}
      useSessions={selectList()}
    /> as never)
    await vi.waitFor(() => {
      expect(screen.queryByRole('button')).toBeNull()
    })
    cleanup()

    // Admin viewing another human's branch sees no per-reply publish button.
    render(<PublishAction
      t={t}
      messageId="msg-7"
      sessionId={SessionId('alice-branch')}
      publishReply={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ branch: true, ownReply: true, owned: false }))}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob' })}
      useSessions={selectList()}
    /> as never)
    await vi.waitFor(() => {
      expect(screen.queryByRole('button')).toBeNull()
    })
    cleanup()

    // Admin viewing a room they do not occupy has post and send-with-room disabled.
    const foreignRoomId = SessionId('foreign-room')
    const foreignRoomList = {
      ids: [foreignRoomId],
      byId: { [foreignRoomId]: { id: foreignRoomId, retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {
        [foreignRoomId]: {
          state: 'ready',
          error: null,
          values: { collaboration: { occupants: ['alice'], children: {} } },
        },
      },
    } as never
    render(<PostButton
      t={t}
      useInput={(select: (state: InputState) => InputState) => select(inputState({ draft: 'hello' }))}
      inputActions={{ setDraft: vi.fn() } as never}
      sessionId={foreignRoomId}
      post={vi.fn(async () => undefined)}
      promptWithRoom={vi.fn(async () => undefined)}
      publish={vi.fn(async () => {})}
      branchInfo={vi.fn(async () => ({ branch: false, owned: false }))}
      thinking={vi.fn()}
      useActors={selectRoster({ actors: humans, selectedHumanId: 'bob' })}
      useSessions={selectList(foreignRoomList)}
    /> as never)
    expect((screen.getByRole('button', { name: 'Post the draft to the collaboration room' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: "Send the draft and room transcript to this conversation's model" }) as HTMLButtonElement).disabled).toBe(true)
  })
})
