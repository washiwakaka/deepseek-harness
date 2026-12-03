import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import { TypertRemoteService, type PeerId, type PeerScope, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import IdentityService, {
  AccountId,
  IDENTITY_CLOSED_PROVIDER,
  IdentityError,
  LOCAL_USERS_KEY,
  occupancyOf,
} from '../src/index.ts'
import type { Config } from '../src/types.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function setup(config: Config = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  new MemoryCredentials(ctx)
  const pluginConfig: { lines?: { id: string; name: string }[]; admins?: string[] } = {}
  if (config.lines !== undefined) pluginConfig.lines = config.lines.map(line => ({ id: line.id, name: line.name }))
  if (config.admins !== undefined) pluginConfig.admins = [...config.admins]
  await ctx.plugin(IdentityService, pluginConfig)
  return ctx
}

function caller(ctx: Context, id: string): Context {
  const peer = {
    id: id as PeerId,
    ctx,
    principal: { kind: 'owner' as const },
    interactions: 'answer' as const,
    signal: new AbortController().signal,
    dispose: () => Promise.resolve(),
  } satisfies PeerScope
  const invocation: RemoteInvocation = {
    request: { namespace: 'identity', method: 'loginPassword', args: {} },
    service: 'identity',
    peer,
    signal: peer.signal,
    uplink: () => ({ async *[Symbol.asyncIterator]() {} }),
  }
  return ctx.extend({ invocation })
}

describe('local identity accounts', () => {
  it('registers, signs in, and lists the password method', async () => {
    const ctx = await setup()
    expect(ctx.identity.listMethods()).toEqual([{ id: 'password', kind: 'password' }])
    const created = await ctx.identity.registerPassword('alice', 'password1', ' Alice ')
    expect(created).toEqual({
      id: AccountId('alice'),
      name: 'Alice',
      admin: false,
      seedAdmin: false,
      memberships: [],
    })
    expect(ctx.identity.currentAccount()).toBeUndefined()
    await expect(ctx.identity.setAccountAdmin('alice', true)).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    expect(ctx.identity.listAccounts()).toEqual([created])
    await expect(ctx.identity.loginPassword('alice', 'wrong-password')).rejects.toMatchObject({
      code: 'IDENTITY_BAD_CREDENTIALS',
    })
    await ctx.identity.loginPassword('alice', 'password1')
    expect(ctx.identity.currentAccount()).toEqual(created)
  })

  it('refuses a duplicate username and invalid names', async () => {
    const ctx = await setup()
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    await expect(ctx.identity.registerPassword('bob', 'password1', 'Bobby'))
      .rejects.toMatchObject({ code: 'IDENTITY_ACCOUNT_EXISTS' })
    await expect(ctx.identity.registerPassword('Bob', 'password1', 'Bob'))
      .rejects.toMatchObject({ code: 'IDENTITY_INVALID_ARGUMENT' })
    await expect(ctx.identity.registerPassword('abe', 'password1', '   '))
      .rejects.toMatchObject({ code: 'IDENTITY_INVALID_ARGUMENT' })
    await expect(ctx.identity.registerPassword('ab', 'short', 'Abe'))
      .rejects.toMatchObject({ code: 'IDENTITY_INVALID_ARGUMENT' })
    await expect(ctx.identity.loginPassword('carol', 'password1')).rejects.toMatchObject({
      code: 'IDENTITY_BAD_CREDENTIALS',
    })
    const raced = await Promise.allSettled([
      ctx.identity.registerPassword('zack', 'password1', 'Zack'),
      ctx.identity.registerPassword('zack', 'password1', 'Zack'),
    ])
    expect(raced.filter(row => row.status === 'fulfilled')).toHaveLength(1)
  })

  it('makes Config-listed users admin on register and lets an admin promote later users', async () => {
    const ctx = await setup({ admins: ['carol'] })
    const first = await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    const second = await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    const named = await ctx.identity.registerPassword('carol', 'password1', 'Carol')
    expect(first.admin).toBe(false)
    expect(second.admin).toBe(false)
    expect(named.admin).toBe(true)
    await ctx.identity.loginPassword('alice', 'password1')
    await expect(ctx.identity.setAccountAdmin('bob', true)).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await ctx.identity.loginPassword('carol', 'password1')
    await expect(ctx.identity.setAccountAdmin('carol', false)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(ctx.identity.setAccountAdmin('missing', true)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    const carol = caller(ctx, 'peer-carol')
    const bob = caller(ctx, 'peer-bob')
    await carol.identity.loginPassword('carol', 'password1')
    await bob.identity.loginPassword('bob', 'password1')
    const promoted = await carol.identity.setAccountAdmin('bob', true)
    expect(promoted.admin).toBe(true)
    await expect(bob.identity.setAccountAdmin('carol', false)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    const granted = await carol.identity.setAccountCapabilities('bob', ['workspace', 'terminal', 'workspace'])
    expect(granted.capabilities).toEqual(['workspace', 'terminal'])
    const cleared = await carol.identity.setAccountCapabilities('bob', [])
    expect(cleared.capabilities).toBeUndefined()
    await expect(carol.identity.setAccountCapabilities('missing', ['mcp'])).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(carol.identity.setAccountCapabilities('bob', ['bad' as never])).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(bob.identity.setAccountCapabilities('alice', ['mcp'])).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await expect(carol.identity.setAccountAdmin('carol', false)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    const demoted = await carol.identity.setAccountAdmin('bob', false)
    expect(demoted.admin).toBe(false)
    expect(bob.identity.currentAccount()?.admin).toBe(false)
    await expect(bob.identity.setAccountAdmin('alice', true)).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
  })

  it('keeps a Config admin after the stored role is dropped', async () => {
    const ctx = await setup({ admins: ['alice'] })
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    await ctx.credentials.modifyRecord(LOCAL_USERS_KEY, async (current) => {
      if (current === undefined || current.kind !== 'grant') return current
      if (typeof current.payload !== 'object' || current.payload === null || !('users' in current.payload)) {
        return current
      }
      const users = current.payload.users
      if (!Array.isArray(users)) return current
      return {
        kind: 'grant',
        payload: {
          users: users.map((user) => {
            if (typeof user !== 'object' || user === null) return user
            const { role: _role, ...rest } = user as { role?: unknown }
            void _role
            return rest
          }),
          lines: 'lines' in current.payload ? current.payload.lines : [],
        },
      }
    })
    await ctx.identity.loginPassword('alice', 'password1')
    expect(ctx.identity.currentAccount()?.admin).toBe(true)
    await ctx.identity.loginPassword('bob', 'password1')
    expect(ctx.identity.currentAccount()?.admin).toBe(false)
  })

  it('clears the signed-in account on logout', async () => {
    const ctx = await setup()
    await ctx.identity.registerPassword('eve', 'password1', 'Eve')
    await ctx.identity.loginPassword('eve', 'password1')
    ctx.identity.logout()
    expect(ctx.identity.currentAccount()).toBeUndefined()
    expect(ctx.identity.listAccounts()).toHaveLength(1)
  })

  it('keeps two Remote callers signed in independently', async () => {
    class Anchor extends TypertRemoteService {
      constructor(owner: Context) {
        super(owner, 'identityInvocationAnchor')
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    new MemoryCredentials(ctx)
    await ctx.plugin(Anchor)
    await ctx.plugin(IdentityService, {})
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    const alice = caller(ctx, 'peer-alice')
    const bob = caller(ctx, 'peer-bob')
    await alice.identity.loginPassword('alice', 'password1')
    await bob.identity.loginPassword('bob', 'password1')
    expect(alice.identity.currentAccount()?.id).toBe(AccountId('alice'))
    expect(bob.identity.currentAccount()?.id).toBe(AccountId('bob'))
    expect(ctx.identity.accountForBrowserSession('peer-alice')?.id).toBe(AccountId('alice'))
    expect(ctx.identity.accountForBrowserSession('peer-bob')?.id).toBe(AccountId('bob'))
    expect(ctx.identity.currentAccount()).toBeUndefined()
    alice.identity.logout()
    expect(alice.identity.currentAccount()).toBeUndefined()
    expect(ctx.identity.accountForBrowserSession('peer-alice')).toBeUndefined()
    expect(bob.identity.currentAccount()?.id).toBe(AccountId('bob'))
  })

  it('keeps two Remote callers signed in independently without a prior Remote Service', async () => {
    const ctx = await setup()
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    const alice = caller(ctx, 'peer-alice')
    const bob = caller(ctx, 'peer-bob')
    await alice.identity.loginPassword('alice', 'password1')
    await bob.identity.loginPassword('bob', 'password1')
    expect(alice.identity.currentAccount()?.id).toBe(AccountId('alice'))
    expect(bob.identity.currentAccount()?.id).toBe(AccountId('bob'))
    expect(ctx.identity.currentAccount()).toBeUndefined()
    alice.identity.logout()
    expect(alice.identity.currentAccount()).toBeUndefined()
    expect(bob.identity.currentAccount()?.id).toBe(AccountId('bob'))
  })

  it('keeps business-line memberships independent and drives occupancy from the active line', async () => {
    const ctx = await setup({
      admins: ['alice'],
      lines: [
        { id: 'core', name: 'Core' },
        { id: 'guest', name: 'Guest' },
      ],
    })
    expect(ctx.identity.listLines()).toEqual([
      { id: 'core', name: 'Core' },
      { id: 'guest', name: 'Guest' },
    ])
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.loginPassword('alice', 'password1')
    const unsigned = ctx.identity.currentAccount()
    expect(unsigned).toBeDefined()
    if (unsigned === undefined) return
    expect(occupancyOf(unsigned)).toEqual({
      group: '',
      providers: [IDENTITY_CLOSED_PROVIDER],
      models: [IDENTITY_CLOSED_PROVIDER],
    })
    await ctx.identity.joinLine('core')
    expect(ctx.identity.currentAccount()).toMatchObject({
      activeLineId: 'core',
      memberships: [{ lineId: 'core', modelIds: [] }],
    })
    await ctx.identity.joinLine('guest')
    await ctx.identity.setLineModels('core', ['deepseek-official/deepseek-chat'])
    await ctx.identity.setLineModels('guest', ['qwen-token-plan/qwen-plus'])
    const onCore = ctx.identity.currentAccount()
    expect(onCore).toBeDefined()
    if (onCore === undefined) return
    expect(occupancyOf(onCore)).toEqual({
      group: 'core',
      providers: ['deepseek-official'],
      models: ['deepseek-official/deepseek-chat'],
    })
    await ctx.identity.setActiveLine('guest')
    const onGuest = ctx.identity.currentAccount()
    expect(onGuest).toBeDefined()
    if (onGuest === undefined) return
    expect(occupancyOf(onGuest)).toEqual({
      group: 'guest',
      providers: ['qwen-token-plan'],
      models: ['qwen-token-plan/qwen-plus'],
    })
    await ctx.identity.registerPassword('bob', 'password1', 'Bob')
    await ctx.identity.leaveLine('core')
    await ctx.identity.createLine('ops', 'Ops')
    expect(ctx.identity.listLines().map(line => line.id)).toEqual(['core', 'guest', 'ops'])
    await expect(ctx.identity.createLine('Bad', 'X')).rejects.toMatchObject({ code: 'IDENTITY_INVALID_ARGUMENT' })
    await expect(ctx.identity.createLine('ops', 'Ops')).rejects.toMatchObject({ code: 'IDENTITY_LINE_EXISTS' })
    expect(ctx.identity.currentAccount()?.memberships.some(row => row.lineId === 'ops')).toBe(true)
    await ctx.identity.leaveLine('guest')
    expect(ctx.identity.currentAccount()?.memberships.map(row => row.lineId)).toEqual(['ops'])
    await ctx.identity.setActiveLine(undefined)
    const cleared = ctx.identity.currentAccount()
    expect(cleared).toBeDefined()
    if (cleared === undefined) return
    expect(cleared.activeLineId).toBeUndefined()
    expect(await ctx.identity.listCatalogModels()).toEqual([])
    ctx.identity.logout()
    await ctx.identity.loginPassword('bob', 'password1')
    await expect(ctx.identity.createLine('lab', 'Lab')).rejects.toMatchObject({ code: 'IDENTITY_UNAUTHORIZED' })
    ctx.identity.logout()
    await expect(ctx.identity.createLine('lab', 'Lab')).rejects.toMatchObject({ code: 'IDENTITY_UNAUTHORIZED' })
  })


  it('fails loud when credentials are missing', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const service = new IdentityService(ctx, {})
    await expect(service.registerPassword('alice', 'password1', 'Alice')).rejects.toBeInstanceOf(IdentityError)
  })

  it('refuses invalid Config lines and duplicate method ids', () => {
    const bad = new Context()
    contexts.push(bad)
    expect(() => new IdentityService(bad, { lines: [{ id: 'Bad', name: 'X' }] })).toThrow(IdentityError)
    const badAdmin = new Context()
    contexts.push(badAdmin)
    expect(() => new IdentityService(badAdmin, { admins: ['Bad'] })).toThrow(IdentityError)
    const dupAdmins = new Context()
    contexts.push(dupAdmins)
    expect(() => new IdentityService(dupAdmins, { admins: ['alice', 'alice'] })).not.toThrow()
    const dup = new Context()
    contexts.push(dup)
    expect(() => new IdentityService(dup, {
      lines: [{ id: 'core', name: 'Core' }, { id: 'core', name: 'Dup' }],
    })).toThrow(IdentityError)
    const ctx = new Context()
    contexts.push(ctx)
    const service = new IdentityService(ctx, {})
    expect(() => service.registerMethod({ id: 'password', kind: 'password' })).toThrow(IdentityError)
    const dispose = service.registerMethod({ id: 'github', kind: 'oauth' })
    expect(service.listMethods()).toHaveLength(2)
    dispose()
    expect(service.listMethods()).toEqual([{ id: 'password', kind: 'password' }])
  })

  it('lists Settings models when llm is loaded and skips a failing provider', async () => {
    const ctx = await setup()
    class CatalogLlm extends Service {
      constructor() { super(ctx, 'llm') }
      listProviders() {
        return [{ id: 'mock' }, { id: 'down' }]
      }
      async listModels(provider: string) {
        if (provider === 'down') throw new Error('offline')
        return [{ id: 'chat', name: 'Chat' }]
      }
    }
    new CatalogLlm()
    expect(await ctx.identity.listCatalogModels()).toEqual([
      { id: 'mock/chat', name: 'mock · Chat' },
    ])
  })

  it('rejects unknown lines, non-members, and invalid model ids', async () => {
    const ctx = await setup({ lines: [{ id: 'core', name: 'Core' }, { id: 'guest', name: 'Guest' }] })
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.identity.loginPassword('alice', 'password1')
    await expect(ctx.identity.joinLine('missing')).rejects.toMatchObject({ code: 'IDENTITY_UNKNOWN_LINE' })
    await ctx.identity.joinLine('core')
    await ctx.identity.joinLine('core')
    await expect(ctx.identity.setLineModels('guest', [])).rejects.toMatchObject({ code: 'IDENTITY_NOT_MEMBER' })
    await expect(ctx.identity.setLineModels('core', ['not-a-route'])).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await ctx.identity.setLineModels('core', ['mock/a', 'mock/a', 'mock/b'])
    expect(ctx.identity.currentAccount()?.memberships[0]?.modelIds).toEqual(['mock/a', 'mock/b'])
    await expect(ctx.identity.setActiveLine('guest')).rejects.toMatchObject({ code: 'IDENTITY_NOT_MEMBER' })
    await expect(ctx.identity.createLine('core', 'Core')).rejects.toMatchObject({ code: 'IDENTITY_UNAUTHORIZED' })
    await expect(ctx.identity.createLine('Bad', 'X')).rejects.toMatchObject({ code: 'IDENTITY_UNAUTHORIZED' })
    await expect(ctx.identity.createLine('ops', '   ')).rejects.toMatchObject({ code: 'IDENTITY_UNAUTHORIZED' })
  })

  it('treats an active line without membership as closed occupancy', () => {
    expect(occupancyOf({
      id: AccountId('alice'),
      name: 'Alice',
      admin: false,
      seedAdmin: false,
      activeLineId: 'core',
      memberships: [],
    })).toEqual({
      group: 'core',
      providers: [IDENTITY_CLOSED_PROVIDER],
      models: [IDENTITY_CLOSED_PROVIDER],
    })
  })

  it('fails loud when the local-users record is not a grant payload', async () => {
    const ctx = await setup()
    await ctx.credentials.modifyRecord(LOCAL_USERS_KEY, async () => ({ kind: 'api-key', key: 'x' }))
    await expect(ctx.identity.registerPassword('alice', 'password1', 'Alice')).rejects.toBeInstanceOf(Error)
    await ctx.credentials.modifyRecord(LOCAL_USERS_KEY, async () => ({ kind: 'grant', payload: { users: 1 } }))
    await expect(ctx.identity.loginPassword('alice', 'password1')).rejects.toBeInstanceOf(Error)
  })

  it('rejects a truncated hash, a missing sign-in method, and a corrupt reload', async () => {
    const ctx = await setup()
    await ctx.identity.registerPassword('alice', 'password1', 'Alice')
    await ctx.credentials.modifyRecord(LOCAL_USERS_KEY, async (current) => {
      if (current === undefined || current.kind !== 'grant') return current
      if (typeof current.payload !== 'object' || current.payload === null || !('users' in current.payload)) {
        return current
      }
      const users = current.payload.users
      if (!Array.isArray(users)) return current
      return {
        kind: 'grant',
        payload: {
          users: users.map((user) => {
            if (typeof user !== 'object' || user === null) return user
            return { ...user, hash: '00' }
          }),
          lines: 'lines' in current.payload ? current.payload.lines : [],
        },
      }
    })
    await expect(ctx.identity.loginPassword('alice', 'password1')).rejects.toMatchObject({
      code: 'IDENTITY_BAD_CREDENTIALS',
    })
    const methods = Reflect.get(ctx.identity, 'methods') as Map<string, unknown>
    methods.clear()
    await expect(ctx.identity.loginPassword('alice', 'password1')).rejects.toMatchObject({
      code: 'IDENTITY_UNKNOWN_METHOD',
    })
    methods.set('password', { id: 'password', kind: 'password' })
    const credentials = ctx.credentials
    const original = credentials.readRecord.bind(credentials)
    credentials.readRecord = async () => {
      throw new Error('unreadable')
    }
    await expect(ctx.identity.registerPassword('carol', 'password1', 'Carol')).rejects.toMatchObject({
      code: 'IDENTITY_ACCOUNTS_CORRUPT',
    })
    credentials.readRecord = original
  })

  it('supports self-service password change, admin password reset, and preserves seed password changes across restarts', async () => {
    const ctx1 = new Context()
    contexts.push(ctx1)
    const store = new MemoryCredentials(ctx1)
    await ctx1.plugin(IdentityService, {
      admins: ['super'],
      seedAccounts: [{ id: 'super', password: 'InitPassword1', name: 'Super', role: 'admin' }],
    })
    await ctx1.identity.loginPassword('super', 'InitPassword1')
    await expect(ctx1.identity.changePassword('wrong-pass', 'NewPassword1')).rejects.toMatchObject({
      code: 'IDENTITY_BAD_CREDENTIALS',
    })
    await expect(ctx1.identity.changePassword('InitPassword1', 'short')).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await ctx1.identity.changePassword('InitPassword1', 'SuperNewPass2')
    ctx1.identity.logout()
    await expect(ctx1.identity.loginPassword('super', 'InitPassword1')).rejects.toMatchObject({
      code: 'IDENTITY_BAD_CREDENTIALS',
    })
    await expect(ctx1.identity.loginPassword('super', 'SuperNewPass2')).resolves.toMatchObject({ id: 'super' })

    // Restarting against the same credentials store with seedAccounts must not overwrite the changed password.
    const ctx2 = new Context()
    contexts.push(ctx2)
    ctx2.provide('credentials', store)
    await ctx2.plugin(IdentityService, {
      admins: ['super'],
      seedAccounts: [{ id: 'super', password: 'InitPassword1', name: 'Super', role: 'admin' }],
    })
    await expect(ctx2.identity.loginPassword('super', 'InitPassword1')).rejects.toMatchObject({
      code: 'IDENTITY_BAD_CREDENTIALS',
    })
    await ctx2.identity.loginPassword('super', 'SuperNewPass2')

    // Admin password reset hierarchy: super resets admin and member; plain admin resets member only.
    await ctx2.identity.registerPassword('roomadmin', 'AdminPass1', 'Room Admin')
    await ctx2.identity.registerPassword('bob', 'BobPass123', 'Bob')
    await ctx2.identity.setAccountAdmin('roomadmin', true)
    await expect(ctx2.identity.resetPassword('super', 'AnotherPass1')).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(ctx2.identity.resetPassword('bob', 'short')).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(ctx2.identity.resetPassword('ghost', 'ValidPass1')).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    const invalidated: unknown[] = []
    ctx2.provide('remoteAccess', {
      invalidate: (principal?: unknown) => { invalidated.push(principal) },
    } as never)
    const bobPeer1 = caller(ctx2, 'peer-bob-1')
    const bobPeer2 = caller(ctx2, 'peer-bob-2')
    await bobPeer1.identity.loginPassword('bob', 'BobPass123')
    await bobPeer2.identity.loginPassword('bob', 'BobPass123')
    await ctx2.identity.resetPassword('roomadmin', 'AdminPass2')
    await ctx2.identity.resetPassword('bob', 'BobPass456')
    // Resetting Bob's password revokes all active browser sessions for Bob.
    expect(ctx2.identity.accountForBrowserSession('peer-bob-1')).toBeUndefined()
    expect(ctx2.identity.accountForBrowserSession('peer-bob-2')).toBeUndefined()
    expect(invalidated).toContainEqual({ kind: 'local-identity', browserSessionId: 'peer-bob-1' })
    expect(invalidated).toContainEqual({ kind: 'local-identity', browserSessionId: 'peer-bob-2' })

    // Changing own password keeps the caller session active and revokes other browser sessions.
    await bobPeer1.identity.loginPassword('bob', 'BobPass456')
    await bobPeer2.identity.loginPassword('bob', 'BobPass456')
    invalidated.length = 0
    await bobPeer1.identity.changePassword('BobPass456', 'BobSelf789')
    expect(ctx2.identity.accountForBrowserSession('peer-bob-1')?.id).toBe('bob')
    expect(ctx2.identity.accountForBrowserSession('peer-bob-2')).toBeUndefined()
    expect(invalidated).toEqual([{ kind: 'local-identity', browserSessionId: 'peer-bob-2' }])

    // Plain admin can reset member but not another admin or seedAdmin, and cannot demote another admin to bypass the guard.
    await ctx2.identity.registerPassword('admin2', 'AdminTwo1', 'Admin 2')
    await ctx2.identity.setAccountAdmin('admin2', true)
    await ctx2.identity.loginPassword('roomadmin', 'AdminPass2')
    await expect(ctx2.identity.setAccountAdmin('admin2', false)).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await expect(ctx2.identity.resetPassword('super', 'Override123')).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await expect(ctx2.identity.resetPassword('admin2', 'Override123')).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await ctx2.identity.resetPassword('bob', 'BobPass789')

    // Ordinary member cannot reset anyone's password.
    await ctx2.identity.loginPassword('bob', 'BobPass789')
    await expect(ctx2.identity.resetPassword('roomadmin', 'Override123')).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
  })

  it('waits for late credentials hydration before accepting loginPassword on seed accounts', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(IdentityService, {
      admins: ['super'],
      seedAccounts: [
        { id: 'super', password: 'SuperPass123', name: 'Super', role: 'admin' },
        { id: 'ops', password: 'OpsPass1234', name: 'Ops', role: 'member' },
      ],
    })
    new MemoryCredentials(ctx)
    // Wait a tick for inject(['credentials']) to start hydration, then call loginPassword concurrently.
    await Promise.resolve()
    const signed = await ctx.identity.loginPassword('super', 'SuperPass123')
    expect(signed.id).toBe('super')
    expect(ctx.identity.listAccounts().map(account => account.id)).toEqual(['super', 'ops'])
  })

  it('rejects invalid seedAccounts config and clears processAccount when disabled or changed from another peer', async () => {
    const badId = new Context()
    contexts.push(badId)
    expect(() => new IdentityService(badId, {
      seedAccounts: [{ id: 'Bad', password: 'ValidPassword1', name: 'Bad' }],
    })).toThrow(IdentityError)
    const badPass = new Context()
    contexts.push(badPass)
    expect(() => new IdentityService(badPass, {
      seedAccounts: [{ id: 'ops', password: 'short', name: 'Ops' }],
    })).toThrow(IdentityError)
    const badName = new Context()
    contexts.push(badName)
    expect(() => new IdentityService(badName, {
      seedAccounts: [{ id: 'ops', password: 'ValidPassword1', name: '   ' }],
    })).toThrow(IdentityError)

    const ctx = await setup({ admins: ['super'] })
    await ctx.identity.registerPassword('super', 'SuperPass1', 'Super')
    await ctx.identity.registerPassword('bob', 'BobPass123', 'Bob')
    const superPeer = caller(ctx, 'peer-super')
    const bobPeer = caller(ctx, 'peer-bob')
    await superPeer.identity.loginPassword('super', 'SuperPass1')
    await bobPeer.identity.loginPassword('bob', 'BobPass123')
    await ctx.identity.loginPassword('bob', 'BobPass123')
    expect(ctx.identity.currentAccount()?.id).toBe('bob')
    // Changing password from bobPeer revokes Host processAccount for bob too.
    await bobPeer.identity.changePassword('BobPass123', 'BobPass456')
    expect(ctx.identity.currentAccount()).toBeUndefined()
    // Disabling bob from superPeer also clears Host processAccount for bob.
    await ctx.identity.loginPassword('bob', 'BobPass456')
    expect(ctx.identity.currentAccount()?.id).toBe('bob')
    await superPeer.identity.setAccountDisabled('bob', true)
    expect(ctx.identity.currentAccount()).toBeUndefined()
  })

  it('disables and re-enables accounts, immediately revoking active browser sessions and blocking login', async () => {
    const ctx = await setup({ admins: ['super'] })
    const invalidated: unknown[] = []
    ctx.provide('remoteAccess', {
      invalidate: (principal?: unknown) => { invalidated.push(principal) },
    } as never)
    await ctx.identity.registerPassword('super', 'SuperPass1', 'Super')
    await ctx.identity.registerPassword('roomadmin', 'AdminPass1', 'Room Admin')
    await ctx.identity.registerPassword('bob', 'BobPass123', 'Bob')
    const superPeer = caller(ctx, 'peer-super')
    const bobPeer = caller(ctx, 'peer-bob')
    const adminPeer = caller(ctx, 'peer-admin')
    await superPeer.identity.loginPassword('super', 'SuperPass1')
    await superPeer.identity.setAccountAdmin('roomadmin', true)
    await bobPeer.identity.loginPassword('bob', 'BobPass123')
    await adminPeer.identity.loginPassword('roomadmin', 'AdminPass1')
    expect(ctx.identity.accountForBrowserSession('peer-bob')?.id).toBe('bob')

    // Validation and role hierarchy guards.
    await expect(bobPeer.identity.setAccountDisabled('roomadmin', true)).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await expect(superPeer.identity.setAccountDisabled('super', true)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(adminPeer.identity.setAccountDisabled('super', true)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(superPeer.identity.setAccountDisabled('ghost', true)).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await superPeer.identity.registerPassword('admin2', 'AdminTwo1', 'Admin 2')
    await superPeer.identity.setAccountAdmin('admin2', true)
    await expect(adminPeer.identity.setAccountDisabled('admin2', true)).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })

    // Disabling Bob immediately drops Bob's browser session and blocks re-login.
    invalidated.length = 0
    const disabled = await adminPeer.identity.setAccountDisabled('bob', true)
    expect(disabled.disabled).toBe(true)
    expect(ctx.identity.accountForBrowserSession('peer-bob')).toBeUndefined()
    expect(bobPeer.identity.currentAccount()).toBeUndefined()
    expect(invalidated).toContainEqual({ kind: 'local-identity', browserSessionId: 'peer-bob' })
    await expect(bobPeer.identity.loginPassword('bob', 'BobPass123')).rejects.toMatchObject({
      code: 'IDENTITY_ACCOUNT_DISABLED',
    })

    // Re-enabling Bob restores login.
    const enabled = await superPeer.identity.setAccountDisabled('bob', false)
    expect(enabled.disabled).toBeUndefined()
    await expect(bobPeer.identity.loginPassword('bob', 'BobPass123')).resolves.toMatchObject({ id: 'bob' })
  })

  it('renames and deletes business lines, cleaning memberships without resurrecting seed lines', async () => {
    const ctx = await setup({
      admins: ['alice'],
      lines: [
        { id: 'core', name: 'Core' },
        { id: 'guest', name: 'Guest' },
      ],
    })
    await ctx.identity.registerPassword('alice', 'AlicePass1', 'Alice')
    await ctx.identity.registerPassword('bob', 'BobPass123', 'Bob')
    await ctx.identity.loginPassword('bob', 'BobPass123')
    await ctx.identity.joinLine('core')
    await ctx.identity.joinLine('guest')
    await expect(ctx.identity.renameLine('core', 'Renamed')).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })
    await expect(ctx.identity.deleteLine('core')).rejects.toMatchObject({
      code: 'IDENTITY_UNAUTHORIZED',
    })

    await ctx.identity.loginPassword('alice', 'AlicePass1')
    await expect(ctx.identity.renameLine('core', '   ')).rejects.toMatchObject({
      code: 'IDENTITY_INVALID_ARGUMENT',
    })
    await expect(ctx.identity.renameLine('missing', 'Name')).rejects.toMatchObject({
      code: 'IDENTITY_UNKNOWN_LINE',
    })
    await expect(ctx.identity.renameLine('core', 'Platform Core')).resolves.toEqual({
      id: 'core',
      name: 'Platform Core',
    })
    expect(ctx.identity.listLines()).toEqual([
      { id: 'core', name: 'Platform Core' },
      { id: 'guest', name: 'Guest' },
    ])

    // Deleting core removes it from Bob's memberships and advances Bob's activeLineId to guest.
    await ctx.identity.deleteLine('core')
    expect(ctx.identity.listLines()).toEqual([{ id: 'guest', name: 'Guest' }])
    expect(ctx.identity.listAccounts().find(a => a.id === 'bob')).toMatchObject({
      activeLineId: 'guest',
      memberships: [{ lineId: 'guest', modelIds: [] }],
    })

    // Deleting the last remaining line keeps lines empty instead of resurrecting seedLines.
    await ctx.identity.deleteLine('guest')
    expect(ctx.identity.listLines()).toEqual([])
    expect(ctx.identity.listAccounts().find(a => a.id === 'bob')?.activeLineId).toBeUndefined()
    await expect(ctx.identity.deleteLine('guest')).rejects.toMatchObject({
      code: 'IDENTITY_UNKNOWN_LINE',
    })
  })
})
