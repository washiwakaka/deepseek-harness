/**
 * Package `@deepseek-ai/dsh-experimental-device-runner` into a relocatable
 * single-file ESM runner bundle plus a Node 24/26 Single Executable Application
 * (`sea-config.json`) recipe so developers can run the local device runner
 * without cloning the DeepSeek Harness monorepo.
 *
 * Usage:
 *   pnpm exec tsx scripts/build-device-runner-bundle.ts --out dist/dsh-device-runner
 *
 * @module scripts/build-device-runner-bundle
 */

import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build } from 'tsdown'
import { decoratorPlugin } from '../packages/typert/generator/lib/types/tsdown-plugin.js'

const repoRoot = resolve(import.meta.dirname, '..')
const requireFromRepo = createRequire(import.meta.url)

function findPackageRoot(entryFile: string): string {
  let dir = dirname(entryFile)
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dir
}

async function copyRuntimePackage(specifier: string, searchDir: string, outDir: string): Promise<void> {
  const entry = requireFromRepo.resolve(specifier, { paths: [join(repoRoot, searchDir)] })
  const pkgRoot = findPackageRoot(entry)
  const dest = join(outDir, 'node_modules', ...specifier.split('/'))
  await mkdir(dirname(dest), { recursive: true })
  await cp(pkgRoot, dest, { recursive: true, dereference: true })
}

const PACKAGE_MANIFEST_REQUIRE = /createRequire\(import\.meta\.url\)\((['"])\.\.\/package\.json\1\)/g

function inlinePackageManifestPlugin() {
  return {
    name: 'dsh-inline-package-manifest',
    transform(code: string, id: string) {
      if (!PACKAGE_MANIFEST_REQUIRE.test(code)) return null
      PACKAGE_MANIFEST_REQUIRE.lastIndex = 0
      const candidates = [resolve(dirname(id), '../package.json'), resolve(dirname(id), '../../package.json')]
      const manifestPath = candidates.find(candidate => existsSync(candidate))
      if (!manifestPath) return null
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string }
      const literal = JSON.stringify({ version: manifest.version ?? '0.0.0' })
      return code.replace(PACKAGE_MANIFEST_REQUIRE, literal)
    },
  }
}

const RUNNER_ENTRY_SOURCE = `
import { DeviceRunner, loadRunnerConfig, pairDeviceWithHub, resolveRunnerConfigPath } from '${join(
  repoRoot,
  'packages/experimental/device-runner/lib/types/runner-exports.js',
).replace(/\\/g, '/')}'

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log([
      'DeepSeek Harness Local Device Runner',
      '',
      'Environment variables:',
      '  DSH_RUNNER_CONFIG   Path to 0600 credentials JSON (default: ~/.dsh-runner/config.json)',
      '  DSH_RUNNER_HUB      Cloud hub URL for initial pairing (e.g. https://dsh.example.com)',
      '  DSH_RUNNER_CODE     One-time pairing code issued in the cloud Web UI (DSH-XXXX-XXXX)',
      '  DSH_RUNNER_ROOTS    Comma-separated authorized local directories for initial pairing',
      '  DSH_RUNNER_NAME     Optional device display name (defaults to OS hostname)',
    ].join('\\n'))
    return
  }
  const configPath = resolveRunnerConfigPath(process.env.DSH_RUNNER_CONFIG)
  const hubUrl = process.env.DSH_RUNNER_HUB
  const pairingCode = process.env.DSH_RUNNER_CODE
  const rawRoots = (process.env.DSH_RUNNER_ROOTS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const deviceName = process.env.DSH_RUNNER_NAME

  let stored = hubUrl && pairingCode ? undefined : await loadRunnerConfig(configPath)
  if (!stored) {
    if (!hubUrl || !pairingCode || rawRoots.length === 0) {
      console.error(
        'Runner credentials not found at ' + configPath + '. Set DSH_RUNNER_HUB, DSH_RUNNER_CODE, and DSH_RUNNER_ROOTS to pair first.',
      )
      process.exit(1)
    }
    stored = await pairDeviceWithHub({
      hubUrl,
      pairingCode,
      roots: rawRoots.map(path => ({ path })),
      ...(deviceName ? { deviceName } : {}),
      configPath,
    })
    console.log('[dsh-runner] Paired device ' + stored.deviceId + ' and saved 0600 credentials to ' + configPath)
  }

  const runner = new DeviceRunner({
    config: stored,
    onConnected: () => console.log('[dsh-runner] Tunnel online (' + stored.deviceName + ')'),
    onDisconnected: (code, reason) => console.log('[dsh-runner] Tunnel disconnected (' + code + ' ' + reason + ')'),
  })

  const shutdown = async () => {
    await runner.stop()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())

  await runner.start()
}

main().catch((err) => {
  console.error('[dsh-runner] Fatal error:', err)
  process.exit(1)
})
`

async function run(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: join(repoRoot, 'dist', 'dsh-device-runner') },
    },
  })
  const outDir = resolve(values.out)
  const stageDir = join(outDir, '.stage')
  const entryPath = join(stageDir, 'entry.ts')

  await mkdir(stageDir, { recursive: true })
  await writeFile(entryPath, RUNNER_ENTRY_SOURCE, 'utf8')

  try {
    await build({
      cwd: repoRoot,
      config: false,
      tsconfig: false,
      entry: { 'dsh-runner': entryPath },
      outDir,
      format: ['esm'],
      platform: 'node',
      target: 'node24',
      dts: false,
      clean: false,
      outputOptions: { codeSplitting: false },
      plugins: [decoratorPlugin(), inlinePackageManifestPlugin()],
      deps: { neverBundle: ['node-pty', '@vscode/ripgrep', '@deepseek-ai/node-addon-system', 'koffi'] },
    })

    await copyRuntimePackage('node-pty', 'packages/subprocess/subprocess-local', outDir)
    await copyRuntimePackage('@vscode/ripgrep', 'packages/util/ripgrep', outDir)

    const seaConfig = {
      main: 'dsh-runner.mjs',
      mainFormat: 'module',
      output: 'dsh-runner.blob',
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: true,
    }
    await writeFile(join(outDir, 'sea-config.json'), `${JSON.stringify(seaConfig, null, 2)}\n`, 'utf8')
    console.log(`Built standalone device runner bundle at ${outDir}`)
    console.log(`Run directly: node ${join(outDir, 'dsh-runner.mjs')}`)
    console.log(`Or generate Node SEA blob: cd ${outDir} && node --experimental-sea-config sea-config.json`)
  } finally {
    await rm(stageDir, { recursive: true, force: true })
  }
}

await run()
