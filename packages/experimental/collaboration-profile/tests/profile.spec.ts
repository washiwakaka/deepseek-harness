import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

describe('collaboration bundle', () => {
  it('inserts identity, GitHub method, Host, Remote, and Client UI plugins without an overlay actor list', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const parsed = parseEntryYaml(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'))
    expect(Array.isArray(parsed)).toBe(true)
    const inserted = (parsed as { insert?: { id?: string; name?: string }[] }[])
      .flatMap(patch => patch.insert ?? [])
    expect(inserted.find(entry => entry.id === 'identity')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-identity',
    })
    expect(inserted.find(entry => entry.id === 'identity-oauth-github')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-identity-oauth-github',
    })
    expect(inserted.find(entry => entry.id === 'api-identity')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-api-identity',
    })
    expect(inserted.find(entry => entry.id === 'ui-identity')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-client-ui-identity',
    })
    expect(inserted.find(entry => entry.id === 'collaboration')).toEqual({
      id: 'collaboration',
      name: '@deepseek-ai/dsh-experimental-collaboration',
      config: { actors: [] },
    })
    expect(inserted.find(entry => entry.id === 'api-collaboration')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-api-collaboration',
    })
    expect(inserted.find(entry => entry.id === 'ui-collaboration')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-client-ui-collaboration',
    })
    const patches = parsed as { id?: string; disabled?: boolean }[]
    expect(patches.find(entry => entry.id === 'fs-sandbox')).toMatchObject({ disabled: true })
    expect(patches.find(entry => entry.id === 'subprocess')).toMatchObject({ disabled: true })
    expect(patches.find(entry => entry.id === 'sandbox')).toMatchObject({ disabled: true })
    expect(inserted.find(entry => entry.id === 'device-hub')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-device-hub',
    })
    expect(inserted.find(entry => entry.id === 'execution-router')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-execution-router',
    })
    expect(inserted.find(entry => entry.id === 'api-device')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-api-device',
    })
    expect(inserted.find(entry => entry.id === 'ui-device')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-client-ui-device',
    })
  })
})
