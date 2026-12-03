/** Source-safe local-identity browser registration. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-experimental-api-identity/remote'
import type { IdentityAccountView } from '@deepseek-ai/dsh-experimental-api-identity/types'
import type { TypertRemoteContribution, TypertResourceKind } from '@deepseek-ai/dsh-typert-protocol'
import { AccountChip, type AccountChipInjected } from './AccountChip.tsx'
import { en, ja, es, fr, de, ru, pt, NS, zh, type IdentityUiKey } from './locales.ts'
import { IdentitySessionStore } from './session.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Client snapshot of the Host signed-in local account. */
    identitySession: IdentitySessionStore
  }

  interface Events {
    /**
     * One resource kind's granted entries changed in the calling Peer's access snapshot.
     * @mode emit
     * @param kind - declared Typert resource kind whose grants changed.
     */
    'remote-access/resources-changed'(kind: TypertResourceKind): void
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Sidebar account chip and sign-in dialog copy. */
    'local-identity': IdentityUiKey
  }
}

/** Required browser services for slots, Remote identity, and localized copy. */
export const inject = ['remote', 'slots', 'locale']

/**
 * Replace the Client snapshot from Host status and the Settings catalog.
 * @param ctx - Client Context with identity Remote.
 * @param session - published snapshot store.
 * @param token - monotonic generation check to drop stale responses.
 * @param fallback - account to keep when status fails after a mutation.
 */
async function pullStatus(
  ctx: ClientContext,
  session: IdentitySessionStore,
  token: { readonly id: number; current: () => boolean },
  fallback?: IdentityAccountView,
): Promise<void> {
  const status = await ctx.remote.identity.status()
  if (!token.current()) return
  const signedIn = status.ok ? status.value.current !== null : fallback !== undefined
  const catalog = signedIn ? await ctx.remote.identity.listCatalogModels() : undefined
  if (!token.current()) return
  const models = signedIn
    ? (catalog !== undefined && catalog.ok ? catalog.value : session.getSnapshot().models)
    : []
  if (status.ok) {
    session.set({
      current: status.value.current === null ? undefined : status.value.current,
      methods: status.value.methods,
      lines: status.value.lines,
      models,
      accounts: status.value.accounts,
    })
    return
  }
  if (fallback !== undefined) {
    session.set({
      ...session.getSnapshot(),
      current: fallback,
      models,
    })
  }
}

interface RemoteAccessWatcher {
  whenAccess(action: string, callback: () => () => void): () => void
}

function registerIdentityUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'client-ui-identity: dictionaries')
  const session = new IdentitySessionStore()
  ctx.provide('identitySession', session)
  let generation = 0
  let disposed = false
  const nextToken = () => {
    const id = ++generation
    return { id, current: () => !disposed && generation === id }
  }
  const refreshStatus = (fallback?: IdentityAccountView): Promise<void> => (
    pullStatus(ctx, session, nextToken(), fallback)
  )
  const safeRefresh = (): void => {
    void refreshStatus().catch((statusError: unknown) => {
      void statusError
    })
  }
  ctx.effect(() => {
    disposed = false
    safeRefresh()
    return () => {
      disposed = true
      generation += 1
    }
  }, 'client-ui-identity: status')
  ctx.inject(['remoteAccess'] as never, (accessCtx) => {
    const access = (accessCtx as { remoteAccess?: RemoteAccessWatcher }).remoteAccess
    if (access === undefined) return
    accessCtx.effect(() => {
      let stopped = false
      const syncIfSignedIn = (): void => {
        if (stopped || disposed || session.getSnapshot().current === undefined) return
        safeRefresh()
      }
      const dSigned = access.whenAccess('identity/changePassword', () => {
        if (!stopped && !disposed && session.getSnapshot().current === undefined) {
          safeRefresh()
        }
        return () => {
          if (stopped || disposed || session.getSnapshot().current === undefined) return
          generation += 1
          session.set({
            ...session.getSnapshot(),
            current: undefined,
            accounts: [],
            models: [],
          })
          safeRefresh()
        }
      })
      const dAdmin = access.whenAccess('identity/listAccounts', () => {
        syncIfSignedIn()
        return () => { syncIfSignedIn() }
      })
      const dWorkspace = access.whenAccess('workspace/create', () => {
        syncIfSignedIn()
        return () => { syncIfSignedIn() }
      })
      return () => {
        stopped = true
        dWorkspace()
        dAdmin()
        dSigned()
      }
    }, 'client-ui-identity: access sync')
  })
  let pendingWorkspaceRefresh = false
  let pendingSessionRefresh = false
  const scheduleWorkspaceRefresh = (): void => {
    if (pendingWorkspaceRefresh) return
    pendingWorkspaceRefresh = true
    queueMicrotask(() => {
      pendingWorkspaceRefresh = false
      // The Host filters the Workspace baseline by the caller's current grants,
      // so account changes and live grant updates refetch it.
      ctx.get('workspaces')?.refreshList()
    })
  }
  const scheduleSessionRefresh = (): void => {
    if (pendingSessionRefresh) return
    pendingSessionRefresh = true
    queueMicrotask(() => {
      pendingSessionRefresh = false
      const sessions = ctx.get('sessions')
      if (sessions === undefined) return
      void sessions.refresh().catch((listError: unknown) => {
        void listError
      })
    })
  }
  ctx.effect(() => {
    let accountId = session.getSnapshot().current?.id
    const unsubscribe = session.subscribe(() => {
      const next = session.getSnapshot().current?.id
      if (next === accountId) return
      accountId = next
      scheduleWorkspaceRefresh()
      scheduleSessionRefresh()
    })
    const offResources = ctx.on('remote-access/resources-changed', (kind) => {
      if (session.getSnapshot().current === undefined) return
      switch (kind) {
        case 'workspace':
          scheduleWorkspaceRefresh()
          break
        case 'session':
          // `workspace/follow` filters each Workspace's `sessionIds` by Session
          // grants, so newly admitted Sessions also need a fresh Workspace
          // baseline to avoid flashing in the ungrouped bucket.
          scheduleWorkspaceRefresh()
          scheduleSessionRefresh()
          break
        default:
          // Other resource kinds do not govern the sidebar Session or Workspace lists.
          break
      }
    })
    return () => {
      offResources()
      unsubscribe()
    }
  }, 'client-ui-identity: session list')
  ctx.slots.inject(
    'sidebar.account',
    () => ctx.slots.register({
      name: 'sidebar.account',
      locale: NS,
      inject: (): AccountChipInjected => ({
        login: async (username, password) => {
          const result = await ctx.remote.identity.loginPassword(username, password)
          if (!result.ok) throw result.error
          await refreshStatus(result.value)
        },
        register: async (username, password, name) => {
          const created = await ctx.remote.identity.registerPassword(username, password, name)
          if (!created.ok) throw created.error
          const result = await ctx.remote.identity.loginPassword(username, password)
          if (!result.ok) throw result.error
          await refreshStatus(result.value)
        },
        logout: async () => {
          const result = await ctx.remote.identity.logout()
          if (!result.ok) throw result.error
          generation += 1
          session.set({
            ...session.getSnapshot(),
            current: undefined,
            accounts: [],
            models: [],
          })
        },
        createLine: async (id, name) => {
          const result = await ctx.remote.identity.createLine(id, name)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        joinLine: async (lineId) => {
          const result = await ctx.remote.identity.joinLine(lineId)
          if (!result.ok) throw result.error
          await refreshStatus(result.value)
        },
        leaveLine: async (lineId) => {
          const result = await ctx.remote.identity.leaveLine(lineId)
          if (!result.ok) throw result.error
          await refreshStatus(result.value)
        },
        setLineModels: async (lineId, modelIds) => {
          const result = await ctx.remote.identity.setLineModels(lineId, modelIds)
          if (!result.ok) throw result.error
          await refreshStatus(result.value)
        },
        setActiveLine: async (lineId) => {
          const result = await ctx.remote.identity.setActiveLine(lineId)
          if (!result.ok) throw result.error
          await refreshStatus(result.value)
        },
        setAccountAdmin: async (username, admin) => {
          const result = await ctx.remote.identity.setAccountAdmin(username, admin)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        setAccountCapabilities: async (username, capabilities) => {
          const result = await ctx.remote.identity.setAccountCapabilities(username, capabilities)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        changePassword: async (currentPassword, newPassword) => {
          const result = await ctx.remote.identity.changePassword(currentPassword, newPassword)
          if (!result.ok) throw result.error
        },
        resetPassword: async (username, newPassword) => {
          const result = await ctx.remote.identity.resetPassword(username, newPassword)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        setAccountDisabled: async (username, disabled) => {
          const result = await ctx.remote.identity.setAccountDisabled(username, disabled)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        renameLine: async (lineId, name) => {
          const result = await ctx.remote.identity.renameLine(lineId, name)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        deleteLine: async (lineId) => {
          const result = await ctx.remote.identity.deleteLine(lineId)
          if (!result.ok) throw result.error
          await refreshStatus()
        },
        refresh: async () => {
          await refreshStatus()
        },
        hooks: { identity: session },
      }),
    }, AccountChip),
  )
}

/**
 * Mount the identity Remote and register the sidebar account chip.
 * @param ctx - Client Context with the declared `inject` services available.
 * @param contribution - generated `identity` Remote contribution.
 * @returns disposer that withdraws the UI then the Remote mount.
 */
export async function mountIdentityUi(
  ctx: ClientContext,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.identity', 'slots', 'locale'], registerIdentityUi)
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
