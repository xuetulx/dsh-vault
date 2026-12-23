import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPowerShellJson } from './powershell.js'

export const ENVIRONMENT_SCHEMA = 'dsh-vault-environment/1'
export const ENVIRONMENT_RAW_SCHEMA = 'dsh-vault-environment-raw/1'

export const ENVIRONMENT_NAME_ALLOWLIST = Object.freeze([
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_CACHE', 'NPM_CONFIG_PREFIX',
  'PNPM_HOME', 'PNPM_STORE_DIR', 'COREPACK_HOME',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
])

const SENSITIVE_NAME_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|APIKEY|API_KEY|ACCESSKEY|ACCESS_KEY|PRIVATEKEY|PRIVATE_KEY|CREDENTIAL|CONNECTIONSTRING|COOKIE|SESSION|AUTH)/i
const SENSITIVE_VALUE_RE = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@)/i
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const PACKAGE_KEYS = Object.freeze({
  npm: Object.freeze(['registry', 'proxy', 'httpsProxy', 'cacheDir', 'prefix']),
  pnpm: Object.freeze(['registry', 'storeDir', 'cacheDir']),
})

const GIT_KEYS = Object.freeze(['core.autocrlf', 'core.eol', 'init.defaultBranch'])
const RUNTIME_NAMES = new Set(['node', 'dsh', 'powershell', 'git', 'npm', 'pnpm'])
const REQUIRED_RUNTIMES = new Set(['node', 'dsh', 'powershell'])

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

export function isSensitiveEnvironmentName(name) {
  return SENSITIVE_NAME_RE.test(String(name || ''))
}

export function isSensitiveEnvironmentValue(value) {
  const text = String(value ?? '')
  return SENSITIVE_VALUE_RE.test(text)
    || /[?&](token|access_token|key|api_key|secret|password|sig|signature|credential)=/i.test(text)
    || /\bBearer\s+[A-Za-z0-9._~+/-]+=*/i.test(text)
}

function safeText(value) {
  const text = String(value ?? '').trim()
  if (!text || text === 'null' || text === 'undefined') return ''
  return isSensitiveEnvironmentValue(text) ? '' : text
}

function normalizeAdditionalNames(names) {
  if (!Array.isArray(names)) return []
  return [...new Set(names
    .map((name) => String(name || '').trim().toUpperCase())
    .filter((name) => SAFE_ENV_NAME_RE.test(name) && !isSensitiveEnvironmentName(name)))]
}

function expandWindowsPath(value, environment) {
  let text = String(value || '')
  text = text.replace(/%([^%]+)%/g, (match, name) => {
    const upper = name.toUpperCase()
    if (Object.hasOwn(environment, upper)) return environment[upper]
    if (Object.hasOwn(process.env, name)) return process.env[name]
    if (Object.hasOwn(process.env, upper)) return process.env[upper]
    return match
  })
  return path.win32.normalize(text)
}

function sanitizeRuntimes(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((runtime) => runtime && RUNTIME_NAMES.has(String(runtime.name || '').toLowerCase()))
    .map((runtime) => {
      const name = String(runtime.name).toLowerCase()
      return {
        name,
        version: safeText(runtime.version),
        path: safeText(runtime.path),
        required: REQUIRED_RUNTIMES.has(name),
      }
    })
}

function sanitizePackageManagers(raw) {
  const result = { npm: {}, pnpm: {}, git: { credentialHelperPresent: false } }
  for (const manager of ['npm', 'pnpm']) {
    const source = raw?.[manager] || {}
    for (const key of PACKAGE_KEYS[manager]) {
      const value = safeText(source[key])
      if (value) result[manager][key] = value
    }
  }
  const git = raw?.git || {}
  for (const key of GIT_KEYS) {
    const value = safeText(git[key])
    if (value) result.git[key] = value
  }
  result.git.credentialHelperPresent = git.credentialHelperPresent === true
  return result
}

export function sanitizeEnvironmentManifest(raw, options = {}) {
  if (!raw || raw.schema !== ENVIRONMENT_RAW_SCHEMA) {
    throw new Error(`不支持的环境原始清单：${raw?.schema || 'missing'}`)
  }

  const additionalNames = normalizeAdditionalNames(options.additionalNames)
  const allowed = new Set([...ENVIRONMENT_NAME_ALLOWLIST, ...additionalNames])
  const environment = {}
  for (const [key, value] of Object.entries(process.env)) environment[key.toUpperCase()] = String(value)

  const exclusions = { environmentVariables: 0, pathEntries: 0, packageManagerValues: 0 }
  const userEnvironment = []
  for (const item of Array.isArray(raw.userEnvironment) ? raw.userEnvironment : []) {
    const name = String(item?.name || '').trim()
    const value = String(item?.value ?? '')
    if (!SAFE_ENV_NAME_RE.test(name) || isSensitiveEnvironmentName(name) || !allowed.has(name.toUpperCase())) {
      exclusions.environmentVariables += 1
      continue
    }
    if (isSensitiveEnvironmentValue(value)) {
      exclusions.environmentVariables += 1
      continue
    }
    environment[name.toUpperCase()] = value
    userEnvironment.push({ name: name.toUpperCase(), value })
  }

  const pathEntries = []
  const seenPaths = new Set()
  for (const entry of Array.isArray(raw.pathEntries) ? raw.pathEntries : []) {
    const display = String(entry || '').trim()
    if (!display) continue
    if (isSensitiveEnvironmentValue(display)) {
      exclusions.pathEntries += 1
      continue
    }
    const expanded = expandWindowsPath(display, environment)
    if (isSensitiveEnvironmentValue(expanded)) {
      exclusions.pathEntries += 1
      continue
    }
    const key = expanded.toLowerCase()
    if (seenPaths.has(key)) continue
    seenPaths.add(key)
    pathEntries.push({ value: display, expanded })
  }

  const packageManagers = sanitizePackageManagers(raw.packageManagers)
  for (const manager of ['npm', 'pnpm']) {
    for (const key of PACKAGE_KEYS[manager]) {
      if (safeText(raw.packageManagers?.[manager]?.[key]) === '' && raw.packageManagers?.[manager]?.[key]) {
        exclusions.packageManagerValues += 1
      }
    }
  }

  const manifest = {
    schema: ENVIRONMENT_SCHEMA,
    collectedAt: options.now || new Date().toISOString(),
    platform: 'win32',
    arch: safeText(raw.arch),
    computerName: safeText(raw.computerName),
    userName: safeText(raw.userName),
    dshHome: safeText(raw.dshHome),
    powershellVersion: safeText(raw.powershellVersion),
    pathEntries,
    userEnvironment,
    packageManagers,
    runtimes: sanitizeRuntimes(raw.runtimes),
    pathMappings: raw.dshHome ? [{
      id: 'dsh-home',
      source: String(raw.dshHome),
      target: '',
      status: 'resolve-on-target',
    }] : [],
    exclusions,
  }
  manifest.manifestHash = hashCanonical(manifest)
  return manifest
}

export function validateEnvironmentManifest(value) {
  if (!value || value.schema !== ENVIRONMENT_SCHEMA) {
    throw new Error(`不支持的环境清单：${value?.schema || 'missing'}`)
  }
  if (!Array.isArray(value.userEnvironment) || !Array.isArray(value.pathEntries) || !Array.isArray(value.runtimes)) {
    throw new Error('环境清单结构不完整')
  }
  for (const item of value.userEnvironment) {
    if (!SAFE_ENV_NAME_RE.test(item.name) || isSensitiveEnvironmentName(item.name)) {
      throw new Error(`环境清单包含不安全变量名：${item.name}`)
    }
    if (isSensitiveEnvironmentValue(item.value)) {
      throw new Error(`环境清单包含敏感值：${item.name}`)
    }
  }
  for (const entry of value.pathEntries) {
    if (typeof entry.value !== 'string' || typeof entry.expanded !== 'string') {
      throw new Error('环境清单 PATH 条目无效')
    }
    if (isSensitiveEnvironmentValue(entry.value) || isSensitiveEnvironmentValue(entry.expanded)) {
      throw new Error('环境清单 PATH 条目包含敏感值')
    }
  }
  for (const mapping of Array.isArray(value.pathMappings) ? value.pathMappings : []) {
    if (mapping.id !== 'dsh-home' || typeof mapping.source !== 'string' || typeof mapping.target !== 'string') {
      throw new Error('环境清单路径映射无效')
    }
  }
  const { manifestHash, ...withoutHash } = value
  const expected = hashCanonical(withoutHash)
  if (manifestHash && manifestHash !== expected) {
    throw new Error('环境清单哈希不匹配')
  }
  return value
}

export async function collectEnvironment(options = {}) {
  if (process.platform !== 'win32') {
    throw new Error('环境收集仅支持 Windows')
  }
  const defaultScript = fileURLToPath(new URL('../scripts/collect-environment.ps1', import.meta.url))
  const scriptPath = options.scriptPath || defaultScript
  const additionalNames = normalizeAdditionalNames(options.additionalNames)
  const raw = await (options.run || runPowerShellJson)(scriptPath, [
    '-AdditionalNamesJson', JSON.stringify(additionalNames),
    '-DshExecutablePath', options.dshExecutablePath || process.execPath,
  ], { timeoutMs: options.timeoutMs || 30_000 })
  return sanitizeEnvironmentManifest(raw, { now: options.now, additionalNames })
}

export async function collectCurrentEnvironmentBestEffort(options = {}) {
  if (process.platform !== 'win32') return null
  try {
    return await collectEnvironment(options)
  } catch {
    return null
  }
}
