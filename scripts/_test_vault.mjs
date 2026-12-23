import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { packVault } from '../lib/pack.js'
import { previewInstall, applyInstall } from '../lib/install.js'
import { resolveCurrentDshHome, resolveRestoreTargets, resolveSourceHomes } from '../lib/homes.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-'))
const srcProcess = path.join(root, 'src-process')
const srcUser = path.join(root, 'src-user')
const outDir = path.join(root, 'out')
const tgtProcess = path.join(root, 'tgt-process')
const tgtUser = path.join(root, 'tgt-user')
const tgtLive = path.join(root, 'tgt-live')
const backups = path.join(root, 'backups')
for (const d of [srcProcess, srcUser, outDir, tgtProcess, tgtUser, tgtLive, backups]) fs.mkdirSync(d, { recursive: true })

// Source homes: normal config, credentials and session state must NOT be packed.
fs.writeFileSync(path.join(srcProcess, 'settings.yaml'), 'mode: new\n')
fs.writeFileSync(path.join(srcProcess, 'shared.json'), '{"v":"process"}\n')
fs.writeFileSync(path.join(srcProcess, '.credentials.yaml'), 'SECRET-SOURCE-SHOULD-NOT-PACK')
fs.mkdirSync(path.join(srcProcess, 'sessions'))
fs.writeFileSync(path.join(srcProcess, 'sessions', 'chat.json'), '{"role":"user"}')
fs.mkdirSync(path.join(srcProcess, 'electron-user-data', 'Network'), { recursive: true })
fs.writeFileSync(path.join(srcProcess, 'electron-user-data', 'Network', 'Cookies'), 'BROWSER-STATE-MUST-NOT-PACK')
fs.writeFileSync(path.join(srcUser, 'skill.md'), '# new skill\n')
fs.writeFileSync(path.join(srcUser, 'shared.json'), '{"v":"user"}\n')
fs.writeFileSync(path.join(srcUser, 'token.txt'), 'SECRET-TOKEN-SHOULD-NOT-PACK')

// Target homes: differing file, extra file, and a credential that must be preserved
fs.writeFileSync(path.join(tgtProcess, 'settings.yaml'), 'mode: old\n')
fs.writeFileSync(path.join(tgtProcess, 'extra-old.txt'), 'EXTRA-SHOULD-BE-DELETED')
fs.writeFileSync(path.join(tgtProcess, '.credentials.yaml'), 'SECRET-TARGET-MUST-REMAIN')
fs.writeFileSync(path.join(tgtUser, 'token.txt'), 'SECRET-TARGET-TOKEN-MUST-REMAIN')
fs.mkdirSync(path.join(tgtProcess, 'electron-user-data', 'Network'), { recursive: true })
fs.writeFileSync(path.join(tgtProcess, 'electron-user-data', 'Network', 'Cookies'), 'BROWSER-STATE-MUST-REMAIN')

// A live single-home target with a file that exists only in the new environment.
fs.writeFileSync(path.join(tgtLive, 'live-only.txt'), 'KEEP-ME')

const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAIL: ' + msg); console.log('PASS ' + msg) }

// --- Pack ---
const result = await packVault({
  outputDir: outDir,
  homes: [
    { path: srcProcess, label: 'process-home', role: 'process' },
    { path: srcUser, label: 'user-home', role: 'user' },
  ],
  installerPath: path.join(here, 'install.ps1'),
  level: 1,
  includeEnvironment: false,
})
assert(fs.existsSync(result.zipPath), 'zip created')
const mf = result.manifest
assert(mf.fileCount === 4, `manifest fileCount=4 (got ${mf.fileCount})`)
const entries = mf.files.map((f) => f.entry)
assert(!entries.some((e) => e.includes('.credentials.yaml')), 'source credential excluded from vault')
assert(!entries.some((e) => e.endsWith('token.txt')), 'source token excluded from vault')
assert(!entries.some((e) => e.includes('sessions/chat.json')), 'sessions excluded')
assert(!entries.some((e) => e.includes('electron-user-data/Network/Cookies')), 'nested browser state excluded')
assert(mf.homes.every((h) => path.isAbsolute(h.source)), 'manifest records absolute source paths')

// --- Verify zip integrity via the pure-Node reader ---
import { listZip } from '../lib/unzip.js'
const listing = listZip(result.zipPath).map((e) => e.name)
assert(listing.includes('manifest.json'), 'zip contains manifest.json')
assert(listing.includes('install.ps1'), 'zip embeds self-contained installer')
assert(listing.includes('homes/process-home/settings.yaml'), 'zip contains homes/process-home/settings.yaml')
assert(!listing.some((e) => e.includes('.credentials.yaml')), 'zip has no credential file')
assert(!listing.some((e) => e.includes('electron-user-data/Network/Cookies')), 'zip has no browser state')

// --- Preview (zero writes), separate legacy homes, exact sync ---
const work = path.join(root, 'work')
fs.mkdirSync(work, { recursive: true })
const plan = previewInstall({
  zipPath: result.zipPath,
  workDir: work,
  targetHomes: { process: tgtProcess, user: tgtUser },
  keepExtras: false,
})
assert(plan.summary.overwrite >= 1, `preview has overwrite (got ${plan.summary.overwrite})`)
assert(plan.summary.delete >= 1, `preview has delete (got ${plan.summary.delete})`)
assert(plan.summary.create >= 2, `preview has create (got ${plan.summary.create})`)
assert(fs.readFileSync(path.join(tgtProcess, 'settings.yaml'), 'utf8') === 'mode: old\n', 'preview did not write target')

// --- Apply exact sync ---
const applied = await applyInstall(plan, { confirm: true, expectedHandle: plan.handle, backupRoot: backups })
assert(applied.errors.length === 0, 'apply had no errors')
assert(applied.backups.length === 2, `two pre-backup zips created (got ${applied.backups.length})`)
assert(fs.readFileSync(path.join(tgtProcess, 'settings.yaml'), 'utf8') === 'mode: new\n', 'differing file overwritten')
assert(!fs.existsSync(path.join(tgtProcess, 'extra-old.txt')), 'extra file deleted in exact sync')
assert(fs.readFileSync(path.join(tgtProcess, '.credentials.yaml'), 'utf8') === 'SECRET-TARGET-MUST-REMAIN', 'target credential preserved')
assert(fs.readFileSync(path.join(tgtUser, 'token.txt'), 'utf8') === 'SECRET-TARGET-TOKEN-MUST-REMAIN', 'target token preserved')
assert(fs.readFileSync(path.join(tgtProcess, 'electron-user-data', 'Network', 'Cookies'), 'utf8') === 'BROWSER-STATE-MUST-REMAIN', 'target browser state preserved')
assert(!fs.existsSync(path.join(tgtProcess, 'sessions', 'chat.json')), 'session state not restored')
assert(fs.existsSync(applied.reportPath), 'restore-report.json written')
assert(JSON.parse(fs.readFileSync(applied.reportPath, 'utf8')).sourceHomes.length === 2, 'report keeps sources as provenance only')

// --- Handle guard ---
let guardFailed = false
try { await applyInstall(plan, { confirm: true, expectedHandle: 'wrong-handle', backupRoot: backups }) } catch { guardFailed = true }
assert(guardFailed, 'wrong preview handle rejected')

// --- Relocation: both vault roles merge into the CURRENT single DSH home ---
const relocWork = path.join(root, 'work-reloc')
fs.mkdirSync(relocWork, { recursive: true })
const reloc = previewInstall({
  zipPath: result.zipPath,
  workDir: relocWork,
  targetHomes: { process: tgtLive, user: tgtLive },
  // keepExtras omitted on purpose: overlay is the default for a restore
})
assert(reloc.targetHomes.process === tgtLive && reloc.targetHomes.user === tgtLive, 'both roles map to the live home')
assert(reloc.actions.every((a) => a.target.toLowerCase().startsWith(tgtLive.toLowerCase() + path.sep)), 'no planned action escapes the live home')
assert(reloc.actions.filter((a) => a.rel === 'shared.json').length === 1, 'overlapping process/user entries collapse to one target action')
assert(reloc.summary.skippedConflict >= 1, 'process-home wins overlapping entries')
assert(reloc.actions.every((a) => a.action !== 'delete'), 'default restore keeps current extras')

const appliedReloc = await applyInstall(reloc, { confirm: true, expectedHandle: reloc.handle, backupRoot: backups })
assert(appliedReloc.errors.length === 0, 'relocated apply had no errors')
assert(appliedReloc.backups.length === 1, `merged live home backed up once (got ${appliedReloc.backups.length})`)
assert(fs.readFileSync(path.join(tgtLive, 'live-only.txt'), 'utf8') === 'KEEP-ME', 'current-only file preserved by default')
assert(fs.readFileSync(path.join(tgtLive, 'shared.json'), 'utf8') === '{"v":"process"}\n', 'process-home wins the merged content conflict')
assert(fs.readFileSync(path.join(tgtLive, 'settings.yaml'), 'utf8') === 'mode: new\n', 'config loaded into the live home')
assert(fs.existsSync(path.join(tgtLive, 'skill.md')), 'user-home content loaded into the live home')
assert(!fs.existsSync(path.join(tgtLive, 'sessions', 'chat.json')), 'sessions not loaded into the live home')

// --- Runtime resolution uses DSH_HOME, never vault sources ---
const savedDshHome = process.env.DSH_HOME
process.env.DSH_HOME = tgtLive
try {
  assert(resolveCurrentDshHome() === path.resolve(tgtLive), 'DSH_HOME resolves to the running home')
  const liveTargets = resolveRestoreTargets()
  assert(liveTargets.process === path.resolve(tgtLive), 'process target defaults to current DSH_HOME')
  assert(liveTargets.user === path.resolve(tgtLive), 'user target defaults to current DSH_HOME')
  const liveSources = resolveSourceHomes({})
  assert(liveSources.length === 1 && liveSources[0].path === path.resolve(tgtLive), 'pack source falls back to current DSH_HOME')
} finally {
  if (savedDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedDshHome
}

const explicit = resolveRestoreTargets({ processHome: tgtProcess, userHome: tgtUser })
assert(explicit.process === path.resolve(tgtProcess) && explicit.user === path.resolve(tgtUser), 'explicit target overrides still work')

// --- Source files with credential-like names must be packed (root-cause regression) ---
const srcProcess2 = path.join(root, 'src-process-2')
fs.mkdirSync(path.join(srcProcess2, 'lib'), { recursive: true })
fs.writeFileSync(path.join(srcProcess2, 'lib', 'token-count.js'), 'export const estimateTokens = () => 0\n')
fs.writeFileSync(path.join(srcProcess2, 'lib', 'token_store.js'), 'export class TokenStore {}\n')
fs.writeFileSync(path.join(srcProcess2, 'token.yaml'), 'SECRET-SHOULD-STILL-EXCLUDE\n')
fs.mkdirSync(path.join(srcProcess2, 'node_modules', 'example', 'sessions'), { recursive: true })
fs.writeFileSync(path.join(srcProcess2, 'node_modules', 'example', 'sessions', 'index.js'), 'export const source = true\\n')
const srcResult = await packVault({
  outputDir: outDir,
  homes: [{ path: srcProcess2, label: 'process-home', role: 'process' }],
  installerPath: path.join(here, 'install.ps1'),
  level: 1,
  includeEnvironment: false,
})
const srcEntries = srcResult.manifest.files.map((f) => f.entry)
assert(srcEntries.some((e) => e.endsWith('token-count.js')), 'token-count.js source packed (was wrongly excluded before)')
assert(srcEntries.some((e) => e.endsWith('token_store.js')), 'token_store.js source packed')
assert(!srcEntries.some((e) => e.endsWith('token.yaml')), 'real token.yaml credential still excluded')

assert(srcEntries.some((e) => e.endsWith('node_modules/example/sessions/index.js')), 'dependency source sessions directory still packed')

// --- Preview comparison metadata + onDiff policies ---
const cmpTgt = path.join(root, 'cmp-tgt')
fs.mkdirSync(cmpTgt, { recursive: true })
// settings.yaml in vault is 'mode: new\n'; make target carry IDENTICAL bytes
fs.writeFileSync(path.join(cmpTgt, 'settings.yaml'), 'mode: new\n')
const cmpWork = path.join(root, 'cmp-work')
fs.mkdirSync(cmpWork, { recursive: true })
const cmpPlan = previewInstall({
  zipPath: result.zipPath,
  workDir: cmpWork,
  targetHomes: { process: cmpTgt, user: cmpTgt },
  keepExtras: true,
  onDiff: 'delete',
})
const settingsAction = cmpPlan.actions.find((a) => a.rel === 'settings.yaml')
assert(settingsAction && settingsAction.action === 'unchanged', 'identical file is skipped as unchanged in preview')
assert(settingsAction.comparison && settingsAction.comparison.isLatest === true, 'comparison reports isLatest for identical data')
assert(settingsAction.comparison.status === 'identical', 'comparison status=identical')
const sharedAction = cmpPlan.actions.find((a) => a.rel === 'shared.json')
assert(sharedAction && sharedAction.action === 'create', 'missing file planned as create')
assert(sharedAction.comparison.status === 'missing-in-target', 'comparison status=missing-in-target')

// onDiff=delete: a DIFFERENT file in both vault and target is planned for delete, not overwrite
const diffTgt = path.join(root, 'diff-tgt')
fs.mkdirSync(diffTgt, { recursive: true })
fs.writeFileSync(path.join(diffTgt, 'settings.yaml'), 'mode: TOTALLY-DIFFERENT\n')
const delWork = path.join(root, 'del-work')
fs.mkdirSync(delWork, { recursive: true })
const delPlan = previewInstall({
  zipPath: result.zipPath, workDir: delWork,
  targetHomes: { process: diffTgt, user: diffTgt }, keepExtras: true, onDiff: 'delete',
})
const delAction = delPlan.actions.find((a) => a.rel === 'settings.yaml')
assert(delAction && delAction.action === 'delete', 'onDiff=delete plans differing file as delete')
assert(delAction.comparison.status === 'different' && delAction.comparison.onDiff === 'delete', 'comparison records different + onDiff policy')

// onDiff=skip: differing file planned as skip-diff and NOT applied
const skipTgt = path.join(root, 'skip-tgt')
fs.mkdirSync(skipTgt, { recursive: true })
fs.writeFileSync(path.join(skipTgt, 'settings.yaml'), 'mode: KEEP-MINE\n')
const skipWork = path.join(root, 'skip-work')
fs.mkdirSync(skipWork, { recursive: true })
const skipPlan = previewInstall({
  zipPath: result.zipPath, workDir: skipWork,
  targetHomes: { process: skipTgt, user: skipTgt }, keepExtras: true, onDiff: 'skip',
})
const skipAction = skipPlan.actions.find((a) => a.rel === 'settings.yaml')
assert(skipAction && skipAction.action === 'skip-diff', 'onDiff=skip plans differing file as skip-diff')
const skipApplied = await applyInstall(skipPlan, { confirm: true, expectedHandle: skipPlan.handle, backupRoot: backups })
assert(skipApplied.errors.length === 0, 'onDiff=skip apply had no errors')
assert(fs.readFileSync(path.join(skipTgt, 'settings.yaml'), 'utf8') === 'mode: KEEP-MINE\n', 'onDiff=skip leaves differing target file untouched')
assert(skipApplied.applied === skipPlan.actions.filter((a) => a.action !== 'skip-diff' && a.action !== 'unchanged').length, 'skip-diff actions are not counted as applied')
assert(skipPlan.summary['skip-diff'] === 1, 'skip-diff counted exactly once in summary')

console.log('\nALL TESTS PASSED')
console.log('temp root:', root)
