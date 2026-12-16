import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runPowerShellJson } from '../lib/powershell.js'

function fixture(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-pwsh-'))
  const file = path.join(dir, 'script.ps1')
  fs.writeFileSync(file, source, 'utf8')
  return { dir, file }
}

test('returns parsed JSON and preserves arguments containing spaces', async () => {
  const { dir, file } = fixture("param([string]$Value) @{ value = $Value } | ConvertTo-Json -Compress")
  try {
    const result = await runPowerShellJson(file, ['-Value', 'hello world'])
    assert.equal(result.value, 'hello world')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects non-zero exits with stderr', async () => {
  const { dir, file } = fixture("[Console]::Error.WriteLine('boom'); exit 7")
  try {
    await assert.rejects(runPowerShellJson(file), /PowerShell exited with 7: boom/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects invalid JSON', async () => {
  const { dir, file } = fixture("Write-Output 'not-json'")
  try {
    await assert.rejects(runPowerShellJson(file), /invalid JSON/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects empty output', async () => {
  const { dir, file } = fixture("Write-Output ''")
  try {
    await assert.rejects(runPowerShellJson(file), /no JSON output/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects timeout', async () => {
  const { dir, file } = fixture('Start-Sleep -Seconds 5')
  try {
    await assert.rejects(runPowerShellJson(file, [], { timeoutMs: 100 }), /timed out/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects oversized stdout', async () => {
  const { dir, file } = fixture("Write-Output ('x' * 10000)")
  try {
    await assert.rejects(runPowerShellJson(file, [], { maxBytes: 100 }), /exceeded/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
