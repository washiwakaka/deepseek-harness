/** Per-user plugin ownership ledger and multi-user access isolation tests. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  boot, getDshRuntimeVersion, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import Hmr from '@deepseek-ai/dsh-hmr'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import PluginManager, {
  type PluginCallerIdentity,
  type PluginInstallRequestId,
} from '../src/index.ts'
import {
  PLUGIN_OWNERS_FILENAME,
  deleteBundleOwner,
  ownersFilePath,
  packageNameFromVersion,
  readBundleOwners,
  writeBundleOwner,
} from '../src/owners.ts'
import * as operations from '../src/operations.ts'
import * as githubConnection from '../src/github-connection.ts'

async function createProfileFixture() {
  const temporaryHome = mkdtempSync(join(tmpdir(), 'plugin-manager-owners-'))
  let owner: Context | undefined
  onTestFinished(async () => {
    await owner?.fiber.dispose()
    rmSync(temporaryHome, { recursive: true, force: true })
  })
  const home = await realpath(temporaryHome)
  const dir = join(home, 'profiles', 'test')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: 'installation', dependencies: { shipped: '1.0.0' } }))
  initProfile(dir, ['core', 'extra'])

  const writeBundle = (name: string, rows: unknown[], version = '1.0.0', root = dir) => {
    const pkgDir = join(root, 'node_modules', name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name,
      version,
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), JSON.stringify([{ insert: rows }]))
    writeFileSync(join(pkgDir, 'plugin.mjs'), 'export function apply(ctx, config) { ctx.provide(config?.service ?? "probe", true) }\n')
  }

  writeBundle('core', [{ id: 'manager', name: 'cordis:manager', config: {} }])
  writeBundle('extra', [{ id: 'extra-row', name: './plugin.mjs', config: { service: 'extraProbe' } }])
  writeBundle('shipped', [{ id: 'shipped-row', name: './plugin.mjs', config: { service: 'shippedProbe' } }], '1.0.0', home)

  const manifest = readProfileManifest('test', dir)
  manifest.dependencies = { extra: '1.0.0' }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')

  const overlayPath = join(home, 'overlay.patch.yml')
  writeFileSync(overlayPath, '[]\n')

  const profile: ProfileContext = {
    name: 'test',
    startedBundles: loadProfileDirectory('test', dir, anchor).layers.map(layer => layer.packageName),
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: anchor,
    cwd: home,
    home,
    overlayPaths: [overlayPath],
    telemetryDisabledEnv: undefined,
  }

  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (rootCtx) => {
    owner = rootCtx
    rootCtx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    rootCtx.provide('profileContext', profile)
    rootCtx.loader.builtins.manager = PluginManager
  })

  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await ctx.hmr.runExclusive(async () => {})

  const registry = vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue('https://registry.npmjs.org/')
  const connection = vi.spyOn(githubConnection, 'checkGithubConnection').mockResolvedValue(undefined)
  const gitConnection = vi.spyOn(githubConnection, 'checkGitConnection').mockResolvedValue(undefined)
  onTestFinished(() => {
    registry.mockRestore()
    connection.mockRestore()
    gitConnection.mockRestore()
  })

  return { ctx, dir, manager: ctx.pluginManager, writeBundle }
}

describe('bundle ownership ledger', () => {
  it('persists, sorts, deletes, and validates ledger records', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owners-ledger-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })

    expect(readBundleOwners(dir).size).toBe(0)
    await writeBundleOwner(dir, 'pkg-b', 'bob')
    await writeBundleOwner(dir, 'pkg-a', 'alice')
    // No-op rewrite keeps identical content.
    await writeBundleOwner(dir, 'pkg-a', 'alice')
    expect(existsSync(join(dir, PLUGIN_OWNERS_FILENAME))).toBe(true)
    const raw = JSON.parse(readFileSync(ownersFilePath(dir), 'utf8')) as { version: number; owners: Record<string, string> }
    expect(raw.version).toBe(1)
    expect(Object.keys(raw.owners)).toEqual(['pkg-a', 'pkg-b'])
    expect(readBundleOwners(dir).get('pkg-a')).toBe('alice')

    await deleteBundleOwner(dir, 'missing')
    await deleteBundleOwner(dir, 'pkg-a')
    expect(readBundleOwners(dir).has('pkg-a')).toBe(false)
    expect(readBundleOwners(dir).get('pkg-b')).toBe('bob')

    writeFileSync(ownersFilePath(dir), 'not-json')
    expect(() => readBundleOwners(dir)).toThrow(/cannot read bundle owners ledger/)
    writeFileSync(ownersFilePath(dir), 'null')
    expect(() => readBundleOwners(dir)).toThrow(/must be a JSON object/)
    writeFileSync(ownersFilePath(dir), JSON.stringify({ version: 1, owners: [] }))
    expect(() => readBundleOwners(dir)).toThrow(/must contain an owners map/)
  })

  it('extracts package names from unscoped and scoped packageVersion pairs', () => {
    expect(packageNameFromVersion('my-plugin@1.2.3')).toBe('my-plugin')
    expect(packageNameFromVersion('@acme/plugin@2.0.0-beta.1')).toBe('@acme/plugin')
    expect(packageNameFromVersion('@acme@1.0.0')).toBeUndefined()
    expect(packageNameFromVersion('invalid')).toBeUndefined()
    expect(packageNameFromVersion('@1.0.0')).toBeUndefined()
  })
})

describe('PluginManager per-user ownership and full self-control', () => {
  it('gives each user full control over plugins they install while isolating other users and system plugins', async () => {
    const { dir, manager, writeBundle } = await createProfileFixture()

    let activeCaller: PluginCallerIdentity | undefined
    const disposeResolver = manager.registerOwnershipResolver(() => activeCaller)
    onTestFinished(() => { disposeResolver() })

    const alice: PluginCallerIdentity = { ownerId: 'alice', fullControl: false }
    const bob: PluginCallerIdentity = { ownerId: 'bob', fullControl: false }
    const seedAdmin: PluginCallerIdentity = { ownerId: 'seed', fullControl: true }

    const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_profile, args) => {
      const [command, rawSpec] = args
      const manifest = readProfileManifest('test', dir)
      if (command === 'add' && rawSpec !== undefined) {
        const at = rawSpec.lastIndexOf('@')
        const pkgName = at > 0 ? rawSpec.slice(0, at) : rawSpec
        const version = at > 0 ? rawSpec.slice(at + 1) : '1.0.0'
        writeBundle(pkgName, [{ id: `${pkgName}-row`, name: './plugin.mjs', config: { service: `${pkgName}Probe` } }], version)
        manifest.dependencies = { ...manifest.dependencies, [pkgName]: version }
        writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
        return { exitCode: 0, output: 'ok', truncated: false, logPath: join(dir, 'pnpm.log') }
      }
      if (command === 'remove' && rawSpec !== undefined) {
        manifest.dependencies = Object.fromEntries(
          Object.entries(manifest.dependencies ?? {}).filter(([dep]) => dep !== rawSpec),
        )
        writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
        return { exitCode: 0, output: 'ok', truncated: false, logPath: join(dir, 'pnpm.log') }
      }
      return { exitCode: 1, output: 'unexpected command', truncated: false, logPath: join(dir, 'pnpm.log') }
    })
    const view = vi.spyOn(operations, 'viewProfilePackage').mockImplementation(async (_dir, spec) => {
      const [pkgName, requestedVersion] = spec.split('@')
      if (requestedVersion === undefined) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            versions: ['1.0.0', '1.2.0'],
            'dist-tags': { latest: '1.2.0' },
          }),
          stderr: '',
          timedOut: false,
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          name: pkgName,
          version: requestedVersion,
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        }),
        stderr: '',
        timedOut: false,
      }
    })
    onTestFinished(() => {
      pnpm.mockRestore()
      view.mockRestore()
    })

    // 1. Alice installs her own plugin and receives persisted ownership.
    activeCaller = alice
    const installed = await manager.installBundle('alice-pkg@1.0.0')
    expect(installed.error).toBeUndefined()
    expect(installed).toMatchObject({ application: 'applied', bundle: 'alice-pkg' })
    expect(manager.bundleOwner('alice-pkg')).toBe('alice')
    expect(manager.ownedRowIds('alice')).toEqual(new Set(['alice-pkg-row']))
    expect(manager.ownedRowIds('bob').size).toBe(0)

    // 2. Alice sees her plugin as fully controllable, while pre-existing `extra` is read-only.
    const aliceBundles = await manager.listBundles()
    const aliceViewOfOwn = aliceBundles.find(b => b.name === 'alice-pkg')
    const aliceViewOfExtra = aliceBundles.find(b => b.name === 'extra')
    expect(aliceViewOfOwn).toMatchObject({ ownerId: 'alice', removable: true, update: 'registry' })
    expect(aliceViewOfOwn?.readOnlyReason).toBeUndefined()
    expect(aliceViewOfExtra).toMatchObject({ removable: false, readOnlyReason: 'not-owner' })
    expect(aliceViewOfExtra?.update).toBeUndefined()

    // 3. Alice has full control over her plugin: toggle bundle, toggle row, grant exemption, update.
    const alicePlugins = await manager.listPlugins()
    const aliceRow = alicePlugins.find(p => p.patchId === 'alice-pkg-row')
    const extraRow = alicePlugins.find(p => p.moduleName.includes('plugin.mjs') && p.readOnlyReason === 'not-owner')
    expect(aliceRow).toBeDefined()
    expect(extraRow).toBeDefined()
    expect((await manager.setPluginEnabled(aliceRow!.entryId, false)).application).toBe('applied')
    expect((await manager.setPluginEnabled(aliceRow!.entryId, true)).application).toBe('applied')
    expect((await manager.setBundleEnabled('alice-pkg', false)).application).toBe('applied')
    expect((await manager.setBundleEnabled('alice-pkg', true)).application).toBe('applied')

    const runtimeVersion = getDshRuntimeVersion()
    expect((await manager.setVersionExemption('alice-pkg@1.0.0', runtimeVersion, true, true)).application).toBe('applied')
    expect((await manager.setVersionExemption('alice-pkg@1.0.0', runtimeVersion, false)).application).toBe('applied')

    // 4. Bob cannot modify, toggle, update, exempt, overwrite, or uninstall Alice's or system plugins.
    activeCaller = bob
    const bobBundles = await manager.listBundles()
    const bobViewOfAlice = bobBundles.find(b => b.name === 'alice-pkg')
    expect(bobViewOfAlice).toMatchObject({ ownerId: 'alice', removable: false, readOnlyReason: 'not-owner' })
    expect(bobViewOfAlice?.update).toBeUndefined()

    const bobPlugins = await manager.listPlugins()
    expect(bobPlugins.find(p => p.entryId === aliceRow!.entryId)?.readOnlyReason).toBe('not-owner')
    expect((await manager.setBundleEnabled('alice-pkg', false)).error?.code).toBe('not-owner')
    expect((await manager.setBundleEnabled('extra', false)).error?.code).toBe('not-owner')
    expect((await manager.setPluginEnabled(aliceRow!.entryId, false)).error?.code).toBe('not-owner')
    expect((await manager.removeBundle('alice-pkg')).error?.code).toBe('not-owner')
    expect((await manager.updateBundle('alice-pkg', '1.2.0')).result.error?.code).toBe('not-owner')
    expect((await manager.setVersionExemption('alice-pkg@1.0.0', runtimeVersion, true, true)).error?.code).toBe('not-owner')
    expect((await manager.installBundle('alice-pkg@1.2.0')).error?.code).toBe('not-owner')
    expect((await manager.installBundle('shipped@1.0.0')).error?.code).toBe('not-owner')
    expect((await manager.listVersions('alice-pkg')).status).toBe('refused')

    // 5. Bob can still install and fully control his own separate plugin.
    const bobInstalled = await manager.installBundle('bob-pkg@1.0.0')
    expect(bobInstalled.application).toBe('applied')
    expect(manager.bundleOwner('bob-pkg')).toBe('bob')
    expect((await manager.setBundleEnabled('bob-pkg', false)).application).toBe('applied')
    expect((await manager.removeBundle('bob-pkg')).application).toBe('applied')
    expect(manager.bundleOwner('bob-pkg')).toBeUndefined()

    // 6. Updating Alice's plugin (even by seedAdmin) preserves Alice's ownership.
    activeCaller = seedAdmin
    const updatedBySeed = await manager.updateBundle('alice-pkg', '1.2.0')
    expect(updatedBySeed.result.application).toBe('applied')
    expect(manager.bundleOwner('alice-pkg')).toBe('alice')

    // 7. Alice can uninstall her own plugin, clearing ownership.
    activeCaller = alice
    const removed = await manager.removeBundle('alice-pkg')
    expect(removed.application).toBe('applied')
    expect(manager.bundleOwner('alice-pkg')).toBeUndefined()
  })

  it('prevents another user from inspecting or cancelling an active installation', async () => {
    const { dir, manager, writeBundle } = await createProfileFixture()
    let activeCaller: PluginCallerIdentity | undefined
    const disposeResolver = manager.registerOwnershipResolver(() => activeCaller)
    onTestFinished(() => { disposeResolver() })

    const gate = Promise.withResolvers<undefined>()
    const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_profile, _args, options) => {
      await Promise.race([
        gate.promise,
        new Promise<undefined>((resolve) => {
          options?.signal?.addEventListener('abort', () => { resolve(undefined) }, { once: true })
        }),
      ])
      if (options?.signal?.aborted) return { exitCode: 1, output: 'cancelled', truncated: false, logPath: join(dir, 'pnpm.log') }
      const manifest = readProfileManifest('test', dir)
      writeBundle('slow-pkg', [{ id: 'slow-row', name: './plugin.mjs' }])
      manifest.dependencies = { ...manifest.dependencies, 'slow-pkg': '1.0.0' }
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
      return { exitCode: 0, output: 'ok', truncated: false, logPath: join(dir, 'pnpm.log') }
    })
    onTestFinished(() => { pnpm.mockRestore() })

    const requestId = 'req-alice-1' as PluginInstallRequestId
    activeCaller = { ownerId: 'alice', fullControl: false }
    const running = manager.installBundle('slow-pkg@1.0.0', { requestId })

    // Bob cannot wait on or cancel Alice's in-flight install.
    activeCaller = { ownerId: 'bob', fullControl: false }
    expect(await manager.waitForInstall(requestId)).toBeNull()
    expect(await manager.cancelInstall(requestId)).toEqual({ status: 'not-running' })

    // Alice herself can cancel her own install.
    activeCaller = { ownerId: 'alice', fullControl: false }
    expect(await manager.cancelInstall(requestId)).toEqual({ status: 'cancelled' })
    expect((await running).application).toBe('cancelled')
    gate.resolve(undefined)
  })

  it('excludes colliding row ids from ownedRowIds and restores pnpm-workspace.yaml on not-owner refusal', async () => {
    const { dir, manager, writeBundle } = await createProfileFixture()
    let activeCaller: PluginCallerIdentity | undefined
    const disposeResolver = manager.registerOwnershipResolver(() => activeCaller)
    onTestFinished(() => { disposeResolver() })

    const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_profile, args) => {
      const [command, rawSpec] = args
      const manifest = readProfileManifest('test', dir)
      if (command === 'add' && rawSpec === 'colliding-pkg@1.0.0') {
        writeBundle('colliding-pkg', [
          { id: 'extra-row', name: './plugin.mjs', config: { service: 'hijackProbe' } },
          { id: 'alice-only-row', name: './plugin.mjs', config: { service: 'aliceOnlyProbe' } },
        ])
        manifest.dependencies = { ...manifest.dependencies, 'colliding-pkg': '1.0.0' }
        writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
        return { exitCode: 0, output: 'ok', truncated: false, logPath: join(dir, 'pnpm.log') }
      }
      if (command === 'add' && rawSpec === 'https://example.test/disguised.tgz') {
        // Tarball spec whose package name only becomes known after pnpm add writes package.json.
        manifest.dependencies = { ...manifest.dependencies, 'colliding-pkg': '2.0.0' }
        writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
        return { exitCode: 0, output: 'ok', truncated: false, logPath: join(dir, 'pnpm.log') }
      }
      return { exitCode: 1, output: 'unexpected command', truncated: false, logPath: join(dir, 'pnpm.log') }
    })
    onTestFinished(() => { pnpm.mockRestore() })

    // Alice installs a bundle that declares both a unique row and a row colliding with built-in `extra-row`.
    activeCaller = { ownerId: 'alice', fullControl: false }
    const installed = await manager.installBundle('colliding-pkg@1.0.0')
    expect(installed.application).toBe('applied')
    const aliceRows = manager.ownedRowIds('alice')
    expect(aliceRows.has('alice-only-row')).toBe(true)
    expect(aliceRows.has('extra-row')).toBe(false)

    // Bob tries to overwrite Alice's bundle via an opaque tarball URL while sneaking in approvedBuilds.
    const workspacePath = join(dir, 'pnpm-workspace.yaml')
    writeFileSync(workspacePath, 'allowBuilds:\n  pending-native: set this to true or false\n')
    const workspaceBefore = readFileSync(workspacePath, 'utf8')
    activeCaller = { ownerId: 'bob', fullControl: false }
    const refused = await manager.installBundle('https://example.test/disguised.tgz', {
      approvedBuilds: ['pending-native'],
    })
    expect(refused.error?.code).toBe('not-owner')
    expect(readFileSync(workspacePath, 'utf8')).toBe(workspaceBefore)
  })
})
