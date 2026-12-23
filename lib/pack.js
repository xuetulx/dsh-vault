/**
 * Vault packing core: walk one or more DSH homes, skip credentials and
 * transient directories, stream everything into a ZIP, and emit a manifest
 * the installer reads to reproduce the exact file set.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isExcluded, exclusionRulesForManifest } from './exclude.js'
import { collectEnvironment } from './environment-collect.js'
import {
  collectPluginCatalog,
  isManagedProfileDirectory,
  isManagedProfileFile,
} from './plugin-catalog.js'
import { ZipWriter } from './zip.js'

// Never pack VCS or transient directories. The active profile's node_modules
// is excluded separately: vaults catalog plugins and let DSH reinstall them.
// Symlinks are skipped implicitly (not isDirectory/isFile).
const SKIP_DIR_NAMES = new Set(['.git', 'temp', 'tmp'])

function toPosix(p) {
  return p.split(path.sep).join('/')
}

/** Collect every file under root that is not excluded, as {abs, rel, size}. */
export function collectFiles(root, filter = null) {
  const files = []
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name)
      const rel = toPosix(path.relative(root, abs))
      if (filter && filter(rel, e.isDirectory())) continue
      if (isExcluded(rel, e.name, e.isDirectory() || e.isSymbolicLink())) continue
      if (e.isDirectory()) {
        if (SKIP_DIR_NAMES.has(e.name.toLowerCase())) continue
        walk(abs)
      } else if (e.isFile()) {
        let size = 0
        try {
          size = fs.statSync(abs).size
        } catch {
          /* file vanished mid-walk */
        }
        files.push({ abs, rel, size })
      }
    }
  }
  walk(root)
  return files
}

function activeProfileSource(opts, homes) {
  const configuredDir = opts.profileDir || process.env.DSH_PROFILE_DIR
  let profile = opts.profile || process.env.DSH_PROFILE ||
    (configuredDir ? path.basename(path.resolve(configuredDir)) : '')
  let profileDir = configuredDir ? path.resolve(configuredDir) : ''
  if (!profileDir && profile) {
    for (const home of homes) {
      const candidate = path.join(path.resolve(home.path), 'profiles', profile)
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        profileDir = candidate
        break
      }
    }
  }
  if (!profileDir || !fs.existsSync(path.join(profileDir, 'package.json'))) return null
  for (const home of homes) {
    const rel = path.relative(path.resolve(home.path), profileDir)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return { profile, profileDir, home, prefix: rel ? toPosix(rel) : '' }
    }
  }
  return null
}

function entryPrefix(home) {
  // Approved layout: homes/process-home and homes/user-home.
  return home.role === 'process' ? 'homes/process-home' : 'homes/user-home'
}

/**
 * @param {{outputDir:string, homes:Array<{path:string,label:string,role:'process'|'user'}>,
 *          installerPath?:string, now?:string, level?:number, onProgress?:(e:object)=>void}} opts
 */
export async function packVault(opts) {
  const {
    outputDir,
    homes,
    level = 1,
    onProgress = () => {},
    includeEnvironment = true,
    additionalEnvironmentNames = [],
    environmentScriptPath = fileURLToPath(new URL('../scripts/collect-environment.ps1', import.meta.url)),
    environmentAdapterPath = fileURLToPath(new URL('../scripts/adapt-environment.ps1', import.meta.url)),
    environmentPlannerPath = fileURLToPath(new URL('../scripts/environment-plan.ps1', import.meta.url)),
    collectEnvironmentFn = collectEnvironment,
    platform = process.platform,
  } = opts
  const now = opts.now || new Date().toISOString()
  const stamp = now.replace(/[:.]/g, '-')
  const zipPath = path.join(outputDir, `dsh-config-vault-${stamp}.zip`)
  const manifestPath = path.join(outputDir, `dsh-config-vault-${stamp}.manifest.json`)
  const activeProfile = activeProfileSource(opts, homes)
  const pluginCatalog = activeProfile ? collectPluginCatalog({
    profileDir: activeProfile.profileDir,
    profile: activeProfile.profile,
  }) : null

  let environmentManifest = null
  if (includeEnvironment && platform === 'win32') {
    environmentManifest = await collectEnvironmentFn({
      scriptPath: environmentScriptPath,
      additionalNames: additionalEnvironmentNames,
    })
    onProgress({ phase: 'environment', manifestHash: environmentManifest.manifestHash })
  }

  const out = fs.createWriteStream(zipPath)
  const zip = new ZipWriter(out, { level })

  const manifest = {
    format: 'dsh-config-vault/1',
    createdAt: now,
    generator: 'dsh-config-vault plugin',
    homes: [],
    exclusionRules: exclusionRulesForManifest(),
    notes: [
      'Credentials are excluded by filename; review the vault before sharing.',
      'Session, browser, credential, and keychain state is excluded by default.',
      'homes[] is ordered by priority: process-home is first and wins on entry-name conflicts.',
    ],
    files: [],
    ...(pluginCatalog ? { plugins: pluginCatalog } : {}),
  }

  const conflicts = []
  const skippedFiles = [] // locked / unreadable files
  const seen = new Set() // zip entry name
  let totalBytes = 0

  for (const home of homes) {
    const managed = activeProfile && activeProfile.home === home ? activeProfile : null
    const files = collectFiles(home.path, managed ? (rel, isDir) => (
      isDir ? isManagedProfileDirectory(rel, managed.profile, managed.prefix)
        : isManagedProfileFile(rel, managed.profile, managed.prefix)
    ) : null)
    const prefix = entryPrefix(home)
    manifest.homes.push({
      label: home.label,
      role: home.role,
      source: home.path,
      fileCount: files.length,
      zipPrefix: prefix,
    })
    onProgress({ phase: 'scan', home: home.label, fileCount: files.length })

    // Explicit directory entries preserve empty directories on restore.
    const dirs = new Set()
    for (const f of files) {
      const parts = f.rel.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
    }
    for (const d of [...dirs].sort()) {
      await zip.addBuffer(`${prefix}/${d}/`, Buffer.alloc(0))
    }

    for (const f of files) {
      const entry = `${prefix}/${f.rel}`
      if (seen.has(entry)) {
        conflicts.push(entry)
        continue
      }
      // Read the whole file up front. A live DSH home can hold files open
      // (EBUSY/EPERM); reading into a buffer lets us skip just that file
      // instead of aborting the entire 50k-file archive mid-stream.
      let data
      try {
        data = fs.readFileSync(f.abs)
      } catch (e) {
        skippedFiles.push({ entry, rel: f.rel, home: home.label, error: e.code || e.message })
        onProgress({ phase: 'skip', entry, error: e.code || e.message })
        continue
      }
      seen.add(entry)
      const sha256 = createHash('sha256').update(data).digest('hex')
      await zip.addBuffer(entry, data)
      manifest.files.push({
        entry,
        targetRole: home.role, // 'process' | 'user'
        rel: f.rel,
        size: data.length,
        sha256,
      })
      totalBytes += data.length
      onProgress({ phase: 'file', entry, size: data.length, totalBytes })
    }
  }

  manifest.conflicts = conflicts
  manifest.skippedFiles = skippedFiles
  manifest.totalBytes = totalBytes
  manifest.fileCount = manifest.files.length
  if (pluginCatalog) {
    manifest.notes.push(
      `Plugin catalog remembered for profile ${pluginCatalog.profile}; installer-managed files were excluded.`,
    )
  }

  // Embed the self-contained installer so the zip is one-click installable on
  // a fresh machine that has no plugin installed.
  if (opts.installerPath && fs.existsSync(opts.installerPath)) {
    await zip.addBuffer('install.ps1', fs.readFileSync(opts.installerPath))
    manifest.installer = 'install.ps1'
    onProgress({ phase: 'installer', entry: 'install.ps1' })
  }

  if (environmentManifest) {
    manifest.environment = {
      schema: environmentManifest.schema,
      manifestHash: environmentManifest.manifestHash,
      collectedAt: environmentManifest.collectedAt,
    }
    await zip.addBuffer(
      'environment/manifest.json',
      Buffer.from(`${JSON.stringify(environmentManifest, null, 2)}\n`, 'utf8'),
    )
    await zip.addBuffer('environment/collect-environment.ps1', fs.readFileSync(environmentScriptPath))
    await zip.addBuffer('environment/adapt-environment.ps1', fs.readFileSync(environmentAdapterPath))
    await zip.addBuffer('environment/environment-plan.ps1', fs.readFileSync(environmentPlannerPath))
    await zip.addBuffer('environment/README.md', Buffer.from(environmentReadme(), 'utf8'))
    onProgress({ phase: 'environment', entry: 'environment/manifest.json' })
  } else {
    manifest.notes.push(
      includeEnvironment
        ? 'Environment manifest omitted because this platform is not Windows.'
        : 'Environment manifest omitted by request.',
    )
  }

  await zip.addBuffer('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'))
  await zip.close()
  out.end()
  await new Promise((resolve, reject) => {
    if (out.closed || out.writableFinished) return resolve()
    out.on('finish', resolve)
    out.on('error', reject)
  })
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return { zipPath, manifestPath, manifest }
}

export function environmentReadme() {
  return [
    '# Environment synchronization',
    '',
    'This directory contains a sanitized Windows user-environment manifest and the',
    'matching adapter script. Secrets, session state, browser state, and keychains',
    'are not collected.',
    '',
    'Review `manifest.json` before applying anything. PATH entries and file path',
    'rewrites are previewed separately; applying changes requires explicit',
    'confirmation and writes a rollback record.',
    '',
  ].join('\n')
}
