/**
 * Standalone install CLI used by install.ps1 (no plugin install needed).
 *
 * The PowerShell installer is the one-click entry point on the target machine;
 * this module is its thin node engine so the same exclusion / sync logic as
 * the plugin is reused. It supports two phases:
 *   --preview   -> writes a plan JSON to stdout (no target writes)
 *   --apply     -> reads a plan JSON, backups, then syncs
 *   --backup    -> zips one existing home as a rollback snapshot
 *
 * Paths are passed via env vars; JSON payloads via files to avoid CJK shell quoting.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { previewInstall, applyInstall } from '../lib/install.js'
import { ZipWriter } from '../lib/zip.js'
import { collectEnvironment } from '../lib/environment-collect.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)

function optionValue(name, fallback = '') {
  const index = argv.indexOf(name)
  return index >= 0 ? (argv[index + 1] || '') : fallback
}

function hasOption(name) {
  return argv.includes(name)
}

function environmentActionsFromArgv() {
  return argv.flatMap((arg, index) => {
    if (arg !== '--environment-action') return []
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error('--environment-action requires a value')
    return [value]
  })
}

async function collectCurrentEnvironment(required) {
  try {
    return await collectEnvironment({ scriptPath: path.join(here, 'collect-environment.ps1') })
  } catch (error) {
    if (required) throw error
    return null
  }
}

async function runDirectInstall() {
  const zipPath = optionValue('--zip')
  if (!zipPath) throw new Error('--zip is required')
  const liveHome = process.env.DSH_HOME || process.env.DSH_PROCESS_HOME || path.join(os.homedir(), '.dsh')
  const targetHomes = {
    process: path.resolve(optionValue('--target-process-home', process.env.DSH_PROCESS_HOME || liveHome)),
    user: path.resolve(optionValue('--target-user-home', process.env.DSH_USER_HOME || liveHome)),
  }
  const environmentActions = environmentActionsFromArgv()
  const currentEnvironment = environmentActions.length > 0
    ? await collectCurrentEnvironment(true)
    : null
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-install-'))
  try {
    const plan = previewInstall({
      zipPath: path.resolve(zipPath),
      workDir,
      targetHomes,
      keepExtras: !hasOption('--delete-extras'),
      onDiff: optionValue('--on-diff', 'overwrite'),
      currentEnvironment,
    })
    if (!hasOption('--confirm')) {
      console.log(JSON.stringify({
        ok: true,
        preview: true,
        handle: plan.handle,
        summary: plan.summary,
        environmentPlan: plan.environmentPlan,
      }, null, 2))
      return
    }
    const freshEnvironment = environmentActions.length > 0
      ? await collectCurrentEnvironment(true)
      : null
    const result = await applyInstall(plan, {
      confirm: true,
      expectedHandle: plan.handle,
      backupRoot: path.resolve(optionValue('--backup-root', path.join(os.tmpdir(), 'dsh-vault-backups'))),
      environmentActions,
      currentEnvironment: freshEnvironment,
    })
    const resultFile = optionValue('--result-file')
    if (resultFile) fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    console.log(JSON.stringify(result, null, 2))
    if (result.ok !== true) process.exitCode = 1
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

if (hasOption('--zip')) {
  await runDirectInstall()
} else {
const cmd = argv[0]

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

if (cmd === '--preview') {
  const cfg = readJsonFile(process.env.DSH_VAULT_INSTALL_CFG)
  const plan = previewInstall({
    zipPath: cfg.zipPath,
    workDir: cfg.workDir || path.join(os.tmpdir(), 'dsh-vault-install'),
    targetHomes: cfg.targetHomes,
    keepExtras: !!cfg.keepExtras,
  })
  // Persist the full plan (with absolute paths) for --apply.
  fs.writeFileSync(cfg.planOut, JSON.stringify(plan, null, 2), 'utf8')
  console.log(JSON.stringify({ handle: plan.handle, summary: plan.summary }, null, 2))
} else if (cmd === '--apply') {
  const cfg = readJsonFile(process.env.DSH_VAULT_INSTALL_CFG)
  const plan = readJsonFile(cfg.planFile)
  const environmentActions = environmentActionsFromArgv()
  const currentEnvironment = environmentActions.length > 0
    ? await collectCurrentEnvironment(true)
    : null
  const result = await applyInstall(plan, {
    confirm: true,
    expectedHandle: cfg.handle,
    backupRoot: cfg.backupRoot,
    environmentActions,
    currentEnvironment,
  })
  console.log(JSON.stringify(result, null, 2))
} else if (cmd === '--backup') {
  // Single-home full backup (used by install.ps1 before any write).
  const src = process.env.DSH_VAULT_BACKUP_SRC
  const outFile = process.env.DSH_VAULT_BACKUP_FILE
  if (!src || !path.isAbsolute(src) || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    console.error('DSH_VAULT_BACKUP_SRC must be an existing absolute directory')
    process.exit(2)
  }
  const out = fs.createWriteStream(outFile)
  const zip = new ZipWriter(out, { level: 1 })
  // addStream is async; serialize with a simple chain.
  const addAll = async (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) await addAll(abs)
      else if (e.isFile()) await zip.addStream(path.relative(src, abs).split(path.sep).join('/'), fs.createReadStream(abs))
    }
  }
  await addAll(src)
  await zip.close()
  out.end()
  await new Promise((resolve, reject) => {
    if (out.writableFinished) return resolve()
    out.on('finish', resolve)
    out.on('error', reject)
  })
  console.log(JSON.stringify({ ok: true, backup: outFile }, null, 2))
} else {
  console.error('usage: install-cli.mjs --preview|--apply|--backup | --zip <zip> [--environment-action <ID>] [--confirm]')
  process.exit(2)
}
}
