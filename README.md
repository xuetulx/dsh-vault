# dsh-config-vault

一个用于 DSH (DeepSeek Harness) 的备份/迁移插件：把当前 DSH 的配置目录打包成一个自包含 zip；在新电脑或已有 DSH 的电脑上一键**加载到当前运行的 DSH 配置文件夹**——先完整备份目标，再按文件覆盖/新增；默认保留当前环境独有文件，可选精确同步。

> **v1.1 关键变化**：加载备份时，目标始终取**当前运行的 DSH 配置目录**（`DSH_HOME`，其次 `DSH_PROCESS_HOME`，最后 `~/.dsh`），**不再使用备份 zip 里记录的旧机器路径**。当当前环境只有一个配置根时，vault 内的 process-home 与 user-home 内容会合并到该根（同路径以 process-home 为准）。默认改为**覆盖式加载**（保留当前目录中多余文件），取消勾选 / 传 `keepExtras:false` 才做精确同步并删除多余文件。

## 交付物结构

```
plugins/dsh-config-vault/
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
│   ├── tools.js             # 四个工具编排
│   ├── routes.js            # 设置页的 Host HTTP 路由
│   └── settings.js          # UI 偏好持久化（备份路径）
├── scripts/
│   ├── pack.ps1             # 独立打包脚本（无需装插件）
│   ├── install.ps1          # 一键安装器（zip 内也放一份）
│   ├── install-console.ps1  # 外部命令窗口安装器（关闭/重启 DSH）
│   ├── install-external-cli.mjs # 外部窗口的 Node 安装核心（支持长路径）
│   ├── pack-cli.mjs / install-cli.mjs
│   └── _test_vault.mjs      # 单元测试（含“旧路径不得作为目标”回归）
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
- **打包当前配置**：把当前配置目录打包成自包含 zip。
- **选择备份加载文件**：点「选择…」挑目录 → 列出其中所有 `dsh-config-vault-*.zip`，点选即填入；也可手动粘贴绝对路径。
- **预览安装 / 确认安装**：预览零写入，显示目标目录、备份内来源（仅记录）与覆盖/新建/删除/跳过计数。
- **确认安装（外部控制台）**：点击后打开一个独立命令窗口，DSH 会在 5 秒内退出；窗口在 DSH 停止后执行安装，完成后自动重新启动 DSH。安装期间请勿关闭该窗口。日志在备份目录的 `install-console-*.log`。
  - 外部窗口优先使用插件自带的 Node 安装核心（`install-external-cli.mjs` + `lib/install.js`），**支持超过 260 字符的深层路径**（profiles/node_modules）；找不到 Node 核心时才回退 `install.ps1`。
- **保留当前目录中额外的文件**（默认勾选）：只覆盖/新增，保留新环境自己的文件；取消勾选则精确同步，当前目录里不在备份中的文件会被删除。

> 设置页依赖 Host 路由 `/api/dsh-config-vault/*`，由 DSH 自带 webServer 提供。改动 Host JS 后需**重启 DSH**（或重新加载 profile）才会生效；设置页 UI 改动刷新页面即可。

## 用法 A：Agent 工具（装了插件）

- `vault_pack` → 打包当前 DSH 配置目录并返回 zip 路径
- `vault_install_preview` `{zipPath, keepExtras?}` → 返回预览句柄、当前安装目标与计数
- `vault_install` `{handle, confirm:true}` → 执行加载
- `vault_list` → 列出备份包

`vault_install_preview` 的 `targetProcessHome` / `targetUserHome` 仅用于有意覆盖目标；不传时一律取当前 `DSH_HOME`。

> `vault_install` 在 Agent 进程内执行，不会关闭当前 DSH；设置页「确认安装」走**外部控制台**，会退出并重启 DSH。需要彻底避免占用时请用设置页。

## Windows 用户环境迁移（v1.4）

Windows 打包默认附带一份**非敏感用户环境清单**（vault 内 `environment/manifest.json`），设置页可关闭“包含非敏感用户环境（Windows）”，也可追加允许收集的环境变量名。收集失败会中止打包，避免产生看似完整但缺少环境的备份。

- **会收集**：用户级环境变量、User PATH、npm/pnpm 用户配置、Git 的非敏感用户配置、运行时存在性，以及受限配置文件中源 DSH home 的路径引用。
- **不会收集或写入**：sessions、浏览器状态、Cookie、凭证、Token、API Key、代理 URL 中的凭证、私钥、SSH agent、密钥链、HKLM、系统 PATH、服务、UAC 或登录脚本。
- **安装预览**：环境操作与文件安装分开显示，状态包括 `add`、`conflict`、`unchanged`、`missing-runtime`、`missing-path`、`skip-sensitive`。只有可选操作会默认勾选；冲突、缺失运行时和敏感项不可选。
- **显式确认**：只有调用方明确传入 `environmentActions`（UI 勾选、工具参数或重复 CLI 参数）才会修改环境。省略该参数时，文件照常安装，环境零写入；旧 vault 没有环境清单时行为不变。
- **用户作用域**：仅写 HKCU 用户变量、User PATH 和用户 npm/pnpm/Git 配置，不安装软件、不提权。预览带 `stateHash`，应用前重新采集当前状态；状态变化会拒绝写入。
- **回滚**：首次环境写入前生成 `<备份目录>/environment/environment-rollback.json`；文件重写另有逐文件备份。环境应用失败时保留已完成的文件安装报告，并在错误中返回回滚路径。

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
powershell -ExecutionPolicy Bypass -File .\scripts\pack.ps1 -OutputDir "E:\aidata\dsh\dsh-backups"
```

加载（新机，zip 解压后；默认写入当前 DSH_HOME，先预览）：
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -WhatIf
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -Confirm
# 精确同步（删除当前目录中多余文件）：追加 -DeleteExtras
# 显式指定目标：-TargetProcessHome <dir> -TargetUserHome <dir>
```

> 独立 `install.ps1` 使用 .NET `ZipFile.ExtractToDirectory`，在包含超长 `profiles/**/node_modules` 路径的备份上可能触发 `PathTooLongException`。请优先使用设置页的外部控制台安装（Node 核心），或在新机上使用较短的 `DSH_HOME`。

## 路径规则（v1.1）

1. `DSH_HOME`（存在且为目录）优先，其次 `DSH_PROCESS_HOME`，最后 `~/.dsh`。
2. 打包源 = 当前配置根；若插件 Config 显式提供了存在的旧版 process/user home，则按配置打包，但相同路径会去重。
3. 加载目标 = 当前配置根；**manifest.homes[].source 只写入报告作溯源，绝不作为写入目标**。
4. 当前环境只有一个根时，vault 的 `homes/process-home/*` 与 `homes/user-home/*` 都映射到该根；同一相对路径以 process-home 为准，冲突计入 `skippedConflict`。
5. 目标目录不存在时拒绝安装，不会自动创建旧路径。

## 排除规则（与 lib/exclude.js 同步）

- 文件名：`.credentials.yaml`、`.env`、`.env.*`、`credentials.*`、`token*`、`id_rsa*`、`*.pem`、`*.key`、`*.cert`、`*.pfx`、`*.p12`、`*.keystore`、`*.apikey`
- 目录段：`.dsh-memory/`、`backups/`
- 顶层 `sessions/` 默认排除；依赖源码目录中名为 `sessions` 的子目录不因此被误排除。

## 验证

- 单元测试：`node scripts/_test_vault.mjs`（覆盖打包排除、零写入预览、精确同步、合并到单一当前根、旧路径不参与写入、冲突以 process-home 优先）。
- 独立安装器：`scripts/install.ps1` 已在 PowerShell 5.1 下实测 `-WhatIf` / 默认覆盖 / `-DeleteExtras` / 仅靠 `DSH_HOME` 解析目标。

## 排错

- 设置页显示 `配置保险库 API 未注册 (404)` 或旧版的 `not found`：Host 代码更新后运行实例没有重新挂载路由。重启 DSH，或在插件管理里禁用再启用 `dsh-config-vault`，然后刷新设置页。
- `v1.1.1` 起 Host 入口用 `ctx.inject(['webServer'])` 等待服务就绪，不再在 `apply()` 时用 `ctx.get()` 取快照，避免服务晚就绪时路由被永久跳过。
- `v1.1.2` 起预备份会跳过被其他进程独占的文件（典型是 Chromium 的 `electron-user-data/Network/Cookies` 与 LevelDB `LOCK`），不再因 `EBUSY` 中止整个安装；对应覆盖/删除动作也会跳过并在 `restore-report-*.json` 的 `backupSkipped` / `skippedLocked` 中列出。
- `v1.2.1` 起外部窗口改用 Node 安装核心，修复 `PathTooLongException`；如果日志仍显示 `ExtractToDirectory`/260 字符，说明回退到了 `install.ps1`，检查 DSH 可执行文件是否能以 `ELECTRON_RUN_AS_NODE=1` 运行。

