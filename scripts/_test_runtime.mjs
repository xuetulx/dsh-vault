/**
 * Host entry and browser module smoke tests.
 * 版本: v1.0.0
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runtimeModules = process.env.DSH_RUNTIME_MODULES
  ? path.resolve(process.env.DSH_RUNTIME_MODULES)
  : ''
const stageBase = os.tmpdir()
const stage = fs.mkdtempSync(path.join(stageBase, 'dsh-vault-runtime-'))
try {
  for (const entry of ['index.js', 'client.js', 'lib']) {
    fs.cpSync(path.join(root, entry), path.join(stage, entry), { recursive: true })
  }
  if (runtimeModules) {
    const packageRoot = path.join(stage, 'node_modules', '@deepseek-ai')
    fs.mkdirSync(packageRoot, { recursive: true })
    const toolsPackage = path.join(packageRoot, 'dsh-tools')
    fs.mkdirSync(toolsPackage, { recursive: true })
    fs.writeFileSync(path.join(toolsPackage, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', exports: './index.js' }))
    const toolsUrl = pathToFileURL(path.join(runtimeModules, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')).href
    fs.writeFileSync(path.join(toolsPackage, 'index.js'), `export { defineTool } from ${JSON.stringify(toolsUrl)}\n`)
  }

  const tools = await import(pathToFileURL(path.join(stage, 'node_modules', '@deepseek-ai', 'dsh-tools', 'index.js')))
  assert.equal(typeof tools.defineTool, 'function')
  console.log('PASS defineTool loaded from runtime dependencies')

  const plugin = await import(pathToFileURL(path.join(stage, 'index.js')))
  assert.equal(plugin.name, 'dsh-vault')
  const toolDisposers = []
  const routeDisposers = []
  const effects = []
  const pluginCleanups = []
  const ctx = {
    inject(services, callback) {
      assert.ok(services.length === 1 && ['tools', 'webServer'].includes(services[0]))
      const child = Object.create(ctx)
      if (services[0] === 'tools') child.tools = ctx.tools
      else child.webServer = ctx.webServer
      callback(child)
    },
    effect(setup, label) {
      effects.push(label)
      const cleanup = setup()
      if (typeof cleanup === 'function') pluginCleanups.push(cleanup)
    },
    tools: {
      register(definition) {
        toolDisposers.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routeDisposers.push(route)
        return () => {}
      },
    },
  }
  plugin.apply(ctx, { outputDir: root })
  assert.deepEqual(toolDisposers.map((tool) => tool.name).sort(), [
    'vault_install', 'vault_install_preview', 'vault_list', 'vault_pack',
  ])
  assert.equal(routeDisposers.length, 7)
  assert.ok(routeDisposers.every((route) => route.kind === 'exact' && route.path.startsWith('/api/dsh-config-vault/')))
  assert.deepEqual(effects, ['config-vault: tools', 'config-vault: routes'])
  const pack = toolDisposers.find((tool) => tool.name === 'vault_pack')
  assert.equal(typeof pack.output.schema.description, 'string')
  const rendered = pack.output.render({}, { ok: true })
  assert.equal(rendered[0].type, 'text')
  assert.deepEqual(JSON.parse(rendered[0].text), { ok: true })
  for (const cleanup of pluginCleanups.reverse()) cleanup()
  console.log('PASS host entry registers four tools and seven exact routes')

  const localeDisposed = { value: false }
  const localeCalls = []
  const locale = {
    register(ns, dictionaries) {
      localeCalls.push({ ns, locales: Object.keys(dictionaries).sort() })
      assert.equal(ns, 'dsh-config-vault')
      assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh'])
      return () => { localeDisposed.value = true }
    },
    bind(ns) {
      assert.equal(ns, 'dsh-config-vault')
      return (key) => key
    },
  }
  let clientPlugin
  let styleRemoved = false
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          assert.equal(entry.id, 'dsh-vault')
          clientPlugin = entry.factory(() => ({
            useState: () => [null, () => {}],
            useEffect: () => {},
            useCallback: (fn) => fn,
            createElement: () => null,
          }))
        },
      },
    },
    document: {
      createElement: () => ({ dataset: {}, remove: () => { styleRemoved = true } }),
      head: { append: () => {} },
    },
  }
  vm.runInNewContext(fs.readFileSync(path.join(stage, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  assert.ok(clientPlugin)
  assert.deepEqual([...clientPlugin.inject].sort(), ['locale', 'slots'])
  let slotRegistered = false
  const clientEffects = []
  const clientCtx = {
    locale,
    effect(setup) {
      const cleanup = setup()
      if (typeof cleanup === 'function') clientEffects.push(cleanup)
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'settings.section')
        callback()
      },
      register(options) {
        slotRegistered = true
        assert.equal(options.id, 'config-vault')
        assert.equal(options.order, 65)
        return () => {}
      },
    },
  }
  clientPlugin.apply(clientCtx)
  assert.ok(slotRegistered)
  assert.deepEqual(localeCalls, [{ ns: 'dsh-config-vault', locales: ['en', 'zh'] }])
  for (const cleanup of clientEffects.reverse()) cleanup()
  assert.equal(localeDisposed.value, true)
  assert.equal(styleRemoved, true)
  console.log('PASS browser module registers locale and settings section with cleanup')
  console.log('ALL RUNTIME SMOKE TESTS PASSED')
} finally {
  fs.rmSync(stage, { recursive: true, force: true })
}
