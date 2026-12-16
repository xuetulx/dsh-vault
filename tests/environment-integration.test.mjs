import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { packVault } from '../lib/pack.js'
import { applyInstall, previewInstall } from '../lib/install.js'
import { sanitizeEnvironmentManifest } from '../lib/environment-collect.js'
import { extractZip, listZip } from '../lib/unzip.js'

const adapterPath = fileURLToPath(new URL('../scripts/adapt-environment.ps1', import.meta.url))

test('full environment fixture packs safely, previews stable actions, and applies only explicit selections', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-environment-integration-'))
  const source = path.join(root, 'source')
  const target = path.join(root, 'target')
  const outputDir = path.join(root, 'out')
  const workDir = path.join(root, 'work')
  const existingPath = path.join(root, 'existing-bin')
  const missingPath = path.join(root, 'missing-bin')
  for (const dir of [source, target, outputDir, workDir, existingPath, path.join(source, 'sessions')]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(path.join(source, 'settings.yml'), `home: ${source}\n`)
  fs.writeFileSync(path.join(source, 'sessions', 'chat.json'), '{"role":"user"}\n')
  fs.writeFileSync(path.join(target, 'settings.yml'), `home: ${source}\n`)

  try {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz123456'
    const manifest = sanitizeEnvironmentManifest({
      schema: 'dsh-vault-environment-raw/1',
      platform: 'win32',
      arch: 'AMD64',
      computerName: 'SOURCE',
      userName: 'source',
      dshHome: source,
      powershellVersion: '5.1',
      pathEntries: [existingPath, missingPath],
      userEnvironment: [
        { name: 'HTTP_PROXY', value: 'http://proxy.example:8080' },
        { name: 'GITHUB_TOKEN', value: secret },
      ],
      packageManagers: {
        npm: { registry: 'https://registry.npmjs.org/' },
        pnpm: {},
        git: { 'core.autocrlf': 'true' },
      },
      runtimes: [],
    }, { now: '2026-12-16T10:00:00.000Z' })

    const vault = await packVault({
      outputDir,
      homes: [{ path: source, label: 'process-home', role: 'process' }],
      includeEnvironment: true,
      platform: 'win32',
      environmentAdapterPath: adapterPath,
      collectEnvironmentFn: async () => manifest,
      now: '2026-12-16T10:00:00.000Z',
    })

    const names = listZip(vault.zipPath).map((entry) => entry.name)
    assert.equal(names.includes('environment/manifest.json'), true)
    assert.equal(names.some((entry) => entry.includes('sessions/chat.json')), false)
    const extracted = path.join(root, 'extracted')
    extractZip(vault.zipPath, extracted)
    const packedEnvironment = fs.readFileSync(path.join(extracted, 'environment', 'manifest.json'), 'utf8')
    assert.equal(packedEnvironment.includes('GITHUB_TOKEN'), false)
    assert.equal(packedEnvironment.includes(secret), false)

    const currentEnvironment = {
      userEnvironment: [],
      pathEntries: [{ value: existingPath, expanded: existingPath }],
      packageManagers: { npm: {}, pnpm: {}, git: {} },
      runtimes: [],
    }
    const plan = previewInstall({
      zipPath: vault.zipPath,
      workDir,
      targetHomes: { process: target, user: target },
      currentEnvironment,
    })
    const ids = plan.environmentPlan.actions.map((action) => action.id)
    assert.equal(ids.includes('env:HTTP_PROXY'), true)
    assert.equal(ids.includes('path:user'), true)
    assert.equal(ids.includes('config:npm:registry'), true)
    assert.equal(ids.includes('config:git:core.autocrlf'), true)
    assert.equal(ids.some((id) => id.startsWith('rewrite:')), true)

    const withoutEnvironment = await applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: path.join(root, 'backup-without-environment'),
      currentEnvironment,
      runPowerShell: async () => { throw new Error('environment adapter must not run') },
    })
    assert.equal(withoutEnvironment.environment, undefined)

    let calls = 0
    const withEnvironment = await applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: path.join(root, 'backup-with-environment'),
      currentEnvironment,
      environmentActions: ['env:HTTP_PROXY'],
      runPowerShell: async (_scriptPath, argv) => {
        calls += 1
        assert.equal(argv.includes('-Confirm'), true)
        return { ok: true, applied: ['env:HTTP_PROXY'] }
      },
    })
    assert.equal(calls, 1)
    assert.deepEqual(withEnvironment.environment.applied, ['env:HTTP_PROXY'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
