# dsh-vault（DSH 配置保险库）

一个用于 DSH (DeepSeek Harness) 的备份/迁移插件：把当前 DSH 的配置目录打包成一个自包含 zip；在新电脑或已有 DSH 的电脑上一键**加载到当前运行的 DSH 配置文件夹**——先完整备份目标，再按文件覆盖/新增；默认保留当前环境独有文件，可选精确同步。插件只记录目录，由目标机的 DSH 安装器按版本重装和校准，不直接复制插件实现。

> 当前包名为 `dsh-vault`（`dsh-config-vault` 是历史插件名，仍出现在路由路径与部分脚本标识中）。**v1.5.0** 起，活动 profile 的插件实现、依赖目录和锁文件不再进 ZIP；`manifest.plugins` 记住插件版本、来源与启用状态，安装时由 DSH 的插件安装器卸载重装旧版、补齐缺失插件、安装新增插件并校准选择，随后才合并非受管偏好。**v1.4.1** 起，安装结果只有在文件、插件、偏好步骤均无错误且环境步骤未失败时才为 `ok:true`，失败不会触发自动重启。加载目标始终是**当前运行的 DSH 配置目录**（`DSH_HOME` → `DSH_PROCESS_HOME` → `~/.dsh`），不是备份里的旧机器路径；默认覆盖式加载并保留当前环境独有文件。完整演进见 [VERSION_LOG.md](VERSION_LOG.md)。

## 交付物结构

```
dsh-vault/
├── index.js                 # Host 入口：4 个 Agent 工具 + /api/dsh-config-vault HTTP 路由
├── client.js                # 浏览器入口：设置页「配置保险库」面板
├── package.json             # bundle manifest（含 dsh.client）
├── cordis.patch.yml         # 插入到 profile 的 plugin row（不再写死任何机器路径）
├── lib/
│   ├── exclude.js           # 凭证/排除规则单一真源
│   ├── paths.js             # 路径校验
│   ├── homes.js             # 运行时解析当前 DSH 配置根（打包源 / 安装目标）
│   ├── zip.js               # 纯 node:zlib 流式 ZIP 写入器（含 ZIP64）
│   ├── unzip.js             # 纯 node:zlib ZIP 读取器（安装预览解压）
│   ├── pack.js              # 打包核心
│   ├── install.js           # 预览/备份/加载核心（目标合并 + 冲突去重）
│   ├── plugin-catalog.js    # 插件目录记录、版本计划、受管路径与偏好合并
│   ├── plugin-drivers.js    # 调用 DSH 进程内/外部插件安装器，不复制插件代码
│   ├── environment-collect.js / environment-plan.js / environment-apply.js
│   │                        # Windows 非敏感环境采集、差异计划、确认与回滚
│   ├── powershell.js        # PowerShell 调用与结果读取
│   ├── tools.js             # 四个工具编排
│   ├── routes.js            # 设置页的 Host HTTP 路由
│   └── settings.js          # UI 偏好持久化（备份路径）
├── scripts/
│   ├── pack.ps1             # 独立打包脚本（无需装插件）
│   ├── install.ps1          # 一键安装器（zip 内也放一份）
│   ├── install-console.ps1  # 外部命令窗口安装器（关闭/重启 DSH）
│   ├── install-external-cli.mjs # 外部窗口的 Node 安装核心（支持长路径）
│   ├── pack-cli.mjs / install-cli.mjs
│   ├── collect-environment.ps1 / environment-plan.ps1 / adapt-environment.ps1
│   └── _test_vault.mjs      # 旧版独立回归（含“旧路径不得作为目标”）
├── tests/                   # 源码仓库的 node:test 回归（不随 npm 包发布）
├── locale/{en,zh}.json
├── icon.svg
├── docs/DETAIL.md
├── DESIGN.md
└── VERSION_LOG.md
```

## 用法 0：设置页 UI（装机后，推荐）

打开 DSH 设置 → 左侧「配置保险库」分区：

- **备份保存路径**：点「选择…」用 DSH 目录选择器挑一个文件夹，保存后作为打包/预备份输出目录。
- **打包配置目录**：显示当前运行环境实际用于打包的目录。
- **安装目标（当前 DSH）**：显示加载备份时将写入的目录——取自当前 `DSH_HOME`，不是备份里的旧路径。
- **打包当前配置**：把当前配置目录打包成自包含 zip，并记录活动 profile 的插件目录；插件代码和安装器拥有的文件不进包。
- **选择备份加载文件**：点「选择…」挑目录 → 列出其中所有 `dsh-config-vault-*.zip`，点选即填入；也可手动粘贴绝对路径。
- **预览安装 / 确认安装**：预览零写入，显示目标目录、备份内来源（仅记录）、覆盖/新建/删除/跳过计数，以及逐插件的版本对照、安装/重装/启用/停用/保留/不可迁移动作和警告。
- **确认安装（外部控制台）**：点击后打开一个独立命令窗口，DSH 会在 5 秒内退出；窗口在 DSH 停止后执行安装。**仅当安装器退出码为 0、结果 JSON 为 `ok:true` 且生成了安装报告时**才自动重新启动 DSH；失败时保留证据且不自动重启。安装期间请勿关闭该窗口。日志在备份目录的 `install-console-*.log`，报告为 `restore-report-*.json`。
  - 外部窗口优先使用插件自带的 Node 安装核心（`install-external-cli.mjs` + `lib/install.js`），**支持超过 260 字符的深层路径**（旧版 vault 的 profiles/node_modules）；找不到 Node 核心时才回退 `install.ps1`。含插件目录时，Node 核心通过目标机 DSH 自带的 Electron/pnpm 安装器完成对账，同样以退出码、结果 JSON、`ok:true` 和安装报告四项确认成功。
- **保留当前目录中额外的文件**（默认勾选）：只覆盖/新增，保留新环境自己的文件；取消勾选则精确同步，当前目录里不在备份中的文件会被删除。

> 设置页依赖 Host 路由 `/api/dsh-config-vault/*`，由 DSH 自带 webServer 提供。改动 Host JS 后需**重启 DSH**（或重新加载 profile）才会生效；设置页 UI 改动刷新页面即可。

## 用法 A：Agent 工具（装了插件）

- `vault_pack` → 打包当前 DSH 配置目录并返回 zip 路径、已记录的插件目录
- `vault_install_preview` `{zipPath, keepExtras?}` → 返回预览句柄、当前安装目标、计数与 `pluginPlan`
- `vault_install` `{handle, confirm:true}` → 执行加载；`ok:true` 仅在文件写入、插件同步与偏好合并都无错误且未报告环境步骤失败时返回。失败时查看 `errors`、`environment`、`plugins`、`preferences` 与 `reportPath`。
- `vault_list` → 列出备份包

`vault_install_preview` 的 `targetProcessHome` / `targetUserHome` 仅用于有意覆盖目标；不传时一律取当前 `DSH_HOME`。

> `vault_install` 在 Agent 进程内执行，不会关闭当前 DSH；设置页「确认安装」走**外部控制台**，会退出并重启 DSH。需要彻底避免占用时请用设置页。

## 插件目录同步（v1.5）

打包时识别当前活动 profile，从直接依赖中只记录**已安装且声明了 `dsh.bundle`** 的插件。`manifest.plugins`（schema `dsh-plugin-catalog/1`）保存名称、精确版本、来源类别、可移植安装规格、目标启用状态与非受管偏好；它不是插件代码的备份。

- **不入包**：活动 profile 的 `node_modules/`、`.plugin-manager/`、`package.json`（作为原始文件）、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`package-lock.json`、`yarn.lock`、`.npmrc`。这些由 DSH/pnpm 在目标机生成或维护，安装时通过安装动作更新，不把源机字节直接写回。
- **可移植来源**：registry 依赖固定为 `名称@已安装精确版本`；Git 与 HTTP(S) 来源保留原规格。Git/URL 不固定 commit，也不读取 lockfile 反推；更新事务拒绝未固定来源时退回“卸载→安装指定规格”。本地路径、`file:/link:/portal:/workspace:`、内嵌凭证或无法识别的规格不写入安装规格，只作来源提示。
- **版本计划**：目标同版本同选择则保留；版本不同且启用状态不同则校准选择；版本相同但选择不同则启用/停用；未安装则安装；已声明但包缺失则移除后重装；目标版本较旧或版本不可比较则重装，旧版且运行环境提供 `updateBundle` 时走 DSH 的带回滚更新事务；**目标版本较新则保留目标并警告**。非可移植插件只有在目标机已装同一精确版本时才允许校准选择，否则报告不可迁移，不复制本机插件。
- **安全落地**：预览到应用之间重新读取目标插件并比对计划哈希；并发升级、降级或选择变化会拒绝，需重新预览。安装后重新读取实际包版本和 `dsh.profile.bundles` 核对；缺驱动、卸载/安装/更新/启用失败或核对不符都使结果失败，不报假成功。目标更新沿用旧启用状态时，成功后会按目录校准。
- **偏好边界**：只有插件步骤成功后才合并记录的非受管 profile 偏好；`name`、`version`、`dependencies`、脚本、engines、`pnpm` 等安装器拥有的字段以及 `dsh.profile`、`dsh.profile.bundles` 不覆盖。合并是本地原子写入，不触发包管理器重装。
- **驱动边界**：DSH 内的 Agent/设置页走运行中的 `pluginManager` 服务（安装、更新事务、选择校准）；设置页外部控制台走 DSH 自带 Electron/pnpm 安装命令。两者都要求目标 DSH 能正常安装插件。独立 PowerShell `install.ps1` 会拒绝含插件目录的 vault，避免假称已同步插件；没有驱动的 Node 直装同样会返回失败。
- 旧 vault 没有 `manifest.plugins` 时保持原文件迁移行为；这是兼容旧包，不是新版推荐路径。新版不再把插件源码纳入新归档。

## Windows 用户环境迁移（v1.4）

Windows 打包默认附带一份**非敏感用户环境清单**（vault 内 `environment/manifest.json`）；非 Windows 平台不采集。设置页可关闭“包含非敏感用户环境（Windows）”，也可追加允许收集的环境变量名。启用采集时，收集失败会中止打包，避免产生看似完整但缺少环境的备份。

- **会收集**：用户级环境变量、User PATH、npm/pnpm 用户配置、Git 的非敏感用户配置、运行时存在性，以及受限配置文件中源 DSH home 的路径引用。
- **不会收集或写入**：sessions、浏览器状态、Cookie、凭证、Token、API Key、代理 URL 中的凭证、私钥、SSH agent、密钥链、HKLM、系统 PATH、服务、UAC 或登录脚本。
- **安装预览**：环境操作与文件安装分开显示，状态包括 `add`、`conflict`、`unchanged`、`missing-runtime`、`missing-path`、`skip-sensitive`。只有可选操作会默认勾选；冲突、缺失运行时和敏感项不可选。
- **显式确认**：只有调用方明确传入 `environmentActions`（UI 勾选、工具参数或重复 CLI 参数）才会修改环境。省略该参数时，文件照常安装，环境零写入；旧 vault 没有环境清单时行为不变。
- **用户作用域**：仅写 HKCU 用户变量、User PATH 和用户 npm/pnpm/Git 配置，不安装软件、不提权。预览带 `stateHash`，应用前重新采集当前状态；状态变化会拒绝写入。
- **回滚**：首次环境写入前生成 `<备份目录>/environment/environment-rollback.json`；文件重写另有逐文件备份。环境应用失败时保留已完成的文件安装报告，并在错误中返回回滚路径。
- **失败语义（v1.4.1）**：环境步骤返回 `ok:false` 时，`vault_install` 与 HTTP 安装接口也返回失败（HTTP 500）；`install-cli.mjs` 与 `install-external-cli.mjs` 写失败结果并以退出码 1 结束。结构化结果与报告仍保留，不会伪装成成功。
- **环境清单字段**：当前环境状态中可选的 `userEnvironment` / `pathEntries` / `runtimes` 为 `null` 或缺失时按空数组处理；标量等非数组输入会明确报错，不静默改写。当前环境对象整体缺失仍安全降级为“环境预览不可用”。

已知限制：不迁移凭证，不自动安装 Node/DSH/Git/npm/pnpm/PowerShell，不保证任意第三方工具的路径重写；只处理允许根目录内的受限文本配置。环境变量和 User PATH 的修改通常需要重新登录或重启终端后才能被新进程完全看到。

Agent 工具示例：

```json
{
  "handle": "<preview handle>",
  "confirm": true,
  "environmentActions": ["env:HTTP_PROXY", "path:user", "config:npm:registry", "config:git:core.autocrlf"]
}
```

CLI 示例：

```powershell
# 打包时关闭环境收集，或追加变量名
node .\scripts\pack-cli.mjs --no-environment
node .\scripts\pack-cli.mjs --environment-name MY_SAFE_SETTING

# 安装时重复传入预览中的操作 ID
node .\scripts\install-cli.mjs --zip <zip> --environment-action env:HTTP_PROXY --environment-action path:user --confirm
```

## 用法 B：独立脚本（新机无需装插件）

打包（本机）：
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\pack.ps1 -OutputDir "<备份输出目录>"
```

加载（新机，zip 解压后；默认写入当前 DSH_HOME，先预览）：
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -WhatIf
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -Confirm
# 精确同步（删除当前目录中多余文件）：追加 -DeleteExtras
# 显式指定目标：-TargetProcessHome <dir> -TargetUserHome <dir>
```

> 独立 `install.ps1` 使用 .NET `ZipFile.ExtractToDirectory`，在包含超长 `profiles/**/node_modules` 路径的备份上可能触发 `PathTooLongException`。请优先使用设置页的外部控制台安装（Node 核心），或在新机上使用较短的 `DSH_HOME`。

> **v1.5 插件目录需要目标机的 DSH 安装器。** 如果 zip 含 `manifest.plugins`，独立 `install.ps1` 会明确拒绝整个安装，而不是跳过插件后假装成功；没有注入 `pluginDriver` 的 `install-cli.mjs` 直装也会在插件对账时返回失败和报告。`pack.ps1` 仅在环境中已有 `DSH_PROFILE` / `DSH_PROFILE_DIR`（例如从 DSH 内部终端运行）时记录活动 profile 的插件目录；否则沿用旧式文件归档。“新机只装 DSH → 设置页选择 zip → 预览 → 外部控制台确认”是完整的目录迁移路径，独立 PowerShell 入口面向旧式 vault。

## 路径规则（v1.1）

1. `DSH_HOME`（存在且为目录）优先，其次 `DSH_PROCESS_HOME`，最后 `~/.dsh`。
2. 打包源 = 当前配置根；若插件 Config 显式提供了存在的旧版 process/user home，则按配置打包，但相同路径会去重。
3. 加载目标 = 当前配置根；**manifest.homes[].source 只写入报告作溯源，绝不作为写入目标**。
4. 当前环境只有一个根时，vault 的 `homes/process-home/*` 与 `homes/user-home/*` 都映射到该根；同一相对路径以 process-home 为准，冲突计入 `skippedConflict`。
5. 目标目录不存在时拒绝安装，不会自动创建旧路径。

## 排除规则（与 lib/exclude.js 同步）

- 凭证文件名：精确匹配 `.credentials.yaml`、`.credentials.yml`、`.env`；前缀 `credentials.`、`token`、`id_rsa`、`.env.`；后缀 `.pem`、`.key`、`.cert`、`.pfx`、`.p12`、`.keystore`、`.apikey`。真实数据/配置仍受保护，但 `.js`、`.mjs`、`.ts`、`.py`、`.ps1` 等源码扩展名不因名称像凭证而被排除（例如 `token-store.js` 会正常打包）。
- 任意层级目录段：`.dsh-memory/`、`backups/`；浏览器与密钥目录 `.ssh/`、`.gnupg/`、`.aws/`、`.azure/`、`.kube/`、`network/`、`local storage/`、`session storage/`。
- 状态文件：`cookies`、`cookies-journal`、`login data`、`web data`。
- 仅**顶层** `sessions/` 默认排除；依赖源码目录（如 `plugins/example/sessions/`）不因此被误排除。
- 识别到活动 profile 时，仅对该 profile 排除安装器拥有的 `package.json`、`node_modules/`、`.plugin-manager/`、锁文件、工作区文件与 `.npmrc`，由 `manifest.plugins` 目录驱动目标机安装；其他 profile 或旧式归档不套用这项过滤。目录中的来源与版本规则见上文「插件目录同步」。
- 精确同步（`keepExtras:false`）也不会把上述排除项当作“多余文件”删除。

## 验证

- 旧版独立回归：`node scripts/_test_vault.mjs`（覆盖打包排除、零写入预览、精确同步、合并到单一当前根、旧路径不参与写入、冲突以 process-home 优先）。
- 源码仓库完整回归：在允许子进程的终端运行 `node --test "tests/*.test.mjs"`（Windows PowerShell 保留引号，由 Node 解析通配符）。测试包含真实 PowerShell 子进程场景；若运行器阻止子进程创建，相关用例会因 `spawn EPERM` 失败或跳过，不等同于通过。v1.5.0 实测 **81/81 通过、0 跳过**，含插件目录 16 项、驱动事务 6 项、安装对账集成 4 项、客户端预览 2 项；并额外以目标机 DSH Electron 运行时确认 `resourcesPath` 和外部驱动的 `runPluginCommand` / `saveManifest` 可加载。
- 旧 `restore-reliability` 场景仍覆盖嵌套目录创建、可选环境字段、环境适配器失败上报及控制台 BOM 检查。v1.5 尚未在真实目标机上执行会结束当前 DSH 的完整外部“卸载旧版→安装新版”重启演练；现有证据是安装器契约测试、集成测试与 Electron 模块加载探测，未把该端到端演练计作通过。
- 独立安装器：`scripts/install.ps1` 已在 PowerShell 5.1 下实测 `-WhatIf` / 默认覆盖 / `-DeleteExtras` / 仅靠 `DSH_HOME` 解析目标。

## 排错

- 设置页显示 `配置保险库 API 未注册 (404)` 或旧版的 `not found`：Host 代码更新后运行实例没有重新挂载路由。重启 DSH，或在插件管理里禁用再启用 `dsh-config-vault`，然后刷新设置页。
- `v1.1.1` 起 Host 入口用 `ctx.inject(['webServer'])` 等待服务就绪，不再在 `apply()` 时用 `ctx.get()` 取快照，避免服务晚就绪时路由被永久跳过。
- `v1.1.2` 起预备份会跳过被其他进程独占的文件（典型是 Chromium 的 `electron-user-data/Network/Cookies` 与 LevelDB `LOCK`），不再因 `EBUSY` 中止整个安装；对应覆盖/删除动作也会跳过并在 `restore-report-*.json` 的 `backupSkipped` / `skippedLocked` 中列出。
- `v1.2.1` 起外部窗口改用 Node 安装核心，修复 `PathTooLongException`；如果日志仍显示 `ExtractToDirectory`/260 字符，说明回退到了 `install.ps1`，检查 DSH 可执行文件是否能以 `ELECTRON_RUN_AS_NODE=1` 运行。
- `v1.4.1` 起若控制台提示“安装失败或结果未确认；DSH 不会自动重启”，先检查 `install-console-*.log`、`restore-report-*.json` 以及 `environment/environment-result.json`。这不是成功提示，即使安装器进程退出或未写出结果文件也不会被当作成功。
