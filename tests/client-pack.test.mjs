/**
 * Regression: the settings page "Pack current config" handler must not
 * shadow the component's `additionalEnvironmentNames` state variable.
 * A same-name local `const` put the state read into the temporal dead zone
 * and produced `Cannot access 'additionalEnvironmentNames' before
 * initialization` (v1.4.0).
 */
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import assert from 'node:assert/strict'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function findPackButton(node) {
  if (!node || typeof node !== 'object') return null
  if (node.type === 'button' && node.children?.includes('pack')) return node
  for (const child of node.children || []) {
    const found = findPackButton(child)
    if (found) return found
  }
  return null
}

function renderVaultSection({ fetchImpl, stateOverrides = {} }) {
  let moduleDef = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (def) => { moduleDef = def } } },
    document: {
      createElement: () => ({ dataset: {}, style: {}, remove() {} }),
      head: { append() {} },
    },
    fetch: fetchImpl,
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(moduleDef, 'client.js must call window.__ModuleLoader__.load')

  const hooks = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (initial) => {
      const i = hooks.length
      const value = Object.hasOwn(stateOverrides, i) ? stateOverrides[i] : initial
      const entry = { value }
      hooks.push(entry)
      return [value, (next) => {
        entry.value = typeof next === 'function' ? next(entry.value) : next
      }]
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
  }

  let Component = null
  const ctx = {
    effect: () => {},
    locale: { register() {}, bind: () => (key) => key },
    slots: {
      inject: (_name, factory) => factory(),
      register: (_spec, comp) => { Component = comp },
    },
  }
  moduleDef.factory((name) => (name === 'react' ? React : {})).apply(ctx)
  assert.equal(typeof Component, 'function', 'settings section component must be registered')

  const tree = Component({ t: (key) => key, pickDir: async () => null })
  return { hooks, tree }
}

test('pack button parses extra environment names without a TDZ error', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, init })
    let data = { ok: true }
    if (init.method === 'GET' && url.endsWith('/status')) {
      data = { ok: true, homes: [], backups: [], settings: {} }
    } else if (url.endsWith('/pack')) {
      data = { ok: true, zipPath: 'vault.zip', fileCount: 1 }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(data) }
  }

  // useState order: status, outputDir, zipPath, keepExtras, onDiff,
  // includeEnvironment, additionalEnvironmentNames (index 6), ...
  const { tree, hooks } = renderVaultSection({
    fetchImpl,
    stateOverrides: { 6: ' MY_TOOL_HOME, ANOTHER_TOOL_ROOT, MY_TOOL_HOME ' },
  })

  const button = findPackButton(tree)
  assert.ok(button, 'pack button must exist in the rendered tree')
  await button.props.onClick()

  assert.equal(requests.length, 3, 'settings + pack + status calls must all run; error=' + hooks[10]?.value)
  assert.equal(requests[0].url.endsWith('/settings'), true)
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    includeEnvironment: true,
    additionalEnvironmentNames: ['MY_TOOL_HOME', 'ANOTHER_TOOL_ROOT'],
  })
  assert.equal(requests[1].url.endsWith('/pack'), true)
  assert.deepEqual(JSON.parse(requests[1].init.body).additionalEnvironmentNames, [
    'MY_TOOL_HOME', 'ANOTHER_TOOL_ROOT',
  ])
})

test('preview renders plugin actions with versions, reasons and warnings', () => {
  const plan = {
    handle: 'preview-handle',
    targetHomes: [],
    sourceHomes: [],
    summary: { identical: 0, different: 0, missingInTarget: 0, delete: 0, unchanged: 0 },
    actions: [],
    environmentPlan: null,
    pluginPlan: {
      schema: 'dsh-plugin-catalog/1',
      profile: 'desktop',
      actions: [
        {
          name: 'old-plugin', action: 'replace', reason: 'target-older',
          targetVersion: '0.9.0', desiredVersion: '1.0.0', enabled: true,
        },
        {
          name: 'local-plugin', action: 'unavailable', reason: '本地路径/工作区插件不能跨机器迁移',
          targetVersion: null, desiredVersion: '0.1.0', enabled: false,
        },
      ],
      warnings: ['target plugin catalog warning'],
      summary: { keep: 0, install: 0, replace: 1, enable: 0, disable: 0, unavailable: 1 },
    },
  }
  const { tree } = renderVaultSection({
    fetchImpl: async () => { throw new Error('render must not fetch') },
    stateOverrides: { 8: plan },
  })
  const texts = []
  const visit = (node) => {
    if (typeof node === 'string' || typeof node === 'number') {
      texts.push(String(node))
      return
    }
    if (Array.isArray(node)) return node.forEach(visit)
    for (const child of node?.children || []) visit(child)
  }
  visit(tree)
  const rendered = texts.join('|')
  assert.match(rendered, /pluginChanges/)
  assert.match(rendered, /pluginActReplace/)
  assert.match(rendered, /old-plugin {2}0\.9\.0 → 1\.0\.0/)
  assert.match(rendered, /pluginReasonTargetOlder/)
  assert.match(rendered, /pluginActUnavailable/)
  assert.match(rendered, /target plugin catalog warning/)
})
