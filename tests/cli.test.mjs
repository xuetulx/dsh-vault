import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { packVault } from '../lib/pack.js'
import { ZipWriter } from '../lib/zip.js'

const packCli = fileURLToPath(new URL('../scripts/pack-cli.mjs', import.meta.url))
const installCli = fileURLToPath(new URL('../scripts/install-cli.mjs', import.meta.url))
const installPs1 = fileURLToPath(new URL('../scripts/install.ps1', import.meta.url))

function jsonOutput(stdout) {
  const start = stdout.indexOf('{')
  assert.ok(start >= 0, `no JSON output in: ${stdout}`)
  return JSON.parse(stdout.slice(start))
}

function run(script, args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

async function writeZip(zipPath, entries) {
  const stream = fs.createWriteStream(zipPath)
  const writer = new ZipWriter(stream)
  const finished = once(stream, 'finish')
  for (const [name, content] of Object.entries(entries)) {
    await writer.addBuffer(name, Buffer.from(content))
  }
  await writer.close()
  stream.end()
  await finished
}

test('pack-cli supports documented environment flags', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-cli-pack-'))
  try {
    const home = path.join(root, 'home')
    const output = path.join(root, 'out')
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(home, 'settings.json'), '{}\n')
    const baseEnv = {
      DSH_VAULT_PROCESS_HOME: home,
      DSH_VAULT_OUTPUT_DIR: output,
    }
    const withoutEnvironment = run(packCli, ['--no-environment'], baseEnv)
    assert.equal(withoutEnvironment.status, 0, withoutEnvironment.stderr)
    const plain = jsonOutput(withoutEnvironment.stdout)
    const plainManifest = JSON.parse(fs.readFileSync(plain.manifestPath, 'utf8'))
    assert.equal(plainManifest.environment, undefined)

    const withEnvironment = run(packCli, ['--environment-name', 'PATH'], baseEnv)
    assert.equal(withEnvironment.status, 0, withEnvironment.stderr)
    const packed = jsonOutput(withEnvironment.stdout)
    const manifest = JSON.parse(fs.readFileSync(packed.manifestPath, 'utf8'))
    assert.equal(manifest.environment.schema, 'dsh-vault-environment/1')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('install-cli direct mode previews and applies a vault', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-cli-install-'))
  try {
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const output = path.join(root, 'out')
    const backups = path.join(root, 'backups')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'settings.json'), '{"ok":true}\n')
    const packed = run(packCli, ['--no-environment'], {
      DSH_VAULT_PROCESS_HOME: source,
      DSH_VAULT_OUTPUT_DIR: output,
    })
    assert.equal(packed.status, 0, packed.stderr)
    const zipPath = jsonOutput(packed.stdout).zipPath
    const baseArgs = ['--zip', zipPath, '--target-process-home', target, '--target-user-home', target]
    const preview = run(installCli, baseArgs)
    assert.equal(preview.status, 0, preview.stderr)
    assert.equal(jsonOutput(preview.stdout).preview, true)
    assert.equal(fs.existsSync(path.join(target, 'settings.json')), false)

    const resultFile = path.join(root, 'result.json')
    const applied = run(installCli, [...baseArgs, '--confirm', '--backup-root', backups, '--result-file', resultFile])
    assert.equal(applied.status, 0, applied.stderr)
    const result = jsonOutput(applied.stdout)
    assert.equal(result.applied, 1)
    assert.equal(fs.readFileSync(path.join(target, 'settings.json'), 'utf8'), '{"ok":true}\n')
    assert.equal(JSON.parse(fs.readFileSync(resultFile, 'utf8')).applied, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone install.ps1 plans selected environment actions in dry-run', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-cli-ps-'))
  try {
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const output = path.join(root, 'out')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.mkdirSync(output)
    fs.writeFileSync(path.join(source, 'settings.json'), '{}\n')
    const packed = await packVault({
      outputDir: output,
      homes: [{ path: source, label: 'process-home', role: 'process' }],
      installerPath: installPs1,
      includeEnvironment: true,
      collectEnvironmentFn: async () => ({
        schema: 'dsh-vault-environment/1',
        manifestHash: 'sha256:test',
        collectedAt: new Date().toISOString(),
        userEnvironment: [{ name: 'DSH_VAULT_TEST_SETTING', value: 'enabled' }],
        pathEntries: [],
        packageManagers: {},
        runtimes: {},
        pathMappings: [],
      }),
    })
    const result = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', installPs1,
      '-Zip', packed.zipPath,
      '-TargetProcessHome', target,
      '-TargetUserHome', target,
      '-WhatIf',
      '-EnvironmentAction', 'env:DSH_VAULT_TEST_SETTING',
    ], { encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /ENV PLAN: env:DSH_VAULT_TEST_SETTING/)
    assert.equal(fs.existsSync(path.join(target, 'settings.json')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone install.ps1 rejects a mismatched environment manifest', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-cli-ps-hash-'))
  try {
    const target = path.join(root, 'target')
    fs.mkdirSync(target)
    const zipPath = path.join(root, 'mismatched.zip')
    await writeZip(zipPath, {
      'manifest.json': JSON.stringify({
        format: 'dsh-config-vault/1',
        files: [],
        environment: { manifestHash: 'sha256:expected' },
      }),
      'environment/manifest.json': JSON.stringify({
        schema: 'dsh-vault-environment/1',
        manifestHash: 'sha256:tampered',
      }),
      'environment/collect-environment.ps1': '',
      'environment/environment-plan.ps1': '',
      'environment/adapt-environment.ps1': '',
    })
    const result = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', installPs1,
      '-Zip', zipPath,
      '-TargetProcessHome', target,
      '-TargetUserHome', target,
      '-WhatIf',
      '-EnvironmentAction', 'env:DSH_VAULT_TEST_SETTING',
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, DSH_HOME: target } })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /环境清单哈希与 vault 清单不匹配/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
