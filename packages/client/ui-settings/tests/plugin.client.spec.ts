import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '../src/client/index.ts'
import { SettingsSchemaService } from '../src/client/schema.ts'
import { ConfigForms } from '../src/client/config-form.ts'

const schema = z.object({ preference: z.string().required() }).toJSON()

function described(preference: string, revision: number) {
  const namespace: SettingsNamespaceView = {
    ns: 'ui-test',
    schema: JSON.parse(JSON.stringify(schema)) as SettingsNamespaceView['schema'],
    value: { preference },
    autoGenerate: true,
    applies: 'live',
    secrets: [],
    revision,
  }
  return { ok: true as const, value: { writable: true, hasDocument: true, namespaces: [namespace] } }
}

function bench() {
  const describeCall = vi.fn().mockResolvedValue(described('light', 0))
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const remote = new TestRemote(ctx, { settings: { describe: describeCall } })
  remote.$host = { home: undefined, isLoopback: false }
  return { ctx, describeCall, remote, fiber: ctx.plugin({ inject: [...inject], apply }) }
}

describe('settings domain base plugin', () => {
  it('mounts the scope service under configForms and reads once eagerly', async () => {
    const { ctx, describeCall, fiber } = bench()
    await fiber.await()
    expect(ctx.get('configForms')).toBeInstanceOf(ConfigForms)
    expect(ctx.get('settingsSchema')).toBeInstanceOf(SettingsSchemaService)
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(1) })
  })

  it('refreshes remote ConfigForm values and revisions on document commits and connection resets', async () => {
    const { ctx, describeCall, remote, fiber } = bench()
    await fiber.await()
    await ctx.configForms.describe().ensure()
    const scope = ctx.configForms.get<{ preference: string }>('ui-test')
    expect(scope.getSnapshot()).toMatchObject({
      status: 'ready', value: { preference: 'light' }, revision: 0, writable: true,
    })
    describeCall.mockResolvedValue(described('dark', 1))
    remote.emit('settings/document-updated', ['ui-test', 1])
    await vi.waitFor(() => {
      expect(scope.getSnapshot()).toMatchObject({ value: { preference: 'dark' }, revision: 1 })
    })
    describeCall.mockResolvedValue(described('system', 2))
    ctx.emit('connection/reset')
    await vi.waitFor(() => {
      expect(scope.getSnapshot()).toMatchObject({ value: { preference: 'system' }, revision: 2 })
    })
  })

  it('fiber disposal retires the service and its invalidation subscriptions', async () => {
    const { ctx, describeCall, remote, fiber } = bench()
    await fiber.await()
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(1) })
    await fiber.dispose()
    expect(ctx.get('configForms')).toBeUndefined()
    expect(ctx.get('settingsSchema')).toBeUndefined()
    remote.emit('settings/document-updated', ['ui-test', 0])
    ctx.emit('connection/reset')
    await Promise.resolve()
    expect(describeCall).toHaveBeenCalledTimes(1)
  })

  it('loads on remoteAccess grant and resets cached settings when access is revoked', async () => {
    const describeCall = vi.fn().mockResolvedValue(described('admin-value', 1))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const remote = new TestRemote(ctx, { settings: { describe: describeCall } })
    remote.$host = { home: undefined, isLoopback: false }
    let grant: (() => (() => void)) | undefined
    let revoke: (() => void) | undefined
    ctx.provide('remoteAccess', {
      whenAccess: vi.fn((action: string, effect: () => (() => void)) => {
        if (action === 'settings/describe') grant = effect
        return () => { revoke?.(); revoke = undefined }
      }),
    } as never)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    // Before sign-in / grant, no describe request is sent.
    expect(describeCall).not.toHaveBeenCalled()
    expect(ctx.configForms.describe().getSnapshot()).toEqual({ status: 'idle', view: undefined, error: null })

    // On sign-in grant, mirror and ConfigForms load immediately.
    const scope = ctx.configForms.get<{ preference: string }>('ui-test')
    expect(scope.getSnapshot().status).toBe('loading')
    revoke = grant?.()
    await vi.waitFor(() => {
      expect(ctx.configForms.describe().getSnapshot().view?.namespaces[0]?.value).toEqual({ preference: 'admin-value' })
      expect(scope.getSnapshot()).toMatchObject({ status: 'ready', value: { preference: 'admin-value' }, revision: 1 })
    })

    // On sign-out / revoke, cached settings from the previous account are cleared in both mirror and ConfigForm.
    revoke?.()
    revoke = undefined
    await Promise.resolve()
    expect(ctx.configForms.describe().getSnapshot()).toEqual({ status: 'idle', view: undefined, error: null })
    expect(scope.getSnapshot()).toEqual({
      status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false,
    })

    // Invalidation while signed out does not trigger a read.
    remote.emit('settings/document-updated', ['ui-test', 2])
    await Promise.resolve()
    expect(describeCall).toHaveBeenCalledTimes(1)

    // Next account signs in and receives its own fresh describe snapshot.
    describeCall.mockResolvedValue(described('member-value', 3))
    revoke = grant?.()
    await vi.waitFor(() => {
      expect(ctx.configForms.describe().getSnapshot().view?.namespaces[0]?.value).toEqual({ preference: 'member-value' })
      expect(scope.getSnapshot()).toMatchObject({ status: 'ready', value: { preference: 'member-value' }, revision: 3 })
    })

    // Synchronous revoke-then-grant cancels the deferred reset and reloads cleanly.
    describeCall.mockResolvedValue(described('third-value', 4))
    revoke?.()
    revoke = grant?.()
    await Promise.resolve()
    await vi.waitFor(() => {
      expect(ctx.configForms.describe().getSnapshot().view?.namespaces[0]?.value).toEqual({ preference: 'third-value' })
    })
  })

  it('tracks remoteAccess even when remoteAccess mounts asynchronously after ui-settings', async () => {
    const describeCall = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'remote-access/denied', message: 'denied' } })
      .mockResolvedValueOnce(described('late-user', 5))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const remote = new TestRemote(ctx, { settings: { describe: describeCall } })
    remote.$host = { home: undefined, isLoopback: false }
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(1) })

    let grant: (() => (() => void)) | undefined
    let revoke: (() => void) | undefined
    ctx.provide('remoteAccess', {
      whenAccess: vi.fn((action: string, effect: () => (() => void)) => {
        if (action === 'settings/describe') grant = effect
        return () => { revoke?.(); revoke = undefined }
      }),
    } as never)
    await Promise.resolve()
    expect(grant).toBeDefined()
    revoke = grant?.()
    await vi.waitFor(() => {
      expect(ctx.configForms.describe().getSnapshot().view?.namespaces[0]?.value).toEqual({ preference: 'late-user' })
    })
    revoke?.()
    await Promise.resolve()
    expect(ctx.configForms.describe().getSnapshot()).toEqual({ status: 'idle', view: undefined, error: null })
  })

  it('reuses a healthy ready mirror on initial synchronous remoteAccess grant without double-reading', async () => {
    const describeCall = vi.fn().mockResolvedValue(described('owner-value', 1))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const remote = new TestRemote(ctx, { settings: { describe: describeCall } })
    remote.$host = { home: undefined, isLoopback: false }
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    await vi.waitFor(() => {
      expect(ctx.configForms.describe().getSnapshot().status).toBe('ready')
    })
    expect(describeCall).toHaveBeenCalledTimes(1)

    // Synchronous initial grant after the mirror is already ready reuses it without issuing a second describe().
    ctx.provide('remoteAccess', {
      whenAccess: vi.fn((_action: string, effect: () => (() => void)) => effect()),
    } as never)
    await Promise.resolve()
    expect(describeCall).toHaveBeenCalledTimes(1)
  })
})
