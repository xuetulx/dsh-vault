/**
 * dsh-config-vault — Browser half: the settings-page panel.
 * 版本: v1.4.1
 *
 * Runs in the Web client via window.__ModuleLoader__.load. The factory's `id`
 * must equal the package name. All work is delegated to the Host HTTP routes
 * registered in lib/routes.js; the browser never touches the filesystem
 * directly except through the DSH directory picker service.
 */
window.__ModuleLoader__.load({
  id: 'dsh-vault',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React
    const NS = 'dsh-config-vault'

    const DICT = {
      zh: {
        'section.label': '配置保险库',
        'subtitle': '一键打包当前 DSH 配置；在新机器或已有 DSH 的机器上加载到当前配置目录。',
        'backupDir': '备份保存路径',
        'choose': '选择…',
        'refresh': '刷新',
        'pack': '打包当前配置',
        'packHint': '把当前运行的 DSH 配置目录打包（凭证按规则排除）。',
        'includeEnvironment': '包含当前机器环境（默认）',
        'environmentHint': '仅收集用户级环境变量、用户 PATH、npm/pnpm 与 Git 的部分配置；凭证和密钥类内容会跳过。',
        'additionalEnvironmentNames': '额外环境变量名（逗号分隔）',
        'environmentChanges': '环境变更预览',
        'environmentUnavailable': '当前机器环境读取失败；文件预览仍可用，但无法应用环境变更。',
        'environmentEmpty': '备份未包含环境信息，或当前环境无需变更。',
        'environmentSelected': '已选环境变更',
        'envAdd': '新增',
        'envConflict': '冲突',
        'envUnchanged': '相同',
        'envUpdate': '更新',
        'envMissingRuntime': '缺少运行时',
        'envMissingPath': '缺少路径',
        'envSensitive': '敏感·跳过',
        'envRuntime': '运行时',
        'pluginChanges': '插件同步',
        'pluginEmpty': '（目标插件已符合记录，无需变更）',
        'pluginActKeep': '保留',
        'pluginActInstall': '安装',
        'pluginActReplace': '重装',
        'pluginActEnable': '启用',
        'pluginActDisable': '停用',
        'pluginActUnavailable': '不可迁移',
        'pluginReasonCurrent': '已是记录版本',
        'pluginReasonTargetNewer': '目标版本较新，保留',
        'pluginReasonTargetOlder': '目标版本较旧，重装',
        'pluginReasonVersionMismatch': '版本不一致，重装',
        'pluginReasonMissing': '目标未安装',
        'pluginReasonDeclared': '已声明但包缺失，重装修复',
        'pluginReasonSourceOnly': '来源仅记录，保留已安装包',
        'pluginReasonSelection': '按记录调整启用状态',
        'pluginEnabled': '启用',
        'pluginDisabled': '停用',
        'loadZip': '选择备份加载文件',
        'preview': '预览安装',
        'apply': '确认安装（外部控制台）',
        'externalHint': '点击后 DSH 会关闭（当前会话结束），安装在新打开的命令窗口完成，然后自动重启 DSH；请勿关闭命令窗口。',
        'keepExtras': '保留当前目录中额外的文件（推荐）',
        'deleteHint': '取消勾选则精确同步：当前目录中不在备份里的文件会被删除。',
        'onDiffLabel': '两边都有但内容不同的文件：',
        'onDiffOverwrite': '用备份覆盖（默认）',
        'onDiffDelete': '删除 / 卸载目标上不同的文件',
        'onDiffSkip': '保留目标现状，跳过不同的文件',
        'compareHint': '预览会逐文件与当前配置比对并校验哈希：内容相同的自动跳过，只安装不同的文件。',
        'actCreate': '新增',
        'actOverwrite': '覆盖',
        'actUnchanged': '相同·跳过',
        'actDelete': '删除',
        'actSkipDiff': '不同·跳过',
        'stIdentical': '内容相同（已是最新）',
        'stDifferent': '内容不同',
        'stMissing': '目标缺失',
        'stLocked': '目标被占用',
        'noActions': '（没有需要变更的文件，全部已是最新）',
        'homes': '打包配置目录（当前环境）',
        'restoreTargets': '安装目标（当前 DSH）',
        'sourceHomes': '备份内来源（仅记录，不写入）',
        'backups': '已有备份',
        'noBackups': '（暂无备份）',
        'summary': '预览结果',
        'busy': '处理中…',
        'warning': '安装目标始终是当前运行的 DSH 配置目录，不会写回备份时记录的旧路径；确认安装前会完整备份目标目录，凭证文件永不覆盖或删除。',
      },
      en: {
        'section.label': 'Config Vault',
        'subtitle': 'One-click pack of the running DSH config; load it into the current config folder on a new or existing DSH install.',
        'backupDir': 'Backup save path',
        'choose': 'Choose…',
        'refresh': 'Refresh',
        'pack': 'Pack current config',
        'packHint': 'Pack the running DSH config folder (credentials excluded by rule).',
        'includeEnvironment': 'Include current machine environment (default)',
        'environmentHint': 'Collects user environment variables, user PATH, and selected npm/pnpm/Git settings; credentials and secrets are skipped.',
        'additionalEnvironmentNames': 'Additional environment names (comma-separated)',
        'environmentChanges': 'Environment change preview',
        'environmentUnavailable': 'Could not read the current machine environment; file preview still works, but environment changes are unavailable.',
        'environmentEmpty': 'The vault has no environment data, or no environment changes are needed.',
        'environmentSelected': 'Selected environment changes',
        'envAdd': 'add',
        'envConflict': 'conflict',
        'envUnchanged': 'identical',
        'envUpdate': 'update',
        'envMissingRuntime': 'missing runtime',
        'envMissingPath': 'missing path',
        'envSensitive': 'sensitive · skipped',
        'envRuntime': 'runtime',
        'pluginChanges': 'Plugin sync',
        'pluginEmpty': '(target plugins already match the record — no changes)',
        'pluginActKeep': 'keep',
        'pluginActInstall': 'install',
        'pluginActReplace': 'replace',
        'pluginActEnable': 'enable',
        'pluginActDisable': 'disable',
        'pluginActUnavailable': 'not portable',
        'pluginReasonCurrent': 'already at the recorded version',
        'pluginReasonTargetNewer': 'target is newer; keep it',
        'pluginReasonTargetOlder': 'target is older; replace it',
        'pluginReasonVersionMismatch': 'version differs; replace it',
        'pluginReasonMissing': 'not installed in target',
        'pluginReasonDeclared': 'declared but package missing; reinstall it',
        'pluginReasonSourceOnly': 'source recorded only; keep installed package',
        'pluginReasonSelection': 'apply recorded enabled state',
        'pluginEnabled': 'enabled',
        'pluginDisabled': 'disabled',
        'loadZip': 'Choose backup file to load',
        'preview': 'Preview install',
        'apply': 'Confirm install (external console)',
        'externalHint': 'DSH will close (ending the current session), the install runs in the newly opened console window, then DSH restarts automatically. Do not close that window.',
        'keepExtras': 'Keep extra files in the current config folder (recommended)',
        'deleteHint': 'Uncheck for an exact sync: files in the current folder that are absent from the vault are deleted.',
        'onDiffLabel': 'Files present on both sides but with different content:',
        'onDiffOverwrite': 'Overwrite with the vault copy (default)',
        'onDiffDelete': 'Delete / uninstall the differing target file',
        'onDiffSkip': 'Keep the target as-is, skip differing files',
        'compareHint': 'Preview compares every file with the live config by hash: identical data is skipped, only different files get installed.',
        'actCreate': 'create',
        'actOverwrite': 'overwrite',
        'actUnchanged': 'identical · skipped',
        'actDelete': 'delete',
        'actSkipDiff': 'different · skipped',
        'stIdentical': 'identical (already latest)',
        'stDifferent': 'different',
        'stMissing': 'missing in target',
        'stLocked': 'target locked',
        'noActions': '(no changes needed — everything is already latest)',
        'homes': 'Pack sources (current environment)',
        'restoreTargets': 'Install target (current DSH)',
        'sourceHomes': 'Vault sources (recorded only, never written)',
        'backups': 'Existing backups',
        'noBackups': '(none yet)',
        'summary': 'Preview result',
        'busy': 'Working…',
        'warning': 'The install target is always the running DSH config folder, never the old paths recorded in the vault. Target homes are fully backed up first; credential files are never overwritten or deleted.',
      },
    }

    const BASE = '/api/dsh-config-vault'
    async function api(method, path, body) {
      const init = { method, headers: {} }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const res = await fetch(BASE + path, init)
      const text = await res.text()
      if (res.status === 404) {
        throw new Error('配置保险库 API 未注册 (404)：请重启 DSH 或重新加载插件后再刷新页面 / API not registered (404): restart DSH or reload the plugin, then refresh.')
      }
      let data
      try { data = JSON.parse(text) } catch { data = { ok: false, error: text || ('HTTP ' + res.status) } }
      if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status))
      return data
    }

    function parseAdditionalEnvironmentNames(value) {
      return [...new Set(String(value || '')
        .split(/[,，\n]/)
        .map((name) => name.trim())
        .filter(Boolean))]
    }

    function makePicker(ctx) {
      const candidates = ['uiWorkspace', 'workspaces']
      return async () => {
        const desktop = globalThis.__DSH_DIRECTORY_PICKER__
        if (desktop && typeof desktop.pick === 'function') return desktop.pick()
        for (const name of candidates) {
          const svc = ctx.get(name)
          if (svc && typeof svc.pickDirectory === 'function') return svc.pickDirectory()
        }
        throw new Error('目录选择器不可用')
      }
    }

    const CSS = `
.dcv-root{font-family:var(--dsw-font-family);color:var(--dsw-alias-label-primary);max-width:760px}
.dcv-sub{font-size:12px;opacity:.75;margin:4px 0 14px}
.dcv-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);padding:14px;margin-bottom:12px}
.dcv-title{font-weight:600;font-size:14px;margin-bottom:8px}
.dcv-row{display:flex;align-items:center;gap:8px;margin:8px 0;flex-wrap:wrap}
.dcv-label{font-size:12px;min-width:120px}
.dcv-path{font-family:monospace;font-size:11px;opacity:.8;word-break:break-all;flex:1}
.dcv-btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-button-info-fill);color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-sm);padding:6px 12px;cursor:pointer;font-size:12px}
.dcv-btn:disabled{opacity:.5;cursor:not-allowed}
.dcv-input{flex:1;min-width:280px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-sm);padding:6px 8px;font-size:12px;font-family:monospace}
.dcv-list{font-size:11px;max-height:160px;overflow:auto;margin:6px 0 0;padding-left:18px}
.dcv-pre{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);padding:8px;font-size:11px;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-all}
.dcv-warn{font-size:12px;color:var(--dsw-alias-state-warn-primary);margin:6px 0}
.dcv-err{font-size:12px;color:var(--dsw-alias-state-error-primary);margin:6px 0}
.dcv-ok{font-size:12px;color:var(--dsw-alias-state-success-primary);margin:6px 0}
.dcv-check{font-size:12px;display:flex;align-items:center;gap:6px;margin:8px 0}
.dcv-select{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-sm);padding:4px 8px;font-size:12px;margin-left:6px}
.dcv-stat{display:inline-block;font-size:11px;border-radius:10px;padding:1px 8px;margin:2px 4px 2px 0;background:var(--dsw-alias-bg-layer-2)}
.dcv-actions{font-size:11px;max-height:220px;overflow:auto;margin-top:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px}
.dcv-act{display:flex;gap:8px;align-items:baseline;padding:2px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dcv-badge{font-size:10px;border-radius:8px;padding:1px 6px;white-space:nowrap;min-width:70px;text-align:center}
.dcv-badge.create{background:#2e7d32;color:#fff}
.dcv-badge.overwrite{background:#1565c0;color:#fff}
.dcv-badge.unchanged{background:#555;color:#fff}
.dcv-badge.delete{background:#c62828;color:#fff}
.dcv-badge.skip-diff{background:#ef6c00;color:#fff}
.dcv-badge.install,.dcv-badge.enable{background:#2e7d32;color:#fff}
.dcv-badge.replace,.dcv-badge.disable{background:#1565c0;color:#fff}
.dcv-badge.keep{background:#555;color:#fff}
.dcv-badge.unavailable{background:#c62828;color:#fff}
.dcv-rel{font-family:monospace;word-break:break-all;flex:1}
.dcv-st{font-size:10px;opacity:.7;white-space:nowrap}
`

    const ACT_LABEL_KEY = {
      create: 'actCreate', overwrite: 'actOverwrite', unchanged: 'actUnchanged',
      delete: 'actDelete', 'skip-diff': 'actSkipDiff',
    }
    const STATUS_LABEL_KEY = {
      identical: 'stIdentical', different: 'stDifferent',
      'missing-in-target': 'stMissing', locked: 'stLocked',
    }
    const PLUGIN_ACTION_LABEL_KEY = {
      keep: 'pluginActKeep', install: 'pluginActInstall', replace: 'pluginActReplace',
      enable: 'pluginActEnable', disable: 'pluginActDisable', unavailable: 'pluginActUnavailable',
    }
    const PLUGIN_REASON_LABEL_KEY = {
      current: 'pluginReasonCurrent',
      'target-newer': 'pluginReasonTargetNewer',
      'target-newer-selection': 'pluginReasonTargetNewer',
      'target-older': 'pluginReasonTargetOlder',
      'version-mismatch': 'pluginReasonVersionMismatch',
      'missing-in-target': 'pluginReasonMissing',
      'declared-but-not-installed': 'pluginReasonDeclared',
      'source-only-match': 'pluginReasonSourceOnly',
      'equivalent-version': 'pluginReasonSelection',
      selection: 'pluginReasonSelection',
    }

    function VaultSection({ t, pickDir }) {
      const [status, setStatus] = useState(null)
      const [outputDir, setOutputDir] = useState('')
      const [zipPath, setZipPath] = useState('')
      const [keepExtras, setKeepExtras] = useState(true)
      const [onDiff, setOnDiff] = useState('overwrite')
      const [includeEnvironment, setIncludeEnvironment] = useState(true)
      const [additionalEnvironmentNames, setAdditionalEnvironmentNames] = useState('')
      const [selectedEnvironmentIds, setSelectedEnvironmentIds] = useState([])
      const [previewPlan, setPreviewPlan] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')

      const refresh = useCallback(async () => {
        setError('')
        try {
          const s = await api('GET', '/status')
          setStatus(s)
          setOutputDir(s.outputDir || '')
          setIncludeEnvironment(s.settings?.includeEnvironment !== false)
          setAdditionalEnvironmentNames((s.settings?.additionalEnvironmentNames || []).join(', '))
        } catch (e) { setError(e.message) }
      }, [])

      useEffect(() => { refresh() }, [refresh])

      const run = async (fn) => {
        setBusy(true); setError(''); setNotice('')
        try { await fn() } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const chooseDir = () => run(async () => {
        const picked = await pickDir()
        if (!picked) return
        await api('POST', '/settings', { outputDir: picked })
        await refresh()
        setNotice('备份路径已保存：' + picked)
      })

      const doPack = () => run(async () => {
        const parsedEnvironmentNames = parseAdditionalEnvironmentNames(additionalEnvironmentNames)
        await api('POST', '/settings', { includeEnvironment, additionalEnvironmentNames: parsedEnvironmentNames })
        const result = await api('POST', '/pack', { includeEnvironment, additionalEnvironmentNames: parsedEnvironmentNames })
        await refresh()
        setNotice('打包完成：' + result.zipPath + '（' + result.fileCount + ' 个文件' +
          (result.plugins ? '；已记录插件 ' + result.plugins.count + ' 个' : '') + '）')
      })

      const [zipList, setZipList] = useState([])
      const browseZipDir = () => run(async () => {
        const dir = await pickDir()
        if (!dir) return
        const result = await api('POST', '/list-zips', { dir })
        setZipList(result.zips || [])
      })

      const doPreview = () => run(async () => {
        const plan = await api('POST', '/install/preview', { zipPath, keepExtras, onDiff })
        setPreviewPlan(plan)
        setSelectedEnvironmentIds((plan.environmentPlan?.actions || [])
          .filter((action) => action.selectable && action.selectedByDefault)
          .map((action) => action.id))
        setNotice('预览完成，未写入任何目标。')
      })

      const doApply = () => run(async () => {
        const result = await api('POST', '/install/external', {
          handle: previewPlan.handle,
          confirm: true,
          environmentActions: selectedEnvironmentIds,
        })
        setPreviewPlan(null)
        setNotice(result.message + (result.logPath ? ' 日志：' + result.logPath : ''))
      })

      return h('div', { className: 'dcv-root' },
        h('div', { className: 'dcv-title' }, t('section.label')),
        h('div', { className: 'dcv-sub' }, t('subtitle')),
        h('div', { className: 'dcv-card' },
          h('div', { className: 'dcv-title' }, t('backupDir')),
          h('div', { className: 'dcv-row' },
            h('span', { className: 'dcv-path' }, outputDir || '—'),
            h('button', { className: 'dcv-btn', disabled: busy, onClick: chooseDir }, t('choose')),
            h('button', { className: 'dcv-btn', disabled: busy, onClick: refresh }, t('refresh')),
          ),
          h('div', { className: 'dcv-title' }, t('homes')),
          h('ul', { className: 'dcv-list' }, (status?.homes || []).map((home) =>
            h('li', { key: home.role }, home.label + ': ' + home.path))),
          h('div', { className: 'dcv-title' }, t('restoreTargets')),
          h('ul', { className: 'dcv-list' }, (status?.restoreTargets || []).map((home, i) =>
            h('li', { key: home.role + i }, home.label + ': ' + home.path))),
          (status?.warnings || []).map((warning, i) =>
            h('div', { className: 'dcv-warn', key: 'w' + i }, warning)),
          h('div', { className: 'dcv-title' }, t('backups')),
          (status?.backups || []).length === 0
            ? h('div', { className: 'dcv-path' }, t('noBackups'))
            : h('ul', { className: 'dcv-list' }, status.backups.map((b) =>
                h('li', { key: b.name }, b.name + '  (' + Math.round(b.sizeBytes / 1048576) + ' MB)'))),
        ),
        h('div', { className: 'dcv-card' },
          h('div', { className: 'dcv-title' }, t('pack')),
          h('div', { className: 'dcv-sub' }, t('packHint')),
          h('label', { className: 'dcv-check' },
            h('input', {
              type: 'checkbox', checked: includeEnvironment,
              onChange: (e) => setIncludeEnvironment(e.target.checked),
            }), t('includeEnvironment')),
          h('div', { className: 'dcv-sub' }, t('environmentHint')),
          h('div', { className: 'dcv-row' },
            h('span', { className: 'dcv-label' }, t('additionalEnvironmentNames')),
            h('input', {
              className: 'dcv-input', value: additionalEnvironmentNames,
              onChange: (e) => setAdditionalEnvironmentNames(e.target.value),
              placeholder: 'MY_TOOL_HOME, ANOTHER_TOOL_ROOT',
            }),
          ),
          h('button', { className: 'dcv-btn', disabled: busy, onClick: doPack }, busy ? t('busy') : t('pack')),
        ),
        h('div', { className: 'dcv-card' },
          h('div', { className: 'dcv-title' }, t('loadZip')),
          h('div', { className: 'dcv-row' },
            h('input', {
              className: 'dcv-input', value: zipPath,
              onChange: (e) => { setZipPath(e.target.value); setPreviewPlan(null) },
              placeholder: 'C:\\backups\\dsh-config-vault-....zip',
            }),
            h('button', { className: 'dcv-btn', disabled: busy, onClick: browseZipDir }, t('choose')),
          ),
          zipList.length > 0 && h('ul', { className: 'dcv-list' }, zipList.map((z) =>
            h('li', {
              key: z.path,
              style: { cursor: 'pointer', textDecoration: z.path === zipPath ? 'underline' : 'none' },
              onClick: () => { setZipPath(z.path); setPreviewPlan(null) },
            }, z.name + '  (' + Math.round(z.sizeBytes / 1048576) + ' MB)'))),
          h('label', { className: 'dcv-check' },
            h('input', {
              type: 'checkbox', checked: keepExtras,
              onChange: (e) => { setKeepExtras(e.target.checked); setPreviewPlan(null) },
            }), t('keepExtras')),
          h('div', { className: 'dcv-sub' }, t('deleteHint')),
          h('div', { className: 'dcv-row' },
            h('span', { className: 'dcv-label' }, t('onDiffLabel')),
            h('select', {
              className: 'dcv-select', value: onDiff,
              onChange: (e) => { setOnDiff(e.target.value); setPreviewPlan(null) },
            },
              h('option', { value: 'overwrite' }, t('onDiffOverwrite')),
              h('option', { value: 'delete' }, t('onDiffDelete')),
              h('option', { value: 'skip' }, t('onDiffSkip')),
            ),
          ),
          h('div', { className: 'dcv-sub' }, t('compareHint')),
          h('div', { className: 'dcv-row' },
            h('button', { className: 'dcv-btn', disabled: busy || !zipPath, onClick: doPreview }, t('preview')),
            h('button', {
              className: 'dcv-btn', disabled: busy || !previewPlan, onClick: doApply,
            }, t('apply')),
          ),
          h('div', { className: 'dcv-sub' }, t('externalHint')),
          h('div', { className: 'dcv-warn' }, t('warning')),
          previewPlan && h('div', null,
            h('div', { className: 'dcv-pre' },
              t('summary') + '\n' +
              (previewPlan.targetHomes || []).map((home) =>
                t('restoreTargets') + ' · ' + home.label + ': ' + home.path).join('\n') + '\n' +
              (previewPlan.sourceHomes || []).map((home) =>
                t('sourceHomes') + ' · ' + home.label + ': ' + home.source).join('\n') +
              (previewPlan.sourceHomes?.length ? '\n' : '') +
              JSON.stringify(previewPlan.summary, null, 2)),
            previewPlan.summary && h('div', { className: 'dcv-row' },
              h('span', { className: 'dcv-stat' }, t('stIdentical') + ': ' + (previewPlan.summary.identical || 0)),
              h('span', { className: 'dcv-stat' }, t('stDifferent') + ': ' + (previewPlan.summary.different || 0)),
              h('span', { className: 'dcv-stat' }, t('stMissing') + ': ' + (previewPlan.summary.missingInTarget || 0)),
              h('span', { className: 'dcv-stat' }, t('actDelete') + ': ' + (previewPlan.summary.delete || 0)),
              h('span', { className: 'dcv-stat' }, t('actUnchanged') + ': ' + (previewPlan.summary.unchanged || 0)),
            ),
            (previewPlan.actions || []).length === 0
              ? h('div', { className: 'dcv-sub' }, t('noActions'))
              : h('div', { className: 'dcv-actions' }, (previewPlan.actions || []).map((a, i) => {
                  const cmp = a.comparison || {}
                  const statusKey = STATUS_LABEL_KEY[cmp.status]
                  const badgeKey = ACT_LABEL_KEY[a.action] || a.action
                  return h('div', { className: 'dcv-act', key: a.role + ':' + a.rel + ':' + i },
                    h('span', { className: 'dcv-badge ' + a.action }, t(badgeKey)),
                    h('span', { className: 'dcv-rel' }, a.rel),
                    statusKey && h('span', { className: 'dcv-st' }, t(statusKey)),
                  )
                })),
            previewPlan.environmentPlan && h('div', { className: 'dcv-actions' },
              h('div', { className: 'dcv-title' }, t('environmentChanges')),
              previewPlan.environmentPlan.available === false
                ? h('div', { className: 'dcv-warn' }, t('environmentUnavailable'))
                : (previewPlan.environmentPlan.actions || []).length === 0
                  ? h('div', { className: 'dcv-sub' }, t('environmentEmpty'))
                  : (previewPlan.environmentPlan.actions || []).map((action) => {
                      const checked = selectedEnvironmentIds.includes(action.id)
                      const labelKey = {
                        add: 'envAdd', conflict: 'envConflict', unchanged: 'envUnchanged',
                        update: 'envUpdate', 'missing-runtime': 'envMissingRuntime',
                        'missing-path': 'envMissingPath', 'skip-sensitive': 'envSensitive',
                      }[action.action] || action.action
                      return h('label', {
                        className: 'dcv-check', key: action.id,
                        style: { opacity: action.selectable ? 1 : 0.65 },
                      },
                        h('input', {
                          type: 'checkbox', checked,
                          disabled: !action.selectable,
                          onChange: (e) => setSelectedEnvironmentIds((ids) => e.target.checked
                            ? [...new Set([...ids, action.id])]
                            : ids.filter((id) => id !== action.id)),
                        }),
                        h('span', { className: 'dcv-badge ' + action.action }, t(labelKey)),
                        h('span', { className: 'dcv-rel' }, action.id),
                        action.targetFile && h('span', { className: 'dcv-st' }, action.targetFile),
                        action.missingPaths?.length > 0 && h('span', { className: 'dcv-st' }, action.missingPaths.join('; ')),
                      )
                    }),
              h('div', { className: 'dcv-sub' }, t('environmentSelected') + ': ' + selectedEnvironmentIds.length),
            ),
            previewPlan.pluginPlan && h('div', { className: 'dcv-actions' },
              h('div', { className: 'dcv-title' }, t('pluginChanges') + ' · ' + previewPlan.pluginPlan.profile),
              (previewPlan.pluginPlan.actions || []).length === 0
                ? h('div', { className: 'dcv-sub' }, t('pluginEmpty'))
                : (previewPlan.pluginPlan.actions || []).map((a, i) => {
                    const actionKey = PLUGIN_ACTION_LABEL_KEY[a.action] || a.action
                    const reasonKey = PLUGIN_REASON_LABEL_KEY[a.reason]
                    return h('div', { className: 'dcv-act', key: 'plugin:' + a.name + ':' + i },
                      h('span', { className: 'dcv-badge ' + a.action }, t(actionKey)),
                      h('span', { className: 'dcv-rel' },
                        a.name + '  ' + (a.targetVersion || '—') + ' → ' + a.desiredVersion),
                      h('span', { className: 'dcv-st' }, a.enabled ? t('pluginEnabled') : t('pluginDisabled')),
                      reasonKey
                        ? h('span', { className: 'dcv-st' }, t(reasonKey))
                        : a.reason && h('span', { className: 'dcv-st' }, a.reason),
                    )
                  }),
              (previewPlan.pluginPlan.warnings || []).map((warning, i) =>
                h('div', { className: 'dcv-warn', key: 'pw' + i }, warning)),
            ),
          ),
        ),
        error && h('div', { className: 'dcv-err' }, error),
        notice && h('div', { className: 'dcv-ok' }, notice),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-config-vault'
        style.textContent = CSS
        document.head.append(style)
        ctx.effect(() => () => style.remove(), 'config-vault: styles')
        ctx.effect(() => ctx.locale.register(NS, DICT), 'config-vault: dictionaries')
        const t = ctx.locale.bind(NS)
        const pickDir = makePicker(ctx)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'config-vault',
          order: 65,
          label: () => t('section.label'),
          locale: NS,
          inject: () => ({ t, pickDir }),
        }, VaultSection))
      },
    }
  },
})
