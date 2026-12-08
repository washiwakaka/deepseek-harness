/**
 * Sidebar footer trigger, modal dialog for pairing local developer devices,
 * dual-mode workspace creator, and compact session-row device status badge.
 * @module @deepseek-ai/dsh-experimental-client-ui-device/client/DevicePanel
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconGlobeOutlineRegular,
  IconHubOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  Modal,
  SegmentedTabs,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {
  CloudWorkspaceResult,
  CreateDeviceWorkspaceRequest,
  DeviceBrowseEntryRow,
  DeviceBrowseResultRow,
  DevicePairingCodeResult,
  DeviceWorkspaceBindingRow,
} from '@deepseek-ai/dsh-experimental-api-device/types'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { NS, type DeviceUiKey } from './locales.ts'
import type { DeviceUiSnapshot } from './store.ts'
import css from './DevicePanel.module.css'

/** Host actions and observable state injected into {@link DevicePanel}. */
export interface DevicePanelInjected {
  refresh: () => Promise<void>
  createPairingCode: () => Promise<DevicePairingCodeResult>
  revokeDevice: (deviceId: string) => Promise<void>
  browseDeviceRoots: (deviceId: string, path?: string) => Promise<DeviceBrowseResultRow>
  createCloudWorkspace: (title?: string) => Promise<CloudWorkspaceResult>
  createDeviceWorkspace: (request: CreateDeviceWorkspaceRequest) => Promise<DeviceWorkspaceBindingRow>
  unbindWorkspace: (workspaceId: string) => Promise<void>
  hooks: { device: HostObservable<DeviceUiSnapshot> }
}

/** Full component props for the `sidebar.footer.action` occupant. */
export type DevicePanelProps =
  PropsRuntime<'sidebar.footer.action'>
  & InjectFace<DevicePanelInjected>
  & PropsLocale<typeof NS>

/** Minimal reactive workspace list slice consumed by {@link DeviceSessionBadge}. */
export interface WorkspaceListSlice {
  readonly items: readonly {
    readonly workspaceId: string
    readonly sessionIds: readonly string[]
  }[]
}

/** Injected face for the compact `sidebar.session.row.trailing` device badge. */
export interface DeviceSessionBadgeInjected {
  hooks: {
    device: HostObservable<DeviceUiSnapshot>
    workspaceList: HostObservable<WorkspaceListSlice>
  }
}

/** Full component props for {@link DeviceSessionBadge}. */
export type DeviceSessionBadgeProps =
  PropsRuntime<'sidebar.session.row.trailing'>
  & InjectFace<DeviceSessionBadgeInjected>
  & PropsLocale<typeof NS>

type Copy = (key: DeviceUiKey, vars?: Record<string, string>) => string
type PanelTab = 'devices' | 'workspaces'

function errorMessage(reason: unknown, fallback: string): string {
  const remote = remoteErrorOf(reason)
  if (remote !== undefined) return remote.message
  return reason instanceof Error ? reason.message : fallback
}

function resolveHubOrigin(ticket: DevicePairingCodeResult): string {
  return ticket.hubOrigin ?? window.location.origin
}

function normalizeBrowsePath(raw: string): string {
  const slashed = raw.replace(/\\/g, '/')
  if (/^[a-zA-Z]:\/+$/.test(slashed)) return `${slashed.charAt(0).toUpperCase()}:/`
  const stripped = slashed.replace(/\/+$/, '')
  return stripped.length === 0 ? '/' : stripped
}

/**
 * Compute one-level parent directory when browsing inside an authorized root,
 * returning `undefined` when already at an authorized root boundary so the UI
 * navigates back to the top-level roots list.
 * @param currentPath - directory currently displayed in the browser.
 * @param roots - authorized roots of the selected device.
 * @returns parent directory path, or `undefined` to return to the root list.
 */
export function resolveParentBrowsePath(
  currentPath: string,
  roots: readonly { readonly path: string }[] = [],
): string | undefined {
  const normCurrent = normalizeBrowsePath(currentPath)
  const lowerCurrent = normCurrent.toLowerCase()
  const isRoot = roots.some((r) => {
    const nr = normalizeBrowsePath(r.path)
    return nr === normCurrent || (/^[a-zA-Z]:\//.test(nr) && nr.toLowerCase() === lowerCurrent)
  })
  if (isRoot) return undefined

  const sepIdx = Math.max(currentPath.lastIndexOf('/'), currentPath.lastIndexOf('\\'))
  if (sepIdx <= 0) return undefined
  const parent = currentPath.slice(0, sepIdx)
  const normParent = normalizeBrowsePath(parent)
  const lowerParent = normParent.toLowerCase()
  const withinRoots = roots.some((r) => {
    const nr = normalizeBrowsePath(r.path)
    if (/^[a-zA-Z]:\//.test(nr)) {
      const lr = nr.toLowerCase()
      return lowerParent === lr || lowerParent.startsWith(lr.endsWith('/') ? lr : `${lr}/`)
    }
    return normParent === nr || normParent.startsWith(nr.endsWith('/') ? nr : `${nr}/`)
  })
  return withinRoots ? parent : undefined
}

/**
 * Compact trailing status badge rendered on sidebar session rows belonging to
 * a paired local device workspace. Pure cloud sessions render nothing.
 */
export function DeviceSessionBadge({
  sessionId,
  t,
  useDevice,
  useWorkspaceList,
}: DeviceSessionBadgeProps) {
  const snapshot = useDevice(s => s)
  const workspaceItems = useWorkspaceList(s => s.items)
  const targetId = String(sessionId)
  const matched = workspaceItems.find(ws => ws.sessionIds.includes(targetId))
  if (!matched) return null
  const binding = snapshot.bindings.find(b => b.workspaceId === matched.workspaceId)
  if (!binding) return null
  const deviceLabel = binding.deviceName ?? binding.deviceId
  const label = binding.online
    ? t('session.badge.online', { device: deviceLabel })
    : t('session.badge.offline', { device: deviceLabel })
  return (
    <span className={css.sessionBadge} title={label} aria-label={label}>
      <span className={`${css.dot} ${binding.online ? css.dotOnline : ''}`} />
      <IconHubOutlineRegular size={12} />
    </span>
  )
}

/**
 * Sidebar footer action button opening the Local Devices & Workspaces dialog.
 */
export function DevicePanel({
  wide,
  t,
  refresh,
  createPairingCode,
  revokeDevice,
  browseDeviceRoots,
  createCloudWorkspace,
  createDeviceWorkspace,
  unbindWorkspace,
  useDevice,
}: DevicePanelProps) {
  const snapshot = useDevice(s => s)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<PanelTab>('devices')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [pairing, setPairing] = useState<DevicePairingCodeResult | null>(null)
  const [copiedField, setCopiedField] = useState<'code' | 'cmd' | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
  }, [])

  const [cloudTitle, setCloudTitle] = useState('')
  const [selectedDeviceId, setSelectedDeviceId] = useState('')
  const [browsePath, setBrowsePath] = useState('')
  const [browseEntries, setBrowseEntries] = useState<readonly DeviceBrowseEntryRow[]>([])
  const [selectedRoot, setSelectedRoot] = useState('')
  const [deviceWsTitle, setDeviceWsTitle] = useState('')

  const onlineDevices = useMemo(() => snapshot.devices.filter(d => d.online), [snapshot.devices])
  const onlineCount = onlineDevices.length

  const copy: Copy = (key, vars) => t(key, vars)

  useEffect(() => {
    if (!open) return
    void refresh().catch(() => undefined)
  }, [open, refresh])

  useEffect(() => {
    const first = onlineDevices[0]
    if (!first) {
      setSelectedDeviceId('')
      setBrowseEntries(prev => (prev.length === 0 ? prev : []))
      setSelectedRoot('')
      return
    }
    if (!onlineDevices.some(d => d.deviceId === selectedDeviceId)) {
      setSelectedDeviceId(first.deviceId)
      setSelectedRoot(first.roots[0]?.path ?? '')
    }
  }, [onlineDevices, selectedDeviceId])

  useEffect(() => {
    if (!open || tab !== 'workspaces' || !selectedDeviceId) return
    let active = true
    void browseDeviceRoots(selectedDeviceId)
      .then((res) => {
        if (!active) return
        setBrowsePath(res.path)
        setBrowseEntries(res.entries)
        if (!selectedRoot && res.entries[0]) {
          setSelectedRoot(res.entries[0].path)
        }
      })
      .catch((err: unknown) => {
        if (!active) return
        setError(errorMessage(err, copy('error.generic')))
      })
    return () => {
      active = false
    }
  }, [open, tab, selectedDeviceId, browseDeviceRoots])

  const handleCopy = async (text: string, field: 'code' | 'cmd'): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedField(field)
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        setCopiedField(null)
      }, 1800)
    } catch (err) {
      void err
    }
  }

  const handleCreatePairingCode = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const ticket = await createPairingCode()
      setPairing(ticket)
    } catch (err) {
      setError(errorMessage(err, copy('error.generic')))
    } finally {
      setBusy(false)
    }
  }

  const handleRevoke = async (deviceId: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await revokeDevice(deviceId)
    } catch (err) {
      setError(errorMessage(err, copy('error.generic')))
    } finally {
      setBusy(false)
    }
  }

  const handleBrowseDir = async (dirPath?: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const res = await browseDeviceRoots(selectedDeviceId, dirPath)
      setBrowsePath(res.path)
      setBrowseEntries(res.entries)
      if (dirPath) {
        setSelectedRoot(dirPath)
      }
    } catch (err) {
      setError(errorMessage(err, copy('error.generic')))
    } finally {
      setBusy(false)
    }
  }

  const handleCreateCloudWorkspace = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const created = await createCloudWorkspace(cloudTitle.trim() || undefined)
      setCloudTitle('')
      setNotice(copy('workspace.created', { title: created.title }))
    } catch (err) {
      setError(errorMessage(err, copy('error.generic')))
    } finally {
      setBusy(false)
    }
  }

  const handleCreateDeviceWorkspace = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const created = await createDeviceWorkspace({
        deviceId: selectedDeviceId,
        remoteRoot: selectedRoot,
        ...(deviceWsTitle.trim() ? { title: deviceWsTitle.trim() } : {}),
      })
      const displayTitle = deviceWsTitle.trim() || created.remoteRoot
      setDeviceWsTitle('')
      setNotice(copy('workspace.created', { title: displayTitle }))
    } catch (err) {
      setError(errorMessage(err, copy('error.generic')))
    } finally {
      setBusy(false)
    }
  }

  const handleUnbind = async (workspaceId: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await unbindWorkspace(workspaceId)
    } catch (err) {
      setError(errorMessage(err, copy('error.generic')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.layer}>
      <button
        type="button"
        className={wide ? css.trigger : `${css.trigger} ${css.triggerNarrow}`}
        aria-label={copy('trigger.aria')}
        title={copy('trigger.label')}
        onClick={() => {
          setError(null)
          setNotice(null)
          setOpen(true)
        }}
      >
        <IconHubOutlineRegular size={18} />
        {wide && (
          <>
            <span className={css.triggerLabel}>{copy('trigger.label')}</span>
            {onlineCount > 0 && (
              <span className={css.statusBadge}>
                <span className={`${css.dot} ${css.dotOnline}`} />
                {copy('trigger.onlineCount', { count: String(onlineCount) })}
              </span>
            )}
          </>
        )}
      </button>

      <Modal
        open={open}
        onClose={() => {
          setOpen(false)
        }}
        title={copy('modal.title')}
        closeLabel={copy('modal.close')}
        description={copy('modal.description')}
        className={css.dialog as string}
        contentClassName={css.dialogContent as string}
      >
        <SegmentedTabs
          label={copy('tab.aria')}
          size="sm"
          value={tab}
          onChange={(next) => {
            setTab(next)
            setError(null)
            setNotice(null)
          }}
          items={[
            { value: 'devices', label: copy('tab.devices'), id: 'device-tab-devices', panelId: 'device-panel-devices' },
            { value: 'workspaces', label: copy('tab.workspaces'), id: 'device-tab-workspaces', panelId: 'device-panel-workspaces' },
          ]}
        />

        {error && <div className={css.error} role="alert">{error}</div>}
        {notice && <div className={css.notice}>{notice}</div>}

        {tab === 'devices' && (
          <div id="device-panel-devices" className={css.dialogContent}>
            <div className={css.toolbar}>
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleCreatePairingCode()}>
                <IconPlusOutlineRegular size={14} />
                {copy('devices.pair')}
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void refresh()}>
                <IconRefreshOutlineRegular size={14} />
                {copy('devices.refresh')}
              </Button>
            </div>

            {pairing && (
              <div className={css.card}>
                <div className={css.cardTitle}>{copy('pair.title')}</div>
                <div className={css.hint}>{copy('pair.hint')}</div>
                <div className={css.codeBox}>
                  <span className={css.codeStrong}>{pairing.code}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy(pairing.code, 'code')}
                  >
                    {copiedField === 'code' ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
                    {copiedField === 'code' ? copy('pair.copied') : copy('pair.copyCode')}
                  </Button>
                </div>
                <div className={css.codeBox}>
                  <span>{copy('pair.command', { origin: resolveHubOrigin(pairing), code: pairing.code })}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy(copy('pair.command', { origin: resolveHubOrigin(pairing), code: pairing.code }), 'cmd')}
                  >
                    {copiedField === 'cmd' ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
                    {copiedField === 'cmd' ? copy('pair.copied') : copy('pair.copyCmd')}
                  </Button>
                </div>
              </div>
            )}

            {snapshot.devices.length === 0 ? (
              <div className={css.hint}>{copy('devices.empty')}</div>
            ) : (
              <ul className={css.list}>
                {snapshot.devices.map(device => (
                  <li key={device.deviceId} className={css.row}>
                    <div className={css.rowMain}>
                      <div className={css.rowHeader}>
                        <span className={`${css.dot} ${device.online ? css.dotOnline : ''}`} />
                        <span className={css.rowName}>{device.deviceName}</span>
                        <span className={css.metaTag}>
                          {device.online ? copy('devices.online') : copy('devices.offline')}
                        </span>
                        <span className={css.metaTag}>{`${device.platform}/${device.arch}`}</span>
                        <span className={css.metaTag}>
                          {device.capabilities.shell === 'bash'
                            ? copy('devices.shellBash')
                            : device.capabilities.shell === 'pwsh'
                              ? copy('devices.shellPwsh')
                              : copy('devices.shellNone')}
                        </span>
                      </div>
                      <div className={css.pathText}>
                        {copy('devices.roots', { roots: device.roots.map(r => r.path).join(', ') })}
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleRevoke(device.deviceId)}
                    >
                      <IconTrashOutlineRegular size={14} />
                      {copy('devices.revoke')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'workspaces' && (
          <div id="device-panel-workspaces" className={css.dialogContent}>
            <div className={css.card}>
              <div className={css.cardTitle}>
                <IconGlobeOutlineRegular size={16} />
                {copy('workspace.cloudTitle')}
              </div>
              <div className={css.hint}>{copy('workspace.cloudDesc')}</div>
              <div className={css.inlineRow}>
                <Input
                  value={cloudTitle}
                  onChange={(e) => {
                    setCloudTitle(e.target.value)
                  }}
                  placeholder={copy('workspace.cloudNamePlaceholder')}
                />
                <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleCreateCloudWorkspace()}>
                  {copy('workspace.cloudCreate')}
                </Button>
              </div>
            </div>

            <div className={css.card}>
              <div className={css.cardTitle}>
                <IconFolderOpenOutlineRegular size={16} />
                {copy('workspace.deviceTitle')}
              </div>
              <div className={css.hint}>{copy('workspace.deviceDesc')}</div>

              {onlineDevices.length === 0 ? (
                <div className={css.hint}>{copy('workspace.noOnlineDevice')}</div>
              ) : (
                <>
                  <select
                    aria-label={copy('workspace.selectDevice')}
                    className={css.select}
                    value={selectedDeviceId}
                    onChange={(e) => {
                      const nextId = e.target.value
                      setSelectedDeviceId(nextId)
                      const nextDev = onlineDevices.find(d => d.deviceId === nextId)
                      setSelectedRoot(nextDev?.roots[0]?.path ?? '')
                    }}
                  >
                    {onlineDevices.map(dev => (
                      <option key={dev.deviceId} value={dev.deviceId}>
                        {`${dev.deviceName} (${dev.platform}/${dev.arch})`}
                      </option>
                    ))}
                  </select>

                  <div className={css.toolbar}>
                    <span className={css.hint}>{copy('workspace.selectRoot')}</span>
                    {browsePath && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          const activeDev = onlineDevices.find(d => d.deviceId === selectedDeviceId)
                          const parent = resolveParentBrowsePath(browsePath, activeDev?.roots)
                          void handleBrowseDir(parent)
                        }}
                      >
                        {copy('workspace.browseUp')}
                      </Button>
                    )}
                  </div>

                  <div className={css.dirList}>
                    {browseEntries
                      .filter(entry => entry.type === 'directory')
                      .map(entry => (
                        <div
                          key={entry.path}
                          className={`${css.dirItem} ${selectedRoot === entry.path ? css.dirItemSelected : ''}`}
                          onClick={() => {
                            setSelectedRoot(entry.path)
                          }}
                          onDoubleClick={() => void handleBrowseDir(entry.path)}
                        >
                          <span className={css.dirName}>{entry.name}</span>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleBrowseDir(entry.path)
                            }}
                          >
                            {copy('workspace.browseOpen')}
                          </Button>
                        </div>
                      ))}
                  </div>

                  {selectedRoot && (
                    <div className={css.pathText}>
                      {copy('workspace.selectedPath', { path: selectedRoot })}
                    </div>
                  )}

                  <div className={css.inlineRow}>
                    <Input
                      value={deviceWsTitle}
                      onChange={(e) => {
                        setDeviceWsTitle(e.target.value)
                      }}
                      placeholder={copy('workspace.deviceNamePlaceholder')}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy || !selectedRoot}
                      onClick={() => void handleCreateDeviceWorkspace()}
                    >
                      {copy('workspace.deviceCreate')}
                    </Button>
                  </div>
                </>
              )}
            </div>

            <div className={css.card}>
              <div className={css.cardTitle}>{copy('workspace.bindingsTitle')}</div>
              {snapshot.bindings.length === 0 ? (
                <div className={css.hint}>{copy('workspace.bindingsEmpty')}</div>
              ) : (
                <ul className={css.list}>
                  {snapshot.bindings.map(binding => (
                    <li key={binding.workspaceId} className={css.row}>
                      <div className={css.rowMain}>
                        <div className={css.rowHeader}>
                          <span className={`${css.dot} ${binding.online ? css.dotOnline : ''}`} />
                          <span className={css.rowName}>{binding.deviceName ?? binding.deviceId}</span>
                          <span className={css.metaTag}>
                            {binding.online ? copy('devices.online') : copy('devices.offline')}
                          </span>
                        </div>
                        <div className={css.pathText}>{binding.remoteRoot}</div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleUnbind(binding.workspaceId)}
                      >
                        {copy('workspace.unbind')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
