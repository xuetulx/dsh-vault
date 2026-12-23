/**
 * Runtime home resolution.
 *
 * A vault manifest records where each file lived on the machine that produced
 * it (`manifest.homes[].source`). Those paths are provenance only: a restore
 * must target the DSH instance that is running now, never the old machine's
 * layout. This module is the single place that decides which directories to
 * pack and where a restore writes.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { requireHome } from './paths.js'

export function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Expand a bare `~`, `~/...`, or `~\...`; leave every other form untouched. */
function expandTilde(raw) {
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2))
  return raw
}

/** Compare two paths the way the current platform's filesystem does. */
export function samePath(a, b) {
  const na = path.resolve(a)
  const nb = path.resolve(b)
  return process.platform === 'win32'
    ? na.toLowerCase() === nb.toLowerCase()
    : na === nb
}

/**
 * The config root of the DSH process that is running this plugin.
 *
 * Precedence mirrors the harness itself: an explicit DSH_HOME, then the
 * legacy DSH_PROCESS_HOME override, then the default `~/.dsh`. Only a path
 * that currently exists as a directory is accepted, so a stale environment
 * value cannot silently point the restore at a path from another machine.
 */
export function resolveCurrentDshHome(env = process.env) {
  const candidates = [
    env.DSH_HOME,
    env.DSH_PROCESS_HOME,
    path.join(os.homedir(), '.dsh'),
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    const abs = path.resolve(expandTilde(candidate.trim()))
    if (isDirectory(abs)) return abs
  }
  throw new Error(
    '无法定位当前运行的 DSH 配置目录：DSH_HOME 未指向现有目录，且 ~/.dsh 不存在',
  )
}

/**
 * Directories to pack.
 *
 * Explicit plugin config wins only when it names an existing directory (the
 * legacy two-home layout); otherwise the live DSH home is used. Identical
 * paths collapse into one entry so the same tree is never packed twice.
 */
export function resolveSourceHomes(config = {}) {
  const homes = []
  const add = (input, label, role) => {
    if (typeof input !== 'string' || input.trim() === '') return
    const abs = path.resolve(expandTilde(input.trim()))
    if (!isDirectory(abs)) return
    if (homes.some((home) => samePath(home.path, abs))) return
    homes.push({ path: abs, label, role })
  }
  add(config.processHome, 'process-home', 'process')
  add(config.userHome, 'user-home', 'user')
  if (homes.length === 0) {
    homes.push({
      path: resolveCurrentDshHome(),
      label: 'current-dsh-home',
      role: 'process',
    })
  }
  return homes
}

/**
 * Where a restore writes.
 *
 * Both roles map to the live DSH home by default: current DSH releases have a
 * single config root, so process-home and user-home content are merged there
 * (process-home wins on the same relative path; see lib/install.js). Explicit
 * tool arguments remain available as deliberate overrides, but a path
 * remembered by the vault is never used.
 */
export function resolveRestoreTargets(overrides = {}) {
  const live = resolveCurrentDshHome()
  const processHome = overrides.processHome
    ? requireHome(overrides.processHome, 'targetProcessHome')
    : live
  const userHome = overrides.userHome
    ? requireHome(overrides.userHome, 'targetUserHome')
    : live
  return { process: processHome, user: userHome }
}
