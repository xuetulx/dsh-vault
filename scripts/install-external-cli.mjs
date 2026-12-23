/**
 * Node engine for the external console installer.
 *
 * The standalone PowerShell installer uses ZipFile.ExtractToDirectory, which
 * hits the legacy MAX_PATH limit on DSH profiles with deep node_modules paths.
 * This CLI reuses lib/install.js — the same preview/apply core the in-app
 * preview already uses — so long paths, lock skipping, and the report format
 * stay identical.
 *
 * Usage:
 *   node install-external-cli.mjs --zip <zip> --targetProcessHome <dir>
 *     --targetUserHome <dir> --backupRoot <dir> --resultFile <json>
 *     --keepExtras true|false --onDiff overwrite|delete|skip
 *
 * It is started with ELECTRON_RUN_AS_NODE=1 by install-console.ps1, so a
 * machine without a separate Node installation can use DSH's own executable.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { previewInstall, applyInstall } from '../lib/install.js'
import { collectCurrentEnvironmentBestEffort, collectEnvironment } from '../lib/environment-collect.js'
import { requiresPluginDriver } from '../lib/plugin-catalog.js'
import { createExternalPluginDriver } from '../lib/plugin-drivers.js'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      if (out[key] === undefined) out[key] = next
      else if (Array.isArray(out[key])) out[key].push(next)
      else out[key] = [out[key], next]
      i++
    } else {
      out[key] = true
    }
  }
  if (out.environmentAction && out.environmentAction !== true) {
    out.environmentAction = Array.isArray(out.environmentAction)
      ? out.environmentAction
      : [out.environmentAction]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const resultPath = typeof args.resultFile === 'string' ? path.resolve(args.resultFile) : ''

function writeResult(value) {
  if (!resultPath) return
  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true })
    fs.writeFileSync(resultPath, JSON.stringify(value, null, 2), 'utf8')
  } catch {
    /* the console still carries the error */
  }
}

let workDir = ''
try {
  const zipPath = args.zip && path.resolve(String(args.zip))
  if (!zipPath || !fs.existsSync(zipPath) || !fs.statSync(zipPath).isFile()) {
    throw new Error(`vault zip 不存在: ${zipPath || '(missing)'}`)
  }
  if (!args.targetProcessHome || !args.targetUserHome) {
    throw new Error('缺少 --targetProcessHome / --targetUserHome')
  }
  if (!args.backupRoot) throw new Error('缺少 --backupRoot')
  const backupRoot = path.resolve(String(args.backupRoot))
  fs.mkdirSync(backupRoot, { recursive: true })

  const targetHomes = {
    process: path.resolve(String(args.targetProcessHome)),
    user: path.resolve(String(args.targetUserHome)),
  }
  const keepExtras = args.keepExtras !== 'false'
  const onDiff = ['overwrite', 'delete', 'skip'].includes(args.onDiff) ? args.onDiff : 'overwrite'
  const environmentActions = Array.isArray(args.environmentAction)
    ? args.environmentAction.filter((id) => typeof id === 'string' && id)
    : []

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-external-'))
  console.log('[1/3] 正在解压 vault 并生成安装计划（支持长路径）...')
  const currentEnvironment = environmentActions.length > 0
    ? await collectEnvironment()
    : await collectCurrentEnvironmentBestEffort()
  const plan = previewInstall({ zipPath, workDir, targetHomes, keepExtras, onDiff, currentEnvironment })

  console.log('[2/3] 正在备份当前配置并写入目标目录...')
  const pluginDriver = requiresPluginDriver(plan.pluginPlan)
    ? createExternalPluginDriver({
        profile: args.profile || process.env.DSH_PROFILE || plan.pluginCatalog?.profile,
        profileDir: args.profileDir || plan.targetProfileDir || process.env.DSH_PROFILE_DIR,
        installDir: args.installDir || process.env.DSH_INSTALL_DIR ||
          (process.resourcesPath ? path.join(process.resourcesPath, 'app.asar') : ''),
      })
    : null
  const result = await applyInstall(plan, {
    confirm: true,
    expectedHandle: plan.handle,
    backupRoot,
    currentEnvironment: environmentActions.length > 0 ? await collectEnvironment() : null,
    environmentActions,
    pluginDriver,
  })

  const ok = result.ok === true
  const payload = { ...result, ok, summaryPlan: plan.summary }
  writeResult(payload)
  console.log(JSON.stringify({
    ok,
    applied: result.applied,
    errors: result.errors.length,
    backups: result.backups,
    backupSkipped: (result.backupSkipped || []).length,
    skippedLocked: (result.skippedLocked || []).length,
    reportPath: result.reportPath,
    environment: result.environment || null,
  }, null, 2))
  process.exitCode = ok ? 0 : 1
} catch (e) {
  const payload = { ok: false, error: e && e.stack ? e.stack : String(e) }
  writeResult(payload)
  console.error(payload.error)
  process.exitCode = 1
} finally {
  if (workDir) {
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}
