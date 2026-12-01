import { useEffect, useRef, useState } from 'react'
import { IconSendOutlineRegular, IconUsersOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ActorRosterSnapshot, CollaborationWorkspaceSnapshot } from './actor-roster.ts'
import { roomMentionIds } from './mention-source.ts'
import { isNoHumanPostError } from './post-draft.ts'
import { isNestedBranch, isOwnedBranch } from './visibility.ts'
import { NS } from './locales.ts'
import css from './RoomPostButton.module.css'

const EMPTY_WORKSPACES: CollaborationWorkspaceSnapshot = { items: [] }
const emptyWorkspacesHook = <T,>(select: (snapshot: CollaborationWorkspaceSnapshot) => T): T => select(EMPTY_WORKSPACES)

/** Injected post of the current Session's trimmed composer draft as the selected test human. */
export interface RoomPostInjected {
  sessionId: string
  post: (text: string, mentions: readonly string[]) => Promise<string | undefined>
  promptWithRoom: (text: string, mentions: readonly string[]) => Promise<string | undefined>
  publish: () => Promise<void>
  branchInfo: (sessionId: string) => Promise<boolean>
  selectWorkspace?: (workspaceId: string | undefined) => void
  thinking: (value: boolean) => void
  hooks: {
    actors: HostObservable<ActorRosterSnapshot>
    sessions: HostObservable<SessionListState>
    workspaceList: HostObservable<CollaborationWorkspaceSnapshot>
  }
}

/** Full props of the compact room-post control before the composer Send button. */
export type RoomPostButtonProps =
  PropsRuntime<'conversation.input.right'>
  & Omit<InjectFace<RoomPostInjected>, 'useWorkspaceList'>
  & Partial<Pick<InjectFace<RoomPostInjected>, 'useWorkspaceList'>>
  & PropsLocale<typeof NS>

/**
 * Localized failure copy for a room post or send-with-room rejection.
 * @param reason - rejection from the Remote helper.
 * @param t - collaboration-room locale binder.
 */
function sendErrorCopy(reason: unknown, t: RoomPostButtonProps['t']): string {
  if (isNoHumanPostError(reason)) return t('send.noHuman')
  const remote = remoteErrorOf(reason)
  if (remote !== undefined) return remote.message
  return reason instanceof Error ? reason.message : t('send.failed')
}

/**
 * Posts the composer draft through the collaboration Remote, or admits room context then followups.
 */
export function RoomPostButton({
  useInput, inputActions, sessionId, post, promptWithRoom, publish, branchInfo, selectWorkspace, thinking,
  useActors, useSessions, useWorkspaceList = emptyWorkspacesHook, t,
}: RoomPostButtonProps) {
  const draft = useInput(s => s.draft)
  const phase = useInput(s => s.phase)
  const occurrences = useInput(s => s.occurrences ?? [])
  const mentionModels = useActors(snapshot => snapshot.mentionModels ?? [])
  const humans = useActors(snapshot => snapshot.actors.filter(actor => actor.kind === 'human'))
  const selectedHumanId = useActors(snapshot => snapshot.selectedHumanId)
  const selectedWorkspaceId = useActors(snapshot => snapshot.selectedWorkspaceId)
  const workspaceItems = useWorkspaceList(snapshot => snapshot.items)
  const roomWorkspace = workspaceItems.find(item => item.sessionIds.includes(sessionId))
  const otherWorkspaces = roomWorkspace === undefined
    ? workspaceItems
    : workspaceItems.filter(item => item.workspaceId !== roomWorkspace.workspaceId)
  const mentions = roomMentionIds(occurrences, [
    ...humans.map(human => human.id).filter(id => id !== selectedHumanId),
    ...mentionModels.map(model => model.id),
  ])
  const remembered = useActors(snapshot => snapshot.branchIds?.includes(sessionId) === true)
  const listed = useSessions(list => isOwnedBranch(selectedHumanId, list, sessionId))
  const nested = useSessions(list => isNestedBranch(list, sessionId))
  const [queriedBranch, setQueriedBranch] = useState(false)
  useEffect(() => {
    setQueriedBranch(false)
    if (remembered || listed) return
    let cancelled = false
    void branchInfo(sessionId).then((isBranch) => {
      if (!cancelled && isBranch) setQueriedBranch(true)
    }, () => {})
    return () => { cancelled = true }
  }, [branchInfo, sessionId, remembered, listed])
  const onBranch = remembered || listed || queriedBranch
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      thinking(false)
    }
  }, [thinking])
  const text = draft.trim()
  const busy = sending || phase !== 'plain'
  const postDisabled = busy || text === '' || selectedHumanId === undefined
  const promptDisabled = busy || text === ''

  const finish = (action: () => Promise<string | void>): void => {
    setSending(true)
    thinking(true)
    setError(null)
    void action().then((warning) => {
      thinking(false)
      if (!alive.current) return
      setSending(false)
      inputActions.setDraft('')
      if (typeof warning === 'string' && warning !== '') setError(warning)
    }, (reason: unknown) => {
      thinking(false)
      if (!alive.current) return
      setSending(false)
      setError(sendErrorCopy(reason, t))
    })
  }

  return (
    <span className={css.wrap}>
      {onBranch ? (
        <Tooltip label={t(nested ? 'publish.branchAria' : 'publish.aria')} side="top" delayMs={500} disabled={sending}>
          <button
            type="button"
            className={css.button}
            aria-label={t(nested ? 'publish.branchAria' : 'publish.aria')}
            aria-busy={sending}
            disabled={sending}
            onClick={() => { finish(() => publish()) }}
          >
            <span className={css.label}>{t(nested ? 'publish.branch' : 'publish')}</span>
          </button>
        </Tooltip>
      ) : (
        <>
          {selectWorkspace !== undefined && workspaceItems.length > 1 && otherWorkspaces.length > 0 && (
            <select
              className={css.workspace}
              aria-label={t('workspace.targetAria')}
              value={selectedWorkspaceId ?? ''}
              disabled={busy}
              onChange={(event) => {
                selectWorkspace(event.target.value === '' ? undefined : event.target.value)
              }}
            >
              <option value="">
                {roomWorkspace === undefined
                  ? t('workspace.followRoom')
                  : `${t('workspace.followRoom')} (${roomWorkspace.title})`}
              </option>
              {otherWorkspaces.map(workspace => (
                <option key={workspace.workspaceId} value={workspace.workspaceId}>
                  {workspace.title}
                </option>
              ))}
            </select>
          )}
          <Tooltip label={t('send.aria')} side="top" delayMs={500} disabled={postDisabled}>
            <button
              type="button"
              className={css.button}
              aria-label={t('send.aria')}
              aria-busy={sending}
              disabled={postDisabled}
              onClick={() => { finish(() => post(text, mentions)) }}
            >
              <IconUsersOutlineRegular size={14} />
              <span className={css.label}>{t('send')}</span>
            </button>
          </Tooltip>
          <Tooltip label={t('prompt.aria')} side="top" delayMs={500} disabled={promptDisabled}>
            <button
              type="button"
              className={css.button}
              aria-label={t('prompt.aria')}
              aria-busy={sending}
              disabled={promptDisabled}
              onClick={() => { finish(() => promptWithRoom(text, mentions)) }}
            >
              <IconSendOutlineRegular size={14} />
              <span className={css.label}>{t('prompt')}</span>
            </button>
          </Tooltip>
        </>
      )}
      {error !== null && <span className={css.error} role="status">{error}</span>}
    </span>
  )
}
