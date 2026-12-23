/**
 * Vault installation core — used by the in-app tools (via lib/tools.js).
 *
 * The standalone install.ps1 mirrors these rules in PowerShell so it can run
 * on a fresh machine without the plugin. Both must stay in sync.
 *
 * Guarantees:
 *  - live target: the caller supplies the running DSH's config roots; the
 *    absolute source paths recorded inside the vault are never used. When the
 *    current environment has one root, both process-home and user-home content
 *    merge into it, with process-home winning on the same relative path.
 *  - backup FIRST: each distinct target home is fully zipped (credentials
 *    included, local rollback snapshot) before any write; a failed backup aborts.
 *  - overlay by default: differing files overwritten, missing files created,
 *    identical files skipped, and extra files on the target preserved. Pass
 *    keepExtras: false for an exact sync that deletes extras.
 *  - preview comparison: every vault entry is compared with the live target by
 *    sha256 before any write. Actions carry `comparison` metadata
 *    ({status, inVault, isLatest, targetSha256, vaultSha256}) so identical data
 *    is reported and skipped while only differing/missing files are installed.
 *  - onDiff policy for files present in both vault and target but with
 *    DIFFERENT content: 'overwrite' (default, install vault version),
 *    'delete' (uninstall the differing target file), or 'skip' (leave it as-is).
 *  - credential protection: files matching the exclusion rules on the target
 *    side are NEVER overwritten or deleted — only skipped and counted.
 */
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { isCredentialName, isExcluded, normalizeRel } from './exclude.js'
import { samePath } from './homes.js'
import { ZipWriter } from './zip.js'
import { extractZip } from './unzip.js'
import { validateEnvironmentManifest } from './environment-collect.js'
import { buildEnvironmentPlan, validateEnvironmentSelection } from './environment-plan.js'
import { applyEnvironmentPlan } from './environment-apply.js'
import {
  applyPluginPlan,
  applyProfilePreferences,
  isManagedProfileDirectory,
  isManagedProfileFile,
  planPluginReconcile,
  readTargetPlugins,
  requiresPluginDriver,
  validatePluginCatalog,
} from './plugin-catalog.js'

const ROLE_PRIORITY = { process: 0, user: 1 }

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** Stable key for a target path; Windows paths compare case-insensitively. */
function targetKey(p) {
  const abs = path.resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function unzip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const { extracted, skipped } = extractZip(zipPath, destDir)
  if (skipped > 0) throw new Error(`ZIP 含 ${skipped} 个不安全路径，拒绝解压`)
  return 'node:zlib'
}

function listTree(root) {
  const out = []
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) walk(abs)
      else if (e.isFile()) out.push(normalizeRel(path.relative(root, abs)))
    }
  }
  walk(root)
  return out
}

/**
 * Turn a manifest-relative path into safe path segments.
 * Rejects absolute paths, drive prefixes, empty segments and `..` traversal.
 */
function safeRelParts(rel, label) {
  const normalized = normalizeRel(String(rel))
  if (normalized === '' || normalized.startsWith('/')) {
    throw new Error(`manifest 含不安全路径: ${label}`)
  }
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`manifest 含不安全路径: ${label}`)
  }
  if (/^[A-Za-z]:/.test(parts[0])) {
    throw new Error(`manifest 含绝对路径: ${label}`)
  }
  return parts
}

/** Refuse to write outside the home a role was mapped to. */
function assertWithin(homeDir, abs, label) {
  const rel = path.relative(homeDir, abs)
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`目标路径越出目标目录: ${label}`)
  }
}

const BACKUP_SKIPPABLE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT', 'EISDIR'])

/**
 * Zip an entire existing home into one backup file (rollback snapshot).
 *
 * A live DSH home always contains files another process holds open — Chromium's
 * `Network/Cookies` and LevelDB `LOCK` files are the usual ones. Read each file
 * completely BEFORE writing its ZIP entry: an open-only probe is not enough on
 * Windows (a file can open but fail with EBUSY on read), and once a local header
 * is written the archive can no longer be repaired. A file that cannot be read
 * is skipped and reported; its overwrite/delete action is skipped by the caller.
 *
 * @returns {Promise<{file:string|null, skipped:Array<{rel:string,code:string,message:string}>}>}
 */
export async function backupHome(homeDir, label, backupRoot, stamp) {
  if (!fs.existsSync(homeDir)) return { file: null, skipped: [] }
  const file = path.join(backupRoot, `pre-install-${stamp}-${label}.zip`)
  const out = fs.createWriteStream(file)
  const zip = new ZipWriter(out, { level: 1 })
  const skipped = []
  for (const rel of listTree(homeDir)) {
    const abs = path.join(homeDir, rel)
    let data
    try {
      data = fs.readFileSync(abs)
    } catch (e) {
      if (BACKUP_SKIPPABLE_CODES.has(e.code)) {
        skipped.push({ rel, code: e.code || 'ERROR', message: e.message })
        continue
      }
      out.destroy()
      throw new Error(`预备份无法读取 ${rel}: ${e.message}`)
    }
    try {
      await zip.addStream(rel, Readable.from([data]))
    } catch (e) {
      out.destroy()
      try { fs.rmSync(file, { force: true }) } catch { /* best effort */ }
      throw new Error(`预备份写入失败 ${rel}: ${e.message}`)
    }
  }
  await zip.close()
  out.end()
  await new Promise((resolve, reject) => {
    if (out.writableFinished) return resolve()
    out.on('finish', resolve)
    out.on('error', reject)
  })
  return { file, skipped }
}

function pluginStateFingerprint(targetProfileDir, catalog, plan) {
  return sha256(Buffer.from(JSON.stringify({
    profile: catalog.profile,
    targetProfileDir,
    actions: plan.actions.map((a) => [a.name, a.action, a.desiredVersion, a.targetVersion, a.enabled]),
  })))
}

/** Label a distinct target home; a merged single root gets a neutral name. */
function backupLabel(targetHomes, homeDir) {
  const roles = Object.keys(targetHomes).filter(
    (role) => targetHomes[role] && samePath(targetHomes[role], homeDir),
  )
  if (roles.length > 1) return 'dsh-home'
  if (roles.length === 1) return roles[0] === 'process' ? 'process-home' : 'user-home'
  return 'dsh-home'
}

/**
 * Build the install plan (no target writes).
 * @param {{zipPath:string, workDir:string, targetHomes:Record<'process'|'user',string>,
 *          keepExtras?:boolean, onDiff?:'overwrite'|'delete'|'skip'}} opts
 */
export function previewInstall(opts) {
  const {
    zipPath,
    workDir,
    targetHomes,
    keepExtras = true,
    onDiff = 'overwrite',
    currentEnvironment = null,
  } = opts
  if (!['overwrite', 'delete', 'skip'].includes(onDiff)) {
    throw new Error(`未知的 onDiff 策略: ${onDiff}`)
  }
  if (!targetHomes || typeof targetHomes !== 'object' || Object.keys(targetHomes).length === 0) {
    throw new Error('缺少目标 DSH 配置目录')
  }
  for (const [role, homeDir] of Object.entries(targetHomes)) {
    if (!['process', 'user'].includes(role)) throw new Error(`未知的目标角色: ${role}`)
    if (!homeDir) throw new Error(`目标 ${role} 目录未配置`)
    if (!fs.existsSync(homeDir) || !fs.statSync(homeDir).isDirectory()) {
      throw new Error(`目标目录不存在: ${homeDir}`)
    }
  }

  const unpackDir = path.join(
    workDir,
    'unpacked-' + createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 8),
  )
  if (fs.existsSync(unpackDir)) fs.rmSync(unpackDir, { recursive: true, force: true })
  const method = unzip(zipPath, unpackDir)
  const manifestPath = path.join(unpackDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) throw new Error('vault 缺少 manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.format !== 'dsh-config-vault/1') throw new Error(`不支持的 vault 格式: ${manifest.format}`)
  if (!Array.isArray(manifest.files)) throw new Error('manifest.files 不是数组')
  const pluginCatalog = manifest.plugins === undefined ? null : validatePluginCatalog(manifest.plugins)
  let targetProfileDir = null
  let pluginPlan = null
  if (pluginCatalog) {
    const profileHome = targetHomes.process || Object.values(targetHomes).find(Boolean)
    targetProfileDir = path.join(profileHome, 'profiles', pluginCatalog.profile)
    pluginPlan = planPluginReconcile(pluginCatalog, readTargetPlugins(targetProfileDir, pluginCatalog))
  }
  const pluginStateHash = pluginPlan
    ? pluginStateFingerprint(targetProfileDir, pluginCatalog, pluginPlan)
    : null
  const isManaged = (rel, profile = false) => pluginCatalog && (
    profile
      ? isManagedProfileDirectory(rel, pluginCatalog.profile)
      : isManagedProfileFile(rel, pluginCatalog.profile)
  )

  let environmentManifest = null
  let environmentPlan = null
  let environmentScriptPath = null
  if (manifest.environment) {
    const environmentDir = path.join(unpackDir, 'environment')
    const environmentManifestPath = path.join(environmentDir, 'manifest.json')
    environmentScriptPath = path.join(environmentDir, 'adapt-environment.ps1')
    if (!fs.existsSync(environmentManifestPath)) throw new Error('vault 缺少 environment/manifest.json')
    if (!fs.existsSync(environmentScriptPath)) throw new Error('vault 缺少 environment/adapt-environment.ps1')
    environmentManifest = validateEnvironmentManifest(
      JSON.parse(fs.readFileSync(environmentManifestPath, 'utf8')),
    )
    if (environmentManifest.manifestHash !== manifest.environment.manifestHash) {
      throw new Error('环境清单哈希与 vault 清单不匹配')
    }
    environmentPlan = buildEnvironmentPlan({
      manifest: environmentManifest,
      current: currentEnvironment,
      targetHomes,
    })
  }

  const actions = []
  const planned = new Set() // target path key -> planned
  let skippedCredential = 0
  let skippedConflict = 0
  let skippedManaged = 0

  // process-home wins when both roles map to the same live root.
  const ordered = manifest.files
    .map((file, index) => ({ file, index }))
    .sort((a, b) => {
      const byRole = (ROLE_PRIORITY[a.file.targetRole] ?? 99) - (ROLE_PRIORITY[b.file.targetRole] ?? 99)
      return byRole !== 0 ? byRole : a.index - b.index
    })
    .map((entry) => entry.file)

  for (const file of ordered) {
    if (isManaged(file.rel)) {
      skippedManaged++
      continue
    }
    const role = file.targetRole
    if (!['process', 'user'].includes(role)) throw new Error(`manifest 含未知 role: ${role}`)
    const relParts = safeRelParts(file.rel, String(file.rel))
    const entryParts = safeRelParts(file.entry, String(file.entry))
    const expectedPrefix = role === 'process' ? 'homes/process-home/' : 'homes/user-home/'
    if (!normalizeRel(file.entry).startsWith(expectedPrefix)) {
      throw new Error(`manifest 条目与角色不匹配: ${file.entry}`)
    }

    // Never touch a credential on the target, even if the vault contains one.
    if (isCredentialName(relParts[relParts.length - 1])) {
      skippedCredential++
      continue
    }

    const homeDir = targetHomes[role]
    if (!homeDir) throw new Error(`vault 含 ${role} 条目，但目标目录未配置`)

    const target = path.join(homeDir, ...relParts)
    assertWithin(homeDir, target, file.rel)
    const key = targetKey(target)
    if (planned.has(key)) {
      // The same relative path exists in both source homes and both roles now
      // target one live root. process-home already supplied the winning file.
      skippedConflict++
      continue
    }

    const src = path.join(unpackDir, ...entryParts)
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
      throw new Error(`vault 缺少条目文件: ${file.entry}`)
    }
    const before = fs.existsSync(target)
      ? (() => {
          try {
            return sha256(fs.readFileSync(target))
          } catch (e) {
            // A live target may be held open by another process. Keep it in
            // the plan as an overwrite; applyInstall will skip it after the
            // pre-backup reports it as unreadable.
            if (BACKUP_SKIPPABLE_CODES.has(e.code)) return 'LOCKED'
            throw e
          }
        })()
      : null
    const after = sha256(fs.readFileSync(src))
    const identical = before === after
    const different = before !== null && before !== 'LOCKED' && !identical
    let action
    if (before === null) action = 'create'
    else if (identical) action = 'unchanged'
    else if (different && onDiff === 'delete') action = 'delete'
    else if (different && onDiff === 'skip') action = 'skip-diff'
    else action = 'overwrite'

    // Every vault entry is compared against the live target before any write.
    // `isLatest` is true when the target already carries the vault's bytes.
    const comparison = {
      inVault: true,
      inTarget: before !== null && before !== 'LOCKED',
      targetLocked: before === 'LOCKED',
      isLatest: identical,
      status: before === null ? 'missing-in-target' : identical ? 'identical' : 'different',
      onDiff: different ? onDiff : null,
      targetSha256: before,
      vaultSha256: after,
    }
    actions.push({
      action,
      role,
      rel: normalizeRel(file.rel),
      target,
      source: src,
      before,
      after,
      comparison,
      // forward the onDiff policy to applyInstall so a differing file deleted
      // in preview is not silently re-created from the vault bytes at apply time
      onDiff: different ? onDiff : null,
    })
    planned.add(key)
  }

  if (!keepExtras) {
    const uniqueHomes = new Map()
    for (const [role, homeDir] of Object.entries(targetHomes)) {
      if (homeDir) uniqueHomes.set(targetKey(homeDir), { role, homeDir })
    }
    for (const { role, homeDir } of uniqueHomes.values()) {
      if (!fs.existsSync(homeDir)) continue
      for (const rel of listTree(homeDir)) {
        const name = path.basename(rel)
        // Mirror the pack rules: excluded directories (backups/, .dsh-memory/)
        // and credentials are never treated as disposable extras.
        if (isExcluded(rel, name, false)) {
          if (isCredentialName(name)) skippedCredential++
          continue
        }
        if (isManaged(rel)) {
          skippedManaged++
          continue
        }
        const target = path.join(homeDir, ...normalizeRel(rel).split('/'))
        if (!planned.has(targetKey(target))) {
          actions.push({ action: 'delete', role, rel, target })
        }
      }
    }
  }

  const planPayload = {
    zipPath, workDir, targetHomes, keepExtras, onDiff,
    actions: actions.map((a) => [a.action, a.role, a.rel, a.before, a.after]),
    environmentStateHash: environmentPlan?.stateHash || null,
    pluginStateHash,
  }
  const handle = 'pv-' + sha256(Buffer.from(JSON.stringify(planPayload))).slice(0, 16)
  return {
    handle, unpackDir, manifest, actions, targetHomes, method,
    zipPath: path.resolve(zipPath), keepExtras, onDiff,
    environmentManifest, environmentPlan, environmentScriptPath,
    pluginCatalog, pluginPlan, pluginStateHash, targetProfileDir,
    summary: summarize(actions, skippedCredential, skippedConflict, skippedManaged),
  }
}

function summarize(actions, skippedCredential, skippedConflict, skippedManaged = 0) {
  const s = {
    create: 0, overwrite: 0, unchanged: 0, delete: 0, 'skip-diff': 0,
    skippedCredential, skippedConflict, skippedManaged,
    // comparison-oriented counters for the preview UI
    identical: 0, different: 0, missingInTarget: 0,
  }
  for (const a of actions) {
    if (Object.prototype.hasOwnProperty.call(s, a.action)) s[a.action]++
    if (a.comparison) {
      if (a.comparison.status === 'identical') s.identical++
      else if (a.comparison.status === 'different') s.different++
      else if (a.comparison.status === 'missing-in-target') s.missingInTarget++
    }
  }
  return s
}

/** Apply a previously previewed plan. Requires the exact preview handle. */
export async function applyInstall(plan, opts) {
  const { confirm, expectedHandle, backupRoot } = opts
  if (confirm !== true) throw new Error('需要 confirm:true')
  if (expectedHandle && expectedHandle !== plan.handle) throw new Error('预览句柄不匹配，请重新预览')
  if (!backupRoot) throw new Error('缺少 backupRoot')
  if (!plan.targetHomes) throw new Error('预览计划缺少目标目录，请重新预览')
  if (plan.pluginPlan && plan.pluginCatalog) {
    const freshPlan = planPluginReconcile(
      plan.pluginCatalog,
      readTargetPlugins(plan.targetProfileDir, plan.pluginCatalog),
    )
    if (pluginStateFingerprint(plan.targetProfileDir, plan.pluginCatalog, freshPlan) !== plan.pluginStateHash) {
      throw new Error('目标插件状态在预览后发生变化，请重新预览')
    }
  }
  const environmentActions = Array.isArray(opts.environmentActions) ? opts.environmentActions : []
  const selectedEnvironmentActions = validateEnvironmentSelection({
    plan: plan.environmentPlan,
    selectedIds: environmentActions,
    manifest: plan.environmentManifest,
    current: opts.currentEnvironment,
    targetHomes: plan.targetHomes,
  })
  if (environmentActions.length > 0 && selectedEnvironmentActions.length === 0) {
    throw new Error('没有可执行的环境变更')
  }
  if (selectedEnvironmentActions.length > 0 && !opts.currentEnvironment) {
    throw new Error('环境变更需要重新读取当前环境')
  }
  fs.mkdirSync(backupRoot, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')

  // 1) Back up every distinct target home that has any change. Abort on any failure.
  const touchedHomes = new Map()
  for (const a of plan.actions) {
    if (a.action === 'unchanged' || a.action === 'skip-diff') continue
    const homeDir = plan.targetHomes[a.role]
    if (!homeDir) continue
    const key = targetKey(homeDir)
    if (!touchedHomes.has(key)) touchedHomes.set(key, homeDir)
  }
  const mayMergePreferences = Object.keys(plan.pluginCatalog?.preferences || {}).length > 0
  if ((requiresPluginDriver(plan.pluginPlan) || mayMergePreferences) &&
      plan.targetProfileDir && plan.targetHomes.process) {
    const homeDir = plan.targetHomes.process
    if (!touchedHomes.has(targetKey(homeDir))) touchedHomes.set(targetKey(homeDir), homeDir)
  }
  const backups = []
  const backupSkipped = []
  const skippedTargets = new Set()
  for (const homeDir of touchedHomes.values()) {
    const backup = await backupHome(homeDir, backupLabel(plan.targetHomes, homeDir), backupRoot, stamp)
    if (backup.file) backups.push(backup.file)
    for (const skipped of backup.skipped) {
      backupSkipped.push({
        home: homeDir,
        rel: skipped.rel,
        code: skipped.code,
      })
      // Do not modify a target that could not be captured in the rollback
      // snapshot; leave the live file as-is and report it.
      skippedTargets.add(targetKey(path.join(homeDir, skipped.rel)))
    }
  }

  // 2) Apply changes.
  const errors = []
  const skippedLocked = []
  let applied = 0
  for (const a of plan.actions) {
    if (a.action === 'unchanged' || a.action === 'skip-diff') continue
    if (skippedTargets.has(targetKey(a.target))) {
      skippedLocked.push({ rel: a.rel, action: a.action, code: 'EBUSY' })
      continue
    }
    try {
      const homeDir = plan.targetHomes[a.role]
      if (!homeDir) throw new Error(`目标 ${a.role} 目录未配置`)
      assertWithin(homeDir, a.target, a.rel)
      if (a.action === 'delete') {
        if (fs.existsSync(a.target)) fs.rmSync(a.target, { force: true })
      } else {
        fs.mkdirSync(path.dirname(a.target), { recursive: true })
        fs.copyFileSync(a.source, a.target)
      }
      applied++
    } catch (e) {
      errors.push({ rel: a.rel, action: a.action, error: e.message })
    }
  }

  // 3) Reconcile remembered plugins through DSH's installer, then verify what
  // is actually on disk. Installer-owned files are never restored verbatim.
  let pluginResult = null
  let preferencesChanged = false
  let preferencesSkipped = false
  if (plan.pluginPlan) {
    pluginResult = await applyPluginPlan(plan.pluginPlan, {
      driver: opts.pluginDriver || null,
      verify: plan.targetProfileDir
        ? () => readTargetPlugins(plan.targetProfileDir, plan.pluginCatalog)
        : null,
    })
    for (const failure of pluginResult.errors) {
      errors.push({
        rel: `plugin:${failure.plugin}`,
        action: failure.action,
        error: failure.error,
        phase: 'plugin',
      })
    }
    if (!pluginResult.ok) {
      preferencesSkipped = mayMergePreferences
    } else if (plan.targetProfileDir && mayMergePreferences) {
      try {
        preferencesChanged = applyProfilePreferences(plan.targetProfileDir, plan.pluginCatalog.preferences)
      } catch (error) {
        errors.push({ rel: 'profile-preferences', action: 'merge', error: error.message, phase: 'preferences' })
      }
    }
  }

  const report = {
    appliedAt: new Date().toISOString(),
    handle: plan.handle,
    targets: plan.targetHomes,
    // Provenance only — these source paths are deliberately not used.
    sourceHomes: (plan.manifest?.homes || []).map((home) => ({
      role: home.role, label: home.label, source: home.source,
    })),
    backups,
    backupSkipped,
    skippedLocked,
    summary: plan.summary,
    applied,
    ...(plan.pluginPlan ? {
      plugins: pluginResult,
      preferences: { changed: preferencesChanged, skipped: preferencesSkipped },
    } : {}),
    errors,
  }
  const reportPath = path.join(backupRoot, `restore-report-${stamp}.json`)
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')

  if (selectedEnvironmentActions.length > 0) {
    try {
      report.environment = await applyEnvironmentPlan({
        plan: plan.environmentPlan,
        manifest: plan.environmentManifest,
        selectedActionIds: environmentActions,
        current: opts.currentEnvironment,
        targetHomes: plan.targetHomes,
        confirm,
        backupRoot: path.join(backupRoot, 'environment'),
        scriptPath: plan.environmentScriptPath,
        run: opts.runPowerShell,
      })
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
    } catch (error) {
      error.reportPath = reportPath
      throw error
    }
  }
  return {
    ...report,
    ok: errors.length === 0 && report.environment?.ok !== false,
    reportPath,
  }
}

export { sha256, listTree, unzip, isCredentialName }
