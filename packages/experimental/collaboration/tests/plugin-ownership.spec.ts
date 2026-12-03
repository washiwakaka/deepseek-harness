import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SettingsAccessScopeResolver } from '@deepseek-ai/dsh-api-settings-controller'
import type { PluginOwnershipResolver } from '@deepseek-ai/dsh-plugin-manager'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { PeerId, PeerScope, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import IdentityService from '@deepseek-ai/dsh-experimental-identity'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import CollaborationService from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeInvocation(ctx: Context, principal: PeerScope['principal'], id: PeerId): RemoteInvocation {
  const peer: PeerScope = {
    id,
    ctx,
    principal,
    interactions: 'answer',
    signal: new AbortController().signal,
    dispose: () => Promise.resolve(),
  }
  return {
    request: { namespace: 'pluginManager', method: 'listBundles', args: {} },
    service: 'pluginManager',
    peer,
    signal: new AbortController().signal,
    uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
  }
}

describe('Collaboration plugin ownership & settings scoping integration', () => {
  it('binds plugin ownership and settings namespace access to the active local-identity account', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new MemoryCredentials(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-collab-plugin-own-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(IdentityService, {
      admins: ['seed'],
      seedAccounts: [{ id: 'seed', name: 'Seed', password: 'secret-seed-1', role: 'admin' }],
    })

    let ownershipResolver: PluginOwnershipResolver | undefined
    let settingsScopeResolver: SettingsAccessScopeResolver | undefined
    const ownedRowsByAccount = new Map<string, ReadonlySet<string>>([
      ['alice', new Set(['alice-tool-row'])],
      ['bob', new Set(['bob-tool-row'])],
    ])

    ctx.provide('pluginManager', {
      registerOwnershipResolver(resolver: PluginOwnershipResolver) {
        ownershipResolver = resolver
        return () => { if (ownershipResolver === resolver) ownershipResolver = undefined }
      },
      ownedRowIds(ownerId: string) {
        return ownedRowsByAccount.get(ownerId) ?? new Set()
      },
    } as never)
    ctx.provide('settingsController', {
      registerAccessScope(resolver: SettingsAccessScopeResolver) {
        settingsScopeResolver = resolver
        return () => { if (settingsScopeResolver === resolver) settingsScopeResolver = undefined }
      },
    } as never)

    const collab = ctx.plugin(CollaborationService, { actors: [] })
    await collab.await()

    expect(ownershipResolver).toBeDefined()
    expect(settingsScopeResolver).toBeDefined()

    // Register seed admin, Alice, and Bob on distinct browser sessions.
    const seedPeer = 'peer-seed' as PeerId
    const alicePeer = 'peer-alice' as PeerId
    const bobPeer = 'peer-bob' as PeerId
    const anonPeer = 'peer-anon' as PeerId

    const asPeer = (id: PeerId) => ctx.extend({
      invocation: makeInvocation(ctx, { kind: 'local-identity', browserSessionId: id }, id),
    })

    const seed = await asPeer(seedPeer).identity.loginPassword('seed', 'secret-seed-1')
    const alice = await asPeer(alicePeer).identity.registerPassword('alice', 'secret-alice-1', 'Alice')
    await asPeer(alicePeer).identity.loginPassword('alice', 'secret-alice-1')
    const bob = await asPeer(bobPeer).identity.registerPassword('bob', 'secret-bob-1', 'Bob')
    await asPeer(bobPeer).identity.loginPassword('bob', 'secret-bob-1')

    expect(seed.seedAdmin).toBe(true)
    expect(alice.seedAdmin).toBe(false)
    expect(bob.seedAdmin).toBe(false)

    // Unrestricted when outside RPC or called by the local owner principal.
    expect(ownershipResolver!(undefined)).toBeUndefined()
    expect(ownershipResolver!(makeInvocation(ctx, { kind: 'owner' }, 'peer-owner' as PeerId))).toBeUndefined()
    expect(settingsScopeResolver!(undefined)).toBeUndefined()
    expect(settingsScopeResolver!(makeInvocation(ctx, { kind: 'owner' }, 'peer-owner' as PeerId))).toBeUndefined()

    // Seed admin gets fullControl and unrestricted settings.
    const seedInv = makeInvocation(ctx, { kind: 'local-identity', browserSessionId: seedPeer }, seedPeer)
    expect(ownershipResolver!(seedInv)).toEqual({ ownerId: seed.id, fullControl: true })
    expect(settingsScopeResolver!(seedInv)).toBeUndefined()

    // Alice gets scoped ownership and settings access strictly limited to her owned bundle rows.
    const aliceInv = makeInvocation(ctx, { kind: 'local-identity', browserSessionId: alicePeer }, alicePeer)
    expect(ownershipResolver!(aliceInv)).toEqual({ ownerId: alice.id, fullControl: false })
    const aliceScope = settingsScopeResolver!(aliceInv)
    expect(aliceScope?.allowDocument).toBe(false)
    expect(aliceScope?.canAccessNamespace('alice-tool-row')).toBe(true)
    expect(aliceScope?.canAccessNamespace('bob-tool-row')).toBe(false)
    expect(aliceScope?.canAccessNamespace('llm-deepseek')).toBe(false)

    // Bob only accesses his own bundle rows.
    const bobInv = makeInvocation(ctx, { kind: 'local-identity', browserSessionId: bobPeer }, bobPeer)
    expect(ownershipResolver!(bobInv)).toEqual({ ownerId: bob.id, fullControl: false })
    const bobScope = settingsScopeResolver!(bobInv)
    expect(bobScope?.allowDocument).toBe(false)
    expect(bobScope?.canAccessNamespace('bob-tool-row')).toBe(true)
    expect(bobScope?.canAccessNamespace('alice-tool-row')).toBe(false)

    // Unsigned local-identity session is denied everything.
    const anonInv = makeInvocation(ctx, { kind: 'local-identity', browserSessionId: anonPeer }, anonPeer)
    expect(ownershipResolver!(anonInv)).toEqual({ ownerId: '', fullControl: false })
    const anonScope = settingsScopeResolver!(anonInv)
    expect(anonScope?.allowDocument).toBe(false)
    expect(anonScope?.canAccessNamespace('alice-tool-row')).toBe(false)

    // Disposing Collaboration removes both registrations cleanly.
    await collab.dispose()
    expect(ownershipResolver).toBeUndefined()
    expect(settingsScopeResolver).toBeUndefined()
  })
})
