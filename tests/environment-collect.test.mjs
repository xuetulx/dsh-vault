import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ENVIRONMENT_SCHEMA,
  hashCanonical,
  isSensitiveEnvironmentName,
  isSensitiveEnvironmentValue,
  sanitizeEnvironmentManifest,
  validateEnvironmentManifest,
} from '../lib/environment-collect.js'

function rawFixture() {
  return {
    schema: 'dsh-vault-environment-raw/1',
    platform: 'win32',
    arch: 'AMD64',
    computerName: 'SOURCE',
    userName: 'source',
    dshHome: 'D:\\Source DSH',
    powershellVersion: '5.1',
    pathEntries: ['D:\\Tools\\node', '%USERPROFILE%\\.local\\bin', 'D:\\Tools\\node'],
    userEnvironment: [
      { name: 'HTTP_PROXY', value: 'http://user:pass@proxy:8080' },
      { name: 'HTTPS_PROXY', value: 'http://proxy:8080' },
      { name: 'NO_PROXY', value: 'localhost,127.0.0.1' },
      { name: 'GITHUB_TOKEN', value: 'ghp_abcdefghijklmnopqrstuvwxyz123456' },
      { name: 'FOO_TEST', value: 'safe-value' },
      { name: 'PATH_SECRET', value: 'sk-abcdefghijklmnop' },
    ],
    packageManagers: {
      npm: {
        registry: 'https://registry.npmjs.org/',
        proxy: 'http://user:pass@proxy:8080',
        httpsProxy: '',
        cacheDir: 'C:\\Users\\source\\npm-cache',
        prefix: 'C:\\Users\\source\\npm',
      },
      pnpm: { registry: '', storeDir: 'D:\\pnpm-store', cacheDir: 'undefined' },
      git: {
        'core.autocrlf': 'true',
        'core.eol': 'lf',
        'init.defaultBranch': 'main',
        credentialHelperPresent: true,
      },
    },
    runtimes: [
      { name: 'node', version: 'v22.19.0', path: 'C:\\node.exe', required: false },
      { name: 'dsh', version: '0.3.0-rc.2', path: 'D:\\dsh.exe', required: false },
      { name: 'powershell', version: '5.1', path: 'C:\\powershell.exe', required: false },
      { name: 'git', version: '2.47.0', path: 'C:\\git.exe', required: false },
    ],
  }
}

test('filters secrets while retaining safe environment values', () => {
  const manifest = sanitizeEnvironmentManifest(rawFixture(), {
    now: '2026-12-16T00:00:00.000Z',
    additionalNames: ['FOO_TEST'],
  })
  assert.equal(manifest.schema, ENVIRONMENT_SCHEMA)
  const names = manifest.userEnvironment.map((item) => item.name).sort()
  assert.deepEqual(names, ['FOO_TEST', 'HTTPS_PROXY', 'NO_PROXY'])
  assert.equal(manifest.userEnvironment.find((item) => item.name === 'HTTPS_PROXY').value, 'http://proxy:8080')
  assert.equal(manifest.exclusions.environmentVariables, 3)
})

test('sanitizes package manager config and credential helper presence', () => {
  const manifest = sanitizeEnvironmentManifest(rawFixture())
  assert.equal(manifest.packageManagers.npm.registry, 'https://registry.npmjs.org/')
  assert.equal(manifest.packageManagers.npm.proxy, undefined)
  assert.equal(manifest.packageManagers.pnpm.storeDir, 'D:\\pnpm-store')
  assert.equal(manifest.packageManagers.pnpm.cacheDir, undefined)
  assert.equal(manifest.packageManagers.git.credentialHelperPresent, true)
  assert.equal(manifest.packageManagers.git['core.autocrlf'], 'true')
})

test('expands and deduplicates PATH entries', () => {
  const manifest = sanitizeEnvironmentManifest(rawFixture())
  assert.equal(manifest.pathEntries.length, 2)
  assert.equal(manifest.pathEntries[0].value, 'D:\\Tools\\node')
  assert.equal(manifest.pathEntries[1].value, '%USERPROFILE%\\.local\\bin')
  assert.match(manifest.pathEntries[1].expanded, /\\\.local\\bin$/)
})

test('marks required runtimes and validates the manifest hash', () => {
  const manifest = sanitizeEnvironmentManifest(rawFixture(), { now: '2026-12-16T00:00:00.000Z' })
  for (const name of ['node', 'dsh', 'powershell']) {
    assert.equal(manifest.runtimes.find((runtime) => runtime.name === name).required, true)
  }
  assert.equal(validateEnvironmentManifest(manifest), manifest)
  const { manifestHash, ...withoutHash } = manifest
  assert.equal(manifestHash, hashCanonical(withoutHash))
})

test('rejects tampered manifests and unsafe values', () => {
  const manifest = sanitizeEnvironmentManifest(rawFixture())
  assert.throws(() => validateEnvironmentManifest({ ...manifest, manifestHash: 'sha256:bad' }), /哈希不匹配/)
  assert.throws(() => validateEnvironmentManifest({
    ...manifest,
    userEnvironment: [{ name: 'GITHUB_TOKEN', value: 'ghp_abcdefghijklmnopqrstuvwxyz123456' }],
  }), /不安全变量名/)
})

test('detects sensitive names and values', () => {
  assert.equal(isSensitiveEnvironmentName('GITHUB_TOKEN'), true)
  assert.equal(isSensitiveEnvironmentName('HTTPS_PROXY'), false)
  assert.equal(isSensitiveEnvironmentValue('http://user:pass@proxy:8080'), true)
  assert.equal(isSensitiveEnvironmentValue('socks5://user:pass@proxy:1080'), true)
  assert.equal(isSensitiveEnvironmentValue('https://example.test/?access_token=abc'), true)
  assert.equal(isSensitiveEnvironmentValue('https://example.test/?api_key=abc'), true)
  assert.equal(isSensitiveEnvironmentValue('https://registry.npmjs.org/'), false)
  assert.equal(isSensitiveEnvironmentValue('ghp_abcdefghijklmnopqrstuvwxyz123456'), true)
})
