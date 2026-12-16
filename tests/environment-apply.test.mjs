import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyEnvironmentPlan,
  previewEnvironmentPlan,
  rollbackEnvironment,
  toAdapterAction,
} from '../lib/environment-apply.js'
import { buildEnvironmentPlan } from '../lib/environment-plan.js'

function fixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-env-apply-'))
  const manifest = {
    schema: 'dsh-vault-environment/1',
    manifestHash: 'sha256:source',
    userEnvironment: [{ name: 'FOO', value: 'bar' }],
    pathEntries: [],
    packageManagers: { npm: {}, pnpm: {}, git: {} },
    runtimes: [],
    pathMappings: [],
  }
  const current = {
    userEnvironment: [],
    pathEntries: [],
    packageManagers: { npm: {}, pnpm: {}, git: {} },
    runtimes: [],
  }
  return { root, manifest, current, plan: buildEnvironmentPlan({ manifest, current, targetHomes: {} }) }
}

test('requires confirmation before creating request files', async () => {
  const ctx = fixtures()
  try {
    await assert.rejects(applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: ['env:FOO'],
      current: ctx.current,
      confirm: false,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
    }), /confirm:true/)
    assert.equal(fs.existsSync(path.join(ctx.root, 'environment-request.json')), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('empty selection performs no runner call or request write', async () => {
  const ctx = fixtures()
  try {
    let called = false
    const result = await applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: [],
      current: ctx.current,
      confirm: true,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
      run: async () => { called = true },
    })
    assert.equal(result.skipped, true)
    assert.equal(called, false)
    assert.equal(fs.existsSync(path.join(ctx.root, 'environment-request.json')), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('unknown actions fail before writing', async () => {
  const ctx = fixtures()
  try {
    await assert.rejects(applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: ['env:UNKNOWN'],
      current: ctx.current,
      confirm: true,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
    }), /未知环境变更/)
    assert.equal(fs.existsSync(path.join(ctx.root, 'environment-request.json')), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('stale plans fail before writing', async () => {
  const ctx = fixtures()
  try {
    const changed = { ...ctx.current, userEnvironment: [{ name: 'FOO', value: 'changed' }] }
    await assert.rejects(applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: ['env:FOO'],
      current: changed,
      confirm: true,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
    }), /环境状态已变化/)
    assert.equal(fs.existsSync(path.join(ctx.root, 'environment-request.json')), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('passes correct adapter arguments and writes a sanitized request', async () => {
  const ctx = fixtures()
  try {
    let observed
    const result = await applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: ['env:FOO'],
      current: ctx.current,
      confirm: true,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
      stateDir: path.join(ctx.root, 'state'),
      run: async (scriptPath, argv) => {
        observed = { scriptPath, argv }
        const requestPath = argv[argv.indexOf('-RequestFile') + 1]
        observed.request = JSON.parse(fs.readFileSync(requestPath, 'utf8'))
        return { ok: true, applied: ['env:FOO'] }
      },
    })
    assert.equal(observed.scriptPath, 'adapter.ps1')
    assert.equal(observed.argv.at(-1), '-Confirm')
    assert.equal(observed.argv.includes('-StateDir'), true)
    assert.equal(observed.request.schema, 'dsh-vault-environment-apply/1')
    assert.deepEqual(observed.request.actions, [{ id: 'env:FOO', kind: 'environment-variable', key: 'FOO', value: 'bar', expected: null }])
    assert.equal(result.rollbackPath, path.join(ctx.root, 'environment-rollback.json'))
    assert.equal(fs.existsSync(path.join(ctx.root, 'operations.jsonl')), true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('WhatIf passes preview mode without confirmation', async () => {
  const ctx = fixtures()
  try {
    let argv
    await applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: ['env:FOO'],
      current: ctx.current,
      confirm: false,
      whatIf: true,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
      run: async (_scriptPath, args) => { argv = args; return { ok: true, whatIf: true } },
    })
    assert.equal(argv.includes('-WhatIf'), true)
    assert.equal(argv.includes('-Confirm'), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('adapter failures retain rollback context', async () => {
  const ctx = fixtures()
  try {
    await assert.rejects(applyEnvironmentPlan({
      plan: ctx.plan,
      manifest: ctx.manifest,
      selectedActionIds: ['env:FOO'],
      current: ctx.current,
      confirm: true,
      backupRoot: ctx.root,
      scriptPath: 'adapter.ps1',
      run: async () => { throw new Error('adapter failed') },
    }), (error) => {
      assert.equal(error.message, 'adapter failed')
      assert.equal(error.rollbackPath, path.join(ctx.root, 'environment-rollback.json'))
      return true
    })
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('preview returns plan and selected actions', () => {
  const ctx = fixtures()
  try {
    const result = previewEnvironmentPlan({
      manifest: ctx.manifest,
      current: ctx.current,
      targetHomes: {},
      selectedIds: ['env:FOO'],
    })
    assert.equal(result.plan.available, true)
    assert.deepEqual(result.selected.map((action) => action.id), ['env:FOO'])
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('rollback requires confirmation and an existing record', async () => {
  const ctx = fixtures()
  try {
    await assert.rejects(rollbackEnvironment({ rollbackFile: 'missing.json', confirm: false, scriptPath: 'adapter.ps1' }), /confirm:true/)
    await assert.rejects(rollbackEnvironment({ rollbackFile: 'missing.json', confirm: true, scriptPath: 'adapter.ps1' }), /回滚记录不存在/)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('maps all supported action kinds for the adapter', () => {
  assert.deepEqual(toAdapterAction({ id: 'config:git:core.autocrlf', kind: 'git-config', manager: 'git', key: 'core.autocrlf', sourceValue: 'true', targetValue: null }), {
    id: 'config:git:core.autocrlf', kind: 'package-config', manager: 'git', key: 'core.autocrlf', value: 'true', expected: null,
  })
  assert.deepEqual(toAdapterAction({ id: 'rewrite:1', kind: 'path-rewrite', targetFile: 'C:/target/a.yml', sourcePath: 'C:/old', targetValue: 'C:/new' }), {
    id: 'rewrite:1', kind: 'path-rewrite', targetFile: 'C:/target/a.yml', sourcePath: 'C:/old', targetPath: 'C:/new',
  })
})
