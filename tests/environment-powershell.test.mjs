import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPowerShellJson } from '../lib/powershell.js'

const scriptPath = fileURLToPath(new URL('../scripts/adapt-environment.ps1', import.meta.url))

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-env-adapter-'))
  const stateDir = path.join(root, 'state')
  const targetDir = path.join(root, 'target')
  const addedDir = path.join(root, 'added')
  fs.mkdirSync(stateDir)
  fs.mkdirSync(targetDir)
  fs.mkdirSync(addedDir)
  fs.writeFileSync(path.join(stateDir, 'environment.json'), JSON.stringify({ HTTP_PROXY: 'http://old:8080', Path: 'C:\\existing' }))
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ 'npm:registry': 'https://old.example/' }))
  const targetFile = path.join(targetDir, 'config.yml')
  fs.writeFileSync(targetFile, 'home: D:\\Source\nother: keep\n')
  const requestFile = path.join(root, 'request.json')
  const resultFile = path.join(root, 'result.json')
  const rollbackFile = path.join(root, 'rollback.json')
  return { root, stateDir, targetDir, addedDir, targetFile, requestFile, resultFile, rollbackFile }
}

function requestFor(ctx) {
  return {
    schema: 'dsh-vault-environment-apply/1',
    planHash: 'sha256:test',
    allowedRoots: [ctx.targetDir],
    actions: [
      { id: 'env:HTTP_PROXY', kind: 'environment-variable', key: 'HTTP_PROXY', value: 'http://proxy:8080', expected: 'http://old:8080' },
      { id: 'path:user', kind: 'path', entriesToAdd: [ctx.addedDir] },
      { id: 'config:npm:registry', kind: 'package-config', manager: 'npm', key: 'registry', value: 'https://registry.npmjs.org/', expected: 'https://old.example/' },
      { id: 'rewrite:test', kind: 'path-rewrite', targetFile: ctx.targetFile, sourcePath: 'D:\\Source', targetPath: ctx.targetDir },
    ],
  }
}

function args(ctx, extra = []) {
  return [
    '-RequestFile', ctx.requestFile,
    '-ResultFile', ctx.resultFile,
    '-RollbackFile', ctx.rollbackFile,
    '-StateDir', ctx.stateDir,
    '-Confirm',
    ...extra,
  ]
}

test('applies user-scoped state, config, PATH, and path rewrites in isolated mode', async () => {
  const ctx = workspace()
  try {
    fs.writeFileSync(ctx.requestFile, JSON.stringify(requestFor(ctx)))
    const result = await runPowerShellJson(scriptPath, args(ctx))
    assert.equal(result.ok, true)
    assert.equal(result.applied.length, 4)
    const env = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'environment.json'), 'utf8'))
    const config = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'config.json'), 'utf8'))
    assert.equal(env.HTTP_PROXY, 'http://proxy:8080')
    assert.match(env.Path, /C:\\existing/)
    assert.match(env.Path, new RegExp(ctx.addedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
    assert.equal(config['npm:registry'], 'https://registry.npmjs.org/')
    assert.equal(fs.readFileSync(ctx.targetFile, 'utf8'), `home: ${ctx.targetDir}\nother: keep\n`)
    assert.equal(fs.existsSync(ctx.rollbackFile), true)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('WhatIf performs no writes', async () => {
  const ctx = workspace()
  try {
    fs.rmSync(ctx.stateDir, { recursive: true, force: true })
    fs.writeFileSync(ctx.requestFile, JSON.stringify(requestFor(ctx)))
    const result = await runPowerShellJson(scriptPath, args(ctx, ['-WhatIf']))
    assert.equal(result.whatIf, true)
    assert.equal(result.wouldApply.length, 4)
    assert.equal(fs.existsSync(ctx.stateDir), false)
    assert.equal(fs.existsSync(ctx.resultFile), false)
    assert.equal(fs.existsSync(ctx.rollbackFile), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('WhatIf works without confirmation and rejects proxy credentials', async () => {
  const ctx = workspace()
  try {
    fs.rmSync(ctx.stateDir, { recursive: true, force: true })
    const request = requestFor(ctx)
    request.actions = [{ id: 'env:HTTP_PROXY', kind: 'environment-variable', key: 'HTTP_PROXY', value: 'http://proxy:8080' }]
    fs.writeFileSync(ctx.requestFile, JSON.stringify(request))
    let result = await runPowerShellJson(scriptPath, [
      '-RequestFile', ctx.requestFile,
      '-ResultFile', ctx.resultFile,
      '-RollbackFile', ctx.rollbackFile,
      '-StateDir', ctx.stateDir,
      '-WhatIf',
    ])
    assert.equal(result.whatIf, true)
    assert.deepEqual(result.wouldApply, ['env:HTTP_PROXY'])
    assert.equal(fs.existsSync(ctx.stateDir), false)

    request.actions = [{ id: 'env:ALL_PROXY', kind: 'environment-variable', key: 'ALL_PROXY', value: 'socks5://user:pass@proxy:1080' }]
    fs.writeFileSync(ctx.requestFile, JSON.stringify(request))
    await assert.rejects(runPowerShellJson(scriptPath, [
      '-RequestFile', ctx.requestFile,
      '-ResultFile', ctx.resultFile,
      '-RollbackFile', ctx.rollbackFile,
      '-StateDir', ctx.stateDir,
      '-WhatIf',
    ]), /Sensitive environment value: ALL_PROXY/)
    assert.equal(fs.existsSync(ctx.stateDir), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('rejects sensitive values before writing', async () => {
  const ctx = workspace()
  try {
    const request = requestFor(ctx)
    request.actions = [{ id: 'env:GITHUB_TOKEN', kind: 'environment-variable', key: 'GITHUB_TOKEN', value: 'ghp_abcdefghijklmnopqrstuvwxyz123456' }]
    fs.writeFileSync(ctx.requestFile, JSON.stringify(request))
    await assert.rejects(runPowerShellJson(scriptPath, args(ctx)), /Unsafe environment name|Sensitive environment value/)
    assert.equal(fs.existsSync(ctx.rollbackFile), false)
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('rollback restores original environment, config, and rewritten file', async () => {
  const ctx = workspace()
  try {
    fs.writeFileSync(ctx.requestFile, JSON.stringify(requestFor(ctx)))
    await runPowerShellJson(scriptPath, args(ctx))
    const result = await runPowerShellJson(scriptPath, [
      '-RestoreFrom', ctx.rollbackFile,
      '-StateDir', ctx.stateDir,
      '-Confirm',
    ])
    assert.equal(result.ok, true)
    const env = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'environment.json'), 'utf8'))
    const config = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'config.json'), 'utf8'))
    assert.equal(env.HTTP_PROXY, 'http://old:8080')
    assert.equal(env.Path, 'C:\\existing')
    assert.equal(config['npm:registry'], 'https://old.example/')
    assert.equal(fs.readFileSync(ctx.targetFile, 'utf8'), 'home: D:\\Source\nother: keep\n')
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true })
  }
})
