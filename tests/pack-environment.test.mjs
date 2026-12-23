import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { packVault } from '../lib/pack.js'
import { listZip, extractZip } from '../lib/unzip.js'

const adapterPath = fileURLToPath(new URL('../scripts/adapt-environment.ps1', import.meta.url))
const fakeManifest = {
  schema: 'dsh-vault-environment/1',
  manifestHash: 'sha256:environment',
  collectedAt: '2026-12-16T10:00:00.000Z',
  userEnvironment: [],
  pathEntries: [],
  packageManagers: {},
  runtimes: [],
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-pack-env-'))
  const home = path.join(root, 'home')
  const outputDir = path.join(root, 'out')
  fs.mkdirSync(home)
  fs.mkdirSync(outputDir)
  fs.writeFileSync(path.join(home, 'config.yml'), 'value: true\n')
  return { root, home, outputDir }
}

test('Windows packs environment manifest, adapter, README, and metadata', async () => {
  const ctx = workspace()
  try {
    const result = await packVault({
      outputDir: ctx.outputDir,
      homes: [{ path: ctx.home, label: 'process-home', role: 'process' }],
      includeEnvironment: true,
      platform: 'win32',
      environmentAdapterPath: adapterPath,
      collectEnvironmentFn: async () => fakeManifest,
      now: '2026-12-16T10:00:00.000Z',
    })
    assert.equal(result.manifest.environment.manifestHash, 'sha256:environment')
    const names = listZip(result.zipPath).map((entry) => entry.name)
    assert.equal(names.includes('environment/manifest.json'), true)
    assert.equal(names.includes('environment/adapt-environment.ps1'), true)
    assert.equal(names.includes('environment/README.md'), true)
    const extracted = path.join(ctx.root, 'extracted')
    extractZip(result.zipPath, extracted)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(extracted, 'environment/manifest.json'), 'utf8')), fakeManifest)
    assert.equal(fs.readFileSync(path.join(extracted, 'environment/adapt-environment.ps1')).equals(fs.readFileSync(adapterPath)), true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('includeEnvironment:false omits the environment subtree', async () => {
  const ctx = workspace()
  try {
    let called = false
    const result = await packVault({
      outputDir: ctx.outputDir,
      homes: [{ path: ctx.home, label: 'process-home', role: 'process' }],
      includeEnvironment: false,
      platform: 'win32',
      collectEnvironmentFn: async () => { called = true; return fakeManifest },
    })
    assert.equal(called, false)
    assert.equal(result.manifest.environment, undefined)
    assert.equal(listZip(result.zipPath).some((entry) => entry.name.startsWith('environment/')), false)
    assert.equal(result.manifest.notes.some((note) => note.includes('omitted by request')), true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('non-Windows skips collection without failing', async () => {
  const ctx = workspace()
  try {
    let called = false
    const result = await packVault({
      outputDir: ctx.outputDir,
      homes: [{ path: ctx.home, label: 'process-home', role: 'process' }],
      includeEnvironment: true,
      platform: 'linux',
      collectEnvironmentFn: async () => { called = true; return fakeManifest },
    })
    assert.equal(called, false)
    assert.equal(result.manifest.environment, undefined)
    assert.equal(result.manifest.notes.some((note) => note.includes('not Windows')), true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('collector failure rejects before creating an archive', async () => {
  const ctx = workspace()
  try {
    await assert.rejects(packVault({
      outputDir: ctx.outputDir,
      homes: [{ path: ctx.home, label: 'process-home', role: 'process' }],
      includeEnvironment: true,
      platform: 'win32',
      collectEnvironmentFn: async () => { throw new Error('collection failed') },
    }), /collection failed/)
    assert.equal(fs.readdirSync(ctx.outputDir).some((name) => name.endsWith('.zip')), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})
