/**
 * Runtime adapters that hand plugin reconciliation to DSH's installer instead
 * of copying plugin code or pnpm-generated profile files from a vault.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareSemver } from './plugin-catalog.js'

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireName(value) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('插件名称缺失')
  return value
}

function changeError(label, result) {
  if (!result || typeof result !== 'object') return `${label}没有返回安装结果`
  if (result.error) {
    const message = typeof result.error === 'string' ? result.error :
      result.error.message || result.error.code || JSON.stringify(result.error)
    return `${label}失败: ${String(message).slice(0, 1000)}`
  }
  if (result.application === 'failed' || result.application === 'cancelled') {
    return `${label}未完成 (${result.application}${result.stage ? `/${result.stage}` : ''})`
  }
  return ''
}

function projectOutcome(result) {
  const outcome = {
    changed: result.changed !== false,
    application: result.application || 'applied',
  }
  if (typeof result.version === 'string') outcome.version = result.version
  if (Array.isArray(result.pendingBuilds) && result.pendingBuilds.length > 0) {
    outcome.pendingBuilds = result.pendingBuilds
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    outcome.warnings = result.warnings.slice(0, 20)
  }
  return outcome
}

/**
 * Use the running DSH plugin-manager service. It owns profile locking,
 * version checks, profile link creation, and runtime activation.
 */
export function createServicePluginDriver(manager) {
  if (!manager || typeof manager.installBundle !== 'function' ||
      typeof manager.removeBundle !== 'function' || typeof manager.setBundleEnabled !== 'function') {
    throw new Error('当前环境没有可用的 DSH 插件管理服务')
  }
  const checked = (label, result) => {
    const message = changeError(label, result)
    if (message) throw new Error(message)
    return projectOutcome(result)
  }
  const requireInstallEntry = (entry) => {
    requireName(entry?.name)
    if (typeof entry.spec !== 'string' || !entry.spec) throw new Error(`插件 ${entry.name} 缺少安装规格`)
    if (typeof entry.version !== 'string' || !entry.version) throw new Error(`插件 ${entry.name} 缺少目标版本`)
  }
  const install = async (entry) => {
    requireInstallEntry(entry)
    return checked(`安装 ${entry.name}`, await manager.installBundle(entry.spec, {
      enabled: entry.enabled === true,
      saveExact: true,
      expected: { name: entry.name, version: entry.version },
    }))
  }
  const remove = async (name) => {
    requireName(name)
    return checked(`卸载 ${name}`, await manager.removeBundle(name))
  }
  const setEnabled = async (name, enabled) => {
    requireName(name)
    return checked(`${enabled ? '启用' : '停用'} ${name}`, await manager.setBundleEnabled(name, enabled === true))
  }
  const driver = { install, remove, setEnabled }
  if (typeof manager.updateBundle !== 'function') return driver

  // DSH's update transaction checks the target before removing anything, then
  // restores the previous release if the new install fails or is cancelled.
  // Its resolved value nests the install result, so failures need unwrapping.
  driver.update = async (entry) => {
    requireInstallEntry(entry)
    const label = `更新 ${entry.name}`
    const result = await manager.updateBundle(entry.name, entry.version, {
      ...(entry.kind === 'git' ? { spec: entry.spec } : {}),
    })
    // Unpinned Git refs and unusual non-semver sources are refused before any
    // mutation. A concurrent update can use the same code because the target
    // is no longer older, so fall back only while the observed target is still
    // older than the reviewed version; never downgrade a racing newer install.
    if (result?.step === 'check' && result?.result?.error?.code === 'invalid-spec' &&
        compareSemver(result.from, entry.version) === -1) {
      await remove(entry.name)
      return install(entry)
    }
    const inner = result?.result
    const failure = changeError(label, inner)
    if (failure) {
      const restoreFailure = result?.restore ? changeError('恢复旧版本', result.restore) : ''
      throw new Error(restoreFailure ? `${failure}；${restoreFailure}` : failure)
    }
    const outcome = projectOutcome({
      ...inner,
      version: typeof inner.version === 'string' ? inner.version : entry.version,
    })
    // DSH preserves the previous selection during an update. Reconcile it
    // with the reviewed catalog now that the release itself has succeeded.
    await setEnabled(entry.name, entry.enabled === true)
    return outcome
  }
  return driver
}

function operationsCandidates(installDir) {
  const roots = [installDir]
  if (!installDir.endsWith('.asar')) {
    roots.push(path.join(installDir, 'resources', 'app.asar'), path.join(installDir, 'resources', 'app'))
  }
  return [...new Set(roots)].map((root) => path.join(
    root, 'node_modules', '@deepseek-ai', 'dsh-plugin-manager', 'lib', 'types', 'operations.js',
  ))
}

/** Load DSH's own installer module. Plain Node cannot see inside app.asar. */
export async function loadPluginOperations(installDir) {
  const root = installDir || process.env.DSH_INSTALL_DIR
  if (!root) throw new Error('缺少 DSH_INSTALL_DIR，无法定位 DSH 插件安装器')
  const failures = []
  for (const candidate of operationsCandidates(path.resolve(root))) {
    try {
      const mod = await import(pathToFileURL(candidate).href)
      if (typeof mod.runPluginCommand !== 'function' || typeof mod.saveManifest !== 'function') {
        throw new Error('模块缺少 runPluginCommand/saveManifest')
      }
      return mod
    } catch (error) {
      failures.push(`${candidate}: ${error.message}`)
    }
  }
  throw new Error(`无法加载 DSH 插件安装器。${failures.join('; ')}`)
}

function packageFailure(label, result) {
  if (!result || typeof result !== 'object') return `${label}没有返回执行结果`
  const unmetParts = (Array.isArray(result.unmet) ? result.unmet : [result.unmet])
    .filter((item) => typeof item === 'string' && item.length > 0)
  const unmet = unmetParts.length > 0
  const incompatibleItems = Array.isArray(result.incompatible) ? result.incompatible : []
  const incompatible = incompatibleItems.length > 0
  if (result.exitCode === 0 && !result.timedOut && !unmet && !incompatible) return ''
  const details = []
  if (result.timedOut) details.push('执行超时')
  if (unmet) details.push(`包版本/身份不符 (${unmetParts.join(', ')})`)
  if (incompatible) {
    const items = incompatibleItems.map((item) => {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object') return String(item)
      const requirements = Array.isArray(item.requirements) ? item.requirements.join(' ') : item.requirements
      return [
        item.name, item.version, item.runtimeVersion ? `runtime ${item.runtimeVersion}` : '',
        requirements ? `requires ${requirements}` : '',
      ].filter(Boolean).join(' ') || '未知不兼容包'
    })
    details.push(`包不兼容 (${items.join('; ')})`)
  }
  let tail = String(result.output || result.stderr || '').trim().slice(-1200)
  tail = tail.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***:***@')
  if (result.logPath) details.push(`日志: ${result.logPath}`)
  return `${label}失败 (exit ${result.exitCode ?? 'unknown'}${details.length ? `; ${details.join('; ')}` : ''})${tail ? `\n${tail}` : ''}`
}

function readManifest(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`无法读取目标 profile 配置: ${error.message}`)
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (error) {
    throw new Error(`目标 profile 配置不是有效 JSON: ${error.message}`)
  }
  if (!plainObject(manifest)) throw new Error('目标 profile 配置不是对象')
  return manifest
}

async function setBundleSelection(operations, context, name, enabled) {
  const file = path.join(context.dir, 'package.json')
  const manifest = readManifest(file)
  const dsh = plainObject(manifest.dsh) ? manifest.dsh : {}
  const profile = plainObject(dsh.profile) ? dsh.profile : {}
  const current = Array.isArray(profile.bundles) ? profile.bundles : []
  const next = enabled ? [...new Set([...current, name])] : current.filter((item) => item !== name)
  if (next.length === current.length && next.every((item, index) => item === current[index])) {
    return { changed: false, application: 'applied' }
  }
  await operations.saveManifest(context.dir, {
    ...manifest,
    dsh: { ...dsh, profile: { ...profile, bundles: next } },
  })
  return { changed: true, application: 'applied' }
}

/**
 * Cold/external installer path: run DSH's pnpm command through its Electron
 * runtime, then update the bundle selection through the same manifest API.
 * No installer-generated file is copied from the source environment.
 */
export function createExternalPluginDriver(options = {}) {
  const profileDir = options.profileDir || process.env.DSH_PROFILE_DIR
  const profile = options.profile || process.env.DSH_PROFILE || (profileDir ? path.basename(profileDir) : '')
  const installDir = options.installDir || process.env.DSH_INSTALL_DIR
  if (!profileDir || !profile || !installDir) {
    throw new Error('外部插件安装需要 DSH_PROFILE、DSH_PROFILE_DIR 和 DSH_INSTALL_DIR')
  }
  const context = {
    profile,
    dir: path.resolve(profileDir),
    cwd: path.resolve(profileDir),
    installAnchor: path.resolve(installDir),
    ...(options.home ? { home: options.home } : {}),
  }
  // `operations` is an internal test seam: it replaces only the loader, so the
  // command arguments, exit-code handling and manifest updates stay exercised.
  let operationsPromise = options.operations ? Promise.resolve(options.operations) : null
  const operations = () => operationsPromise ||
    (operationsPromise = loadPluginOperations(installDir))
  const run = async (label, args, expected) => {
    const ops = await operations()
    fs.mkdirSync(context.dir, { recursive: true })
    const result = await ops.runPluginCommand(context, args, {
      command: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
      // Same captured, scrubbed profile-installer path as the running DSH
      // service: CLI inheritance would disable the idle timeout and expose
      // the parent's credentials to dependency lifecycle scripts.
      execution: 'service',
      outputBytes: 128 * 1024,
      idleTimeoutMs: options.idleTimeoutMs || 300000,
      activateNewBundles: false,
      ...(expected ? { expected } : {}),
      ...(typeof options.onOutput === 'function' ? { onOutput: options.onOutput } : {}),
    })
    const failure = packageFailure(label, result)
    if (failure) {
      const error = new Error(failure)
      error.result = result
      throw error
    }
    return result
  }
  return {
    async install(entry) {
      requireName(entry?.name)
      if (typeof entry.spec !== 'string' || !entry.spec) throw new Error(`插件 ${entry.name} 缺少安装规格`)
      if (typeof entry.version !== 'string' || !entry.version) throw new Error(`插件 ${entry.name} 缺少目标版本`)
      await run(`安装 ${entry.name}@${entry.version}`, ['add', entry.spec, '--save-exact'], {
        name: entry.name, version: entry.version,
      })
      const ops = await operations()
      const selection = await setBundleSelection(ops, context, entry.name, entry.enabled === true)
      return { changed: true, application: selection.application, version: entry.version }
    },
    async remove(name) {
      requireName(name)
      await run(`卸载 ${name}`, ['remove', name])
      const ops = await operations()
      await setBundleSelection(ops, context, name, false)
      return { changed: true, application: 'applied' }
    },
    async setEnabled(name, enabled) {
      requireName(name)
      const ops = await operations()
      return setBundleSelection(ops, context, name, enabled === true)
    },
  }
}
