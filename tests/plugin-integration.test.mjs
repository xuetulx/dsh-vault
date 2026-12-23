import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { packVault } from '../lib/pack.js'
import { previewInstall, applyInstall } from '../lib/install.js'
import { extractZip } from '../lib/unzip.js'
import { ZipWriter } from '../lib/zip.js'
import { PLUGIN_CATALOG_SCHEMA } from '../lib/plugin-catalog.js'

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function installedPackage(profileDir, name, version, extra = {}) {
  writeJson(path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), {
    name, version, dsh: { bundle: {} }, ...extra,
  })
}

function makeProfile(profileDir, manifest, packages) {
  writeJson(path.join(profileDir, 'package.json'), manifest)
  for (const [name, version] of Object.entries(packages)) installedPackage(profileDir, name, version)
}

async function sourceVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-feature-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'source')
  const profileDir = path.join(source, 'profiles', 'desktop')
  const target = path.join(root, 'target')
  const targetProfile = path.join(target, 'profiles', 'desktop')
  const workDir = path.join(root, 'work')
  const backupRoot = path.join(root, 'backups')
  fs.mkdirSync(workDir, { recursive: true })
  fs.mkdirSync(targetProfile, { recursive: true })
  makeProfile(profileDir, {
    name: 'dsh-profile-desktop',
    private: true,
    version: '1.0.0',
    scripts: { postinstall: 'source-script-must-not-run' },
    dependencies: {
      'old-plugin': '^1.0.0',
      'keep-plugin': '~1.0.0',
      'new-plugin': '>=3.0.0',
      'local-plugin': 'file:../local-plugin',
    },
    dsh: {
      profile: { bundles: ['old-plugin', 'keep-plugin'] },
      desktopNextOnboarding: { sourceSeen: true },
      generatedBySource: 'old',
    },
    personal: { theme: 'dark' },
  }, {
    'old-plugin': '1.0.0', 'keep-plugin': '1.0.0', 'new-plugin': '3.0.0', 'local-plugin': '0.1.0',
  })
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'old-plugin', 'secret-code.js'), 'plugin implementation\n')
  writeJson(path.join(profileDir, 'node_modules', '.pnpm', 'lock.json'), { installed: true })
  fs.writeFileSync(path.join(profileDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages: []\n')
  fs.writeFileSync(path.join(profileDir, '.npmrc'), 'registry=https://registry.example/\n')
  writeJson(path.join(profileDir, '.plugin-manager', 'state.json'), { generated: true })
  fs.writeFileSync(path.join(profileDir, 'settings.json'), '{"fontSize":14}\n')

  const packed = await packVault({
    outputDir: root,
    homes: [{ path: source, label: 'process-home', role: 'process' }],
    profile: 'desktop',
    profileDir,
    includeEnvironment: false,
    platform: 'linux',
    now: '2026-12-23T00:00:00.000Z',
  })
  makeProfile(targetProfile, {
    name: 'dsh-profile-desktop',
    private: true,
    version: '9.9.9',
    scripts: { test: 'target-script' },
    dependencies: { 'old-plugin': '0.9.0', 'keep-plugin': '1.0.0' },
    dsh: { profile: { bundles: ['old-plugin', 'keep-plugin'] }, desktopNextOnboarding: { seen: true } },
    personal: { theme: 'light' },
    targetOwned: { enabled: true },
  }, { 'old-plugin': '0.9.0', 'keep-plugin': '1.0.0' })
  fs.mkdirSync(path.join(targetProfile, 'node_modules', '.plugin-manager'), { recursive: true })
  fs.writeFileSync(path.join(targetProfile, 'node_modules', '.plugin-manager', 'target-state'), 'keep target installer state\n')
  return { root, source, profileDir, target, targetProfile, workDir, backupRoot, packed, zipPath: packed.zipPath }
}

function applyDriver(targetProfile) {
  const events = []
  const mutate = (fn) => {
    const file = path.join(targetProfile, 'package.json')
    const manifest = readJson(file)
    fn(manifest)
    writeJson(file, manifest)
  }
  return {
    events,
    async remove(name) {
      events.push(['remove', name])
      fs.rmSync(path.join(targetProfile, 'node_modules', ...name.split('/')), { recursive: true, force: true })
      mutate((manifest) => {
        delete manifest.dependencies[name]
        manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((item) => item !== name)
      })
    },
    async install(entry) {
      events.push(['install', entry.name, entry.version, entry.enabled])
      installedPackage(targetProfile, entry.name, entry.version, { installedBy: 'driver' })
      mutate((manifest) => {
        manifest.dependencies[entry.name] = entry.version
        const selected = manifest.dsh.profile.bundles.filter((item) => item !== entry.name)
        manifest.dsh.profile.bundles = entry.enabled ? [...selected, entry.name] : selected
      })
      return { version: entry.version }
    },
    async setEnabled(name, enabled) {
      events.push(['setEnabled', name, enabled])
      mutate((manifest) => {
        const selected = manifest.dsh.profile.bundles.filter((item) => item !== name)
        manifest.dsh.profile.bundles = enabled ? [...selected, name] : selected
      })
    },
  }
}

test('real vault records plugins but no plugin code, then lets the driver install them', async (t) => {
  const f = await sourceVault(t)

  const catalog = f.packed.manifest.plugins
  assert.equal(catalog.schema, PLUGIN_CATALOG_SCHEMA)
  assert.equal(catalog.profile, 'desktop')
  assert.deepEqual(catalog.entries.map(({ name, version, kind, spec, enabled }) => (
    { name, version, kind, spec, enabled }
  )), [
    { name: 'keep-plugin', version: '1.0.0', kind: 'registry', spec: 'keep-plugin@1.0.0', enabled: true },
    { name: 'local-plugin', version: '0.1.0', kind: 'local', spec: null, enabled: false },
    { name: 'new-plugin', version: '3.0.0', kind: 'registry', spec: 'new-plugin@3.0.0', enabled: false },
    { name: 'old-plugin', version: '1.0.0', kind: 'registry', spec: 'old-plugin@1.0.0', enabled: true },
  ])
  assert.equal(catalog.preferences.dsh.profile, undefined)
  assert.equal(catalog.preferences.scripts, undefined)

  const rels = f.packed.manifest.files.map((file) => file.rel)
  assert.ok(rels.includes('profiles/desktop/settings.json'))
  assert.equal(rels.some((rel) => rel === 'profiles/desktop/package.json' ||
    rel === 'profiles/desktop/pnpm-lock.yaml' || rel === 'profiles/desktop/pnpm-workspace.yaml' ||
    rel === 'profiles/desktop/.npmrc' || rel.startsWith('profiles/desktop/node_modules/') ||
    rel.startsWith('profiles/desktop/.plugin-manager/')), false)

  const extracted = path.join(f.root, 'artifact-inspect')
  fs.mkdirSync(extracted, { recursive: true })
  extractZip(f.zipPath, extracted)
  const archiveRels = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else archiveRels.push(path.relative(extracted, abs).split(path.sep).join('/'))
    }
  }
  walk(extracted)
  assert.equal(archiveRels.some((rel) => rel.includes('secret-code.js') || rel.includes('node_modules/') ||
    rel.includes('.plugin-manager/') || rel.endsWith('pnpm-lock.yaml') || rel.endsWith('desktop/package.json')), false)

  const plan = previewInstall({
    zipPath: f.zipPath,
    workDir: f.workDir,
    targetHomes: { process: f.target },
  })
  assert.equal(plan.targetProfileDir, f.targetProfile)
  assert.equal(plan.pluginPlan.summary.replace, 1)
  assert.equal(plan.pluginPlan.summary.install, 1)
  assert.equal(plan.pluginPlan.summary.keep, 1)
  assert.equal(plan.pluginPlan.summary.unavailable, 1)

  const driver = applyDriver(f.targetProfile)
  const result = await applyInstall(plan, {
    confirm: true, expectedHandle: plan.handle, backupRoot: f.backupRoot, pluginDriver: driver,
  })
  assert.deepEqual(driver.events, [
    ['install', 'new-plugin', '3.0.0', false],
    ['remove', 'old-plugin'],
    ['install', 'old-plugin', '1.0.0', true],
  ])
  assert.equal(result.ok, false) // local-plugin cannot be transplanted; report it honestly.
  assert.ok(result.errors.some((error) => error.rel === 'plugin:local-plugin' && error.phase === 'plugin'))
  assert.equal(result.preferences.changed, false)
  assert.equal(result.preferences.skipped, true)

  const manifest = readJson(path.join(f.targetProfile, 'package.json'))
  assert.deepEqual(manifest.dependencies, { 'keep-plugin': '1.0.0', 'new-plugin': '3.0.0', 'old-plugin': '1.0.0' })
  assert.deepEqual(manifest.dsh.profile.bundles, ['keep-plugin', 'old-plugin'])
  assert.deepEqual(manifest.personal, { theme: 'light' })
  assert.equal(manifest.scripts.postinstall, undefined)
  assert.deepEqual(readJson(path.join(f.targetProfile, 'node_modules', 'new-plugin', 'package.json')).version, '3.0.0')
  assert.equal(fs.existsSync(path.join(f.targetProfile, 'node_modules', '.plugin-manager', 'target-state')), true)
})

test('successful reconciliation preserves installer-owned files and then merges user preferences', async (t) => {
  const f = await sourceVault(t)
  // A registry-only catalog lets the complete apply finish successfully.
  const catalogPath = path.join(f.root, 'catalog.json')
  const zipPath = path.join(f.root, 'registry-only.zip')
  const manifest = {
    format: 'dsh-config-vault/1',
    files: [{ entry: 'homes/process-home/settings.json', rel: 'settings.json', targetRole: 'process' }],
    plugins: {
      schema: PLUGIN_CATALOG_SCHEMA,
      profile: 'desktop',
      entries: [
        { name: 'new-plugin', version: '3.0.0', kind: 'registry', spec: 'new-plugin@3.0.0', enabled: false },
        { name: 'old-plugin', version: '1.0.0', kind: 'registry', spec: 'old-plugin@1.0.0', enabled: true },
      ],
      preferences: {
        dsh: { desktopNextOnboarding: { sourceSeen: true }, generatedBySource: 'old' },
        personal: { theme: 'dark' }, locale: 'zh-CN',
      },
    },
  }
  writeJson(catalogPath, manifest)
  const out = fs.createWriteStream(zipPath)
  const finished = once(out, 'finish')
  const zip = new ZipWriter(out)
  await zip.addBuffer('manifest.json', Buffer.from(JSON.stringify(manifest)))
  await zip.addBuffer('homes/process-home/settings.json', Buffer.from('{"fontSize":14}\n'))
  await zip.close()
  out.end()
  await finished

  const plan = previewInstall({ zipPath, workDir: f.workDir, targetHomes: { process: f.target } })
  const driver = applyDriver(f.targetProfile)
  const result = await applyInstall(plan, {
    confirm: true, expectedHandle: plan.handle, backupRoot: f.backupRoot, pluginDriver: driver,
  })
  assert.equal(result.ok, true)
  assert.equal(result.preferences.changed, true)
  assert.equal(result.preferences.skipped, false)
  assert.deepEqual(driver.events, [
    ['install', 'new-plugin', '3.0.0', false],
    ['remove', 'old-plugin'],
    ['install', 'old-plugin', '1.0.0', true],
  ])
  const installed = readJson(path.join(f.targetProfile, 'package.json'))
  assert.deepEqual(installed.dependencies, {
    'new-plugin': '3.0.0', 'keep-plugin': '1.0.0', 'old-plugin': '1.0.0',
  })
  assert.deepEqual(installed.dsh.profile.bundles, ['keep-plugin', 'old-plugin'])
  assert.deepEqual(installed.dsh.desktopNextOnboarding, { seen: true, sourceSeen: true })
  assert.equal(installed.dsh.generatedBySource, 'old')
  assert.deepEqual(installed.personal, { theme: 'dark' })
  assert.equal(installed.locale, 'zh-CN')
  assert.equal(installed.scripts.test, 'target-script')
  assert.deepEqual(installed.targetOwned, { enabled: true })
  assert.equal(fs.existsSync(path.join(f.targetProfile, 'node_modules', 'old-plugin', 'secret-code.js')), false)
  assert.equal(readJson(path.join(f.targetProfile, 'node_modules', 'new-plugin', 'package.json')).installedBy, 'driver')
})

test('missing installer driver fails the install and leaves preferences unmerged', async (t) => {
  const f = await sourceVault(t)
  const before = readJson(path.join(f.targetProfile, 'package.json'))
  const zipPath = path.join(f.root, 'replace-only.zip')
  const manifest = {
    format: 'dsh-config-vault/1',
    files: [],
    plugins: {
      schema: PLUGIN_CATALOG_SCHEMA,
      profile: 'desktop',
      entries: [
        { name: 'old-plugin', version: '1.0.0', kind: 'registry', spec: 'old-plugin@1.0.0', enabled: true },
      ],
      preferences: { locale: 'zh-CN' },
    },
  }
  const out = fs.createWriteStream(zipPath)
  const finished = once(out, 'finish')
  const zip = new ZipWriter(out)
  await zip.addBuffer('manifest.json', Buffer.from(JSON.stringify(manifest)))
  await zip.close()
  out.end()
  await finished

  const plan = previewInstall({ zipPath, workDir: f.workDir, targetHomes: { process: f.target } })
  const result = await applyInstall(plan, {
    confirm: true, expectedHandle: plan.handle, backupRoot: f.backupRoot,
  })
  assert.equal(result.ok, false)
  assert.equal(result.plugins.ok, false)
  assert.match(result.plugins.errors[0].error, /没有可用的 DSH 插件安装驱动/)
  assert.deepEqual(result.preferences, { changed: false, skipped: true })
  assert.deepEqual(readJson(path.join(f.targetProfile, 'package.json')), before)
})

test('apply rejects a preview whose target plugin changed, before backup or installer calls', async (t) => {
  const f = await sourceVault(t)
  const plan = previewInstall({
    zipPath: f.zipPath, workDir: f.workDir, targetHomes: { process: f.target },
  })
  assert.equal(plan.pluginStateHash.length, 64)

  // The target gets a newer release after preview. Applying the stale plan
  // would otherwise replace it with the older vault version.
  installedPackage(f.targetProfile, 'old-plugin', '2.0.0')
  const manifestPath = path.join(f.targetProfile, 'package.json')
  const manifest = readJson(manifestPath)
  manifest.dependencies['old-plugin'] = '2.0.0'
  writeJson(manifestPath, manifest)
  const before = fs.readFileSync(manifestPath, 'utf8')
  let driverCalls = 0

  await assert.rejects(
    () => applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: f.backupRoot,
      pluginDriver: new Proxy({}, { get: () => async () => { driverCalls++ } }),
    }),
    /目标插件状态在预览后发生变化，请重新预览/,
  )
  assert.equal(driverCalls, 0)
  assert.equal(fs.existsSync(f.backupRoot), false)
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), before)
  assert.equal(readJson(path.join(f.targetProfile, 'node_modules', 'old-plugin', 'package.json')).version, '2.0.0')
})
