/**
 * Browser registration for the experimental local-device management UI:
 * mounts `remote.device`, registers all 8 locale dictionaries, maintains an
 * observable {@link DeviceUiStore} updated in real time via `remote.device.follow()`
 * and synchronized across sign-in/sign-out/account switches, registers
 * {@link DevicePanel} in `sidebar.footer.action`, and mounts
 * {@link DeviceSessionBadge} in `sidebar.session.row.trailing`.
 * @module @deepseek-ai/dsh-experimental-client-ui-device/client/mount
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-experimental-api-device/remote'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  DevicePanel,
  DeviceSessionBadge,
  type DevicePanelInjected,
  type DeviceSessionBadgeInjected,
  type WorkspaceListSlice,
} from './DevicePanel.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type DeviceUiKey } from './locales.ts'
import { DeviceUiStore, type DeviceUiSnapshot } from './store.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Sidebar local-device manager and dual-mode workspace creator copy. */
    'local-device': DeviceUiKey
  }
}

interface IdentitySessionHandle {
  getSnapshot(): { readonly current?: { readonly id: string } }
  subscribe(listener: () => void): () => void
}

const EMPTY_WORKSPACE_SLICE: WorkspaceListSlice = { items: [] }

/** Required browser services for mounting the remote, slots, and locale dictionaries. */
export const inject = ['remote', 'slots', 'locale']

async function pullSnapshot(ctx: ClientContext): Promise<DeviceUiSnapshot | undefined> {
  const [devicesRes, bindingsRes] = await Promise.all([
    ctx.remote.device.listDevices(),
    ctx.remote.device.listWorkspaceBindings(),
  ])
  if (devicesRes.ok && bindingsRes.ok) {
    return {
      devices: devicesRes.value,
      bindings: bindingsRes.value,
      loaded: true,
    }
  }
  return undefined
}

function createStatusFollower(ctx: ClientContext, refresh: () => Promise<void>): {
  ensure: () => void
  reset: () => void
  dispose: () => void
} {
  let disposed = false
  let activeController: AbortController | undefined

  const reset = (): void => {
    activeController?.abort()
    activeController = undefined
  }

  const ensure = (): void => {
    if (disposed || activeController !== undefined) return
    const controller = new AbortController()
    activeController = controller
    const run = async (): Promise<void> => {
      try {
        for await (const frame of ctx.remote.device.follow(controller.signal)) {
          if (controller.signal.aborted) break
          if (frame.type === 'changed') {
            await refresh()
          }
        }
      } catch (err) {
        // Stream closes on pre-sign-in auth denial, disconnect, account switch, or unmount;
        // ensure() re-subscribes on the next authenticated refresh.
        void err
      } finally {
        if (activeController === controller) {
          activeController = undefined
        }
      }
    }
    void run()
  }

  return {
    ensure,
    reset,
    dispose: () => {
      disposed = true
      reset()
    },
  }
}

function createWorkspaceListObservable(ctx: ClientContext): HostObservable<WorkspaceListSlice> {
  const listeners = new Set<() => void>()
  let lastSourceSnap: unknown
  let cachedSlice: WorkspaceListSlice = EMPTY_WORKSPACE_SLICE
  let currentSource: {
    getSnapshot(): { readonly items: readonly { readonly workspaceId: string; readonly sessionIds: readonly string[] }[] }
    subscribe(listener: () => void): () => void
  } | undefined

  const notify = (): void => {
    for (const listener of listeners) {
      listener()
    }
  }

  ctx.inject(['workspaces'], (wsCtx) => {
    const source = wsCtx.workspaces.list
    currentSource = source
    lastSourceSnap = undefined
    notify()
    wsCtx.effect(() => {
      const unsub = source.subscribe(notify)
      return () => {
        unsub()
        currentSource = undefined
        lastSourceSnap = undefined
        cachedSlice = EMPTY_WORKSPACE_SLICE
        notify()
      }
    }, 'client-ui-device: workspaces list sync')
  })

  return {
    getSnapshot: () => {
      if (!currentSource) return EMPTY_WORKSPACE_SLICE
      const snap = currentSource.getSnapshot()
      if (snap !== lastSourceSnap) {
        lastSourceSnap = snap
        cachedSlice = {
          items: snap.items.map(ws => ({
            workspaceId: ws.workspaceId,
            sessionIds: [...ws.sessionIds],
          })),
        }
      }
      return cachedSlice
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

function registerDeviceUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'client-ui-device: dictionaries')

  const store = new DeviceUiStore()
  let generation = 0
  const follower = createStatusFollower(ctx, async () => {
    await refresh()
  })
  const refresh = async (): Promise<void> => {
    const token = generation
    const snapshot = await pullSnapshot(ctx)
    if (snapshot !== undefined && token === generation) {
      store.set(snapshot)
      follower.ensure()
    }
  }

  const safeRefresh = (): void => {
    void refresh().catch(() => undefined)
  }

  safeRefresh()
  ctx.effect(() => () => {
    generation += 1
    follower.dispose()
  }, 'client-ui-device: status follow')

  ctx.inject(['identitySession'], (idCtx) => {
    const identity = idCtx.get('identitySession') as IdentitySessionHandle
    let lastAccountId = identity.getSnapshot().current?.id
    if (lastAccountId !== undefined && !store.getSnapshot().loaded) {
      safeRefresh()
    }
    idCtx.effect(() => identity.subscribe(() => {
      const nextAccountId = identity.getSnapshot().current?.id
      if (nextAccountId === lastAccountId) return
      lastAccountId = nextAccountId
      generation += 1
      follower.reset()
      store.set({ devices: [], bindings: [], loaded: false })
      if (nextAccountId !== undefined) {
        safeRefresh()
      }
    }), 'client-ui-device: identity sync')
  })

  const refreshWorkspaces = (): void => {
    ctx.get('workspaces')?.refreshList()
  }

  const workspacesObs = createWorkspaceListObservable(ctx)

  ctx.slots.inject(
    'sidebar.footer.action',
    () =>
      ctx.slots.register(
        {
          name: 'sidebar.footer.action',
          id: 'local-devices',
          order: 50,
          locale: NS,
          inject: (): DevicePanelInjected => ({
            refresh,
            createPairingCode: async () => {
              const res = await ctx.remote.device.createPairingCode()
              if (!res.ok) throw res.error
              return res.value
            },
            revokeDevice: async (deviceId) => {
              const res = await ctx.remote.device.revokeDevice(deviceId)
              if (!res.ok) throw res.error
              await refresh()
            },
            browseDeviceRoots: async (deviceId, path) => {
              const res = await ctx.remote.device.browseDeviceRoots(deviceId, path)
              if (!res.ok) throw res.error
              return res.value
            },
            createCloudWorkspace: async (title) => {
              const res = await ctx.remote.device.createCloudWorkspace(title)
              if (!res.ok) throw res.error
              refreshWorkspaces()
              await refresh()
              return res.value
            },
            createDeviceWorkspace: async (request) => {
              const res = await ctx.remote.device.createDeviceWorkspace(request)
              if (!res.ok) throw res.error
              refreshWorkspaces()
              await refresh()
              return res.value
            },
            unbindWorkspace: async (workspaceId) => {
              const res = await ctx.remote.device.unbindWorkspace(workspaceId)
              if (!res.ok) throw res.error
              await refresh()
            },
            hooks: { device: store },
          }),
        },
        DevicePanel,
      ),
  )

  ctx.slots.inject(
    'sidebar.session.row.trailing',
    () =>
      ctx.slots.register(
        {
          name: 'sidebar.session.row.trailing',
          id: 'local-device-badge',
          order: 40,
          locale: NS,
          inject: (): DeviceSessionBadgeInjected => ({
            hooks: { device: store, workspaceList: workspacesObs },
          }),
        },
        DeviceSessionBadge,
      ),
  )
}

/**
 * Mount the `remote.device` Typert contribution and register the sidebar
 * local-device panel and session-row status badge.
 * @param ctx - Client Context with `remote`, `slots`, and `locale` available.
 * @param contribution - generated `device` Remote contribution.
 * @returns disposer withdrawing UI registration then the Remote mount.
 */
export async function mountDeviceUi(
  ctx: ClientContext,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.device', 'slots', 'locale'], registerDeviceUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}
