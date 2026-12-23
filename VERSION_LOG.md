# VERSION_LOG — dsh-config-vault

## v1.5.0 — 2026-12-23

**功能**：插件迁移从“复制插件代码和 pnpm 产物”改为“记录插件目录 + 由目标 DSH 安装器重装/校准”。适合只同步插件选择、让目标环境自己生成属于安装器的文件。

- 新增 `lib/plugin-catalog.js`：活动 profile 直接依赖中筛选已安装的 `dsh.bundle`；记录精确版本、可移植来源、安装规格、启用选择和非受管偏好；registry 固定精确版本，Git/HTTP(S) 保留原始规格，本地/workspace/凭证来源不可移植；只排除活动 profile 的 `node_modules/`、`.plugin-manager/`、`package.json` 及锁/工作区/`.npmrc`，归档写 `manifest.plugins`（`dsh-plugin-catalog/1`）。偏好合并剥离 `dependencies`、`scripts`、`engines`、`dsh.profile` 等安装器字段。
- 新增 `lib/plugin-drivers.js`：进程内驱动使用 `pluginManager` 的安装、移除、启停与 `updateBundle` 事务，校验嵌套失败和期望版本并在成功更新后校准选择；外部冷安装驱动加载目标 DSH 自带 pnpm 命令和 manifest API，不复制任何插件产物。旧版更新遇到未固定来源或不可用事务时仅在目标仍旧于记录版本时回退卸载→安装；并发升级到更新版本会拒绝降级。
- `lib/install.js`：预览给出逐插件版本对照与动作；应用前重读目标并比对插件状态指纹；先完成插件步骤与读盘版本/选择核验，成功后才合并非受管偏好；任何插件或偏好错误令安装失败，不返回假 `ok:true`。
- `lib/pack.js` / `lib/tools.js` / `lib/routes.js` / `client.js` / `scripts/install-external-cli.mjs`：打包结果/设置预览展示目录、动作和原因；外部控制台 Node 核心注入目标 DSH 插件驱动；独立 PowerShell 安装器拒绝含插件目录的 vault，避免声称完整迁移却漏插件。旧式无 `manifest.plugins` 的归档保留原文件加载行为。
- 边界加固：目标侧只有包在 profile 的直接 `dependencies` 中且确实提供 `dsh.bundle` 才视为已安装；profile 名校验拒绝 `.`、`..`、点前缀和尾点；来源 URL 的内嵌凭据检测覆盖 fragment/分号参数；偏好原子替换失败时清理临时文件。
- 文档同步 `README.md`、`docs/DETAIL.md`：区分插件目录与旧式文件备份，说明版本计划、来源可移植性、偏好/失败/核验边界及新机使用方式。`package.json` 升版至 1.5.0。

**验证**：`node --test "tests/*.test.mjs"` 81/81 通过、0 跳过（需允许子进程；含目录/驱动/集成新增用例 28 项）。另用本机 DSH Electron 运行环境确认 `resourcesPath` 可用，`loadPluginOperations` 可加载 `runPluginCommand` 与 `saveManifest`。未在真实目标机执行会退出当前 DSH 的完整外部重启/重装演练，未将该演练计作通过。

**影响范围**：新打出的活动 profile 归档不再包含插件源码、依赖树及锁文件，新增 `manifest.plugins`；安装时会产生真实 pnpm/DSH 插件安装动作，需要目标 DSH 可用且联网取得 registry/Git/URL 来源。本地或 workspace 插件若不满足目标同版本已装条件会明确报不可迁移。独立 `install.ps1` 以及无驱动的 Node 直装不能完成新式目录迁移；旧归档加载语义不变。

## v1.4.1 — 2026-12-22

**修复**：安装成功判定失真、环境适配器失败被掩盖，以及环境清单可选字段的边界。

- `lib/install.js`：`applyInstall` 返回真实 `ok`——仅当文件动作无错误且环境步骤未返回 `ok:false`。环境适配器结构化失败仍保留 `reportPath`、`environment` 与落盘结果，不再出现“报告已失败但调用返回成功”。
- `lib/tools.js` / `lib/routes.js`：`vault_install` 透传真实 `ok`；HTTP `/install/apply` 对失败返回 500，不再覆盖为硬编码成功。预览句柄绑定与默认保留额外文件的策略不变。
- `scripts/install-cli.mjs`：直装把预览句柄传入执行阶段；失败时退出码 1。`scripts/install-external-cli.mjs` 以核心返回的 `ok` 作为成功条件并写失败结果。
- `scripts/install-console.ps1`：只有退出码 0、结果可读且 `ok:true`、存在 restore-report 才自动重启；任何失败/结果缺失保留警告和证据并非零退出，禁止自动拉起 DSH。保持 PowerShell 5.1 兼容与 UTF-8 BOM。
- `lib/environment-plan.js`：当前环境对象的可选数组字段 `userEnvironment` / `pathEntries` / `runtimes` 对 `null`/缺失按空数组处理；标量等非数组输入明确报错。当前环境整体缺失仍安全降级为预览不可用。
- `tests/restore-reliability.test.mjs`：补缺失嵌套目录创建、`keepExtras:false` 删除、可选环境字段、环境适配器 `ok:false` 落盘与非零退出场景。文档同步 README、docs/DETAIL.md，并在历史 DESIGN.md 顶部标明现行规范。

**验证**：环境预览/合并与恢复可靠性共 24 项，23 通过、1 项因沙箱阻止 PowerShell 子进程而明确跳过；旧版独立回归全部通过。独立 CLI 成功与人为写入失败用真实退出码和报告手工核对；受限 PowerShell 终端的失败路径返回非零且确认不自动重启。跳过项未计作通过。

**影响范围**：`vault_install` 返回对象新增真实 `ok`（原调用方若只检查返回值而非 `ok` 不受影响）；HTTP 失败状态码由 200 改为 500；外部控制台失败不再自动重启。vault 格式、CLI 参数与正常成功路径保持兼容。

## v1.4.0 — 2026-12-16

- 新增 Windows 非敏感用户环境预览与按项迁移。
- 支持用户环境变量、User PATH、npm/pnpm/Git 用户配置及受限路径重写。
- 排除 sessions、浏览器状态、凭证和密钥链数据。
- 环境变更支持预览绑定、确认、回滚和旧 vault 兼容。
- 独立安装器同步校验环境清单 schema 与哈希，拒绝被篡改的环境元数据。

**影响范围**：打包 ZIP 新增可选 `environment/` 子树；工具、HTTP 路由、设置页和 CLI 增加环境采集/选择参数。省略 `environmentActions` 时保持旧行为，不修改环境。

## v1.3.0 — 2026-12-15

**适配**：支持 DSH 0.3.0-rc.2 及后续 0.3.x。

- 更新 `engines.dsh` 为 `>=0.3.0-rc.2 <0.4.0-0`，避免新版插件管理器因缺少显式 DSH 版本范围而拒绝启用。
- 将 `@deepseek-ai/dsh-tools` peer 范围调整为 `>=0.3.0-rc.2 <0.4.0-0`，与当前运行时提供的 0.3.x API 对齐。
- 核对 0.3.0-rc.2 的 WebServer `register`、Locale 字典注册、Settings 分区插槽及 `defineTool` 执行/渲染接口，现有调用保持兼容。
- 新增 Host 入口与客户端模块烟雾测试；既有 56 项打包、预览、安装、迁移与凭证保护测试全部通过。

**影响范围**：插件兼容性元数据、版本号与测试；vault 格式及现有工具参数/API 不变。

## v1.2.1 — 2026-11-30

**修复**：外部控制台安装报 `PathTooLongException`（“fully qualified file name must be less than 260 characters”）。

- 根因：外部窗口调用 `install.ps1`，其中 `ZipFile.ExtractToDirectory` 使用 .NET Framework 的 MAX_PATH 限制；备份里的 `profiles/**/node_modules` 深层路径超过 260 字符。
- 新增 `scripts/install-external-cli.mjs`：复用 `lib/install.js` 的 Node 安装核心（`extractZip` + `previewInstall` + `applyInstall`），Node 的 `fs` 支持长路径；解压、计划、预备份、写入、报告全部与设置页预览一致。
- `install-console.ps1` 优先通过 `DSH NEXT.exe` + `ELECTRON_RUN_AS_NODE=1` 运行该 CLI，并用 `ProcessStartInfo` 获取真实退出码；找不到 Node 核心时才回退 `install.ps1`（注明长路径限制）。
- 真实验证：真实 1.4GB vault 在临时目标上 `applied=31682 errors=0`，深路径正常；通过 `DSH NEXT.exe` 以 Node 模式执行同样通过。

## v1.2.0 — 2026-11-30

**功能**：设置页「确认安装」改为**外部命令窗口安装**，从根上避免 DSH/Electron 占用文件。

- 点击确认后，Host 在备份目录写入启动配置 JSON，并通过 `cmd.exe /c start … powershell.exe` 打开一个独立命令窗口（`detached`，不在 DSH 进程树内），然后立即返回提示。
- 外部窗口执行 `scripts/install-console.ps1`：等待 5 秒 → 优雅关闭 DSH，超时强制结束所有 `DSH NEXT` 进程 → 等文件句柄释放 → 运行 `scripts/install.ps1 -Confirm` → 成功后用 `DSH NEXT.exe` 重新启动 DSH；失败则保留窗口和日志。
- 安装期间 DSH 已退出，不再有 `Network/Cookies`、LevelDB `LOCK`、session/log 句柄占用；v1.1.2 的占用跳过逻辑仍作为兜底。
- 新增路由 `POST /api/dsh-config-vault/install/external`；设置页改用它，Agent 工具 `vault_install` 仍保持进程内执行（不关闭当前会话）。
- 启动方式已实测：`cmd /c start "" powershell.exe -File … -Config …` 能打开真实控制台，脚本结束后窗口自动关闭。
- 日志：`<备份目录>/install-console-<时间戳>.log`；安装报告仍为 `restore-report-<时间戳>.json`。
- 版本 `1.2.0`。

## v1.1.2 — 2026-11-30

**修复**：确认安装时报 `EBUSY: resource busy or locked, read`，安装被整体中止。

- 根因：预备份把当前 DSH home 的每个文件直接流式写入 ZIP；运行中的 Chromium 会独占 `electron-user-data/Network/Cookies` 与 LevelDB `LOCK` 文件，读到这些文件即抛 EBUSY，整个安装随之中止。
- 修复：预备份先完整读取文件再写 ZIP 条目；读不到（EBUSY/EPERM/EACCES/ENOENT）的文件跳过并记录，不再中途写坏 ZIP。对应目标的覆盖/删除动作也一并跳过，保持占用文件原样；其余文件正常加载。
- 报告新增 `backupSkipped` 与 `skippedLocked`；设置页完成提示会显示跳过数量。
- 独立安装器 `install.ps1` 同步为逐文件 `ZipArchive` 写入 + 占用跳过。
- 在本机真实 `C:\Users\Administrator\.dsh` 实测：7,108 个文件、124 MB 预备份 5.1 秒完成，仅跳过 3 个 Chromium 占用文件（Cookies、Local Storage LOCK、Session Storage LOCK）。

## v1.1.1 — 2026-11-30

**修复**：设置页 `/api/dsh-config-vault/*` 返回 404，界面显示 `not found`。

- 根因：`index.js` 在 `apply()` 时用 `ctx.get('webServer')` 取服务快照；本次 DSH 重启时 `webServer` 晚于插件就绪，路由注册分支被静默跳过，设置页拿不到 `/status`。
- 修复：改用 Cordis 的 `ctx.inject(['webServer'], …)` / `ctx.inject(['tools'], …)` 等待服务就绪（与 `dshmarket` 一致），服务替换时自动重注册；不再依赖 apply 时刻的服务顺序。
- 客户端：`/api` 返回 404 时给出明确提示（重启 DSH 或重新加载插件后刷新），不再只显示 `not found`。
- 验证：通过 `plugin_manager` 关闭/启用 `include:dsh-config-vault` 让运行实例重新 apply，四个 `vault_*` 工具 schema 随即刷新；宿主无 config-vault 报错。

## v1.1.0 — 2026-11-30

**变更摘要**：加载备份文件时，目标改为当前运行的 DSH 配置目录；不再使用备份内记录的旧机器路径。

- 新增 `lib/homes.js`：运行时解析 `DSH_HOME` → `DSH_PROCESS_HOME` → `~/.dsh`；打包源与安装目标共用同一套解析。
- `lib/install.js`：预览/安装接受实时目标；同一目标根合并 process-home/user-home，同路径以 process-home 为准（`skippedConflict`）；拒绝越出目标根的条目；默认覆盖式加载（`keepExtras` 默认 true）；预备份按去重后的目标目录执行；报告记录 `targets` 与仅作溯源的 `sourceHomes`。
- `lib/routes.js` / `lib/tools.js`：预览不再读取 Config 中的旧 home；状态页新增「安装目标（当前 DSH）」与实时告警；打包源回退到当前 DSH 根。
- `client.js`：显示当前安装目标与备份内来源；默认勾选「保留当前目录中额外的文件」。
- `cordis.patch.yml`：删除 `C:/Users/...`、`D:/3.aidata/...` 等机器相关绝对路径。
- `scripts/install.ps1`：目标只取当前环境；两角色合并与冲突去重；默认覆盖式加载，`-DeleteExtras` 才精确同步；预备份去重；报告记录目标与来源。
- 测试：`scripts/_test_vault.mjs` 新增“合并到单一当前根 / 旧来源不参与写入 / 冲突优先 process-home / 默认保留现状”断言；`install.ps1` 在 PowerShell 5.1 下实测 dry-run、覆盖、精确同步与仅靠 `DSH_HOME` 解析目标。

**影响范围**：设置页、4 个 Agent 工具、独立安装器；vault 格式仍为 `dsh-config-vault/1`，旧 zip 可直接加载。Host 代码改动需重启 DSH 生效。

## v1.0.0 — 2026-11-30

- 初版：打包 process-home + user-home 为自包含 zip；预览/确认安装；凭证排除与目标侧凭证保护；设置页 UI；独立 PowerShell 安装器。
