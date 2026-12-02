import { memo } from 'react'
import { IconThinkOutlineRegular, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ActorRosterSnapshot } from './actor-roster.ts'
import { occupantName } from './actor-roster.ts'
import { NS } from './locales.ts'
import css from './RoomThinkingView.module.css'

const EMPTY_SESSIONS: SessionListState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
const emptySessionsHook = <T,>(select: (state: SessionListState) => T): T => select(EMPTY_SESSIONS)

/** Injected roster and Session list used to label and gate the thinking row. */
export interface RoomThinkingInjected {
  hooks: {
    actors: HostObservable<ActorRosterSnapshot>
    sessions?: HostObservable<SessionListState>
  }
}

/** Full props of one collaboration-room thinking Chat row. */
export type RoomThinkingViewProps =
  PropsRuntime<'conversation.chat.node', 'collaboration-thinking'>
  & Omit<InjectFace<RoomThinkingInjected>, 'useSessions'>
  & Partial<Pick<InjectFace<RoomThinkingInjected>, 'useSessions'>>
  & PropsLocale<typeof NS>

/** Deep-diving shimmer for one invoked AI child while that branch is actively running. */
export const RoomThinkingView = memo(function RoomThinkingView({
  node, t, useActors, useSessions,
}: RoomThinkingViewProps) {
  const name = useActors(snapshot => occupantName(snapshot, node.data.actorId))
  const selectedHumanId = useActors(snapshot => snapshot.selectedHumanId)
  const sessionsHook = useSessions ?? emptySessionsHook
  const childRunning = sessionsHook((list) => {
    const childId = node.data.childSessionId
    if (childId === undefined) return true
    return list.byId[childId as SessionId]?.running === true
  })
  if (node.data.ownerId !== undefined && node.data.ownerId !== selectedHumanId) return null
  if (useSessions !== undefined && node.data.childSessionId !== undefined && !childRunning) return null
  return (
    <div
      className={css.running}
      data-chat-running
      data-side="ai"
      role="status"
      aria-live="polite"
      aria-label={t('thinking.aria', { name })}
    >
      <span className={css.content}>
        <IconThinkOutlineRegular size={16} />
        <TextShimmer active className={css.text}>{t('thinking')}</TextShimmer>
      </span>
    </div>
  )
})
