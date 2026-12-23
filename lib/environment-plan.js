import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isExcluded } from './exclude.js'
import { isSensitiveEnvironmentName, isSensitiveEnvironmentValue } from './environment-collect.js'

export const ENVIRONMENT_PLAN_SCHEMA = 'dsh-vault-environment-plan/1'

const REWRITE_EXTENSIONS = new Set(['.yml', '.yaml', '.json', '.ps1', '.cmd', '.bat', '.ini', '.conf'])
const MAX_REWRITE_BYTES = 2 * 1024 * 1024
const MAX_REWRITE_FILES = 20_000

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
    )
  }
  return value
}

export function hashCanonical(value) {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex')}`
}

function optionalArray(value, label) {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError(`当前环境字段 ${label} 必须是数组`)
  return value
}

function envMap(manifest) {
  return new Map(optionalArray(manifest?.userEnvironment, 'userEnvironment').map((item) => [item.name.toUpperCase(), item.value]))
}

function pathMap(manifest) {
  return new Map(optionalArray(manifest?.pathEntries, 'pathEntries').map((item) => [item.expanded.toLowerCase(), item.expanded]))
}

function flattenPackageConfig(manifest) {
  const entries = []
  for (const manager of ['npm', 'pnpm']) {
    for (const [key, value] of Object.entries(manifest?.packageManagers?.[manager] || {})) {
      if (value) entries.push({ manager, key, value })
    }
  }
  for (const key of ['core.autocrlf', 'core.eol', 'init.defaultBranch']) {
    const value = manifest?.packageManagers?.git?.[key]
    if (value) entries.push({ manager: 'git', key, value })
  }
  return entries
}

function currentPackageValue(current, manager, key) {
  if (manager === 'git') return current?.packageManagers?.git?.[key] || ''
  return current?.packageManagers?.[manager]?.[key] || ''
}

function compareValue(sourceValue, targetValue) {
  if (isSensitiveEnvironmentValue(sourceValue) || isSensitiveEnvironmentValue(targetValue)) {
    return { action: 'skip-sensitive', selectable: false, selectedByDefault: false, risk: 'high' }
  }
  if (!targetValue) return { action: 'add', selectable: true, selectedByDefault: true, risk: 'info' }
  if (String(sourceValue).toLowerCase() === String(targetValue).toLowerCase()) {
    return { action: 'unchanged', selectable: false, selectedByDefault: false, risk: 'info' }
  }
  return { action: 'conflict', selectable: true, selectedByDefault: false, risk: 'review' }
}

function collectRewriteCandidates(targetHomes, sourcePath) {
  if (!sourcePath) return []
  const roots = [...new Set(Object.values(targetHomes).filter(Boolean).map((root) => path.resolve(root)))]
  const candidates = []
  let visited = 0

  const walk = (dir) => {
    if (visited >= MAX_REWRITE_FILES) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= MAX_REWRITE_FILES) return
      const abs = path.join(dir, entry.name)
      const rel = path.relative(dir, abs)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase()
        if (lower === 'node_modules' || lower === '.git' || lower === 'temp' || lower === 'tmp') continue
        if (isExcluded(rel, entry.name, true)) continue
        walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      visited += 1
      if (!REWRITE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
      if (isExcluded(rel, entry.name, false)) continue
      let stat
      try {
        stat = fs.statSync(abs)
      } catch {
        continue
      }
      if (!stat.isFile() || stat.size > MAX_REWRITE_BYTES) continue
      let text
      try {
        text = fs.readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      if (text.includes('\u0000')) continue
      const slashSource = sourcePath.replace(/\\/g, '/')
      const count = text.split(sourcePath).length - 1 + text.split(slashSource).length - 1
      if (count <= 0) continue
      const sha256 = createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
      candidates.push({ targetFile: abs, sourcePath, occurrences: count, sha256 })
    }
  }

  for (const root of roots) walk(root)
  return candidates.sort((a, b) => a.targetFile.localeCompare(b.targetFile))
}

function rewriteId(candidate, targetPath) {
  return createHash('sha256')
    .update(`${candidate.targetFile}\n${candidate.sourcePath}\n${targetPath}`)
    .digest('hex')
    .slice(0, 16)
}

function summarizeActions(actions) {
  const summary = {
    total: actions.length,
    selectedByDefault: 0,
    conflicts: 0,
    unchanged: 0,
    missingRuntime: 0,
    missingPath: 0,
    sensitive: 0,
  }
  for (const action of actions) {
    if (action.selectedByDefault) summary.selectedByDefault += 1
    if (action.action === 'conflict') summary.conflicts += 1
    if (action.action === 'unchanged') summary.unchanged += 1
    if (action.action === 'missing-runtime') summary.missingRuntime += 1
    if (action.action === 'missing-path') summary.missingPath += 1
    if (action.action === 'skip-sensitive') summary.sensitive += 1
  }
  return summary
}

export function buildEnvironmentPlan({ manifest, current, targetHomes = {} }) {
  if (!manifest) return null
  if (!current) {
    return {
      schema: ENVIRONMENT_PLAN_SCHEMA,
      manifestHash: manifest.manifestHash,
      stateHash: null,
      available: false,
      actions: [],
      summary: summarizeActions([]),
      warning: '当前机器环境读取失败；文件预览仍可用，但环境变更不可用。',
    }
  }

  const actions = []
  const currentEnv = envMap(current)

  for (const item of [...manifest.userEnvironment].sort((a, b) => a.name.localeCompare(b.name))) {
    const targetValue = currentEnv.get(item.name.toUpperCase()) ?? null
    const comparison = compareValue(item.value, targetValue)
    actions.push({
      id: `env:${item.name.toUpperCase()}`,
      kind: 'environment-variable',
      key: item.name.toUpperCase(),
      action: comparison.action,
      sourceValue: item.value,
      targetValue,
      selectable: comparison.selectable,
      selectedByDefault: comparison.selectedByDefault,
      risk: comparison.risk,
    })
  }

  const sourcePaths = manifest.pathEntries.map((item) => item.expanded)
  const currentPaths = [...pathMap(current).values()]
  const currentPathSet = new Set(currentPaths.map((entry) => entry.toLowerCase()))
  const additions = []
  const missingPaths = []
  for (const entry of sourcePaths) {
    if (currentPathSet.has(entry.toLowerCase())) continue
    let exists = false
    try {
      exists = fs.existsSync(entry)
    } catch {
      exists = false
    }
    if (exists) additions.push(entry)
    else missingPaths.push(entry)
  }
  if (additions.length > 0 || missingPaths.length > 0) {
    actions.push({
      id: 'path:user',
      kind: 'path',
      action: additions.length > 0 ? 'add' : 'missing-path',
      sourceValue: sourcePaths,
      targetValue: currentPaths,
      entriesToAdd: additions,
      missingPaths,
      selectable: additions.length > 0,
      selectedByDefault: additions.length > 0,
      risk: additions.length > 0 ? 'review' : 'high',
    })
  }

  for (const item of flattenPackageConfig(manifest)) {
    const targetValue = currentPackageValue(current, item.manager, item.key)
    const comparison = compareValue(item.value, targetValue)
    actions.push({
      id: `config:${item.manager}:${item.key}`,
      kind: item.manager === 'git' ? 'git-config' : 'package-config',
      manager: item.manager,
      key: item.key,
      action: comparison.action,
      sourceValue: item.value,
      targetValue,
      selectable: comparison.selectable,
      selectedByDefault: comparison.selectedByDefault,
      risk: comparison.risk,
    })
  }

  if (manifest.packageManagers?.git?.credentialHelperPresent) {
    actions.push({
      id: 'config:git:credential.helper',
      kind: 'git-config',
      manager: 'git',
      key: 'credential.helper',
      action: 'skip-sensitive',
      sourceValue: null,
      targetValue: null,
      selectable: false,
      selectedByDefault: false,
      risk: 'high',
    })
  }

  const currentRuntimes = new Map(optionalArray(current.runtimes, 'runtimes').map((runtime) => [runtime.name, runtime]))
  for (const runtime of manifest.runtimes || []) {
    const target = currentRuntimes.get(runtime.name)
    if (!target?.path) {
      actions.push({
        id: `runtime:${runtime.name}`,
        kind: 'runtime',
        key: runtime.name,
        action: 'missing-runtime',
        sourceValue: runtime.version || null,
        targetValue: null,
        required: runtime.required,
        selectable: false,
        selectedByDefault: false,
        risk: runtime.required ? 'high' : 'review',
      })
    } else if (runtime.version && target.version && runtime.version !== target.version) {
      actions.push({
        id: `runtime:${runtime.name}`,
        kind: 'runtime',
        key: runtime.name,
        action: 'conflict',
        sourceValue: runtime.version,
        targetValue: target.version,
        required: runtime.required,
        selectable: false,
        selectedByDefault: false,
        risk: 'review',
      })
    }
  }

  const dshMapping = (manifest.pathMappings || []).find((mapping) => mapping.id === 'dsh-home')
  const targetDshHome = targetHomes.process || targetHomes.user || ''
  const rewriteCandidates = dshMapping?.source && targetDshHome && dshMapping.source.toLowerCase() !== targetDshHome.toLowerCase()
    ? collectRewriteCandidates(targetHomes, dshMapping.source)
    : []

  for (const candidate of rewriteCandidates) {
    actions.push({
      id: `rewrite:${rewriteId(candidate, targetDshHome)}`,
      kind: 'path-rewrite',
      action: 'update',
      sourceValue: candidate.sourcePath,
      targetValue: targetDshHome,
      targetFile: candidate.targetFile,
      occurrences: candidate.occurrences,
      selectable: true,
      selectedByDefault: false,
      risk: 'review',
    })
  }

  const stateHash = hashCanonical({
    userEnvironment: optionalArray(current.userEnvironment, 'userEnvironment'),
    pathEntries: optionalArray(current.pathEntries, 'pathEntries'),
    packageManagers: current.packageManagers || {},
    runtimes: optionalArray(current.runtimes, 'runtimes'),
    targetHomes,
    rewrites: rewriteCandidates.map(({ targetFile, sha256 }) => ({ targetFile, sha256 })),
  })

  return {
    schema: ENVIRONMENT_PLAN_SCHEMA,
    manifestHash: manifest.manifestHash,
    stateHash,
    available: true,
    actions,
    summary: summarizeActions(actions),
  }
}

export function validateEnvironmentSelection({ plan, selectedIds, manifest, current, targetHomes = {} }) {
  if (!plan) return []
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) return []
  const ids = [...new Set(selectedIds)]
  const byId = new Map(plan.actions.map((action) => [action.id, action]))
  const selected = []

  for (const id of ids) {
    const action = byId.get(id)
    if (!action) throw new Error(`未知环境变更：${id}`)
    if (!action.selectable) throw new Error(`环境变更不可执行：${id}`)
    if (!['add', 'update', 'conflict', 'path', 'path-rewrite'].includes(action.action)) {
      throw new Error(`环境变更状态不可执行：${id}`)
    }
    selected.push(action)
  }

  const fresh = buildEnvironmentPlan({ manifest, current, targetHomes })
  if (!fresh.available || fresh.manifestHash !== plan.manifestHash || fresh.stateHash !== plan.stateHash) {
    throw new Error('环境状态已变化，请重新预览')
  }
  return selected
}
