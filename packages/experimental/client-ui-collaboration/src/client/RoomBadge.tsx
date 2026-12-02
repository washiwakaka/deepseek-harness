import { useEffect, useRef, useState } from 'react'
import {
  IconChevronDownOutlineRegular, IconFolderCloseRegular, IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { ActorRosterSnapshot, CollaborationWorkspaceSnapshot } from './actor-roster.ts'
import { occupantName } from './actor-roster.ts'
import { isOwnedBranch, isRoomSession } from './visibility.ts'
import { NS } from './locales.ts'
import css from './RoomBadge.module.css'

const EMPTY_WORKSPACES: CollaborationWorkspaceSnapshot = { items: [] }
const emptyWorkspacesHook = <T,>(select: (snapshot: CollaborationWorkspaceSnapshot) => T): T => select(EMPTY_WORKSPACES)

/** Branch metadata queried for the active mainView Session. */
export interface RoomBadgeBranchInfo {
  readonly roomId: string
  readonly actorId: string
  readonly ownerId?: string
  readonly cwd?: string
  readonly workspaceId?: string
}

/** Injected Host occupant roster from `listActors`. */
export interface RoomBadgeInjected {
  selectHuman: (id: string) => void
  leave: (sessionId: string) => Promise<void>
  removeOccupant: (sessionId: string, targetId: string) => Promise<void>
  branchInfo?: (sessionId: string) => Promise<RoomBadgeBranchInfo | undefined>
  setBranchWorkspace?: (sessionId: string, workspaceId: string) => Promise<{ workspaceId: string; cwd: string } | undefined>
  hooks: {
    actors: HostObservable<ActorRosterSnapshot>
    sessions: HostObservable<SessionListState>
    workspaceList: HostObservable<CollaborationWorkspaceSnapshot>
  }
}

/** Full props of the collaboration-room header leading control. */
export type RoomBadgeProps =
  PropsRuntime<'conversation.header.leading'>
  & Partial<PropsRenderFactories>
  & Omit<InjectFace<RoomBadgeInjected>, 'useWorkspaceList'>
  & Partial<Pick<InjectFace<RoomBadgeInjected>, 'useWorkspaceList'>>
  & PropsLocale<typeof NS>

interface RoomOccupants {
  readonly sessionId: string
  readonly occupants: readonly string[]
}

interface MainSessionSummary {
  readonly id: string
  readonly cwd?: string
  readonly workingDirectory?: string
  readonly ownedBranch: boolean
}

function occupantsOf(list: SessionListState): RoomOccupants | undefined {
  const current = Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
  if (current === undefined) return undefined
  if (current.parentId !== undefined || !isRoomSession(list, current.id)) return undefined
  const values = list.projectionsBySession[current.id]?.values as
    | { collaboration?: { occupants?: readonly string[] } }
    | undefined
  const occupants = values?.collaboration?.occupants
  if (occupants === undefined || occupants.length === 0) return undefined
  return { sessionId: current.id, occupants }
}

function mainSessionOf(
  list: SessionListState,
  selectedHumanId: string | undefined,
): MainSessionSummary | undefined {
  const current = Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
  if (current === undefined) return undefined
  const values = list.projectionsBySession[current.id]?.values as
    | { workingDirectory?: string }
    | undefined
  return {
    id: current.id,
    ...current.cwd === undefined ? {} : { cwd: current.cwd },
    ...typeof values?.workingDirectory === 'string' ? { workingDirectory: values.workingDirectory } : {},
    ownedBranch: isOwnedBranch(selectedHumanId, list, current.id),
  }
}

function basenameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, '')
  const parts = trimmed.split(/[\\/]/u)
  return parts.at(-1) || path
}

/** Marker that the overlay loaded, plus the Config human switch, room members, and branch workspace switcher. */
export function RoomBadge({
  t, selectHuman, leave, removeOccupant, branchInfo, setBranchWorkspace,
  useActors, useSessions, useWorkspaceList = emptyWorkspacesHook, renderFactorySlot,
}: RoomBadgeProps) {
  const actors = useActors(snapshot => snapshot.actors)
  const snapshot = useActors(value => value)
  const selectedHumanId = useActors(value => value.selectedHumanId)
  const localAccounts = useActors(value => value.localAccounts)
  const branchIds = useActors(value => value.branchIds ?? [])
  const canCreateWorkspace = useActors(value => value.canCreateWorkspace !== false)
  const room = useSessions(list => occupantsOf(list))
  const mainSession = useSessions(list => mainSessionOf(list, selectedHumanId))
  const workspaceItems = useWorkspaceList(value => value.items)
  const [error, setError] = useState<string | null>(null)
  const [queriedBranch, setQueriedBranch] = useState<{
    sessionId: string
    info: RoomBadgeBranchInfo | undefined
  } | null>(null)
  const [switchedWorkspace, setSwitchedWorkspace] = useState<{
    sessionId: string
    workspaceId: string
    cwd: string
  } | null>(null)
  const [switching, setSwitching] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const workspaceAnchor = useRef<HTMLButtonElement>(null)
  const switchSeqRef = useRef(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const mainSessionId = mainSession?.id
  const rememberedBranch = mainSessionId !== undefined && branchIds.includes(mainSessionId)
  const canOpenWorkspacePicker = canCreateWorkspace || workspaceItems.length > 0
  useEffect(() => {
    if (!canOpenWorkspacePicker) setPickerOpen(false)
  }, [canOpenWorkspacePicker])
  useEffect(() => {
    switchSeqRef.current += 1
    setSwitching(false)
    setError(null)
    setPickerOpen(false)
    setSwitchedWorkspace(null)
    if (mainSessionId === undefined || selectedHumanId === undefined || branchInfo === undefined) {
      setQueriedBranch(null)
      return
    }
    let cancelled = false
    void branchInfo(mainSessionId).then((info) => {
      if (!cancelled) setQueriedBranch({ sessionId: mainSessionId, info })
    }, () => {
      if (!cancelled) setQueriedBranch({ sessionId: mainSessionId, info: undefined })
    })
    return () => { cancelled = true }
  }, [branchInfo, mainSessionId, selectedHumanId])
  const liveBranchInfo = queriedBranch !== null && queriedBranch.sessionId === mainSessionId
    ? queriedBranch.info
    : undefined
  const liveBranchOwned = liveBranchInfo !== undefined
    && (liveBranchInfo.ownerId === undefined
      ? mainSession?.ownedBranch === true || rememberedBranch
      : liveBranchInfo.ownerId === selectedHumanId)
  const onOwnedBranch = mainSessionId !== undefined
    && selectedHumanId !== undefined
    && (mainSession?.ownedBranch === true || rememberedBranch || liveBranchOwned)
  const onAnyBranch = onOwnedBranch || liveBranchInfo !== undefined
  const activeOverride = switchedWorkspace !== null && switchedWorkspace.sessionId === mainSessionId
    ? switchedWorkspace
    : undefined
  const activeCwd = activeOverride?.cwd
    ?? liveBranchInfo?.cwd
    ?? mainSession?.workingDirectory
    ?? mainSession?.cwd
  const activeWorkspaceId = activeOverride?.workspaceId
    ?? liveBranchInfo?.workspaceId
    ?? (activeCwd !== undefined
      ? workspaceItems.find(item => item.path === activeCwd)?.workspaceId
      : mainSessionId === undefined
        ? undefined
        : workspaceItems.find(item => item.sessionIds.includes(mainSessionId))?.workspaceId)
  const humans = actors.filter(actor => actor.kind === 'human')
  const fallbackHumanId = humans[0]?.id
  const signed = humans.find(human => human.id === selectedHumanId)
  const names = actors.map(actor => actor.name).join(' · ')
  const memberNames = room?.occupants.map(id => occupantName(snapshot, id)) ?? []
  const isCreator = room !== undefined && room.occupants[0] === selectedHumanId
  const isOccupant = room !== undefined && selectedHumanId !== undefined && room.occupants.includes(selectedHumanId)
  const canLeave = isOccupant && (!isCreator || room.occupants.length === 1)
  const run = (action: () => Promise<void>): void => {
    setError(null)
    void action().then(() => {}, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : t('send.failed'))
    })
  }
  const switchWorkspace = (nextWorkspaceId: string): void => {
    if (mainSessionId === undefined || setBranchWorkspace === undefined || nextWorkspaceId === '' || nextWorkspaceId === activeWorkspaceId) {
      return
    }
    const seq = ++switchSeqRef.current
    const targetSessionId = mainSessionId
    setSwitching(true)
    setError(null)
    void setBranchWorkspace(targetSessionId, nextWorkspaceId).then((moved) => {
      if (!alive.current || switchSeqRef.current !== seq) return
      setSwitching(false)
      if (moved !== undefined) {
        setSwitchedWorkspace({ sessionId: targetSessionId, workspaceId: moved.workspaceId, cwd: moved.cwd })
      }
    }, (reason: unknown) => {
      if (!alive.current || switchSeqRef.current !== seq) return
      setSwitching(false)
      const remote = remoteErrorOf(reason)
      setError(remote?.message ?? (reason instanceof Error ? reason.message : t('workspace.switchFailed')))
    })
  }
  return (
    <span className={css.badge} role="status" aria-label={names === '' ? t('badge') : t('roster.aria', { names })}>
      <IconUsersOutlineRegular size={14} />
      <span className={css.label}>{t('badge')}</span>
      {localAccounts
        ? signed === undefined ? null : <span className={css.who}>{signed.name}</span>
        : fallbackHumanId === undefined ? null : (
          <select
            className={css.actor}
            aria-label={t('actor.aria')}
            value={selectedHumanId ?? fallbackHumanId}
            onChange={(event) => { selectHuman(event.target.value) }}
          >
            {humans.map(human => (
              <option key={human.id} value={human.id}>{human.name}</option>
            ))}
          </select>
        )}
      {onOwnedBranch && setBranchWorkspace !== undefined && renderFactorySlot !== undefined && (
        <span className={css.workspaceSwitch}>
          <span className={css.workspaceLabel}>{t('workspace.branchLabel')}</span>
          <button
            ref={workspaceAnchor}
            type="button"
            className={css.workspace}
            aria-label={t('workspace.branchAria')}
            aria-haspopup="menu"
            aria-expanded={pickerOpen}
            title={activeCwd}
            disabled={switching || !canOpenWorkspacePicker}
            onClick={() => { setPickerOpen(open => !open) }}
          >
            <IconFolderCloseRegular size={13} />
            <span className={css.workspaceTitle}>
              {workspaceItems.find(item => item.workspaceId === activeWorkspaceId)?.title
                ?? (activeCwd === undefined ? t('workspace.branchLabel') : basenameOf(activeCwd))}
            </span>
            <IconChevronDownOutlineRegular size={12} />
          </button>
          {renderFactorySlot('workspace.picker', {
            open: pickerOpen,
            anchorRef: workspaceAnchor,
            allowAdd: canCreateWorkspace,
            selectedId: activeWorkspaceId as WorkspaceId | undefined,
            onPick: (pickedId) => {
              setPickerOpen(false)
              switchWorkspace(pickedId)
            },
            onClose: () => { setPickerOpen(false) },
          })}
        </span>
      )}
      {room !== undefined && !onAnyBranch && (
        <span className={css.members} aria-label={t('occupants.aria', { names: memberNames.join(' · ') })}>
          {room.occupants.map(id => (
            <span key={id} className={css.member}>
              {occupantName(snapshot, id)}
              {isCreator && id !== selectedHumanId && (
                <button
                  type="button"
                  className={css.mini}
                  aria-label={t('occupants.remove', { name: occupantName(snapshot, id) })}
                  onClick={() => { run(() => removeOccupant(room.sessionId, id)) }}
                >
                  ×
                </button>
              )}
            </span>
          ))}
          {canLeave && (
            <button
              type="button"
              className={css.mini}
              onClick={() => { run(() => leave(room.sessionId)) }}
            >
              {t('occupants.leave')}
            </button>
          )}
        </span>
      )}
      {error !== null && <span className={css.error} role="status">{error}</span>}
    </span>
  )
}
