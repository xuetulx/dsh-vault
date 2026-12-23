/**
 * Four Agent tools for the vault. Pack sources come from the running DSH's
 * config root (or an explicit legacy override); restore targets are always
 * resolved from the current environment, never from the vault's recorded
 * source paths.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { requireOutputDir } from './paths.js'
import { effectiveOutputDir } from './settings.js'
import { packVault } from './pack.js'
import { previewInstall, applyInstall } from './install.js'
import { resolveRestoreTargets, resolveSourceHomes } from './homes.js'
import { collectCurrentEnvironmentBestEffort, collectEnvironment } from './environment-collect.js'

const JSON_OUTPUT = (description) => ({
  schema: { type: 'json', description },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
})

function describeTargets(targetHomes) {
  return Object.entries(targetHomes).map(([role, home]) => ({
    role,
    label: role === 'process' ? 'process-home' : 'user-home',
    path: home,
  }))
}

function outputDir(config) {
  const dir = requireOutputDir(effectiveOutputDir(config))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function createTools(config, runtime = {}) {
  // In-memory registry of previews, so vault_install can only run after a
  // preview whose handle it echoes.
  const previews = new Map()
  const pluginDriver = () => {
    if (typeof runtime.getPluginDriver !== 'function') return null
    return runtime.getPluginDriver()
  }

  const vaultPack = defineTool({
    name: 'vault_pack',
    description: '把当前运行的 DSH 配置目录打包成一个自包含 zip 到备份目录，按规则排除凭证。',
    parameters: {
      includeEnvironment: { type: 'boolean', description: '包含非敏感 Windows 用户环境（默认 true）' },
      additionalEnvironmentNames: {
        type: 'array',
        items: { type: 'string' },
        description: '额外允许收集的环境变量名；仍会过滤敏感值',
      },
    },
    output: JSON_OUTPUT('打包结果：zip 路径、大小、文件数、警告'),
    execute: async (args) => {
      const dir = outputDir(config)
      const homes = resolveSourceHomes(config)
      const installerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'install.ps1')
      const result = await packVault({
        outputDir: dir,
        homes,
        installerPath,
        level: config.deflateLevel ?? 1,
        includeEnvironment: args.includeEnvironment !== false,
        additionalEnvironmentNames: Array.isArray(args.additionalEnvironmentNames) ? args.additionalEnvironmentNames : [],
        profile: config.profile,
        profileDir: config.profileDir,
      })
      const stat = fs.statSync(result.zipPath)
      return {
        ok: true,
        zipPath: result.zipPath,
        manifestPath: result.manifestPath,
        sizeBytes: stat.size,
        fileCount: result.manifest.fileCount,
        totalBytes: result.manifest.totalBytes,
        homes: result.manifest.homes,
        conflicts: result.manifest.conflicts,
        warnings: result.manifest.notes,
        plugins: result.manifest.plugins ? {
          profile: result.manifest.plugins.profile,
          entries: result.manifest.plugins.entries.map((entry) => ({ ...entry, spec: entry.spec ? '[记录于 vault]' : null })),
          warnings: result.manifest.plugins.warnings,
        } : null,
      }
    },
  })

  const vaultList = defineTool({
    name: 'vault_list',
    description: '列出备份目录中已有的 vault zip 包（只读）。',
    parameters: {},
    output: JSON_OUTPUT('vault zip 列表'),
    execute: async () => {
      const dir = outputDir(config)
      const zips = fs.readdirSync(dir)
        .filter((f) => /^dsh-config-vault-.*\.zip$/.test(f))
        .map((f) => {
          const st = fs.statSync(path.join(dir, f))
          return { name: f, path: path.join(dir, f), sizeBytes: st.size, mtime: st.mtime.toISOString() }
        })
        .sort((a, b) => b.mtime.localeCompare(a.mtime))
      return { ok: true, directory: dir, count: zips.length, zips }
    },
  })

  const vaultInstallPreview = defineTool({
    name: 'vault_install_preview',
    description: '预览把一个 vault zip 加载到当前运行的 DSH：目标始终取当前 DSH_HOME，忽略备份内记录的旧路径；零写入，返回预览句柄。',
    parameters: {
      zipPath: { type: 'string', required: true, description: 'vault zip 的绝对路径' },
      targetProcessHome: { type: 'string', description: '仅覆盖 process-home 目标（可选，默认当前 DSH_HOME）' },
      targetUserHome: { type: 'string', description: '仅覆盖 user-home 目标（可选，默认当前 DSH_HOME）' },
      keepExtras: { type: 'boolean', description: '为 false 时精确同步并删除当前目录中多余的文件（默认 true：只覆盖/新增，保留现状）' },
      onDiff: { type: 'string', enum: ['overwrite', 'delete', 'skip'], description: '对两边都存在但内容不同的文件如何处理：overwrite=用备份覆盖（默认），delete=删除卸载目标上的不同文件，skip=保留目标现状不动；内容相同的文件在任何策略下都自动跳过。' },
    },
    output: JSON_OUTPUT('安装预览：句柄、目标目录、计划计数、逐条动作'),
    execute: async (args) => {
      if (typeof args.zipPath !== 'string' || !path.isAbsolute(args.zipPath)) {
        throw new Error('zipPath 必须是绝对路径')
      }
      const zipPath = path.resolve(args.zipPath)
      if (!fs.existsSync(zipPath) || !fs.statSync(zipPath).isFile()) {
        throw new Error(`zipPath 不存在或不是文件: ${zipPath}`)
      }
      const overrides = {}
      if (args.targetProcessHome) overrides.processHome = args.targetProcessHome
      if (args.targetUserHome) overrides.userHome = args.targetUserHome
      const targetHomes = resolveRestoreTargets(overrides)
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-preview-'))
      const currentEnvironment = await collectCurrentEnvironmentBestEffort()
      const plan = previewInstall({
        zipPath,
        workDir,
        targetHomes,
        keepExtras: args.keepExtras !== false,
        onDiff: args.onDiff || 'overwrite',
        currentEnvironment,
      })
      previews.set(plan.handle, plan)
      return {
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
      }
    },
  })

  const vaultInstall = defineTool({
    name: 'vault_install',
    description: '执行安装（进程内，不关闭 DSH）：必须先调用 vault_install_preview 并传入其句柄，且 confirm=true。会先完整备份当前目标目录再加载。',
    parameters: {
      handle: { type: 'string', required: true, description: 'vault_install_preview 返回的预览句柄' },
      confirm: { type: 'boolean', required: true, description: '必须为 true 才执行' },
      backupDir: { type: 'string', description: '预备份 zip 的输出目录（绝对路径，可选）' },
      environmentActions: {
        type: 'array',
        items: { type: 'string' },
        description: '明确选择执行的环境变更 ID；省略则不修改环境',
      },
    },
    output: JSON_OUTPUT('安装结果：目标目录、备份路径、应用数、错误、restore-report'),
    execute: async (args) => {
      const plan = previews.get(args.handle)
      if (!plan) throw new Error('预览句柄不存在或已过期，请重新调用 vault_install_preview')
      if (args.confirm !== true) throw new Error('需要 confirm:true')
      const backupRoot = args.backupDir
        ? requireOutputDir(args.backupDir)
        : outputDir(config)
      fs.mkdirSync(backupRoot, { recursive: true })
      const environmentActions = Array.isArray(args.environmentActions) ? args.environmentActions : []
      const currentEnvironment = environmentActions.length > 0 ? await collectEnvironment() : null
      const result = await applyInstall(plan, {
        confirm: true,
        expectedHandle: args.handle,
        backupRoot,
        currentEnvironment,
        environmentActions,
        pluginDriver: pluginDriver(),
      })
      previews.delete(args.handle)
      return { ...result, ok: result.ok === true }
    },
  })

  return [vaultPack, vaultList, vaultInstallPreview, vaultInstall]
}
