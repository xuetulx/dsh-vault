import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildEnvironmentPlan, validateEnvironmentSelection } from '../lib/environment-plan.js'

function makeManifest(overrides = {}) {
  return {
    schema: 'dsh-vault-environment/1',
    manifestHash: 'sha256:source',
    userEnvironment: [
      { name: 'HTTP_PROXY', value: 'http://proxy:8080' },
      { name: 'HTTPS_PROXY', value: 'https://proxy:8443' },
      { name: 'NO_PROXY', value: 'localhost' },
    ],
    pathEntries: [],
    packageManagers: {
      npm: { registry: 'https://registry.npmjs.org/' },
      pnpm: {},
      git: { 'core.autocrlf': 'true', credentialHelperPresent: true },
    },
    runtimes: [
      { name: 'node', version: 'v22.19.0', path: 'C:\\node.exe', required: true },
      { name: 'dsh', version: '0.3.0-rc.2', path: 'D:\\dsh.exe', required: true },
    ],
    pathMappings: [],
    ...overrides,
  }
}

function makeCurrent(overrides = {}) {
  return {
    userEnvironment: [
      { name: 'HTTP_PROXY', value: 'http://proxy:8080' },
      { name: 'HTTPS_PROXY', value: 'http://old:8080' },
    ],
    pathEntries: [],
    packageManagers: {
      npm: { registry: 'https://old.example/' },
      pnpm: {},
      git: { 'core.autocrlf': 'true', credentialHelperPresent: false },
    },
    runtimes: [
      { name: 'node', version: 'v22.19.0', path: 'C:\\node.exe', required: true },
      { name: 'dsh', version: '0.3.0-rc.2', path: 'D:\\dsh.exe', required: true },
    ],
    ...overrides,
  }
}

test('classifies environment variables and package config', () => {
  const plan = buildEnvironmentPlan({ manifest: makeManifest(), current: makeCurrent(), targetHomes: {} })
  assert.equal(plan.actions.find((a) => a.id === 'env:HTTP_PROXY').action, 'unchanged')
  assert.equal(plan.actions.find((a) => a.id === 'env:HTTPS_PROXY').action, 'conflict')
  assert.equal(plan.actions.find((a) => a.id === 'env:NO_PROXY').action, 'add')
  assert.equal(plan.actions.find((a) => a.id === 'config:npm:registry').action, 'conflict')
  assert.equal(plan.actions.find((a) => a.id === 'config:git:credential.helper').action, 'skip-sensitive')
})

test('merges PATH, preserves target entries, and reports missing paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-env-plan-'))
  try {
    const existing = path.join(root, 'existing')
    const added = path.join(root, 'added')
    const missing = path.join(root, 'missing')
    fs.mkdirSync(existing)
    fs.mkdirSync(added)
    const manifest = makeManifest({ pathEntries: [
      { value: existing, expanded: existing },
      { value: added, expanded: added },
      { value: missing, expanded: missing },
    ] })
    const current = makeCurrent({ pathEntries: [{ value: existing, expanded: existing }] })
    const plan = buildEnvironmentPlan({ manifest, current, targetHomes: {} })
    const action = plan.actions.find((a) => a.id === 'path:user')
    assert.equal(action.action, 'add')
    assert.deepEqual(action.entriesToAdd, [added])
    assert.deepEqual(action.missingPaths, [missing])
    assert.deepEqual(action.targetValue, [existing])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reports missing and mismatched runtimes without install actions', () => {
  const manifest = makeManifest()
  const current = makeCurrent({ runtimes: [
    { name: 'node', version: 'v25.0.0', path: 'C:\\node.exe', required: true },
  ] })
  const plan = buildEnvironmentPlan({ manifest, current, targetHomes: {} })
  assert.equal(plan.actions.find((a) => a.id === 'runtime:node').action, 'conflict')
  assert.equal(plan.actions.find((a) => a.id === 'runtime:dsh').action, 'missing-runtime')
  assert.equal(plan.actions.find((a) => a.id === 'runtime:dsh').selectable, false)
})

test('creates path rewrites only under target homes and excludes dependencies', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-env-rewrite-'))
  try {
    const target = path.join(root, 'target')
    fs.mkdirSync(path.join(target, 'node_modules', 'pkg'), { recursive: true })
    fs.mkdirSync(path.join(target, 'sessions'), { recursive: true })
    fs.writeFileSync(path.join(target, 'config.yml'), 'home: D:\\Source\n')
    fs.writeFileSync(path.join(target, 'node_modules', 'pkg', 'config.yml'), 'home: D:\\Source\n')
    fs.writeFileSync(path.join(target, 'sessions', 'config.yml'), 'home: D:\\Source\n')
    const manifest = makeManifest({ pathMappings: [{ id: 'dsh-home', source: 'D:\\Source', target: '' }] })
    const plan = buildEnvironmentPlan({ manifest, current: makeCurrent(), targetHomes: { process: target, user: target } })
    const rewrites = plan.actions.filter((a) => a.kind === 'path-rewrite')
    assert.equal(rewrites.length, 1)
    assert.equal(rewrites[0].targetFile, path.join(target, 'config.yml'))
    assert.equal(rewrites[0].targetValue, target)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('validates selection and rejects stale or invalid plans', () => {
  const manifest = makeManifest()
  const current = makeCurrent()
  const targetHomes = {}
  const plan = buildEnvironmentPlan({ manifest, current, targetHomes })
  const selected = validateEnvironmentSelection({
    plan,
    selectedIds: ['env:NO_PROXY', 'env:HTTPS_PROXY'],
    manifest,
    current,
    targetHomes,
  })
  assert.equal(selected.length, 2)
  assert.throws(() => validateEnvironmentSelection({
    plan,
    selectedIds: ['env:HTTP_PROXY'],
    manifest,
    current,
    targetHomes,
  }), /不可执行/)
  assert.throws(() => validateEnvironmentSelection({
    plan,
    selectedIds: ['env:NO_PROXY'],
    manifest,
    current: makeCurrent({ userEnvironment: [...current.userEnvironment, { name: 'NO_PROXY', value: 'changed' }] }),
    targetHomes,
  }), /状态已变化/)
})

test('returns an unavailable plan without current state', () => {
  const plan = buildEnvironmentPlan({ manifest: makeManifest(), current: null, targetHomes: {} })
  assert.equal(plan.available, false)
  assert.equal(plan.stateHash, null)
  assert.equal(plan.actions.length, 0)
})
