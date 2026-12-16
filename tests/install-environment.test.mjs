import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { packVault } from '../lib/pack.js'
import { applyInstall, previewInstall } from '../lib/install.js'
import { hashCanonical } from '../lib/environment-plan.js'

const adapterPath = fileURLToPath(new URL('../scripts/adapt-environment.ps1', import.meta.url))
const environmentManifest = {
  schema: 'dsh-vault-environment/1',
  manifestHash: 'sha256:env',
  collectedAt: '2026-12-16T10:00:00.000Z',
  userEnvironment: [{ name: 'FOO', value: 'bar' }],
  pathEntries: [],
  packageManagers: { npm: {}, pnpm: {}, git: {} },
  runtimes: [],
  pathMappings: [],
}
const { manifestHash: _ignoredHash, ...environmentBody } = environmentManifest
environmentManifest.manifestHash = hashCanonical(environmentBody)
const emptyCurrent = {
  userEnvironment: [],
  pathEntries: [],
  packageManagers: { npm: {}, pnpm: {}, git: {} },
  runtimes: [],
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-install-env-'))
  const source = path.join(root, 'source')
  const target = path.join(root, 'target')
  const outputDir = path.join(root, 'out')
  const workDir = path.join(root, 'work')
  for (const dir of [source, target, outputDir, workDir]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(source, 'settings.yml'), 'from: vault\n')
  return { root, source, target, outputDir, workDir }
}

async function packed(ctx, includeEnvironment = true) {
  return packVault({
    outputDir: ctx.outputDir,
    homes: [{ path: ctx.source, label: 'process-home', role: 'process' }],
    includeEnvironment,
    platform: 'win32',
    environmentAdapterPath: adapterPath,
    collectEnvironmentFn: async () => environmentManifest,
    now: '2026-12-16T10:00:00.000Z',
  })
}

test('preview exposes environment plan and apply forwards selected actions', async () => {
  const ctx = workspace()
  try {
    const vault = await packed(ctx)
    const plan = previewInstall({
      zipPath: vault.zipPath,
      workDir: ctx.workDir,
      targetHomes: { process: ctx.target, user: ctx.target },
      currentEnvironment: emptyCurrent,
    })
    assert.equal(plan.environmentPlan.available, true)
    assert.equal(plan.environmentPlan.actions[0].id, 'env:FOO')
    let called = false
    const result = await applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: path.join(ctx.root, 'backup'),
      currentEnvironment: emptyCurrent,
      environmentActions: ['env:FOO'],
      runPowerShell: async (_scriptPath, argv) => {
        called = true
        assert.equal(argv.includes('-Confirm'), true)
        return { ok: true, applied: ['env:FOO'] }
      },
    })
    assert.equal(called, true)
    assert.deepEqual(result.environment.applied, ['env:FOO'])
    assert.equal(fs.readFileSync(path.join(ctx.target, 'settings.yml'), 'utf8'), 'from: vault\n')
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('stale environment state fails before file backup or writes', async () => {
  const ctx = workspace()
  try {
    const vault = await packed(ctx)
    const plan = previewInstall({
      zipPath: vault.zipPath,
      workDir: ctx.workDir,
      targetHomes: { process: ctx.target, user: ctx.target },
      currentEnvironment: emptyCurrent,
    })
    const backupRoot = path.join(ctx.root, 'backup')
    await assert.rejects(applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot,
      currentEnvironment: { ...emptyCurrent, userEnvironment: [{ name: 'FOO', value: 'changed' }] },
      environmentActions: ['env:FOO'],
    }), /环境状态已变化/)
    assert.equal(fs.existsSync(backupRoot), false)
    assert.equal(fs.existsSync(path.join(ctx.target, 'settings.yml')), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('old vaults install without collecting or applying environment', async () => {
  const ctx = workspace()
  try {
    const vault = await packed(ctx, false)
    const plan = previewInstall({
      zipPath: vault.zipPath,
      workDir: ctx.workDir,
      targetHomes: { process: ctx.target, user: ctx.target },
    })
    assert.equal(plan.environmentPlan, null)
    const result = await applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: path.join(ctx.root, 'backup'),
      runPowerShell: async () => { throw new Error('must not run') },
    })
    assert.equal(result.environment, undefined)
    assert.equal(result.errors.length, 0)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('environment failure preserves the file restore report and rollback context', async () => {
  const ctx = workspace()
  try {
    const vault = await packed(ctx)
    const plan = previewInstall({
      zipPath: vault.zipPath,
      workDir: ctx.workDir,
      targetHomes: { process: ctx.target, user: ctx.target },
      currentEnvironment: emptyCurrent,
    })
    await assert.rejects(applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: path.join(ctx.root, 'backup'),
      currentEnvironment: emptyCurrent,
      environmentActions: ['env:FOO'],
      runPowerShell: async () => { throw new Error('environment failed') },
    }), (error) => {
      assert.equal(error.message, 'environment failed')
      assert.equal(fs.existsSync(error.reportPath), true)
      assert.equal(error.rollbackPath, path.join(ctx.root, 'backup', 'environment', 'environment-rollback.json'))
      return true
    })
    assert.equal(fs.existsSync(path.join(ctx.target, 'settings.yml')), true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})
