import { memo, useMemo } from 'react'
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ActorRosterSnapshot, CollaborationWorkspaceSnapshot } from './actor-roster.ts'
import { NS } from './locales.ts'
import { roomMessageSide } from './message-side.ts'
import { isRoomSession } from './visibility.ts'
import css from './RoomMessageView.module.css'

const EMPTY_SESSIONS: SessionListState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
const emptySessionsHook = <T,>(select: (state: SessionListState) => T): T => select(EMPTY_SESSIONS)
const EMPTY_WORKSPACES: CollaborationWorkspaceSnapshot = { items: [] }
const emptyWorkspacesHook = <T,>(select: (snapshot: CollaborationWorkspaceSnapshot) => T): T => select(EMPTY_WORKSPACES)

/** Injected test-human selection and branch navigation hooks used to place room lines. */
export interface RoomMessageInjected {
  openSession?: (sessionId: SessionId) => void
  hooks: {
    actors: HostObservable<ActorRosterSnapshot>
    roomSessions: HostObservable<SessionListState>
    workspaceList: HostObservable<CollaborationWorkspaceSnapshot>
  }
}

/** Full props of one collaboration-room Chat row. */
export type RoomMessageViewProps =
  PropsRuntime<'conversation.chat.node', 'collaboration-message'>
  & Omit<InjectFace<RoomMessageInjected>, 'useRoomSessions' | 'useWorkspaceList'>
  & Partial<Pick<InjectFace<RoomMessageInjected>, 'useRoomSessions' | 'useWorkspaceList'>>
  & PropsLocale<typeof NS>

/** Avatar palette slot for one actor: stable across renders and sessions. */
function avatarTone(actorId: string): number {
  let hash = 0
  for (let i = 0; i < actorId.length; i++) hash = (hash * 31 + actorId.charCodeAt(i)) >>> 0
  return hash % 4
}

interface MessageBranchChip {
  readonly sessionId: SessionId
  readonly label: string
}

interface MessageCollaborationProjection {
  readonly childOwners?: Readonly<Record<string, string>>
  readonly childWorkspaces?: Readonly<Record<string, string>>
  readonly messageBranches?: Readonly<Record<string, readonly string[]>>
}

function branchesForMessage(
  list: SessionListState,
  workspaces: CollaborationWorkspaceSnapshot,
  anchorSeq: number,
  selectedHumanId: string | undefined,
): readonly MessageBranchChip[] {
  const current = Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
  if (current === undefined) return []
  const values = list.projectionsBySession[current.id]?.values as
    | { readonly collaboration?: MessageCollaborationProjection }
    | undefined
  const ids = values?.collaboration?.messageBranches?.[String(anchorSeq)]
  if (ids === undefined || ids.length === 0) return []
  const isRootRoom = current.parentId === undefined && isRoomSession(list, current.id)
  const referenceSessionId = isRootRoom ? current.id : current.parentId
  const baseWsId = referenceSessionId === undefined
    ? undefined
    : workspaces.items.find(item => item.sessionIds.includes(referenceSessionId))?.workspaceId
  const chips: MessageBranchChip[] = []
  for (const rawId of ids) {
    const id = rawId as SessionId
    if (id === current.id) continue
    const row = list.byId[id]
    const owner = values?.collaboration?.childOwners?.[id]
    const visible = row !== undefined || (selectedHumanId !== undefined && owner === selectedHumanId)
    if (!visible) continue
    const baseTitle = row?.displayTitle || row?.title || rawId
    const recordedWsId = values?.collaboration?.childWorkspaces?.[id]
    const fallbackWsId = recordedWsId === undefined && isRootRoom
      ? workspaces.items.find(item => item.sessionIds.includes(id))?.workspaceId
      : undefined
    const effectiveWsId = recordedWsId ?? (fallbackWsId !== baseWsId ? fallbackWsId : undefined)
    const targetWs = effectiveWsId === undefined
      ? undefined
      : workspaces.items.find(item => item.workspaceId === effectiveWsId)
    chips.push({
      sessionId: id,
      label: targetWs === undefined ? baseTitle : `${baseTitle} · ${targetWs.title}`,
    })
  }
  return chips
}

/** Name and text of one durable room line, placed against the selected test human. */
export const RoomMessageView = memo(function RoomMessageView({
  node, t, openSession,
  useActors, useRoomSessions = emptySessionsHook, useWorkspaceList = emptyWorkspacesHook,
}: RoomMessageViewProps) {
  const selectedHumanId = useActors(snapshot => snapshot.selectedHumanId)
  const sessions = useRoomSessions(state => state)
  const workspaces = useWorkspaceList(snapshot => snapshot)
  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel: t('copy'),
      copiedLabel: t('copied'),
      toolbarLabels: {
        codeLabel: t('codeBlock.title'),
        wrapLabel: t('codeBlock.wrap'),
        unwrapLabel: t('codeBlock.unwrap'),
      },
    },
    footnotes: t('markdown.footnotes'),
  }), [t])
  const side = roomMessageSide(node.data.kind, node.data.actorId, selectedHumanId)
  const initial = [...node.data.name.trim()][0] ?? ''
  const branches = openSession === undefined
    ? []
    : branchesForMessage(sessions, workspaces, node.anchorSeq, selectedHumanId)
  return (
    <div className={css.wrap} data-side={side}>
      <div className={css.avatar} data-tone={avatarTone(node.data.actorId)} aria-hidden="true">
        {initial}
      </div>
      <div
        className={css.row}
        data-kind={node.data.kind}
        role="group"
        aria-label={t('message.aria', { name: node.data.name })}
      >
        <div className={css.head}>
          <span className={css.name}>{node.data.name}</span>
          {node.data.kind === 'ai' ? <span className={css.badge}>{t('message.ai')}</span> : null}
        </div>
        <div className={css.bubble}>
          {node.data.kind === 'ai' ? (
            <div className={css.markdown}>
              <MarkdownText text={node.data.text} labels={markdownLabels} />
            </div>
          ) : (
            <div className={css.text}>{node.data.text}</div>
          )}
          {node.data.kind === 'ai' ? (
            <div className={css.from}>{t('message.from', { name: node.data.name })}</div>
          ) : null}
        </div>
        {branches.length > 0 && openSession !== undefined ? (
          <div className={css.branches}>
            {branches.map(branch => (
              <button
                key={branch.sessionId}
                type="button"
                className={css.branchChip}
                aria-label={t('branch.open', { label: branch.label })}
                onClick={() => { openSession(branch.sessionId) }}
              >
                {branch.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
})
