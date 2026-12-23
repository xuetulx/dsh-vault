/**
 * Host-side HTTP routes for the dsh-config-vault settings page.
 *
 * Registered on `ctx.get('webServer')` so the browser half (client.js) can
 * call them via same-origin fetch — the same transport dsh-config-manager
 * uses. Every destructive operation is preview-then-confirm; no route ever
 * takes an arbitrary target path from the browser, only the persisted backup
 * directory and the running DSH's own config root.
 *
 * Restore targets are resolved from the LIVE DSH environment at request time.
 * `manifest.homes[].source` is shown as provenance only and is never used to
 * choose a write target.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { requireOutputDir } from './paths.js'
import { readSettings, writeSettings, settingsPath, effectiveOutputDir } from './settings.js'
import { packVault } from './pack.js'
import { previewInstall, applyInstall } from './install.js'
import { resolveCurrentDshHome, resolveRestoreTargets, resolveSourceHomes } from './homes.js'
import { collectCurrentEnvironmentBestEffort, collectEnvironment } from './environment-collect.js'

const BASE = '/api/dsh-config-vault'

function writeJson(res, status, body) {
  const text = JSON.stringify(body, null, 2)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('请求体必须是 JSON 对象')
  }
  return value
}

function describeTargets(targetHomes) {
  return Object.entries(targetHomes).map(([role, home]) => ({
    role,
    label: role === 'process' ? 'process-home' : 'user-home',
    path: home,
  }))
}

/**
 * Build the JSON + .cmd pair that starts the visible console installer.
 *
 * The console window must outlive DSH. On Windows it is started through
 * Explorer (ShellExecute), so it is not a child in DSH's process tree and is
 * not killed when DSH exits. A direct `cmd /c start` fallback is kept for
 * environments where Explorer cannot be spawned.
 */
function buildExternalLaunch(plan, backupRoot, installerPath, environmentActions = []) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const wrapper = path.join(path.dirname(installerPath), 'install-console.ps1')
  if (!fs.existsSync(wrapper)) throw new Error('缺少外部安装脚本 scripts/install-console.ps1')

  const zipPath = plan.zipPath && path.resolve(plan.zipPath)
  if (!zipPath || !fs.existsSync(zipPath)) throw new Error('vault zip 已不存在，请重新预览')
  if (!plan.targetHomes || !plan.targetHomes.process || !plan.targetHomes.user) {
    throw new Error('预览计划缺少目标目录，请重新预览')
  }

  const dshExe = process.execPath
  const desktop = !!process.versions.electron && !process.defaultApp && fs.existsSync(dshExe)
  const scriptsDir = path.dirname(installerPath)
  const logPath = path.join(backupRoot, `install-console-${stamp}.log`)
  const cfg = {
    createdAt: new Date().toISOString(),
    zipPath,
    targetProcessHome: plan.targetHomes.process,
    targetUserHome: plan.targetHomes.user,
    keepExtras: plan.keepExtras !== false,
    onDiff: plan.onDiff || 'overwrite',
    backupDir: backupRoot,
    environmentActions,
    installScript: installerPath,
    // Prefer the Node core for long-path extraction; install.ps1 stays as a
    // fallback for environments where the DSH executable cannot run as Node.
    nodeExe: dshExe,
    nodeScript: path.join(scriptsDir, 'install-external-cli.mjs'),
    resultPath: path.join(backupRoot, `install-result-${stamp}.json`),
    dshExe,
    dshProcessName: path.basename(dshExe).replace(/\.exe$/i, ''),
    dshHome: process.env.DSH_HOME || plan.targetHomes.process || '',
    dshProfile: plan.pluginCatalog?.profile || process.env.DSH_PROFILE || '',
    dshProfileDir: plan.targetProfileDir || process.env.DSH_PROFILE_DIR || '',
    dshInstallDir: process.env.DSH_INSTALL_DIR ||
      (process.resourcesPath ? path.join(process.resourcesPath, 'app.asar') : ''),
    controlDsh: desktop,
    restart: desktop,
    logPath,
    closeDelaySeconds: 5,
    exitDelaySeconds: 5,
    pauseOnError: true,
  }

  const launchPath = path.join(backupRoot, `install-launch-${stamp}.json`)
  fs.writeFileSync(launchPath, JSON.stringify(cfg, null, 2), 'utf8')
  return { launchPath, logPath, cfg, wrapper }
}

function launchConsole(wrapper, launchPath) {
  // `start` opens a real console window for powershell.exe; `detached` lets the
  // cmd launcher outlive DSH and detach from its process tree. Unlike launching
  // a .cmd through Explorer, this path was verified to run and close correctly.
  const child = spawn(
    process.env.ComSpec || 'cmd.exe',
    [
      '/d', '/s', '/c', 'start', '',
      'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', wrapper, '-Config', launchPath,
    ],
    { detached: true, stdio: 'ignore', windowsHide: true },
  )
  if (!child || !child.pid) throw new Error('无法启动外部安装控制台')
  child.on('error', () => {})
  child.unref()
  return 'cmd-start-powershell'
}

/** Never fail the read-only status page because one path is missing. */
function liveStatus(config) {
  const warnings = []
  let currentDshHome = ''
  try {
    currentDshHome = resolveCurrentDshHome()
  } catch (e) {
    warnings.push(e.message)
  }

  let homes = []
  try {
    homes = resolveSourceHomes(config).map((home) => ({
      role: home.role, label: home.label, path: home.path,
    }))
  } catch (e) {
    warnings.push(e.message)
  }

  let restoreTargets = []
  try {
    restoreTargets = describeTargets(resolveRestoreTargets())
  } catch (e) {
    warnings.push(e.message)
  }

  return { currentDshHome, homes, restoreTargets, warnings }
}

/** Build the route descriptors. Returns an array of {kind,path,handler}. */
export function createRoutes(config, installerPath, runtime = {}) {
  const previews = new Map()
  const pluginDriver = () => (
    typeof runtime.getPluginDriver === 'function' ? runtime.getPluginDriver() : null
  )

  const routes = [
    {
      path: `${BASE}/status`,
      handler: (_req, res) => {
        const outDir = effectiveOutputDir(config)
        let zips = []
        try {
          zips = fs.readdirSync(outDir)
            .filter((f) => /^dsh-config-vault-.*\.zip$/.test(f))
            .map((f) => {
              const st = fs.statSync(path.join(outDir, f))
              return { name: f, sizeBytes: st.size, mtime: st.mtime.toISOString() }
            })
            .sort((a, b) => b.mtime.localeCompare(a.mtime))
        } catch {
          /* directory not created yet */
        }
        writeJson(res, 200, {
          ok: true,
          ...liveStatus(config),
          outputDir: outDir,
          settingsPath: settingsPath(),
          settings: readSettings(),
          backups: zips,
        })
      },
    },
    {
      path: `${BASE}/settings`,
      handler: async (req, res) => {
        const body = await readJson(req)
        if (body.outputDir !== undefined) {
          if (typeof body.outputDir !== 'string' || !path.isAbsolute(body.outputDir)) {
            return writeJson(res, 400, { ok: false, error: 'outputDir 必须是绝对路径' })
          }
          if (!fs.existsSync(body.outputDir) || !fs.statSync(body.outputDir).isDirectory()) {
            return writeJson(res, 400, { ok: false, error: 'outputDir 目录不存在' })
          }
        }
        const patch = {}
        if (body.outputDir !== undefined) patch.outputDir = body.outputDir
        if (typeof body.includeEnvironment === 'boolean') patch.includeEnvironment = body.includeEnvironment
        if (Array.isArray(body.additionalEnvironmentNames)) {
          if (!body.additionalEnvironmentNames.every((name) => typeof name === 'string')) {
            return writeJson(res, 400, { ok: false, error: 'additionalEnvironmentNames 必须是字符串数组' })
          }
          patch.additionalEnvironmentNames = [...new Set(body.additionalEnvironmentNames)]
        }
        const next = writeSettings(patch)
        writeJson(res, 200, { ok: true, settings: next, outputDir: effectiveOutputDir(config) })
      },
    },
    {
      path: `${BASE}/pack`,
      handler: async (req, res) => {
        try {
          const body = await readJson(req)
          const settings = readSettings()
          const dir = requireOutputDir(effectiveOutputDir(config))
          fs.mkdirSync(dir, { recursive: true })
          const homes = resolveSourceHomes(config)
          if (homes.length === 0) throw new Error('未找到可打包的 DSH 配置目录')
          const result = await packVault({
            outputDir: dir,
            homes,
            installerPath,
            level: config?.deflateLevel ?? 1,
            includeEnvironment: body.includeEnvironment !== undefined
              ? body.includeEnvironment !== false
              : settings.includeEnvironment !== false,
            additionalEnvironmentNames: Array.isArray(body.additionalEnvironmentNames)
              ? body.additionalEnvironmentNames
              : Array.isArray(settings.additionalEnvironmentNames) ? settings.additionalEnvironmentNames : [],
            profile: config.profile,
            profileDir: config.profileDir,
          })
          const st = fs.statSync(result.zipPath)
          writeJson(res, 200, {
            ok: true,
            zipPath: result.zipPath,
            manifestPath: result.manifestPath,
            sizeBytes: st.size,
            fileCount: result.manifest.fileCount,
            totalBytes: result.manifest.totalBytes,
            homes: result.manifest.homes,
            conflicts: result.manifest.conflicts,
            warnings: result.manifest.notes,
            skippedFiles: result.manifest.skippedFiles,
            environment: result.manifest.environment || null,
            plugins: result.manifest.plugins ? {
              profile: result.manifest.plugins.profile,
              count: result.manifest.plugins.entries.length,
              warnings: result.manifest.plugins.warnings,
            } : null,
          })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e.message })
        }
      },
    },
    {
      // Read-only file picker support: list .zip files in a chosen directory.
      // Never reads archive contents; only returns names/sizes/timestamps.
      path: `${BASE}/list-zips`,
      handler: async (req, res) => {
        try {
          const body = await readJson(req)
          if (typeof body.dir !== 'string' || !path.isAbsolute(body.dir)) {
            return writeJson(res, 400, { ok: false, error: 'dir 必须是绝对路径' })
          }
          if (!fs.existsSync(body.dir) || !fs.statSync(body.dir).isDirectory()) {
            return writeJson(res, 400, { ok: false, error: '目录不存在' })
          }
          const zips = fs.readdirSync(body.dir)
            .filter((f) => /^dsh-config-vault-.*\.zip$/i.test(f))
            .map((f) => {
              const st = fs.statSync(path.join(body.dir, f))
              return { name: f, path: path.join(body.dir, f), sizeBytes: st.size, mtime: st.mtime.toISOString() }
            })
            .sort((a, b) => b.mtime.localeCompare(a.mtime))
          writeJson(res, 200, { ok: true, dir: body.dir, zips })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e.message })
        }
      },
    },
    {
      path: `${BASE}/install/preview`,
      handler: async (req, res) => {
        try {
          const body = await readJson(req)
          if (typeof body.zipPath !== 'string' || !path.isAbsolute(body.zipPath)) {
            return writeJson(res, 400, { ok: false, error: 'zipPath 必须是绝对路径' })
          }
          if (!fs.existsSync(body.zipPath) || !fs.statSync(body.zipPath).isFile()) {
            return writeJson(res, 400, { ok: false, error: 'zip 文件不存在' })
          }
          // Always the running DSH's root — never the paths stored in the vault.
          const targetHomes = resolveRestoreTargets()
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-preview-'))
          const currentEnvironment = await collectCurrentEnvironmentBestEffort()
          const plan = previewInstall({
            zipPath: path.resolve(body.zipPath),
            workDir,
            targetHomes,
            keepExtras: body.keepExtras !== false,
            onDiff: body.onDiff || 'overwrite',
            currentEnvironment,
          })
          previews.set(plan.handle, plan)
          writeJson(res, 200, {
            ok: true,
            handle: plan.handle,
            summary: plan.summary,
            targetHomes: describeTargets(plan.targetHomes),
            sourceHomes: (plan.manifest.homes || []).map((home) => ({
              role: home.role, label: home.label, source: home.source,
            })),
            actions: plan.actions.map((a) => ({
              action: a.action,
              role: a.role,
              rel: a.rel,
              comparison: a.comparison || null,
            })),
            environmentPlan: plan.environmentPlan,
            pluginPlan: plan.pluginPlan,
            targetProfileDir: plan.targetProfileDir,
            note: '安装目标取当前运行的 DSH 配置目录；备份中记录的旧 source 仅作溯源，不参与写入。内容相同的数据自动跳过，仅安装不同的文件。',
          })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e.message })
        }
      },
    },
    {
      path: `${BASE}/install/external`,
      handler: async (req, res) => {
        try {
          const body = await readJson(req)
          const plan = previews.get(body.handle)
          if (!plan) return writeJson(res, 400, { ok: false, error: '预览句柄不存在，请重新预览' })
          if (body.confirm !== true) return writeJson(res, 400, { ok: false, error: '需要 confirm:true' })

          const backupRoot = requireOutputDir(effectiveOutputDir(config))
          fs.mkdirSync(backupRoot, { recursive: true })
          const launch = buildExternalLaunch(
            plan,
            backupRoot,
            installerPath,
            Array.isArray(body.environmentActions) ? body.environmentActions : [],
          )
          const method = launchConsole(launch.wrapper, launch.launchPath)
          previews.delete(body.handle)

          const message = launch.cfg.controlDsh
            ? '外部安装窗口已打开：DSH 将在 5 秒后关闭，安装完成后自动重启。请勿关闭命令窗口。'
            : '外部安装窗口已打开；当前环境未识别为 Desktop，安装完成后请手动重启 DSH。'
          writeJson(res, 200, {
            ok: true,
            launched: true,
            method,
            controlDsh: launch.cfg.controlDsh,
            message,
            logPath: launch.logPath,
            launchPath: launch.launchPath,
          })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e.message })
        }
      },
    },
    {
      path: `${BASE}/install/apply`,
      handler: async (req, res) => {
        try {
          const body = await readJson(req)
          const plan = previews.get(body.handle)
          if (!plan) return writeJson(res, 400, { ok: false, error: '预览句柄不存在，请重新预览' })
          if (body.confirm !== true) return writeJson(res, 400, { ok: false, error: '需要 confirm:true' })
          const backupRoot = requireOutputDir(effectiveOutputDir(config))
          fs.mkdirSync(backupRoot, { recursive: true })
          const environmentActions = Array.isArray(body.environmentActions) ? body.environmentActions : []
          const currentEnvironment = environmentActions.length > 0 ? await collectEnvironment() : null
          const result = await applyInstall(plan, {
            confirm: true,
            expectedHandle: body.handle,
            backupRoot,
            currentEnvironment,
            environmentActions,
            pluginDriver: pluginDriver(),
          })
          previews.delete(body.handle)
          writeJson(res, result.ok ? 200 : 500, { ...result, ok: result.ok === true })
        } catch (e) {
          writeJson(res, 500, { ok: false, error: e.message })
        }
      },
    },
  ]

  const kinded = routes.map((r) => ({ ...r, kind: 'exact' }))
  return { routes: kinded, dispose: () => previews.clear() }
}
