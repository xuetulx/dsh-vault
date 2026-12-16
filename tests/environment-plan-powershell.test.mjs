import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPowerShellJson } from '../lib/powershell.js'

const plannerPath = fileURLToPath(new URL('../scripts/environment-plan.ps1', import.meta.url))

test('standalone planner emits adapter-compatible environment actions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-env-plan-'))
  try {
    const target = path.join(root, 'target')
    const added = path.join(root, 'added')
    const source = path.join(root, 'source')
    fs.mkdirSync(target)
    fs.mkdirSync(added)
    fs.mkdirSync(source)
    const targetFile = path.join(target, 'config.yml')
    fs.writeFileSync(targetFile, `home: ${source}\n`)
    const manifestPath = path.join(root, 'manifest.json')
    const currentPath = path.join(root, 'current.json')
    const requestPath = path.join(root, 'request.json')
    fs.writeFileSync(manifestPath, JSON.stringify({
      userEnvironment: [{ name: 'HTTP_PROXY', value: 'http://proxy:8080' }],
      pathEntries: [{ expanded: source }],
      packageManagers: { npm: { registry: 'https://registry.npmjs.org/' } },
      pathMappings: [{ id: 'dsh-home', source }],
    }))
    fs.writeFileSync(currentPath, JSON.stringify({
      userEnvironment: [],
      pathEntries: [],
      packageManagers: { npm: { registry: 'https://old.example/' } },
      runtimes: {},
    }))
    const rewriteHash = createHash('sha256').update(`${targetFile}\n${source}\n${target}`).digest('hex').slice(0, 16)
    const selected = ['env:HTTP_PROXY', 'path:user', 'config:npm:registry', `rewrite:${rewriteHash}`]
    const result = await runPowerShellJson(plannerPath, [
      '-ManifestPath', manifestPath,
      '-CurrentPath', currentPath,
      '-RequestPath', requestPath,
      '-SelectedAction', selected.join(','),
      '-AllowedRoots', target,
    ])
    assert.equal(result.ok, true)
    assert.deepEqual(result.selected.sort(), selected.sort())
    const request = JSON.parse(fs.readFileSync(requestPath, 'utf8'))
    assert.equal(request.schema, 'dsh-vault-environment-apply/1')
    assert.deepEqual(request.allowedRoots, [target])
    assert.deepEqual(request.actions.map((action) => action.kind).sort(), [
      'environment-variable', 'package-config', 'path', 'path-rewrite',
    ])
    assert.equal(request.actions.find((action) => action.kind === 'path-rewrite').targetFile, targetFile)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
