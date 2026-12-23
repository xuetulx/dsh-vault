import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { applyInstall, previewInstall } from '../lib/install.js'
import { previewEnvironmentPlan } from '../lib/environment-apply.js'
import { hashCanonical } from '../lib/environment-plan.js'
import { ZipWriter } from '../lib/zip.js'

const fixture = async (t, { includeEnvironment = false } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-rail-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = (name) => {
    const value = path.join(root, name)
    fs.mkdirSync(value, { recursive: true })
    return value
  }
  const source = dir('source')
  const target = dir('target')
  const workDir = dir('work')
  const backupRoot = path.join(root, 'backups')
  fs.writeFileSync(path.join(source, 'missing-dir.json'), '{"restored":true}\n')
  fs.writeFileSync(path.join(target, 'present.json'), 'old\n')
  fs.writeFileSync(path.join(source, 'present.json'), 'new\n')
  fs.writeFileSync(path.join(source, 'anchor.txt'), 'anchor\n')
  const environmentBody = {
    schema: 'dsh-vault-environment/1',
    collectedAt: '2026-12-16T10:00:00.000Z',
    pathEntries: [],
    packageManagers: { npm: {}, pnpm: {}, git: {} },
    runtimes: [],
    pathMappings: [],
    userEnvironment: [{ name: 'VAULT_FIXTURE', value: 'restored' }],
  }
  const environment = { ...environmentBody, manifestHash: hashCanonical(environmentBody) }
  const manifest = {
    format: 'dsh-config-vault/1',
    files: [
      { entry: 'homes/process-home/missing-dir.json', rel: 'new/nested/settings.json', targetRole: 'process' },
      { entry: 'homes/process-home/present.json', rel: 'present.json', targetRole: 'process' },
      { entry: 'homes/process-home/anchor.txt', rel: 'anchor.txt', targetRole: 'process' },
    ],
  }
  if (includeEnvironment) {
    manifest.environment = {
      schema: environment.schema,
      manifestHash: environment.manifestHash,
      collectedAt: environment.collectedAt,
    }
  }
  const current = { userEnvironment: [], pathEntries: [], packageManagers: { npm: {}, pnpm: {}, git: {} }, runtimes: [] }
  const zipPath = path.join(root, 'fixture.zip')
  const out = fs.createWriteStream(zipPath)
  const done = once(out, 'finish')
  const zip = new ZipWriter(out)
  await zip.addBuffer('manifest.json', Buffer.from(JSON.stringify(manifest)))
  for (const file of manifest.files) {
    await zip.addBuffer(file.entry, fs.readFileSync(path.join(source, path.posix.basename(file.entry))))
  }
  if (includeEnvironment) {
    await zip.addBuffer('environment/manifest.json', Buffer.from(JSON.stringify(environment)))
    await zip.addBuffer('environment/adapt-environment.ps1', Buffer.from('# test adapter\n'))
  }
  await zip.close()
  out.end()
  await done
  return {
    root, source, target, workDir, backupRoot, dir, manifest, zipPath,
    current,
    environment,
    plan: (opts = {}) => previewInstall({
      zipPath, workDir, currentEnvironment: current, targetHomes: { process: target, user: target },
      ...opts,
    }),
  }
}

test('missing nested directory is created; deleting differing files still installs missing files', async (t) => {
  const f = await fixture(t)
  const plan = f.plan({ keepExtras: false, onDiff: 'delete' })
  assert.equal(plan.actions.some(a => a.rel === 'new/nested/settings.json' && a.action === 'create'), true)
  assert.equal(plan.actions.some(a => a.rel === 'present.json' && a.action === 'delete'), true)
  const result = await applyInstall(plan, { confirm: true, expectedHandle: plan.handle, backupRoot: f.backupRoot })
  assert.equal(fs.readFileSync(path.join(f.target, 'new', 'nested', 'settings.json'), 'utf8'), '{"restored":true}\n')
  assert.equal(fs.existsSync(path.join(f.target, 'present.json')), false)
  assert.equal(result.errors.length, 0)
})

test('optional environment list accepts JSON null or omitted, never a scalar', async (t) => {
  const f = await fixture(t)
  for (const current of [null, undefined]) {
    const { plan } = previewEnvironmentPlan({ manifest: f.environment, current })
    assert.equal(plan.available, false)
  }
  for (const current of [{}, { userEnvironment: null, pathEntries: null, runtimes: null, packageManagers: null }]) {
    const { plan } = previewEnvironmentPlan({ manifest: f.environment, current })
    assert.equal(plan.available, true)
    assert.equal(plan.actions.find(a => a.id === 'env:VAULT_FIXTURE').selectable, true)
  }
  assert.throws(() => previewEnvironmentPlan({ manifest: f.environment, current: { userEnvironment: 'not-an-array' } }), /环境/)
})

test('environment write failure is not reported as success and keeps a report', async (t) => {
  const f = await fixture(t, { includeEnvironment: true })
  f.dir('work/environment')
  const plan = f.plan({ environmentActions: ['env:VAULT_FIXTURE'] })
  assert.equal(plan.environmentPlan.available, true)
  const failure = { ok: false, applied: [], error: 'adapter stopped', rollbackFile: 'environment-rollback.json' }
  const result = await applyInstall(plan, {
    confirm: true, expectedHandle: plan.handle, backupRoot: f.backupRoot, currentEnvironment: f.current,
    environmentActions: ['env:VAULT_FIXTURE'], runPowerShell: async (_script, argv) => {
      const resultFile = argv[argv.indexOf('-ResultFile') + 1]
      fs.writeFileSync(resultFile, JSON.stringify(failure), 'utf8')
      return failure
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.environment.ok, false)
  assert.equal(result.errors.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(result.reportPath, 'utf8')).environment.error, 'adapter stopped')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.backupRoot, 'environment', 'environment-result.json'), 'utf8')), failure)
})

test('external console exits nonzero on installer failure and never reaches restart', { skip: process.platform !== 'win32' }, (t) => {
  const f = async () => fixture(t)
  return f().then((ctx) => {
    const consoleScript = fileURLToPath(new URL('../scripts/install-console.ps1', import.meta.url))
    const installCore = fileURLToPath(new URL('../scripts/install-external-cli.mjs', import.meta.url))
    const bytes = fs.readFileSync(consoleScript)
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'Windows PowerShell 5.1 requires UTF-8 BOM')
    const ico = ctx.root
    fs.writeFileSync(path.join(ico, 'config.json'), JSON.stringify({
      controlDsh: false,
      restart: true,
      pauseOnError: false,
      exitDelaySeconds: 0,
      closeDelaySeconds: 0,
      zipPath: path.join(ico, 'missing.zip'),
      targetProcessHome: ctx.target,
      targetUserHome: ctx.target,
      backupDir: ctx.backupRoot,
      nodeExe: process.execPath,
      nodeScript: installCore,
      resultPath: path.join(ctx.backupRoot, 'result.json'),
      dshExe: path.join(ico, 'must-not-launch.exe'),
      logPath: path.join(ico, 'console.log'),
    }))
    const run = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', consoleScript, '-Config', path.join(ico, 'config.json'),
    ], { encoding: 'utf8', timeout: 20000 })
    if (run.error?.code === 'EPERM') {
      t.skip('sandbox blocks child PowerShell process')
      return
    }
    assert.equal(run.error, undefined, String(run.error))
    assert.notEqual(run.status, 0, run.stderr)
    const output = `${run.stdout}\n${run.stderr}`
    assert.match(output, /不会自动重启/)
    assert.doesNotMatch(output, /找不到 DSH 可执行文件|正在重新启动 DSH|DSH 已重新启动/)
  })
})
