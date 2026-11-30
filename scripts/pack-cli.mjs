/**
 * Standalone packing CLI used by pack.ps1 (no plugin install needed).
 * Configuration comes from env vars to avoid shell-quoting issues with CJK paths:
 *   DSH_VAULT_PROCESS_HOME  absolute path to process-home (optional)
 *   DSH_VAULT_USER_HOME     absolute path to user-home (optional)
 *   DSH_VAULT_OUTPUT_DIR    absolute output directory (required)
 *   DSH_VAULT_LEVEL         deflate level 0-9 (default 1)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { packVault } from '../lib/pack.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const outputDir = process.env.DSH_VAULT_OUTPUT_DIR
if (!outputDir || !path.isAbsolute(outputDir)) {
  console.error('DSH_VAULT_OUTPUT_DIR must be an absolute path')
  process.exit(2)
}
fs.mkdirSync(outputDir, { recursive: true })

const homes = []
if (process.env.DSH_VAULT_PROCESS_HOME) {
  homes.push({ path: path.resolve(process.env.DSH_VAULT_PROCESS_HOME), label: 'process-home', role: 'process' })
}
if (process.env.DSH_VAULT_USER_HOME) {
  homes.push({ path: path.resolve(process.env.DSH_VAULT_USER_HOME), label: 'user-home', role: 'user' })
}
if (homes.length === 0) {
  console.error('Set DSH_VAULT_PROCESS_HOME and/or DSH_VAULT_USER_HOME')
  process.exit(2)
}
for (const h of homes) {
  if (!fs.existsSync(h.path) || !fs.statSync(h.path).isDirectory()) {
    console.error(`home not found or not a directory: ${h.path}`)
    process.exit(2)
  }
}

const installerPath = path.join(here, 'install.ps1')

const result = await packVault({
  outputDir,
  homes,
  installerPath,
  level: Number(process.env.DSH_VAULT_LEVEL || 1),
  onProgress: (e) => {
    if (e.phase === 'scan') console.log(`[scan] ${e.home}: ${e.fileCount} files`)
  },
})

console.log(JSON.stringify({
  ok: true,
  zipPath: result.zipPath,
  manifestPath: result.manifestPath,
  fileCount: result.manifest.fileCount,
  totalBytes: result.manifest.totalBytes,
  sizeBytes: fs.statSync(result.zipPath).size,
  conflicts: result.manifest.conflicts,
  warnings: result.manifest.notes,
}, null, 2))
