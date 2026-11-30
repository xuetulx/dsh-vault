/**
 * Persisted UI preferences for dsh-config-vault (backup output directory).
 * Stored next to the plugin source so a workspace-write install needs no
 * access outside the workspace. Plugin config (from the profile) still wins.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const SETTINGS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '.settings.json',
)

export function settingsPath() {
  return SETTINGS_PATH
}

export function readSettings() {
  try {
    if (!fs.existsSync(SETTINGS_PATH)) return {}
    const data = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

export function writeSettings(patch) {
  const next = { ...readSettings(), ...(patch || {}) }
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2), 'utf8')
  return next
}

/** Effective backup directory: explicit UI preference > plugin config > temp. */
export function effectiveOutputDir(config) {
  const pref = readSettings().outputDir
  if (typeof pref === 'string' && path.isAbsolute(pref) && fs.existsSync(pref) && fs.statSync(pref).isDirectory()) {
    return pref
  }
  if (config?.outputDir && path.isAbsolute(config.outputDir) && fs.existsSync(config.outputDir)) {
    return config.outputDir
  }
  return path.join(os.tmpdir(), 'dsh-config-vault')
}
