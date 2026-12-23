import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createExternalPluginDriver, createServicePluginDriver } from '../lib/plugin-drivers.js'

function packageFile(root, name) {
  return path.join(root, 'node_modules', ...name.split('/'), 'package.json')
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function externalFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-driver-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const profileDir = path.join(root, 'profiles', 'desktop')
  const calls = []
  let manifest = {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }
  writeJson(path.join(profileDir, 'package.json'), manifest)
  const operations = {
    async runPluginCommand(context, args, options) {
      calls.push({ kind: 'run', context, args, options })
      if (options.fail) return options.fail
      const [verb, target] = args
      if (verb === 'add') {
        const version = options.expected.version
        writeJson(packageFile(profileDir, options.expected.name), {
          name: options.expected.name, version, dsh: { bundle: {} },
        })
        manifest = {
          ...manifest,
          dependencies: { ...manifest.dependencies, [options.expected.name]: version },
        }
        writeJson(path.join(profileDir, 'package.json'), manifest)
      } else if (verb === 'remove') {
        fs.rmSync(path.join(profileDir, 'node_modules', ...target.split('/')), {
          recursive: true, force: true,
        })
        const { [target]: removed, ...rest } = manifest.dependencies
        manifest = { ...manifest, dependencies: rest }
        writeJson(path.join(profileDir, 'package.json'), manifest)
      }
      return { exitCode: 0, application: 'applied' }
    },
    async saveManifest(dir, next) {
      calls.push({ kind: 'save', dir, next })
      manifest = next
      writeJson(path.join(dir, 'package.json'), manifest)
    },
  }
  const driver = createExternalPluginDriver({
    profileDir, profile: 'desktop', installDir: path.join(root, 'app.asar'), operations,
  })
  return { root, profileDir, calls, operations, driver, manifest: () => manifest }
}

test('external driver installs with exact expected version, then reconciles selection', async (t) => {
  const f = await externalFixture(t)
  const added = await f.driver.install({
    name: '@scope/foo', version: '2.1.0', spec: '@scope/foo@2.1.0', enabled: true,
  })
  assert.deepEqual(added, { changed: true, application: 'applied', version: '2.1.0' })
  const run = f.calls.find((call) => call.kind === 'run')
  assert.deepEqual(run.args, ['add', '@scope/foo@2.1.0', '--save-exact'])
  assert.equal(run.context.dir, f.profileDir)
  assert.equal(run.context.installAnchor, path.join(f.root, 'app.asar'))
  assert.deepEqual(run.options.expected, { name: '@scope/foo', version: '2.1.0' })
  assert.equal(run.options.activateNewBundles, false)
  assert.equal(run.options.execution, 'service')
  assert.deepEqual(f.manifest().dsh.profile.bundles, ['@scope/foo'])

  const disabled = await f.driver.setEnabled('@scope/foo', false)
  assert.equal(disabled.changed, true)
  assert.deepEqual(f.manifest().dsh.profile.bundles, [])
  const alreadyOff = await f.driver.setEnabled('@scope/foo', false)
  assert.equal(alreadyOff.changed, false)

  await f.driver.remove('@scope/foo')
  assert.equal(fs.existsSync(packageFile(f.profileDir, '@scope/foo')), false)
  assert.deepEqual(f.manifest().dependencies, {})
  assert.deepEqual(f.calls.filter((call) => call.kind === 'run').at(-1).args, ['remove', '@scope/foo'])
})

test('external driver reports pnpm, expected-package and secret-bearing failures', async (t) => {
  const failures = [
    { exitCode: 1, output: 'ERR_PNPM https://user:secret@example.test/pkg' },
    { exitCode: 1, unmet: 'unexpected-package' },
    {
      exitCode: 1,
      incompatible: [{
        name: 'foo', version: '2.1.0', runtimeVersion: '0.9.0', requirements: ['>=0.10.0'],
      }],
    },
    { exitCode: 1, timedOut: true },
  ]
  for (const fail of failures) {
    const f = await externalFixture(t)
    f.operations.runPluginCommand = async () => fail
    await assert.rejects(
      () => f.driver.install({ name: 'foo', version: '2.1.0', spec: 'foo@2.1.0', enabled: false }),
      (error) => {
        assert.match(error.message, /安装 foo@2\.1\.0失败/)
        assert.equal(error.message.includes('secret'), false)
        assert.equal(error.result, fail)
        return true
      },
    )
  }
  const f = await externalFixture(t)
  f.operations.runPluginCommand = async () => failures[1]
  await assert.rejects(
    () => f.driver.install({ name: 'foo', version: '2.1.0', spec: 'foo@2.1.0' }),
    /包版本\/身份不符 \(unexpected-package\)/,
  )
  f.operations.runPluginCommand = async () => failures[2]
  await assert.rejects(
    () => f.driver.install({ name: 'foo', version: '2.1.0', spec: 'foo@2.1.0' }),
    (error) => {
      assert.match(error.message, /foo 2\.1\.0 runtime 0\.9\.0 requires >=0\.10\.0/)
      assert.equal(error.message.includes('[object Object]'), false)
      return true
    },
  )
})

test('service driver delegates selection, preserves outcomes and propagates errors', async () => {
  const calls = []
  const manager = {
    async installBundle(spec, options) {
      calls.push(['installBundle', spec, options])
      return { changed: true, application: 'applied', version: '2.1.0', warnings: ['w'], logs: 'private detail' }
    },
    async removeBundle(name) {
      calls.push(['removeBundle', name])
      return { changed: true }
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['setBundleEnabled', name, enabled])
      return { changed: false }
    },
  }
  const driver = createServicePluginDriver(manager)
  const result = await driver.install({ name: 'foo', version: '2.1.0', spec: 'foo@2.1.0', enabled: true })
  assert.deepEqual(result, { changed: true, application: 'applied', version: '2.1.0', warnings: ['w'] })
  assert.deepEqual(calls[0], ['installBundle', 'foo@2.1.0', {
    enabled: true, saveExact: true, expected: { name: 'foo', version: '2.1.0' },
  }])
  await driver.setEnabled('foo', false)
  assert.deepEqual(calls[1], ['setBundleEnabled', 'foo', false])
  assert.equal(driver.update, undefined)

  manager.removeBundle = async () => ({ application: 'failed', error: 'profile is locked' })
  await assert.rejects(() => driver.remove('foo'), /卸载 foo失败: profile is locked/)
})

test('service driver uses the update transaction and falls back only when its spec is unsupported', async () => {
  const calls = []
  const manager = {
    async installBundle(spec, options) {
      calls.push(['installBundle', spec, options])
      return { changed: true, application: 'applied', version: '2.1.0' }
    },
    async removeBundle(name) {
      calls.push(['removeBundle', name])
      return { changed: true, application: 'applied' }
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['setBundleEnabled', name, enabled])
      return { changed: false, application: 'applied' }
    },
    async updateBundle(name, version, options) {
      calls.push(['updateBundle', name, version, options])
      if (calls.at(-1)[1] === 'unpinned') {
        return {
          from: '1.0.0', to: version, step: 'check',
          result: { changed: false, application: 'failed', error: { code: 'invalid-spec' } },
        }
      }
      return {
        from: '1.0.0', to: version, step: 'install',
        result: { changed: true, application: 'applied', version, warnings: ['updated'] },
      }
    },
  }
  const driver = createServicePluginDriver(manager)
  const registry = await driver.update({
    name: 'foo', version: '2.1.0', kind: 'registry', spec: 'foo@2.1.0', enabled: true,
  })
  assert.deepEqual(registry, {
    changed: true, application: 'applied', version: '2.1.0', warnings: ['updated'],
  })
  assert.deepEqual(calls, [
    ['updateBundle', 'foo', '2.1.0', {}],
    ['setBundleEnabled', 'foo', true],
  ])

  calls.length = 0
  const unpinned = await driver.update({
    name: 'unpinned', version: '2.1.0', kind: 'git', spec: 'github:owner/repo', enabled: true,
  })
  assert.equal(unpinned.version, '2.1.0')
  assert.deepEqual(calls, [
    ['updateBundle', 'unpinned', '2.1.0', { spec: 'github:owner/repo' }],
    ['removeBundle', 'unpinned'],
    ['installBundle', 'github:owner/repo', {
      enabled: true, saveExact: true, expected: { name: 'unpinned', version: '2.1.0' },
    }],
  ])
})

test('service driver never reports a nested update failure or failed restore as success', async () => {
  const manager = {
    async installBundle() {},
    async removeBundle() {},
    async setBundleEnabled() {},
    async updateBundle(name, version) {
      return {
        from: '1.0.0', to: version, step: 'install',
        result: { changed: false, application: 'failed', error: { message: 'registry refused new release' } },
        restore: { changed: false, application: 'failed', error: 'old release unavailable' },
      }
    },
  }
  const driver = createServicePluginDriver(manager)
  await assert.rejects(
    () => driver.update({ name: 'foo', version: '2.1.0', kind: 'registry', spec: 'foo@2.1.0' }),
    /更新 foo失败: registry refused new release；恢复旧版本失败: old release unavailable/,
  )
  manager.updateBundle = async (name, version) => ({
    from: '1.0.0', to: version, step: 'install',
    result: { changed: false, application: 'cancelled', error: 'cancelled by user' },
  })
  await assert.rejects(
    () => driver.update({ name: 'foo', version: '2.1.0', kind: 'registry', spec: 'foo@2.1.0' }),
    /更新 foo失败: cancelled by user/,
  )
})

test('service driver refuses to downgrade a newer plugin installed after preview', async () => {
  const calls = []
  const manager = {
    async installBundle(spec) { calls.push(['install', spec]) },
    async removeBundle(name) { calls.push(['remove', name]) },
    async setBundleEnabled(name, enabled) { calls.push(['setEnabled', name, enabled]) },
    async updateBundle(name, version) {
      calls.push(['update', name, version])
      return {
        from: '2.2.0', to: version, step: 'check',
        result: {
          changed: false, application: 'failed',
          error: { code: 'invalid-spec', diagnostic: '2.1.0 is not newer than 2.2.0' },
        },
      }
    },
  }
  const driver = createServicePluginDriver(manager)
  await assert.rejects(
    () => driver.update({
      name: 'foo', version: '2.1.0', kind: 'registry', spec: 'foo@2.1.0', enabled: true,
    }),
    /invalid-spec/,
  )
  assert.deepEqual(calls, [['update', 'foo', '2.1.0']])
})
