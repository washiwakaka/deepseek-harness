import { useEffect, useRef, useState } from 'react'
import {
  IconChevronDownOutlineRegular, IconFolderCloseRegular, IconSendOutlineRegular, IconUsersOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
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

/** Branch status returned to the composer action bar. */
export type RoomPostBranchInfo = boolean | { readonly branch: boolean; readonly owned: boolean }

/** Injected post of the current Session's trimmed composer draft as the selected test human. */
export interface RoomPostInjected {
  sessionId: string
  post: (text: string, mentions: readonly string[]) => Promise<string | undefined>
  promptWithRoom: (text: string, mentions: readonly string[]) => Promise<string | undefined>
  publish: () => Promise<void>
  branchInfo: (sessionId: string) => Promise<RoomPostBranchInfo>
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
  & Partial<PropsRenderFactories>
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
  useActors, useSessions, useWorkspaceList = emptyWorkspacesHook, renderFactorySlot, t,
}: RoomPostButtonProps) {
  const draft = useInput(s => s.draft)
  const phase = useInput(s => s.phase)
  const occurrences = useInput(s => s.occurrences ?? [])
  const mentionModels = useActors(snapshot => snapshot.mentionModels ?? [])
  const humans = useActors(snapshot => snapshot.actors.filter(actor => actor.kind === 'human'))
  const selectedHumanId = useActors(snapshot => snapshot.selectedHumanId)
  const selectedWorkspaceId = useActors(snapshot => snapshot.selectedWorkspaceId)
  const canCreateWorkspace = useActors(snapshot => snapshot.canCreateWorkspace !== false)
  const workspaceItems = useWorkspaceList(snapshot => snapshot.items)
  const roomWorkspace = workspaceItems.find(item => item.sessionIds.includes(sessionId))
  const selectedWorkspace = selectedWorkspaceId === undefined
    ? undefined
    : workspaceItems.find(item => item.workspaceId === selectedWorkspaceId)
  const activeWorkspace = selectedWorkspace ?? roomWorkspace
  const isCustomWorkspace = selectedWorkspace !== undefined
    && selectedWorkspace.workspaceId !== roomWorkspace?.workspaceId
  const seenSelectedWorkspace = useRef<string | undefined>(undefined)
  const workspaceAnchor = useRef<HTMLButtonElement>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setPickerOpen(false)
    setError(null)
    seenSelectedWorkspace.current = undefined
  }, [sessionId])
  useEffect(() => {
    if (selectedWorkspaceId === undefined) {
      seenSelectedWorkspace.current = undefined
      return
    }
    if (selectedWorkspace !== undefined) {
      seenSelectedWorkspace.current = selectedWorkspace.workspaceId
      return
    }
    if (selectWorkspace !== undefined && seenSelectedWorkspace.current === selectedWorkspaceId) {
      seenSelectedWorkspace.current = undefined
      selectWorkspace(undefined)
    }
  }, [selectWorkspace, selectedWorkspace, selectedWorkspaceId])
  const mentions = roomMentionIds(occurrences, [
    ...humans.map(human => human.id).filter(id => id !== selectedHumanId),
    ...mentionModels.map(model => model.id),
  ])
  const remembered = useActors(snapshot => snapshot.branchIds?.includes(sessionId) === true)
  const listed = useSessions(list => isOwnedBranch(selectedHumanId, list, sessionId))
  const nested = useSessions(list => isNestedBranch(list, sessionId))
  const readOnlyRoom = useSessions((list) => {
    if (selectedHumanId === undefined) return false
    const values = list.projectionsBySession[sessionId as keyof typeof list.projectionsBySession]?.values as
      | { readonly collaboration?: { readonly occupants?: readonly string[] } }
      | undefined
    const occupants = values?.collaboration?.occupants
    return occupants !== undefined && occupants.length > 0 && !occupants.includes(selectedHumanId)
  })
  const [queriedBranch, setQueriedBranch] = useState<{ branch: boolean; owned: boolean }>({ branch: false, owned: false })
  useEffect(() => {
    setQueriedBranch({ branch: false, owned: false })
    if (remembered || listed) return
    let cancelled = false
    void branchInfo(sessionId).then((result) => {
      if (cancelled) return
      const normalized = typeof result === 'boolean' ? { branch: result, owned: result } : result
      if (normalized.branch) setQueriedBranch(normalized)
    }, () => {})
    return () => { cancelled = true }
  }, [branchInfo, sessionId, remembered, listed, selectedHumanId])
  const onBranch = remembered || listed || queriedBranch.owned
  const onForeignBranch = queriedBranch.branch && !onBranch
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
  const workspaceDisabled = busy || selectedHumanId === undefined || readOnlyRoom || (!canCreateWorkspace && workspaceItems.length === 0)
  const postDisabled = busy || text === '' || selectedHumanId === undefined || readOnlyRoom
  const promptDisabled = busy || text === '' || selectedHumanId === undefined || readOnlyRoom
  useEffect(() => {
    if (workspaceDisabled) setPickerOpen(false)
  }, [workspaceDisabled])
  if (onForeignBranch) return null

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
          {selectWorkspace !== undefined && renderFactorySlot !== undefined && (
            <>
              <button
                ref={workspaceAnchor}
                type="button"
                className={css.workspace}
                data-custom={isCustomWorkspace ? 'true' : undefined}
                aria-label={t('workspace.targetAria')}
                aria-haspopup="menu"
                aria-expanded={pickerOpen}
                title={activeWorkspace?.path}
                disabled={workspaceDisabled}
                onClick={() => { setPickerOpen(open => !open) }}
              >
                <IconFolderCloseRegular size={14} />
                <span className={css.workspaceTitle}>
                  {activeWorkspace?.title ?? t('workspace.followRoom')}
                </span>
                <IconChevronDownOutlineRegular size={12} />
              </button>
              {renderFactorySlot('workspace.picker', {
                open: pickerOpen,
                anchorRef: workspaceAnchor,
                allowAdd: canCreateWorkspace,
                selectedId: (selectedWorkspace?.workspaceId ?? roomWorkspace?.workspaceId) as WorkspaceId | undefined,
                onPick: (pickedId) => {
                  setPickerOpen(false)
                  selectWorkspace(
                    roomWorkspace !== undefined && pickedId === roomWorkspace.workspaceId
                      ? undefined
                      : pickedId,
                  )
                },
                onClose: () => { setPickerOpen(false) },
              })}
            </>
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
