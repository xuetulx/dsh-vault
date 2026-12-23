# DSH 配置保险库插件（dsh-config-vault）设计

- 日期：2026-11-30
- 状态：历史设计记录（原始方案保留作决策依据；**当前实现以 [README.md](README.md)、[docs/DETAIL.md](docs/DETAIL.md) 和 [VERSION_LOG.md](VERSION_LOG.md) 为准**）
- 方案：B（插件 + 自包含 zip + 内置 PowerShell 一键安装器）
- 用户批准记录：方案 B 及整体设计已批准；差异处理=文件级覆盖；多余配置=直接删除

> **v1.1 变更（2026-11-30）**：本文 §2/§4.2 记录的“本机两份 home / 旧绝对路径 / 默认删除多余文件”已不再适用于加载流程。加载目标现在始终取**当前运行的 DSH 配置根**（`DSH_HOME` → `DSH_PROCESS_HOME` → `~/.dsh`），vault 内的旧 source 仅作溯源；单一根时 process/user 合并、process 优先；默认覆盖式加载（保留现状），`-DeleteExtras` / `keepExtras:false` 才精确同步。详见 `VERSION_LOG.md` 与 `README.md`。
>
> **v1.2 变更（2026-11-30）**：设置页“确认安装”改为**外部命令窗口安装**：先打开独立控制台，关闭 DSH 后由该窗口运行 `install.ps1`，完成后自动重启 DSH。Agent 工具 `vault_install` 仍为进程内执行。
>
> **v1.2.1 变更**：外部窗口改用插件自带的 Node 安装核心（`install-external-cli.mjs` + `lib/install.js`）以支持超过 260 字符的深层路径；`install.ps1` 仅作回退。
>
> **v1.4 变更**：新增 Windows 非敏感用户环境清单、逐项确认、状态哈希校验和回滚；`sessions/`、浏览器状态与凭证默认不进入 vault，本文早期“两份 home 全部打包”的表述不再代表当前规则。
>
> **v1.4.1 变更（2026-12-22）**：安装返回真实成功状态；环境适配器失败、文件写入错误、结果文件缺失均不会自动重启 DSH。外部控制台和 CLI 以非零退出码报告失败。本文中的路径、组件清单与默认删除策略均为历史方案，不作为安装手册。

## 1. 目标与非目标

### 目标
1. 把当前电脑上**所有** DSH 配置环境打包到一个自定义文件夹（单个 zip）。
2. 在新电脑、或已有 DSH 的电脑上**一键安装**：先备份旧配置，再同步覆盖，不同的改掉、多余的删掉。
3. 以 DSH 插件形式交付，可从 Agent 工具调用。

### 非目标
- 不做 YAML/JSON 内部深度合并（已确认按文件级覆盖）。
- 不复用现有 `dsh-config-manager`（用户明确要求新写独立插件）。
- 不加密凭证（用户选择排除凭证）；不改动已装插件状态。
- 不承担 DSH 二进制程序本体的安装（新机需先装好 DSH 应用本身）。

## 2. 关键发现（来自只读勘察）

| 事实 | 证据 | 影响 |
|---|---|---|
| 本机有两份不同的 DSH 配置目录 | 进程 `DSH_HOME=C:\Users\Administrator\.dsh`（约 580MB）；用户级 `DSH_HOME=D:\3.aidata\ai\DSH-Desktop-V2\dsh-home`（较旧）；两者 AGENTS.md 哈希相同但 mtime 不同，`.credentials.yaml` 内容/大小不同 | 两份都打包，避免漏配 |
| 已装 `dsh-config-manager` v0.12.0 | `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-config-manager\package.json` | 仍独立新写，接受功能重叠 |
| 备份输出目录在会话工作区外 | `D:\2.aisofe\DSH NEXT\backups\` 不在 `D:\3.aidata\ai\DSH-Desktop-V2` 内 | 首次写入需用户批准；脚本本身在运行时不受工作区沙箱限制（脱离 harness 执行） |
| 审计脚本 | `C:\Users\Administrator\.dsh\scripts\ai_audit.mjs` 不存在；`D:\3.aidata\ai\DSH-Desktop-V2\dsh-home\scripts\ai_audit.mjs` 存在 | 审计留痕用后者，失败不阻断并在交付报告说明 |

## 3. 架构与组件

```
plugins/dsh-config-vault/            # 插件源码（工作区内）
├── package.json                     # bundle manifest，声明 dsh.bundle.patch
├── cordis.patch.yml                 # 插入 plugin row
├── index.js                         # Host 插件：注册 Agent 工具
├── lib/
│   ├── pack.js                      # 打包核心：扫描 + 排除 + zip + manifest
│   ├── tools.js                     # 四个工具编排 + 预览/确认状态机
│   ├── paths.js                     # 两份 home 的解析与校验
│   └── exclude.js                   # 凭证/排除规则（单一真源）
├── scripts/
│   ├── pack.ps1                     # 独立打包脚本（无需插件即可运行）
│   └── install.ps1                  # 内置一键安装器（zip 内也放一份）
├── locale/{en,zh}.json              # 元数据 + 工具描述
├── icon.svg                         # 原创图标
├── docs/{DETAIL.md,preview.svg}     # 插件详情
├── DESIGN.md                        # 本文档
└── README.md                        # 用法
```

打包产物（输出到 `D:\2.aisofe\DSH NEXT\backups\`）：
```
dsh-config-vault-<时间戳>.zip
├── manifest.json                    # 版本、源路径、文件数、sha256、排除清单
├── homes/
│   ├── process-home/                # C:\Users\Administrator\.dsh 的完整树（按规则过滤）
│   └── user-home/                   # D:\...\dsh-home 的完整树（按规则过滤）
└── install.ps1                      # 一键安装器（与源码 scripts/install.ps1 同一份）
```

## 4. 数据流

### 4.1 打包（vault_pack）
1. 解析两份 home（绝对路径白名单，禁止来自外部输入的任意路径）。
2. 遍历目录树，跳过：符号链接/junction、输出目录自身、`node_modules/.cache` 类缓存可保留（用户选了"全部配置含运行时"，故 `profiles/**/node_modules` **保留**）、凭证按文件名排除（见 §5）。
3. 用 Node 内置能力或 PowerShell `Compress-Archive` 生成 zip；zip 写入临时文件后原子改名，避免半成品。
4. 写 `manifest.json`：每个源目录的文件数、总字节、zip 内 sha256、排除命中列表、时间戳。
5. 返回精简结果：zip 路径、大小、文件数、排除数量、警告。

### 4.2 一键安装（install.ps1，脱离插件可独立运行）
1. 参数：`-Zip <path>`、`-TargetProcessHome <path>`、`-TargetUserHome <path>`、`-Confirm`、`-KeepExtras`（默认 false=删除）、`-WhatIf`（预览）。
2. 解压 zip 到系统临时目录，读 `manifest.json` 校验版本与 sha256。
3. 目标探测：默认取进程环境变量 `DSH_HOME` 与用户级 `DSH_HOME`；新机只存在一份时允许 `-TargetUserHome` 指向同一处（合并两份树时冲突以 process-home 优先）。
4. **预备份**：把每个目标目录完整压缩为 `backups/pre-install-<时间戳>-<标签>.zip`（含凭证，因为是本机原地回滚快照）；压缩失败或目标不存在则中止。
5. **同步覆盖**（文件级）：
   - zip 中有、目标无 → 新建；
   - 两边都有且内容不同 → 用 zip 覆盖；
   - 内容相同 → 跳过；
   - 目标有、zip 无 → 删除（除非 `-KeepExtras`）；
   - 凭证类文件 → **既不覆盖也不删除**，跳过并计数。
6. 写入 `restore-report.json`（时间戳、覆盖/新建/删除/跳过数、错误列表）。
7. `-WhatIf` 或缺少 `-Confirm` 时只输出计划，不落盘。

### 4.3 插件工具
| 工具 | 作用 | 写入 |
|---|---|---|
| `vault_pack` | 打包两份 home 到 backups | 写 zip |
| `vault_install_preview` | 给定 zip + 目标，输出将覆盖/新建/删除/跳过的清单与计数 | 零写入 |
| `vault_install` | 执行安装，必须 `confirm:true` 且预览句柄一致 | 写目标目录 + 预备份 zip |
| `vault_list` | 列出 backups 目录中的 vault zip | 只读 |

## 5. 凭证与排除规则（单一真源 `lib/exclude.js`，PowerShell 同步一份规则）

按**文件名/路径**排除（匹配即跳过，不区分大小写）：
- 精确名：`.credentials.yaml`、`credentials.*`、`token*`、`.env`、`.env.*`、`id_rsa*`、`*.pem`、`*.key`、`*.cert`、`*.pfx`、`*.p12`、`*.keystore`、`*.apikey`
- 路径段：`.dsh-memory/`（含会话缓存）、`backups/`（避免备份套备份）、`sessions/` 是否排除见风险节
- 决策：`sessions/` **保留**（聊天记录是配置的一部分，用户要"全部配置"）；残留风险=会话里若有明文密钥，文件名过滤清不掉 → manifest 与交付报告明确提示。

安装器对凭证文件的保护：目标侧这些文件永远跳过（不覆盖、不删除），即使 zip 中不存在。

## 6. 错误处理

- 打包：源文件读取失败 → 记入 warnings 并继续；zip 写入失败 → 删除临时文件并报错。
- 安装：预备份失败 → 中止，绝不进入覆盖阶段；单文件被占用 → 记录到 report 并继续，退出码非 0；manifest 校验失败 → 中止。
- 工具：`vault_install` 无 `confirm:true` 或句柄不匹配 → 拒绝，零写入。
- 所有命令输出精简结构化结果，不回传凭证内容。

## 7. 测试计划

1. `vault_pack` 实跑 → 校验 zip 可解压、manifest 文件数/哈希正确、凭证文件不在包内。
2. 临时目录造"旧 DSH"（含：将被覆盖的同名不同内容文件、多余文件、凭证文件）→ 跑 `install.ps1 -Confirm` → 断言：覆盖生效、多余被删、凭证原样保留、预备份 zip 存在且含旧内容、`restore-report.json` 计数正确。
3. `-WhatIf` → 断言零写入。
4. `cordis_inspect` 查询确认四个工具已注册（若可用）。
5. 清理临时目录；保留备份 zip 供用户取用。

## 8. 风险与残留

| 风险 | 缓解 |
|---|---|
| `sessions/` 内可能含明文密钥 | 文件名过滤无法清除；manifest 与报告提示，用户可自行决定是否二次过滤 |
| 备份输出到工作区外需审批 | 首次写入请用户批准；脚本脱离 harness 运行不受此限 |
| 安装器删除多余文件不可逆 | 强制预备份 zip；提供 `-KeepExtras` 开关 |
| 两份 home 合并时同名冲突 | process-home 优先，report 记录冲突 |
| 与现有 dsh-config-manager 功能重叠 | 用户已知悉并接受 |
| 新机缺 PowerShell | 要求 PowerShell 5.1+；纯标准库无第三方依赖 |
| 审计脚本在进程 DSH_HOME 缺失 | 用 workspace dsh-home 的副本，失败不阻断并在报告说明 |

## 9. 交付物位置

- 插件源码：`D:\3.aidata\ai\DSH-Desktop-V2\plugins\dsh-config-vault\`
- 设计文档：本文件
- 备份 zip：`D:\2.aisofe\DSH NEXT\backups\dsh-config-vault-<时间戳>.zip`（需批准写入）
- 安装方式：复制 zip 到新机 → 解压 → `powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -Confirm`；或由 DSH 插件工具调用。

## 10. 待审阅确认点

- 输出目录用 `D:\2.aisofe\DSH NEXT\backups\`（用户自定义），首次写入需批准 — 是否接受？
- 打包 zip 含 `profiles/**/node_modules`（约 429MB），单包较大 — 是否接受？
- 安装器默认删除多余文件（已有预备份安全网）— 是否接受？
