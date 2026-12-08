// @vitest-environment jsdom
import { useSyncExternalStore, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { apply as hostApply } from '../src/index.ts'
import { apply as clientApply } from '../src/client/index.ts'
import {
  DevicePanel,
  DeviceSessionBadge,
  resolveParentBrowsePath,
  type DevicePanelInjected,
  type DeviceSessionBadgeInjected,
  type WorkspaceListSlice,
} from '../src/client/DevicePanel.tsx'
import { en, type DeviceUiKey } from '../src/client/locales.ts'
import { mountDeviceUi } from '../src/client/mount.ts'
import { DeviceUiStore } from '../src/client/store.ts'

type TestView = (props: Record<string, unknown>) => ReactNode
const Panel = DevicePanel as never as TestView
const Badge = DeviceSessionBadge as never as TestView

function translate(key: DeviceUiKey, vars?: Record<string, string>): string {
  let out = en[key]
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replace(`{${k}}`, v)
    }
  }
  return out
}

describe('client-ui-device', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('exercises host marker apply and DeviceUiStore subscription lifecycle', () => {
    hostApply()
    const store = new DeviceUiStore()
    const listener = vi.fn()
    const unsub = store.subscribe(listener)
    store.set({ devices: [], bindings: [], loaded: true })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().loaded).toBe(true)
    unsub()
    store.set({ devices: [], bindings: [], loaded: false })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('renders DeviceSessionBadge for online/offline device workspaces and null for pure cloud', () => {
    const store = new DeviceUiStore()
    store.set({
      loaded: true,
      devices: [],
      bindings: [
        {
          workspaceId: 'ws-online',
          deviceId: 'dev-1',
          deviceName: 'Alice Mac',
          remoteRoot: '/repo',
          ownerAccountId: 'alice',
          platform: 'darwin',
          online: true,
          createdAt: 1,
        },
        {
          workspaceId: 'ws-offline',
          deviceId: 'dev-2',
          remoteRoot: '/repo2',
          ownerAccountId: 'alice',
          platform: 'linux',
          online: false,
          createdAt: 1,
        },
      ],
    })
    const useDevice = <T,>(selector: (snap: ReturnType<DeviceUiStore['getSnapshot']>) => T): T =>
      selector(useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot))
    const wsSlice: WorkspaceListSlice = {
      items: [
        { workspaceId: 'ws-online', sessionIds: ['s-online'] },
        { workspaceId: 'ws-offline', sessionIds: ['s-offline'] },
        { workspaceId: 'ws-cloud', sessionIds: ['s-cloud'] },
      ],
    }
    const useWorkspaceList = <T,>(selector: (snap: WorkspaceListSlice) => T): T => selector(wsSlice)

    const { rerender, container } = render(
      <Badge sessionId="s-missing" t={translate} useDevice={useDevice} useWorkspaceList={useWorkspaceList} />,
    )
    expect(container.firstChild).toBeNull()

    rerender(
      <Badge sessionId="s-cloud" t={translate} useDevice={useDevice} useWorkspaceList={useWorkspaceList} />,
    )
    expect(container.firstChild).toBeNull()

    rerender(
      <Badge sessionId="s-online" t={translate} useDevice={useDevice} useWorkspaceList={useWorkspaceList} />,
    )
    expect(screen.getByLabelText('Local device online: Alice Mac')).toBeTruthy()

    rerender(
      <Badge sessionId="s-offline" t={translate} useDevice={useDevice} useWorkspaceList={useWorkspaceList} />,
    )
    expect(screen.getByLabelText('Local device offline: dev-2')).toBeTruthy()

    // Also cover resolveParentBrowsePath across POSIX, Windows, root boundary, and outside-root cases.
    expect(resolveParentBrowsePath('/Users/alice/repo/a/b', [{ path: '/Users/alice/repo' }])).toBe('/Users/alice/repo/a')
    expect(resolveParentBrowsePath('/Users/alice/repo', [{ path: '/Users/alice/repo' }])).toBeUndefined()
    expect(resolveParentBrowsePath('/', [{ path: '/Users/alice/repo' }])).toBeUndefined()
    expect(resolveParentBrowsePath('/tmp/other', [{ path: '/Users/alice/repo' }])).toBeUndefined()
    expect(resolveParentBrowsePath('C:\\repo\\sub\\deep', [{ path: 'C:\\repo' }])).toBe('C:\\repo\\sub')
    expect(resolveParentBrowsePath('C:\\repo', [{ path: 'C:\\repo' }])).toBeUndefined()
    expect(resolveParentBrowsePath('C:\\', [{ path: 'C:\\' }])).toBeUndefined()
    expect(resolveParentBrowsePath('C:\\other\\x', [{ path: 'C:\\repo' }])).toBeUndefined()
    expect(resolveParentBrowsePath('/Users/alice/repo/sub', [{ path: '/' }])).toBe('/Users/alice/repo')
    expect(resolveParentBrowsePath('C:\\sub\\deep', [{ path: 'C:\\' }])).toBe('C:\\sub')
  })

  it('renders DevicePanel full happy-path and error-path interactions across both tabs', async () => {
    const store = new DeviceUiStore()
    store.set({
      loaded: true,
      devices: [
        {
          deviceId: 'dev-1',
          ownerAccountId: 'acct-alice',
          deviceName: 'Alice MacBook',
          platform: 'darwin',
          arch: 'arm64',
          runnerVersion: '0.2.3',
          roots: [{ path: '/Users/alice/repo', label: 'repo' }],
          capabilities: { fs: true, proc: true, shell: 'bash', bashPath: '/bin/bash' },
          online: true,
          createdAt: 1,
          lastSeenAt: 2,
        },
        {
          deviceId: 'dev-2',
          ownerAccountId: 'acct-alice',
          deviceName: 'WinBox',
          platform: 'win32',
          arch: 'x64',
          runnerVersion: '0.2.3',
          roots: [],
          capabilities: { fs: true, proc: true, shell: 'pwsh', pwshPath: 'C:\\pwsh.exe', pty: true },
          online: true,
          createdAt: 1,
          lastSeenAt: 2,
        },
        {
          deviceId: 'dev-3',
          ownerAccountId: 'acct-alice',
          deviceName: 'Offline Linux',
          platform: 'linux',
          arch: 'x64',
          runnerVersion: '0.2.3',
          roots: [{ path: '/srv/app' }],
          capabilities: { fs: true, proc: true, shell: 'none' },
          online: false,
          createdAt: 1,
          lastSeenAt: 2,
        },
      ],
      bindings: [
        {
          workspaceId: 'ws-b1',
          deviceId: 'dev-1',
          deviceName: 'Alice MacBook',
          remoteRoot: '/Users/alice/repo',
          ownerAccountId: 'acct-alice',
          platform: 'darwin',
          online: true,
          createdAt: 1,
        },
        {
          workspaceId: 'ws-b2',
          deviceId: 'dev-3',
          remoteRoot: '/srv/app',
          ownerAccountId: 'acct-alice',
          platform: 'linux',
          online: false,
          createdAt: 1,
        },
      ],
    })

    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const refresh = vi.fn(async () => undefined)
    const createPairingCode = vi.fn(async () => ({
      code: 'DSH-ABCD-EFGH',
      expiresAt: Date.now() + 300_000,
      pairPath: '/api/device-tunnel/pair',
      tunnelPath: '/api/device-tunnel',
    }))
    const revokeDevice = vi.fn(async () => undefined)
    const browseDeviceRoots = vi.fn(async (_deviceId: string, dirPath?: string) => ({
      path: dirPath ?? '',
      entries: dirPath
        ? [{ name: 'sub', path: `${dirPath}/sub`, type: 'directory' as const }]
        : [
          { name: 'repo', path: '/Users/alice/repo', type: 'directory' as const },
          { name: 'README.md', path: '/Users/alice/repo/README.md', type: 'file' as const },
        ],
    }))
    const createCloudWorkspace = vi.fn(async (title?: string) => ({
      workspaceId: 'ws-cloud-1',
      title: title ?? 'Cloud workspace',
      path: '/tmp/cloud-1',
    }))
    const createDeviceWorkspace = vi.fn(async (req: { deviceId: string; remoteRoot: string; title?: string }) => ({
      workspaceId: 'ws-dev-1',
      deviceId: req.deviceId,
      deviceName: 'Alice MacBook',
      remoteRoot: req.remoteRoot,
      ownerAccountId: 'acct-alice',
      platform: 'darwin' as const,
      online: true,
      createdAt: Date.now(),
    }))
    const unbindWorkspace = vi.fn(async () => undefined)

    const useDevice = <T,>(selector: (snap: ReturnType<DeviceUiStore['getSnapshot']>) => T): T =>
      selector(useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot))

    const { rerender } = render(
      <Panel
        wide={false}
        t={translate}
        refresh={refresh}
        createPairingCode={createPairingCode}
        revokeDevice={revokeDevice}
        browseDeviceRoots={browseDeviceRoots}
        createCloudWorkspace={createCloudWorkspace}
        createDeviceWorkspace={createDeviceWorkspace}
        unbindWorkspace={unbindWorkspace}
        useDevice={useDevice}
      />,
    )
    expect(screen.queryByText('Local devices')).toBeNull()

    rerender(
      <Panel
        wide
        t={translate}
        refresh={refresh}
        createPairingCode={createPairingCode}
        revokeDevice={revokeDevice}
        browseDeviceRoots={browseDeviceRoots}
        createCloudWorkspace={createCloudWorkspace}
        createDeviceWorkspace={createDeviceWorkspace}
        unbindWorkspace={unbindWorkspace}
        useDevice={useDevice}
      />,
    )

    expect(screen.getByText('2 online')).toBeTruthy()
    refresh.mockRejectedValueOnce(new Error('initial refresh failed'))
    fireEvent.click(screen.getByRole('button', { name: 'Manage local devices and workspaces' }))
    expect(screen.getByText('Alice MacBook')).toBeTruthy()
    expect(screen.getByText('Offline Linux')).toBeTruthy()

    // Refresh button
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(refresh).toHaveBeenCalled()
    })

    // Generate pairing code (without hubOrigin -> falls back to window.location.origin), copy code + copy cmd + clipboard failure
    fireEvent.click(screen.getByRole('button', { name: 'Pair new device' }))
    await waitFor(() => {
      expect(screen.getByText('DSH-ABCD-EFGH')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))
    await waitFor(() => {
      expect(screen.getByText('Copied')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2)
    })
    // Wait for copy timeout reset & test clipboard rejection catch
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))

    // Pairing code error with RemoteError
    createPairingCode.mockRejectedValueOnce(new RemoteError('device/failed', 'pair err', { reason: 'pair err' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pair new device' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('pair err')
    })

    // Revoke success and non-Error rejection fallback
    const revokeBtns = screen.getAllByRole('button', { name: 'Revoke' })
    fireEvent.click(revokeBtns[0]!)
    await waitFor(() => {
      expect(revokeDevice).toHaveBeenCalledWith('dev-1')
    })
    revokeDevice.mockRejectedValueOnce('string-failure')
    fireEvent.click(revokeBtns[1]!)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Operation failed. Please try again.')
    })

    // Switch to New workspace tab
    fireEvent.click(screen.getByRole('tab', { name: 'New workspace' }))
    await waitFor(() => {
      expect(browseDeviceRoots).toHaveBeenCalledWith('dev-1')
    })

    // Click dir item, click Open button, double-click dir item, click Up button
    fireEvent.click(screen.getByText('repo'))
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => {
      expect(browseDeviceRoots).toHaveBeenCalledWith('dev-1', '/Users/alice/repo')
    })
    fireEvent.doubleClick(screen.getByText('sub'))
    await waitFor(() => {
      expect(browseDeviceRoots).toHaveBeenCalledWith('dev-1', '/Users/alice/repo/sub')
    })
    fireEvent.click(screen.getByRole('button', { name: 'Up' }))
    await waitFor(() => {
      expect(browseDeviceRoots).toHaveBeenLastCalledWith('dev-1', '/Users/alice/repo')
    })
    fireEvent.click(screen.getByRole('button', { name: 'Up' }))
    await waitFor(() => {
      expect(browseDeviceRoots).toHaveBeenLastCalledWith('dev-1', undefined)
    })

    // Browse error in handler
    browseDeviceRoots.mockRejectedValueOnce(new Error('browse boom'))
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('browse boom')
    })

    // Switch selected device to dev-2 (empty roots -> fallback '') and populate selectedRoot from browse result,
    // then switch back and test browse effect error.
    const select = screen.getByLabelText('Select online device')
    fireEvent.change(select, { target: { value: 'dev-2' } })
    await waitFor(() => {
      expect(browseDeviceRoots).toHaveBeenLastCalledWith('dev-2')
    })
    browseDeviceRoots.mockRejectedValueOnce(new Error('effect browse err'))
    fireEvent.change(select, { target: { value: 'dev-1' } })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('effect browse err')
    })

    // Create cloud workspace (explicit title, blank title, error)
    const cloudInput = screen.getByPlaceholderText('Workspace title (optional)')
    fireEvent.change(cloudInput, { target: { value: 'Product specs' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create cloud workspace' }))
    await waitFor(() => {
      expect(createCloudWorkspace).toHaveBeenCalledWith('Product specs')
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create cloud workspace' }))
    await waitFor(() => {
      expect(createCloudWorkspace).toHaveBeenCalledWith(undefined)
    })
    createCloudWorkspace.mockRejectedValueOnce(new Error('cloud fail'))
    fireEvent.click(screen.getByRole('button', { name: 'Create cloud workspace' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('cloud fail')
    })

    // Create device workspace (default title, explicit title, error)
    fireEvent.click(screen.getByRole('button', { name: 'Create device workspace' }))
    await waitFor(() => {
      expect(createDeviceWorkspace).toHaveBeenCalledWith({
        deviceId: 'dev-1',
        remoteRoot: '/Users/alice/repo',
      })
    })
    const devWsInput = screen.getByPlaceholderText('Workspace title (optional, defaults to folder name)')
    fireEvent.change(devWsInput, { target: { value: 'My Repo WS' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create device workspace' }))
    await waitFor(() => {
      expect(createDeviceWorkspace).toHaveBeenCalledWith({
        deviceId: 'dev-1',
        remoteRoot: '/Users/alice/repo',
        title: 'My Repo WS',
      })
    })
    createDeviceWorkspace.mockRejectedValueOnce(new Error('dev ws fail'))
    fireEvent.click(screen.getByRole('button', { name: 'Create device workspace' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('dev ws fail')
    })

    // Unbind workspace success and error
    const unbindBtns = screen.getAllByRole('button', { name: 'Unbind' })
    fireEvent.click(unbindBtns[0]!)
    await waitFor(() => {
      expect(unbindWorkspace).toHaveBeenCalledWith('ws-b1')
    })
    unbindWorkspace.mockRejectedValueOnce(new Error('unbind fail'))
    fireEvent.click(unbindBtns[1]!)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('unbind fail')
    })

    // Clear devices and bindings -> empty states on both tabs
    act(() => {
      store.set({ loaded: true, devices: [], bindings: [] })
    })
    expect(screen.getByText(/No online paired devices available/)).toBeTruthy()
    expect(screen.getByText(/No workspaces are currently bound/)).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Local devices' }))
    expect(screen.getByText(/No paired local devices yet/)).toBeTruthy()

    // Close modal via Close button
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })

  it('covers stale browse effect cleanup, copy timeout reset, and mountDeviceUi / client apply lifecycle', async () => {
    // 1. Test timer reset and unmount cleanup during pending browse effect.
    vi.useFakeTimers()
    const store = new DeviceUiStore()
    store.set({
      loaded: true,
      devices: [
        {
          deviceId: 'dev-1',
          ownerAccountId: 'a',
          deviceName: 'Mac',
          platform: 'darwin',
          arch: 'arm64',
          runnerVersion: '0.2.3',
          roots: [],
          capabilities: { fs: true, proc: true, shell: 'bash' },
          online: true,
          createdAt: 1,
          lastSeenAt: 1,
        },
      ],
      bindings: [],
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    })

    let resolveBrowse: ((val: { path: string; entries: Array<{ name: string; path: string; type: 'directory' }> }) => void) | undefined
    let rejectBrowse: ((err: Error) => void) | undefined
    let browseAttempt = 0
    const browseDeviceRoots = vi.fn(
      () =>
        new Promise<{ path: string; entries: Array<{ name: string; path: string; type: 'directory' }> }>((resolve, reject) => {
          browseAttempt += 1
          if (browseAttempt === 1) resolveBrowse = resolve
          else rejectBrowse = reject
        }),
    )
    const useDevice = <T,>(selector: (snap: ReturnType<DeviceUiStore['getSnapshot']>) => T): T =>
      selector(useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot))

    const view = render(
      <Panel
        wide
        t={translate}
        refresh={vi.fn(async () => undefined)}
        createPairingCode={vi.fn(async () => ({
          code: 'DSH-1111-2222',
          expiresAt: 1,
          pairPath: '/p',
          tunnelPath: '/t',
          hubOrigin: 'http://127.0.0.1:3000',
        }))}
        revokeDevice={vi.fn(async () => undefined)}
        browseDeviceRoots={browseDeviceRoots}
        createCloudWorkspace={vi.fn(async () => ({ workspaceId: 'w', title: 't', path: '/p' }))}
        createDeviceWorkspace={vi.fn(async () => ({
          workspaceId: 'w',
          deviceId: 'dev-1',
          remoteRoot: '/r',
          ownerAccountId: 'a',
          platform: 'darwin' as const,
          online: true,
          createdAt: 1,
        }))}
        unbindWorkspace={vi.fn(async () => undefined)}
        useDevice={useDevice}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Manage local devices and workspaces' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pair new device' }))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))
    await act(async () => {
      await Promise.resolve()
    })
    act(() => {
      vi.advanceTimersByTime(2000)
    })

    // Trigger browse effect then unmount before resolve -> hits `if (!active) return` on resolve.
    fireEvent.click(screen.getByRole('tab', { name: 'New workspace' }))
    view.unmount()
    await act(async () => {
      resolveBrowse?.({ path: '', entries: [{ name: 'r', path: '/r', type: 'directory' }] })
      await Promise.resolve()
    })

    // Second render: unmount before reject -> hits `if (!active) return` on reject.
    const view2 = render(
      <Panel
        wide
        t={translate}
        refresh={vi.fn(async () => undefined)}
        createPairingCode={vi.fn(async () => ({ code: 'C', expiresAt: 1, pairPath: '/p', tunnelPath: '/t' }))}
        revokeDevice={vi.fn(async () => undefined)}
        browseDeviceRoots={browseDeviceRoots}
        createCloudWorkspace={vi.fn(async () => ({ workspaceId: 'w', title: 't', path: '/p' }))}
        createDeviceWorkspace={vi.fn(async () => ({
          workspaceId: 'w',
          deviceId: 'dev-1',
          remoteRoot: '/r',
          ownerAccountId: 'a',
          platform: 'darwin' as const,
          online: true,
          createdAt: 1,
        }))}
        unbindWorkspace={vi.fn(async () => undefined)}
        useDevice={useDevice}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Manage local devices and workspaces' }))
    fireEvent.click(screen.getByRole('tab', { name: 'New workspace' }))
    view2.unmount()
    await act(async () => {
      rejectBrowse?.(new Error('late reject'))
      await Promise.resolve()
    })
    vi.useRealTimers()

    // 2. Test mountDeviceUi & client apply() end-to-end with fake ClientContext.
    const effects: Array<() => void> = []
    let registeredFooterInject: (() => DevicePanelInjected) | undefined
    let registeredBadgeInject: (() => DeviceSessionBadgeInjected) | undefined
    const refreshList = vi.fn()
    let hasWorkspaces = true

    const followFrames: Array<{ type: 'ready' | 'changed' }> = [{ type: 'ready' }, { type: 'changed' }]
    let followThrow = false
    const remoteDevice = {
      listDevices: vi.fn(async () => ({ ok: true as const, value: [] })),
      listWorkspaceBindings: vi.fn(async () => ({ ok: true as const, value: [] })),
      follow: vi.fn((signal?: AbortSignal) => ({
        async *[Symbol.asyncIterator]() {
          if (followThrow) throw new Error('stream closed')
          for (const frame of followFrames) {
            if (signal?.aborted) break
            yield frame
          }
        },
      })),
      createPairingCode: vi.fn(async () => ({
        ok: true as const,
        value: { code: 'DSH-1', expiresAt: 1, pairPath: '/p', tunnelPath: '/t' },
      })),
      revokeDevice: vi.fn(async () => ({ ok: true as const, value: undefined })),
      browseDeviceRoots: vi.fn(async () => ({ ok: true as const, value: { path: '', entries: [] } })),
      createCloudWorkspace: vi.fn(async () => ({ ok: true as const, value: { workspaceId: 'w1', title: 't', path: '/p' } })),
      createDeviceWorkspace: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceId: 'w2',
          deviceId: 'd1',
          remoteRoot: '/r',
          ownerAccountId: 'a',
          platform: 'darwin' as const,
          online: true,
          createdAt: 1,
        },
      })),
      unbindWorkspace: vi.fn(async () => ({ ok: true as const, value: true })),
    }

    const disposeRemote = vi.fn(async () => undefined)
    const disposeUi = vi.fn(async () => {
      for (const cleanup of effects.splice(0)) cleanup()
    })

    const wsListSnap = { items: [{ workspaceId: 'ws-1', sessionIds: ['s-1'] }] }
    const wsListeners = new Set<() => void>()
    const identityListeners = new Set<() => void>()
    let currentIdentityAccount: { readonly id: string } | undefined = { id: 'alice' }
    let hasIdentity = true
    const wsObj = {
      refreshList,
      list: {
        getSnapshot: () => wsListSnap,
        subscribe: (listener: () => void) => {
          wsListeners.add(listener)
          return () => {
            wsListeners.delete(listener)
          }
        },
      },
    }

    const fakeCtx = {
      remote: {
        $mount: vi.fn(async () => disposeRemote),
        device: remoteDevice,
      },
      locale: {
        register: vi.fn(() => () => undefined),
      },
      workspaces: wsObj,
      effect: vi.fn((fn: () => () => void) => {
        effects.push(fn())
      }),
      get: vi.fn((key: string) => {
        if (key === 'workspaces' && hasWorkspaces) {
          return wsObj
        }
        if (key === 'identitySession' && hasIdentity) {
          return {
            getSnapshot: () => ({
              ...(currentIdentityAccount !== undefined ? { current: currentIdentityAccount } : {}),
            }),
            subscribe: (listener: () => void) => {
              identityListeners.add(listener)
              return () => {
                identityListeners.delete(listener)
              }
            },
          }
        }
        return undefined
      }),
      slots: {
        inject: vi.fn((_name: string, fn: () => void) => {
          fn()
        }),
        register: vi.fn((desc: { name: string; inject: () => unknown }) => {
          if (desc.name === 'sidebar.footer.action') {
            registeredFooterInject = desc.inject as () => DevicePanelInjected
          } else if (desc.name === 'sidebar.session.row.trailing') {
            registeredBadgeInject = desc.inject as () => DeviceSessionBadgeInjected
          }
          return () => undefined
        }),
      },
      inject: vi.fn((deps: string[], fn: (c: unknown) => void) => {
        if (deps.includes('workspaces') && !hasWorkspaces) {
          return Object.assign(Promise.resolve(), { dispose: disposeUi })
        }
        if (deps.includes('identitySession') && !hasIdentity) {
          return Object.assign(Promise.resolve(), { dispose: disposeUi })
        }
        fn(fakeCtx)
        return Object.assign(Promise.resolve(), { dispose: disposeUi })
      }),
    }

    const dispose = await clientApply(fakeCtx as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(remoteDevice.listDevices.mock.calls.length).toBeGreaterThanOrEqual(2)

    const footerFace = registeredFooterInject!()
    const badgeFace = registeredBadgeInject!()

    // Test reactive workspaceList observable caching, listener notification, and empty fallback.
    let wsNotified = 0
    const unsubWs = badgeFace.hooks.workspaceList.subscribe(() => {
      wsNotified += 1
    })
    const wsSnap1 = badgeFace.hooks.workspaceList.getSnapshot()
    expect(wsSnap1.items).toEqual([{ workspaceId: 'ws-1', sessionIds: ['s-1'] }])
    expect(badgeFace.hooks.workspaceList.getSnapshot()).toBe(wsSnap1)
    for (const listener of wsListeners) listener()
    expect(wsNotified).toBe(1)
    unsubWs()

    // Test identitySession sync: same-account no-op, account switch (re-fetches), and sign-out (clears store).
    const callsBeforeIdentity = remoteDevice.listDevices.mock.calls.length
    for (const listener of identityListeners) listener() // same account 'alice' -> no-op
    expect(remoteDevice.listDevices).toHaveBeenCalledTimes(callsBeforeIdentity)

    currentIdentityAccount = { id: 'bob' }
    for (const listener of identityListeners) listener() // switch to 'bob' -> clears & refreshes
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(remoteDevice.listDevices.mock.calls.length).toBeGreaterThan(callsBeforeIdentity)

    // Switch to 'charlie' with refresh rejecting to exercise the catch handler cleanly.
    remoteDevice.listDevices.mockRejectedValueOnce(new Error('switch refresh fail'))
    currentIdentityAccount = { id: 'charlie' }
    for (const listener of identityListeners) listener()
    await new Promise(resolve => setTimeout(resolve, 10))

    // Sign out -> clears store without refreshing.
    const callsBeforeSignOut = remoteDevice.listDevices.mock.calls.length
    currentIdentityAccount = undefined
    for (const listener of identityListeners) listener()
    expect(footerFace.hooks.device.getSnapshot()).toEqual({ devices: [], bindings: [], loaded: false })
    expect(remoteDevice.listDevices).toHaveBeenCalledTimes(callsBeforeSignOut)

    // Test mounting without workspaces and without identitySession.
    hasWorkspaces = false
    hasIdentity = false
    const disposeNoWs = await mountDeviceUi(fakeCtx as never, {} as never)
    const noWsBadge = registeredBadgeInject!()
    expect(noWsBadge.hooks.workspaceList.getSnapshot()).toEqual({ items: [] })
    noWsBadge.hooks.workspaceList.subscribe(() => undefined)()
    await disposeNoWs()
    hasWorkspaces = true
    hasIdentity = true

    // Test every injected action ok:true branch.
    await expect(footerFace.createPairingCode()).resolves.toMatchObject({ code: 'DSH-1' })
    await footerFace.revokeDevice('d1')
    await expect(footerFace.browseDeviceRoots('d1')).resolves.toEqual({ path: '', entries: [] })
    await expect(footerFace.createCloudWorkspace('t')).resolves.toMatchObject({ workspaceId: 'w1' })
    await expect(footerFace.createDeviceWorkspace({ deviceId: 'd1', remoteRoot: '/r' })).resolves.toMatchObject({ workspaceId: 'w2' })
    await footerFace.unbindWorkspace('w2')
    expect(refreshList).toHaveBeenCalledTimes(2)

    // Test every injected action ok:false branch + pullSnapshot !ok branch.
    const errRes = { ok: false as const, error: new Error('rpc-fail') }
    remoteDevice.listDevices.mockResolvedValueOnce(errRes as never)
    await footerFace.refresh()
    remoteDevice.createPairingCode.mockResolvedValueOnce(errRes as never)
    await expect(footerFace.createPairingCode()).rejects.toThrow('rpc-fail')
    remoteDevice.revokeDevice.mockResolvedValueOnce(errRes as never)
    await expect(footerFace.revokeDevice('d1')).rejects.toThrow('rpc-fail')
    remoteDevice.browseDeviceRoots.mockResolvedValueOnce(errRes as never)
    await expect(footerFace.browseDeviceRoots('d1')).rejects.toThrow('rpc-fail')
    remoteDevice.createCloudWorkspace.mockResolvedValueOnce(errRes as never)
    await expect(footerFace.createCloudWorkspace('t')).rejects.toThrow('rpc-fail')
    remoteDevice.createDeviceWorkspace.mockResolvedValueOnce(errRes as never)
    await expect(footerFace.createDeviceWorkspace({ deviceId: 'd1', remoteRoot: '/r' })).rejects.toThrow('rpc-fail')
    remoteDevice.unbindWorkspace.mockResolvedValueOnce(errRes as never)
    await expect(footerFace.unbindWorkspace('w2')).rejects.toThrow('rpc-fail')

    await dispose()
    expect(disposeUi).toHaveBeenCalledTimes(2)
    expect(disposeRemote).toHaveBeenCalledTimes(2)

    // Test initial refresh rejecting (does NOT start follow() before sign-in),
    // then follow() stream throwing once authenticated (caught cleanly),
    // plus aborted mid-stream frame and mountDeviceUi rejection rollback.
    followThrow = true
    remoteDevice.listDevices.mockRejectedValueOnce(new Error('initial refresh reject'))
    const dispose2 = await mountDeviceUi(fakeCtx as never, {} as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    await dispose2()

    const dispose2b = await mountDeviceUi(fakeCtx as never, {} as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    await dispose2b()

    followThrow = false
    let releaseAbortedFrame: (() => void) | undefined
    remoteDevice.follow.mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'ready' as const }
        await new Promise<void>((resolve) => {
          releaseAbortedFrame = resolve
        })
        yield { type: 'changed' as const }
      },
    }))
    const dispose3 = await mountDeviceUi(fakeCtx as never, {} as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    await dispose3()
    releaseAbortedFrame?.()
    await new Promise(resolve => setTimeout(resolve, 10))

    const failingCtx = {
      ...fakeCtx,
      inject: vi.fn(() => Object.assign(Promise.reject(new Error('ui boot failed')), { dispose: disposeUi })),
    }
    await expect(mountDeviceUi(failingCtx as never, {} as never)).rejects.toThrow('ui boot failed')
  })
})
