/**
 * Portable plugin catalog for dsh-vault.
 *
 * A vault remembers installed DSH bundles and their requested sources instead
 * of copying plugin code or pnpm's managed profile files. Installation asks
 * DSH's installer to reconcile that catalog on the target machine.
 */
import fs from 'node:fs'
import path from 'node:path'

export const PLUGIN_CATALOG_SCHEMA = 'dsh-plugin-catalog/1'
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i
const SAFE_KINDS = new Set(['registry', 'git', 'url', 'local', 'unavailable'])
const VERSION = String.raw`v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`
const SIMPLE_RANGE = new RegExp(`^(?:(?:\\^|~|>=|<=|>|<|=)?${VERSION})$`)
const MANAGED_TOP_LEVEL = new Set([
  'name', 'private', 'version', 'dependencies', 'devDependencies', 'optionalDependencies',
  'peerDependencies', 'peerDependenciesMeta', 'bundledDependencies', 'bundleDependencies',
  'overrides', 'pnpm', 'resolutions', 'packageManager', 'scripts', 'engines',
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function validVersion(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    !/[\s\u0000-\u001f]/.test(value)
}

function validSpec(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    !/[\s\u0000-\u001f]/.test(value) && !value.startsWith('-')
}

function hasEmbeddedCredentials(spec) {
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(spec)) return true
  if (/^git@github\.com:/i.test(spec) && !/^git@[^:]+:/.test(spec)) return true
  if (/[?&#;](?:token|access_token|auth|key|signature|sig|expires|password)=/i.test(spec)) return true
  return false
}

function isGitSpec(spec) {
  return /^(?:github:|gitlab:|bitbucket:|git\+|git:\/\/)/i.test(spec) ||
    /^git@[^:]+:/i.test(spec) ||
    /^ssh:\/\//i.test(spec) ||
    /^https?:\/\/[^/]+(?:\/[^\s]*)?\.git(?:#.*)?$/i.test(spec)
}

function isLocalSpec(spec) {
  return /^(?:file:|link:|portal:|workspace:)/i.test(spec) ||
    /^(?:\.{1,2}[\\/]|[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(spec)
}

export function classifyPluginSource(name, requested, version) {
  const spec = String(requested ?? '').trim()
  if (!spec) return { kind: 'unavailable', spec: null, reason: '依赖没有可移植的来源声明' }
  if (isLocalSpec(spec)) {
    return { kind: 'local', spec: null, reason: '本地路径/工作区插件不能跨机器迁移，只在源环境保留' }
  }
  if (hasEmbeddedCredentials(spec)) {
    return { kind: 'unavailable', spec: null, reason: '来源包含嵌入凭证或签名参数，拒绝写入 vault' }
  }
  if (isGitSpec(spec)) {
    if (!validSpec(spec)) return { kind: 'unavailable', spec: null, reason: 'Git 来源格式不安全' }
    return { kind: 'git', spec }
  }
  if (/^https?:\/\//i.test(spec)) {
    if (!validSpec(spec)) return { kind: 'unavailable', spec: null, reason: 'URL 来源格式不安全' }
    return { kind: 'url', spec }
  }
  const simpleRange = spec.split(/\s+/).every((part) => SIMPLE_RANGE.test(part))
  const tag = /^(?:latest|next|beta|alpha|rc|canary|stable)$/i.test(spec)
  if ((simpleRange || tag) && validVersion(version)) {
    const installSpec = `${name}@${version}`
    if (!validSpec(installSpec)) return { kind: 'unavailable', spec: null, reason: '安装规格格式不安全' }
    return { kind: 'registry', spec: installSpec }
  }
  return { kind: 'unavailable', spec: null, reason: '无法安全识别的依赖来源，未纳入自动重装' }
}

function sanitizePreferences(manifest) {
  const result = {}
  for (const [key, value] of Object.entries(manifest)) {
    if (MANAGED_TOP_LEVEL.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (key === 'dsh') {
      if (!isPlainObject(value)) continue
      const dsh = {}
      for (const [dk, dv] of Object.entries(value)) {
        if (dk !== 'profile' && dk !== '__proto__' && dk !== 'constructor' && dk !== 'prototype') dsh[dk] = cloneJson(dv)
      }
      if (Object.keys(dsh).length > 0) result.dsh = dsh
    } else {
      result[key] = cloneJson(value)
    }
  }
  return result
}

/** Read the active profile and return only bundles declared as direct dependencies. */
export function collectPluginCatalog({ profileDir, profile }) {
  const manifestPath = path.join(profileDir, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`无法读取插件 profile ${profile}: ${error.message}`)
  }
  if (!isPlainObject(manifest)) throw new Error(`插件 profile ${profile} 的 package.json 不是对象`)
  const dependencies = isPlainObject(manifest.dependencies) ? manifest.dependencies : {}
  const selected = isPlainObject(manifest.dsh) && isPlainObject(manifest.dsh.profile) &&
    Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
  const entries = []
  const warnings = []
  for (const name of Object.keys(dependencies).sort()) {
    if (!PACKAGE_NAME.test(name)) {
      warnings.push(`忽略不合法的依赖名: ${name}`)
      continue
    }
    const packageDir = path.join(profileDir, 'node_modules', ...name.split('/'))
    let installed
    try {
      installed = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
    } catch {
      warnings.push(`${name}: 已声明但当前目录中没有已安装的包，未记为可重装插件`)
      continue
    }
    if (!isPlainObject(installed) || installed.name !== name || !isPlainObject(installed.dsh) ||
        installed.dsh.bundle === undefined) continue
    if (!validVersion(installed.version)) {
      warnings.push(`${name}: 已安装包没有合法版本号，未记入目录`)
      continue
    }
    const source = classifyPluginSource(name, dependencies[name], installed.version)
    const entry = {
      name,
      version: installed.version,
      kind: source.kind,
      spec: source.spec,
      enabled: selected.includes(name),
    }
    if (source.reason) entry.reason = source.reason
    entries.push(entry)
    if (source.reason) warnings.push(`${name}: ${source.reason}`)
  }
  return {
    schema: PLUGIN_CATALOG_SCHEMA,
    profile,
    entries,
    preferences: sanitizePreferences(manifest),
    warnings,
  }
}

export function validatePluginCatalog(raw) {
  if (!isPlainObject(raw) || raw.schema !== PLUGIN_CATALOG_SCHEMA) {
    throw new Error(`不支持的插件目录格式: ${raw?.schema || '(missing)'}`)
  }
  if (typeof raw.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.profile) ||
      raw.profile.endsWith('.')) {
    throw new Error('插件目录的 profile 名称不合法')
  }
  if (!Array.isArray(raw.entries)) throw new Error('插件目录 entries 不是数组')
  const names = new Set()
  const entries = raw.entries.map((entry, index) => {
    if (!isPlainObject(entry) || typeof entry.name !== 'string' || !PACKAGE_NAME.test(entry.name)) {
      throw new Error(`插件目录第 ${index + 1} 项名称不合法`)
    }
    if (names.has(entry.name)) throw new Error(`插件目录含重复插件: ${entry.name}`)
    names.add(entry.name)
    if (!SAFE_KINDS.has(entry.kind)) throw new Error(`插件 ${entry.name} 的来源类别不合法`)
    if (!validVersion(entry.version)) throw new Error(`插件 ${entry.name} 的版本号不合法`)
    if (typeof entry.enabled !== 'boolean') throw new Error(`插件 ${entry.name} 的启用状态不合法`)
    const portable = entry.kind === 'registry' || entry.kind === 'git' || entry.kind === 'url'
    if (portable && !validSpec(entry.spec)) throw new Error(`插件 ${entry.name} 的安装规格不合法`)
    if (!portable && entry.spec !== null && entry.spec !== undefined) {
      throw new Error(`不可移植插件 ${entry.name} 不应含安装规格`)
    }
    if (entry.kind === 'registry' && entry.spec !== `${entry.name}@${entry.version}`) {
      throw new Error(`注册表插件 ${entry.name} 必须精确固定版本`)
    }
    if ((entry.kind === 'git' || entry.kind === 'url') && !validSpec(entry.spec)) {
      throw new Error(`插件 ${entry.name} 的来源地址不合法`)
    }
    return {
      name: entry.name,
      version: entry.version,
      kind: entry.kind,
      spec: portable ? entry.spec : null,
      enabled: entry.enabled,
      ...(typeof entry.reason === 'string' ? { reason: entry.reason.slice(0, 300) } : {}),
    }
  })
  const preferences = isPlainObject(raw.preferences) ? sanitizePreferences(raw.preferences) : {}
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter((item) => typeof item === 'string').slice(0, 500)
    : []
  return { schema: PLUGIN_CATALOG_SCHEMA, profile: raw.profile, entries, preferences, warnings }
}

function precedenceParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  }
}

export function compareSemver(left, right) {
  const a = precedenceParts(left)
  const b = precedenceParts(right)
  if (!a || !b) return null
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const count = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < count; i++) {
    if (a.pre[i] === undefined) return -1
    if (b.pre[i] === undefined) return 1
    if (a.pre[i] === b.pre[i]) continue
    const aNumeric = /^\d+$/.test(a.pre[i])
    const bNumeric = /^\d+$/.test(b.pre[i])
    if (aNumeric && bNumeric) return Number(a.pre[i]) > Number(b.pre[i]) ? 1 : -1
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a.pre[i] > b.pre[i] ? 1 : -1
  }
  return 0
}

/** Read only the catalog's target packages and selection flags. */
export function readTargetPlugins(profileDir, catalog) {
  let manifest = {}
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
  } catch {
    manifest = {}
  }
  const dependencies = isPlainObject(manifest.dependencies) ? manifest.dependencies : {}
  const bundles = isPlainObject(manifest.dsh) && isPlainObject(manifest.dsh.profile) &&
    Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
  const packages = {}
  for (const entry of catalog.entries) {
    const declared = Object.prototype.hasOwnProperty.call(dependencies, entry.name)
    let installed = false
    let version = null
    try {
      const pkg = JSON.parse(fs.readFileSync(
        path.join(profileDir, 'node_modules', ...entry.name.split('/'), 'package.json'), 'utf8',
      ))
      installed = declared && pkg?.name === entry.name && isPlainObject(pkg.dsh) &&
        pkg.dsh.bundle !== undefined
      if (installed && validVersion(pkg.version)) version = pkg.version
      else installed = false
    } catch {
      installed = false
    }
    packages[entry.name] = {
      declared,
      installed,
      version,
      enabled: bundles.includes(entry.name),
    }
  }
  return { packages }
}

/** Pure planning from the vault catalog and the observed target state. */
export function planPluginReconcile(rawCatalog, target) {
  const catalog = validatePluginCatalog(rawCatalog)
  const packages = target?.packages || {}
  const actions = []
  const warnings = [...catalog.warnings]
  for (const entry of catalog.entries) {
    const state = packages[entry.name] || { declared: false, installed: false, version: null, enabled: false }
    const base = {
      name: entry.name,
      desiredVersion: entry.version,
      targetVersion: state.version,
      kind: entry.kind,
      spec: entry.spec,
      enabled: entry.enabled,
      declared: state.declared === true,
    }
    if (!['registry', 'git', 'url'].includes(entry.kind)) {
      if (state.installed && state.version === entry.version) {
        const action = state.enabled === entry.enabled ? 'keep' : entry.enabled ? 'enable' : 'disable'
        actions.push({ ...base, action, reason: action === 'keep' ? 'source-only-match' : 'selection' })
      } else {
        const reason = entry.reason || '插件来源不可移植'
        actions.push({ ...base, action: 'unavailable', reason })
        warnings.push(`${entry.name}: ${reason}`)
      }
      continue
    }
    if (!state.installed) {
      actions.push({
        ...base,
        action: state.declared ? 'replace' : 'install',
        reason: state.declared ? 'declared-but-not-installed' : 'missing-in-target',
      })
      continue
    }
    if (state.version === entry.version) {
      const action = state.enabled === entry.enabled ? 'keep' : entry.enabled ? 'enable' : 'disable'
      actions.push({ ...base, action, reason: action === 'keep' ? 'current' : 'selection' })
      continue
    }
    const order = compareSemver(state.version, entry.version)
    if (order === 1) {
      warnings.push(`${entry.name}: 目标已安装 ${state.version}，比 vault 记录的 ${entry.version} 新，保留目标版本`)
      const action = state.enabled === entry.enabled ? 'keep' : entry.enabled ? 'enable' : 'disable'
      actions.push({ ...base, action, reason: action === 'keep' ? 'target-newer' : 'target-newer-selection' })
    } else if (order === 0) {
      const action = state.enabled === entry.enabled ? 'keep' : entry.enabled ? 'enable' : 'disable'
      actions.push({ ...base, action, reason: action === 'keep' ? 'equivalent-version' : 'selection' })
    } else {
      actions.push({
        ...base,
        action: 'replace',
        reason: order === -1 ? 'target-older' : 'version-mismatch',
      })
    }
  }
  return {
    schema: catalog.schema,
    profile: catalog.profile,
    actions,
    warnings,
    summary: summarizePluginActions(actions),
  }
}

export function summarizePluginActions(actions) {
  const summary = { keep: 0, install: 0, replace: 0, enable: 0, disable: 0, unavailable: 0 }
  for (const action of actions) {
    if (Object.prototype.hasOwnProperty.call(summary, action.action)) summary[action.action]++
  }
  return summary
}

export function requiresPluginDriver(plan) {
  return Array.isArray(plan?.actions) &&
    plan.actions.some((a) => ['install', 'replace', 'enable', 'disable'].includes(a.action))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function escapedSpec(action) {
  return action.kind === 'registry' ? `${action.name}@${action.desiredVersion}` : action.spec
}

/**
 * Execute a reviewed plugin plan. `driver` carries the real side effects;
 * `verify` reads the resulting target state and is mandatory after a mutation.
 */
export async function applyPluginPlan(plan, { driver = null, verify = null } = {}) {
  const results = []
  const errors = []
  let mutated = false
  for (const action of plan.actions) {
    const record = {
      name: action.name,
      action: action.action,
      desiredVersion: action.desiredVersion,
      previousVersion: action.targetVersion,
      enabled: action.enabled,
    }
    if (action.action === 'keep') {
      results.push({ ...record, ok: true, skipped: true })
      continue
    }
    if (action.action === 'unavailable') {
      const message = action.reason || '插件来源不可移植'
      errors.push({ plugin: action.name, action: action.action, error: message })
      results.push({ ...record, ok: false, error: message })
      continue
    }
    if (!driver) {
      const message = '当前环境没有可用的 DSH 插件安装驱动'
      errors.push({ plugin: action.name, action: action.action, error: message })
      results.push({ ...record, ok: false, error: message })
      continue
    }
    mutated = true
    try {
      let outcome
      if (action.action === 'enable' || action.action === 'disable') {
        outcome = await driver.setEnabled(action.name, action.action === 'enable')
      } else {
        const entry = {
          name: action.name,
          version: action.desiredVersion,
          kind: action.kind,
          spec: escapedSpec(action),
          enabled: action.enabled,
        }
        if (action.action === 'replace' && action.reason === 'target-older' &&
            typeof action.targetVersion === 'string' && typeof driver.update === 'function') {
          outcome = await driver.update(entry)
        } else {
          if (action.action === 'replace') await driver.remove(action.name)
          outcome = await driver.install(entry)
        }
      }
      results.push({ ...record, ok: true, ...(outcome && typeof outcome === 'object' ? outcome : {}) })
    } catch (error) {
      const message = errorMessage(error)
      errors.push({ plugin: action.name, action: action.action, error: message })
      results.push({ ...record, ok: false, error: message })
    }
  }
  if (mutated && verify) {
    try {
      const observed = verify()
      for (const result of results) {
        if (!result.ok || result.action === 'keep' || result.action === 'unavailable') continue
        const state = observed?.packages?.[result.name]
        let mismatch = ''
        if (!state?.installed) mismatch = '安装后目标目录中未发现插件'
        else if (state.enabled !== result.enabled) mismatch = '安装后启用状态与目录不一致'
        else {
          // Selection-only actions retain the exact installed release. Build
          // metadata may differ from the catalog while sharing SemVer precedence.
          const expected = result.action === 'enable' || result.action === 'disable'
            ? result.previousVersion : result.desiredVersion
          if (state.version !== expected) mismatch = `安装后版本为 ${state.version}，期望 ${expected}`
        }
        if (mismatch) {
          result.ok = false
          result.error = `核对失败: ${mismatch}`
          errors.push({ plugin: result.name, action: result.action, error: result.error })
        }
      }
    } catch (error) {
      errors.push({ plugin: '*', action: 'verify', error: `核对安装结果失败: ${errorMessage(error)}` })
    }
  }
  return { ok: errors.length === 0, results, errors }
}

/** Update only non-managed profile preferences; installer-owned fields stay intact. */
export function mergeProfilePreferences(targetManifest, preferences) {
  const merge = (target, source) => {
    const output = { ...target }
    for (const [key, value] of Object.entries(source || {})) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype' || MANAGED_TOP_LEVEL.has(key)) continue
      if (isPlainObject(value) && isPlainObject(output[key])) output[key] = merge(output[key], value)
      else output[key] = cloneJson(value)
    }
    return output
  }
  const base = isPlainObject(targetManifest) ? targetManifest : {}
  const next = { ...base }
  for (const [key, value] of Object.entries(preferences || {})) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || MANAGED_TOP_LEVEL.has(key)) continue
    if (key === 'dsh') {
      const targetDsh = isPlainObject(base.dsh) ? base.dsh : {}
      const merged = merge(targetDsh, isPlainObject(value) ? value : {})
      if (Object.prototype.hasOwnProperty.call(targetDsh, 'profile')) merged.profile = targetDsh.profile
      else delete merged.profile
      next.dsh = merged
    } else {
      next[key] = cloneJson(value)
    }
  }
  return next
}

export function applyProfilePreferences(profileDir, preferences) {
  if (!isPlainObject(preferences) || Object.keys(preferences).length === 0) return false
  const manifestPath = path.join(profileDir, 'package.json')
  if (!fs.existsSync(manifestPath)) return false
  const before = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const after = mergeProfilePreferences(before, preferences)
  if (JSON.stringify(before) === JSON.stringify(after)) return false
  const temp = `${manifestPath}.vault-${process.pid}.tmp`
  const mode = fs.statSync(manifestPath).mode
  let committed = false
  try {
    fs.writeFileSync(temp, `${JSON.stringify(after, null, 2)}\n`, { encoding: 'utf8', mode })
    fs.renameSync(temp, manifestPath)
    committed = true
    return true
  } finally {
    if (!committed) {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        /* best-effort cleanup; never hide the original write error */
      }
    }
  }
}

/** Files whose ownership belongs to DSH/pnpm, never raw-copied from a vault. */
export function isManagedProfileFile(rel, profile, profilePrefix = `profiles/${profile}`) {
  if (!profile) return false
  const normalized = String(profilePrefix || '').replace(/\/+$/, '')
  const prefix = normalized ? `${normalized}/` : ''
  if (!rel.startsWith(prefix)) return false
  const rest = rel.slice(prefix.length)
  return rest === 'package.json' || rest === 'pnpm-lock.yaml' || rest === 'pnpm-workspace.yaml' ||
    rest === 'package-lock.json' || rest === 'yarn.lock' || rest === '.npmrc' ||
    rest.startsWith('node_modules/') || rest.startsWith('.plugin-manager/')
}

/** Also skip managed directory entries while packing, without dropping files from unrelated profiles. */
export function isManagedProfileDirectory(relDir, profile, profilePrefix = `profiles/${profile}`) {
  if (!profile) return false
  const normalized = String(profilePrefix || '').replace(/\/+$/, '')
  const prefix = normalized ? `${normalized}/` : ''
  if (!relDir.startsWith(prefix)) return false
  const rest = relDir.slice(prefix.length)
  return rest === 'node_modules' || rest === '.plugin-manager'
}
