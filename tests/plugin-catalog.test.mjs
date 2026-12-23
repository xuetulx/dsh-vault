import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PLUGIN_CATALOG_SCHEMA, classifyPluginSource, collectPluginCatalog, compareSemver,
  validatePluginCatalog, readTargetPlugins, planPluginReconcile, requiresPluginDriver,
  applyPluginPlan, applyProfilePreferences, mergeProfilePreferences, isManagedProfileFile,
  isManagedProfileDirectory,
} from '../lib/plugin-catalog.js'

function tempProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-catalog-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writePackage(root, name, value) {
  const dir = path.join(root, 'node_modules', ...name.split('/'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(value, null, 2))
}

test('collects only installed direct DSH bundles and strips managed fields', (t) => {
  const dir = tempProfile(t)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true, version: '1.0.0', scripts: { test: 'x' },
    dependencies: { 'plugin-reg': '^1.2.3', 'plugin-git': 'github:owner/repo', 'plugin-local': 'link:../x', 'plain-lib': '1.0.0' },
    dsh: { profile: { bundles: ['plugin-reg'] }, desktopNextOnboarding: { seen: true }, custom: 3 },
    personal: { theme: 'dark' },
  }))
  writePackage(dir, 'plugin-reg', { name: 'plugin-reg', version: '1.4.0', dsh: { bundle: {} } })
  writePackage(dir, 'plugin-git', { name: 'plugin-git', version: '2.0.0-rc.1', dsh: { bundle: { patch: './x.yml' } } })
  writePackage(dir, 'plugin-local', { name: 'plugin-local', version: '0.1.0', dsh: { bundle: {} } })
  writePackage(dir, 'plain-lib', { name: 'plain-lib', version: '1.0.0' })
  const catalog = collectPluginCatalog({ profileDir: dir, profile: 'desktop' })
  assert.equal(catalog.schema, PLUGIN_CATALOG_SCHEMA)
  assert.deepEqual(catalog.entries, [
    { name: 'plugin-git', version: '2.0.0-rc.1', kind: 'git', spec: 'github:owner/repo', enabled: false },
    { name: 'plugin-local', version: '0.1.0', kind: 'local', spec: null, enabled: false, reason: '本地路径/工作区插件不能跨机器迁移，只在源环境保留' },
    { name: 'plugin-reg', version: '1.4.0', kind: 'registry', spec: 'plugin-reg@1.4.0', enabled: true },
  ])
  assert.deepEqual(catalog.preferences, { dsh: { desktopNextOnboarding: { seen: true }, custom: 3 }, personal: { theme: 'dark' } })
  assert.equal(JSON.stringify(catalog).includes('node_modules'), false)
})

test('never records embedded credentials or unrecognized protocols', () => {
  assert.equal(classifyPluginSource('x', 'git+https://user:secret@example.com/x.git', '1.0.0').kind, 'unavailable')
  const signed = classifyPluginSource('x', 'https://example.com/x.tgz?token=secret', '1.0.0')
  assert.equal(signed.kind, 'unavailable')
  assert.equal(signed.spec, null)
  assert.equal(classifyPluginSource('x', 'https://example.com/x.tgz#access_token=secret', '1.0.0').kind, 'unavailable')
  assert.equal(classifyPluginSource('x', 'https://example.com/x.tgz#sig=secret&v=1', '1.0.0').kind, 'unavailable')
  assert.equal(classifyPluginSource('x', 'npm:other@1.0.0', '1.0.0').kind, 'unavailable')
  assert.equal(classifyPluginSource('x', '-evil', '1.0.0').kind, 'unavailable')
  assert.equal(classifyPluginSource('x', 'https://example.com/x.tgz', '1.0.0').kind, 'url')
  assert.equal(classifyPluginSource('x', 'latest', '1.0.0').spec, 'x@1.0.0')
})

test('semantic version precedence handles release and prerelease ordering', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0)
  assert.equal(compareSemver('1.2.3', '2.0.0'), -1)
  assert.equal(compareSemver('2.0.0', '1.2.3'), 1)
  assert.equal(compareSemver('1.2.3-alpha.2', '1.2.3-alpha.10'), -1)
  assert.equal(compareSemver('1.2.3-alpha', '1.2.3'), -1)
  assert.equal(compareSemver('1.2.3+left', '1.2.3+right'), 0)
  assert.equal(compareSemver('not-version', '1.0.0'), null)
})

function baseCatalog(entries = []) {
  return validatePluginCatalog({ schema: PLUGIN_CATALOG_SCHEMA, profile: 'desktop', entries, preferences: {} })
}

const registry = (name, version, enabled = true) => ({ name, version, kind: 'registry', spec: `${name}@${version}`, enabled })
const state = (installed, version, enabled, declared = installed) => ({ declared, installed, version, enabled })

test('plan replaces only old/mismatched portable plugins, installs missing, reconciles selection', () => {
  const catalog = baseCatalog([
    registry('older', '2.0.0'), registry('newer', '1.0.0', false), registry('equal', '1.0.0', true),
    registry('disabled', '1.0.0', true), registry('missing', '1.0.0', false), registry('broken', '1.0.0'),
    { name: 'local-ok', version: '1.0.0', kind: 'local', spec: null, enabled: false },
    { name: 'local-missing', version: '1.0.0', kind: 'local', spec: null, enabled: true, reason: '本机链接' },
    { name: 'weird', version: '1.0.0', kind: 'git', spec: 'github:a/b', enabled: true },
  ])
  const plan = planPluginReconcile(catalog, { packages: {
    older: state(true, '1.9.0', false), newer: state(true, '2.0.0', true), equal: state(true, '1.0.0', true),
    disabled: state(true, '1.0.0', false), broken: state(false, null, false, true),
    'local-ok': state(true, '1.0.0', true), 'extra': state(true, '9.0.0', true),
  } })
  const by = Object.fromEntries(plan.actions.map((a) => [a.name, a]))
  assert.equal(by.older.action, 'replace')
  assert.equal(by.older.reason, 'target-older')
  assert.equal(by.newer.action, 'disable')
  assert.equal(by.equal.action, 'keep')
  assert.equal(by.disabled.action, 'enable')
  assert.equal(by.missing.action, 'install')
  assert.equal(by.missing.enabled, false)
  assert.equal(by.broken.action, 'replace')
  assert.equal(by.broken.reason, 'declared-but-not-installed')
  assert.equal(by['local-ok'].action, 'disable')
  assert.equal(by['local-missing'].action, 'unavailable')
  assert.equal(by.weird.action, 'install')
  assert.equal(by.extra, undefined)
  assert.equal(plan.summary.replace, 2)
  assert.equal(plan.summary.install, 2)
  assert.equal(plan.summary.enable, 1)
  assert.equal(plan.summary.disable, 2)
  assert.equal(plan.summary.unavailable, 1)
  assert.ok(plan.warnings.some((w) => w.includes('newer') && w.includes('保留目标版本')))
  assert.equal(requiresPluginDriver(plan), true)
  const noActions = planPluginReconcile(baseCatalog([registry('equal', '1.0.0')]), { packages: { equal: state(true, '1.0.0', true) } })
  assert.equal(requiresPluginDriver(noActions), false)
})

test('newer target release is kept with warning while prerelease mismatch can replace', () => {
  const catalog = baseCatalog([registry('newer', '2.0.0'), registry('pre', '2.0.0-beta.1')])
  const plan = planPluginReconcile(catalog, { packages: {
    newer: state(true, '2.1.0', true), pre: state(true, '2.0.0-alpha.1', true),
  } })
  assert.equal(plan.actions[0].action, 'keep')
  assert.equal(plan.actions[0].reason, 'target-newer')
  assert.equal(plan.actions[1].action, 'replace')
})

test('validate rejects duplicates, traversal-ish names, unpinned registry specs and invalid flags', () => {
  assert.throws(() => validatePluginCatalog(null), /格式/)
  assert.throws(() => validatePluginCatalog({ schema: PLUGIN_CATALOG_SCHEMA, profile: '../x', entries: [] }), /profile/)
  assert.throws(() => validatePluginCatalog({ schema: PLUGIN_CATALOG_SCHEMA, profile: '..', entries: [] }), /profile/)
  assert.throws(() => validatePluginCatalog({ schema: PLUGIN_CATALOG_SCHEMA, profile: '.', entries: [] }), /profile/)
  assert.throws(() => validatePluginCatalog({ schema: PLUGIN_CATALOG_SCHEMA, profile: '.desktop', entries: [] }), /profile/)
  assert.throws(() => validatePluginCatalog({ schema: PLUGIN_CATALOG_SCHEMA, profile: 'desktop.', entries: [] }), /profile/)
  assert.throws(() => baseCatalog([registry('a', '1.0.0'), registry('a', '1.0.0')]), /重复/)
  assert.throws(() => baseCatalog([{ name: 'a', version: '1.0.0', kind: 'registry', spec: 'a@^1.0.0', enabled: true }]), /精确固定/)
  assert.throws(() => baseCatalog([{ name: 'a', version: '1.0.0', kind: 'local', spec: 'file:x', enabled: true }]), /不应含/)
  assert.throws(() => baseCatalog([{ ...registry('a', '1.0.0'), enabled: 'yes' }]), /启用状态/)
  assert.throws(() => baseCatalog([{ name: 'bad name', version: '1.0.0', kind: 'registry', spec: 'bad name@1.0.0', enabled: true }]), /名称/)
})

test('apply orders remove then install, carries enabled in install, and verifies final state', async () => {
  const catalog = baseCatalog([registry('old', '2.0.0'), registry('add', '1.0.0', false), registry('keep', '1.0.0'), registry('off', '1.0.0', false)])
  const plan = planPluginReconcile(catalog, { packages: {
    old: state(true, '1.0.0', true), keep: state(true, '1.0.0', true), off: state(true, '1.0.0', true),
  } })
  const events = []
  const driver = {
    async remove(name) { events.push(['remove', name]) },
    async install(entry) { events.push(['install', entry.spec, entry.enabled]); return { version: entry.version } },
    async setEnabled(name, enabled) { events.push(['setEnabled', name, enabled]) },
  }
  const result = await applyPluginPlan(plan, { driver, verify: () => readTargetPlugins('C:/definitely-missing-profile', catalog) })
  assert.deepEqual(events, [
    ['remove', 'old'], ['install', 'old@2.0.0', true],
    ['install', 'add@1.0.0', false], ['setEnabled', 'off', false],
  ])
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((e) => e.error === '核对失败: 安装后目标目录中未发现插件'))
})

test('apply reports unavailable, missing driver and thrown failures without false success', async () => {
  const catalog = baseCatalog([
    registry('a', '2.0.0'), registry('b', '1.0.0'),
    { name: 'local', version: '1.0.0', kind: 'local', spec: null, enabled: true, reason: '本机链接' },
  ])
  const plan = planPluginReconcile(catalog, { packages: { a: state(true, '1.0.0', true) } })
  const none = await applyPluginPlan(plan, {})
  assert.equal(none.ok, false)
  assert.equal(none.errors.length, 3)
  const driver = {
    async remove() { throw new Error('remove failed') },
    async install() { throw new Error('install failed') },
    async setEnabled() {},
  }
  const failed = await applyPluginPlan(plan, { driver })
  assert.equal(failed.ok, false)
  assert.ok(failed.errors.some((e) => e.plugin === 'a' && e.error === 'remove failed'))
  assert.ok(failed.errors.some((e) => e.plugin === 'b' && e.error === 'install failed'))
  assert.ok(failed.errors.some((e) => e.plugin === 'local' && e.error === '本机链接'))
})

test('apply verification accepts matching observed registry versions and selection', async (t) => {
  const dir = tempProfile(t)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { p: '2.0.0' }, dsh: { profile: { bundles: [] } } }))
  writePackage(dir, 'p', { name: 'p', version: '2.0.0', dsh: { bundle: {} } })
  const catalog = baseCatalog([registry('p', '2.0.0', false)])
  const plan = planPluginReconcile(catalog, { packages: { p: state(true, '1.0.0', true) } })
  const events = []
  const result = await applyPluginPlan(plan, {
    driver: {
      async remove(name) { events.push(['remove', name]) },
      async install(entry) { events.push(['install', entry.spec]) },
      async setEnabled(name, enabled) { events.push(['setEnabled', name, enabled]) },
    },
    verify: () => readTargetPlugins(dir, catalog),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(events, [['remove', 'p'], ['install', 'p@2.0.0']])
  assert.equal(plan.actions[0].action, 'replace')
})

test('apply prefers a transactional update only for an installed older version', async () => {
  const catalog = baseCatalog([registry('old', '2.0.0'), registry('broken', '1.0.0', false)])
  const plan = planPluginReconcile(catalog, { packages: {
    old: state(true, '1.0.0', true), broken: state(false, null, false, true),
  } })
  const events = []
  const driver = {
    async update(entry) { events.push(['update', entry.spec, entry.enabled]); return { version: entry.version } },
    async remove(name) { events.push(['remove', name]) },
    async install(entry) { events.push(['install', entry.spec, entry.enabled]); return { version: entry.version } },
    async setEnabled() {},
  }
  const result = await applyPluginPlan(plan, { driver })
  assert.equal(result.ok, true)
  assert.deepEqual(events, [
    ['update', 'old@2.0.0', true],
    ['remove', 'broken'],
    ['install', 'broken@1.0.0', false],
  ])
})

test('selection verification keeps the installed exact version with equivalent SemVer precedence', async () => {
  const catalog = baseCatalog([registry('p', '1.0.0+build.2', true)])
  const plan = planPluginReconcile(catalog, { packages: { p: state(true, '1.0.0+build.1', false) } })
  assert.equal(plan.actions[0].action, 'enable')
  const events = []
  const result = await applyPluginPlan(plan, {
    driver: { async setEnabled(name, enabled) { events.push([name, enabled]) } },
    verify: () => ({ packages: { p: { installed: true, version: '1.0.0+build.1', enabled: true } } }),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(events, [['p', true]])
})

test('catalog validation strips installer-owned preference fields', () => {
  const catalog = validatePluginCatalog({
    schema: PLUGIN_CATALOG_SCHEMA, profile: 'desktop', entries: [],
    preferences: {
      name: 'stale', dependencies: { stale: '1.0.0' },
      dsh: { profile: { bundles: ['stale'] }, safe: true },
      personal: { theme: 'light' },
    },
  })
  assert.deepEqual(catalog.preferences, { dsh: { safe: true }, personal: { theme: 'light' } })
})

test('preferences merge preserves installer-owned dependency fields and profile bundles', () => {
  const merged = mergeProfilePreferences({
    name: 'dsh-profile-desktop', private: true, version: 'new', dependencies: { fresh: '2.0.0' },
    dsh: { profile: { bundles: ['fresh'] }, generated: true },
  }, {
    name: 'old', dependencies: { stale: '1.0.0' }, scripts: { evil: 'x' },
    dsh: { profile: { bundles: ['stale'] }, desktopNextOnboarding: { seen: true } },
    personal: { theme: 'light' }, __proto__: { polluted: true },
  })
  assert.deepEqual(merged, {
    name: 'dsh-profile-desktop', private: true, version: 'new', dependencies: { fresh: '2.0.0' },
    dsh: { profile: { bundles: ['fresh'] }, generated: true, desktopNextOnboarding: { seen: true } },
    personal: { theme: 'light' },
  })
  assert.equal({}.polluted, undefined)
  assert.equal(mergeProfilePreferences({ dependencies: { fresh: '2.0.0' } }, {
    dsh: { profile: { bundles: ['injected'] }, safe: true },
  }).dsh.profile, undefined)
})

test('target package is installed only when it is both directly declared and present as a bundle', (t) => {
  const dir = tempProfile(t)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    dependencies: {}, dsh: { profile: { bundles: [] } },
  }))
  writePackage(dir, 'transitive', { name: 'transitive', version: '1.0.0', dsh: { bundle: {} } })
  const catalog = baseCatalog([registry('transitive', '1.0.0')])
  const observed = readTargetPlugins(dir, catalog)
  assert.deepEqual(observed.packages.transitive, {
    declared: false, installed: false, version: null, enabled: false,
  })
  const plan = planPluginReconcile(catalog, observed)
  assert.equal(plan.actions[0].action, 'install')
  assert.equal(plan.actions[0].reason, 'missing-in-target')
})

test('profile preferences replace package.json atomically and clean up a failed temporary write', (t) => {
  const dir = tempProfile(t)
  const manifest = path.join(dir, 'package.json')
  fs.writeFileSync(manifest, JSON.stringify({ dependencies: { p: '2.0.0' }, custom: 'old' }))
  assert.equal(applyProfilePreferences(dir, { dependencies: { p: '1.0.0' }, custom: 'new' }), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), { dependencies: { p: '2.0.0' }, custom: 'new' })
  const temp = `${manifest}.vault-${process.pid}.tmp`
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (from === temp && to === manifest) throw new Error('simulated rename failure')
    return rename(from, to)
  }
  try {
    assert.throws(() => applyProfilePreferences(dir, { custom: 'lost' }), /simulated rename failure/)
  } finally {
    fs.renameSync = rename
  }
  assert.equal(fs.existsSync(temp), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), { dependencies: { p: '2.0.0' }, custom: 'new' })
})

test('managed profile paths are identified for both packing and legacy archive filtering', () => {
  for (const rel of ['profiles/desktop/package.json', 'profiles/desktop/pnpm-lock.yaml', 'profiles/desktop/pnpm-workspace.yaml',
    'profiles/desktop/node_modules/a/package.json', 'profiles/desktop/.plugin-manager/run.json', 'profiles/desktop/.npmrc']) {
    assert.equal(isManagedProfileFile(rel, 'desktop'), true, rel)
  }
  assert.equal(isManagedProfileFile('profiles/desktop/settings.json', 'desktop'), false)
  assert.equal(isManagedProfileFile('profiles/work/package.json', 'desktop'), false)
  assert.equal(isManagedProfileFile('profiles/desktop/package.json', ''), false)
  assert.equal(isManagedProfileDirectory('profiles/desktop/node_modules', 'desktop'), true)
  assert.equal(isManagedProfileDirectory('profiles/desktop/.plugin-manager', 'desktop'), true)
  assert.equal(isManagedProfileDirectory('profiles/desktop/settings', 'desktop'), false)
})
