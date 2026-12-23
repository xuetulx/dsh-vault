# DSH 配置保险库（npm 包 `dsh-vault`）— 实现细节

把 DSH 配置目录打包成自包含 zip，并可加载到**当前运行的 DSH 配置文件夹**。本文描述 v1.5.0 的实际行为；版本演进见 [VERSION_LOG](../VERSION_LOG.md)，用法示例见 [README](../README.md)。插件实现不归档，改由安装时的 DSH 插件安装器按目录记录重装和校准。

## 做什么

- `vault_pack`：解析当前运行的 DSH 配置根（`DSH_HOME` → `DSH_PROCESS_HOME` → `~/.dsh`），按规则排除凭证与私有状态后写入 zip，并生成含 SHA-256 的 `manifest.json`。Windows 上默认附带非敏感用户环境清单 `environment/manifest.json`；启用环境采集却收集失败时中止打包。识别到活动 profile 时另写 `manifest.plugins`（目录记录，不含插件文件）。
- `vault_install_preview`：给定 zip，目标始终取当前运行的 DSH 配置根，输出将创建/覆盖/删除/跳过的计数与清单，以及 `pluginPlan`（目标与记录版本、动作、原因、警告、偏好合并边界），**预览阶段不写入安装目标**。环境中记录的可选数组为 `null`/缺失时视作空列表，标量等非数组值会报错；当前环境完全缺失则降级为环境预览不可用。备份里旧机器的 `manifest.homes[].source` 只作溯源。
- `vault_install`：必须 `confirm:true`，并绑定预览句柄；先把当前目标目录压缩备份，再按文件级加载——不同的覆盖、缺少的新建（含缺失的嵌套父目录）、相同的跳过。插件目录同步在插件步骤调用目标机 DSH 驱动、读盘核验，并在成功后才合并非受管 profile 偏好；默认保留当前目录中多余文件，`keepExtras:false` / UI 取消勾选才删除。凭证及私有状态不触碰，文件、插件、偏好均无错误且环境没有返回 `ok:false` 才返回 `ok:true`；失败仍保留 `errors`、`plugins`、`preferences`、`environment` 与 `reportPath`。
- `vault_list`：列出备份目录里的 vault 包。
- `vault_install_preview` / `vault_install` 的可选 `targetProcessHome` / `targetUserHome` 用于有意覆盖目标；不传时取当前配置根。

## 安装器与结果判定（v1.4.1）

1. 设置页「确认安装」打开独立命令窗口：等待后关闭/结束 DSH（最多 3 轮，先优雅关闭再强制），在 DSH 停止后运行 Node 安装核心 `install-external-cli.mjs`（支持长路径；不可用时回退 `install.ps1`）。
2. Node 核心依据真实结果 `ok` 写入控制台结果文件；失败时退出码为 1。`install-cli.mjs` 的直装路径也把预览计划句柄传入安装调用，并在 `ok !== true` 时退出 1。
3. 控制台只有同时确认**安装器退出码为 0、结果文件可读且 `ok:true`、存在 `restore-report-*.json`** 才自动重新启动 DSH。失败、结果文件缺失或不可解析时不重启，保留日志、结果文件（若已写出）与已有报告，脚本以非零状态结束。Node 行与旧 PowerShell 回退行都适用该规则。
4. HTTP `POST /install/apply` / `vault_install` 透传真实 `ok`；安装失败时 HTTP 返回 500，不返回成功的 200。结构化报告在二者中保持一致。

## 插件目录同步（v1.5.0）

- **采集**：`collectPluginCatalog` 仅从活动 profile 实际已安装的直接 `dependencies` 中选声明 `dsh.bundle` 的包，记录 `name / version / kind / spec / enabled / installed` 等；只记录可移植来源。目标侧同样要求包直接声明且磁盘存在，只有 `node_modules` 残留不算已安装。registry 固定为精确 `name@version`；Git/HTTP(S) 保留原规格但不固定 commit；本地路径、workspace/file 链接、含查询/fragment/分号凭据参数的 URL、未知协议标记不可移植。归档里的 profile 名必须为普通相对目录名，拒绝 `.`、`..`、点前缀或尾点。
- **受管文件**：源活动 profile 的 `package.json`、`node_modules/`、`.plugin-manager/`、pnpm/npm/yarn 锁与工作区文件、`.npmrc` 不进入归档；旧式无 `manifest.plugins` vault 仍按旧文件语义加载。profile 的非受管偏好可记录，由安装器完成插件工作后合并。
- **计划**：`planPluginReconcile` 输出 `keep / install / replace / enable / disable / unavailable`。同版本但选择不同只启用/停用；未装则安装；缺失的已声明依赖移除后安装；旧版或版本不可比较才替换。旧版在服务提供 `updateBundle` 时走 DSH 更新事务（内含回滚），其 `invalid-spec` 仅在目标仍比记录旧时回退 remove→install；目标更新则保留并警告。不可移植来源仅当目标已装同精确版本时允许校准选择。
- **驱动**：`createServicePluginDriver` 调 `pluginManager.installBundle` / `removeBundle` / `setBundleEnabled` / `updateBundle`，安装时导出 `expected:{name,version}` 并固定 `saveExact:true`；`createExternalPluginDriver` 用目标机 DSH 的 Electron 模块加载 DSH 自己的 pnpm 命令和 manifest API，以外部冷安装方式执行 `add --save-exact` / `remove`，再写 bundle 选择。安装/更新返回的嵌套失败、恢复失败、不兼容、未满足期望或超时均不能被当成成功。
- **绑定与核验**：预览计算目标插件状态指纹；应用前重新读取，发现目标版本/启用状态/缺失变化或安装规格变得不再匹配时拒绝，先于备份与驱动调用。成功后必须重新读到目标精确版本以及期望的 bundle 选择；`build` 元数据差异按 SemVer 优先级归为同版本，启用/停用动作不要求版本字符串与来源字面相同。来源被其他操作更新到新版本时不会降级。
- **偏好与失败**：只有插件步骤成功且核验通过才 `applyProfilePreferences`；仅合并记录中白名单允许的非受管项，保留目标自有安装器字段、目标 `dsh.profile` 与其选择。驱动缺失、不可移植或任何一步失败均令插件结果失败，不随后合并偏好；之前的文件步骤可能已成功，结果和报告保留实际已完成部分。
- **独立入口**：含插件目录的 zip 被 PowerShell `install.ps1` 明确拒绝；外部控制台 Node 核心加载目标 DSH 的插件安装模块；普通 `install-cli.mjs` 没有自动驱动时失败而不谎报成功。`pack.ps1` 沿用环境中的活动 profile 标识，不负责猜测未配置的活动 profile。

## 加载到当前 DSH

1. 目标解析：`DSH_HOME`（存在且为目录）→ `DSH_PROCESS_HOME` → `~/.dsh`；目标不存在则拒绝，不回退到备份里的旧路径。
2. 单一配置根：vault 的 `homes/process-home/*` 与 `homes/user-home/*` 合并写入该根；相同相对路径以 process-home 为准，冲突计数 `skippedConflict`。
3. 默认覆盖式加载并保留当前环境独有文件；只有 `keepExtras:false` 才精确同步。安装动作在写入前重新校验目标路径。
4. `manifest.homes[].source` 只写入 `restore-report-*.json` 作溯源，不参与路径拼接。
5. 所有文件动作先在预览中比较；`onDiff: delete` 删除目标中不同的文件，`skip-diff` 跳过，二者都不把备份字节写回。

## 安全与排除边界（与 `lib/exclude.js` 同源）

- 凭证文件名：精确匹配 `.credentials.yaml`、`.credentials.yml`、`.env`；前缀 `credentials.`、`token`、`id_rsa`、`.env.`；后缀 `.pem`、`.key`、`.cert`、`.pfx`、`.p12`、`.keystore`、`.apikey`。`.js/.mjs/.cjs/.ts/.tsx/.py/.ps1` 等源码扩展名永不因名称像凭证而被排除；真实 `.json/.yaml/.txt/.env/.key` 等配置/数据仍按规则保护。
- 任意层级的目录段 `.dsh-memory/`、`backups/`，以及 `.ssh/`、`.gnupg/`、`.aws/`、`.azure/`、`.kube/`、`network/`、`local storage/`、`session storage/` 排除。
- **顶层** `sessions/`、`cookies`、`cookies-journal`、`login data`、`web data` 排除；依赖源码内部名为 `sessions` 的子目录不属于顶层状态，不会被误删。因此本版本**不备份顶层 sessions/聊天记录**，与早期设计稿不同。
- 安装时目标侧匹配排除规则的凭证/状态同样不会被覆盖或删除；精确同步的“多余文件”判定沿用相同规则。
- 安装器默认保留额外文件，但**强制预备份**被触及的目标目录到时间戳 zip；需要精确镜像时显式 `keepExtras:false` / `-DeleteExtras`。
- v1.5 起，仅对识别到的活动 profile 额外排除安装器拥有的插件产物（`node_modules`、锁文件、`.plugin-manager` 等），并把依赖声明转换为 `manifest.plugins`；其他 profile 与旧版归档保持原排除语义。
- 预备份读取遇到其他进程独占且可跳过的错误（如 Chromium `Network/Cookies`、LevelDB `LOCK`）会记录到 `backupSkipped`；对应目标的覆盖/删除动作跳过并记录在 `skippedLocked`，保持占用文件原样，其余内容继续。其他读取错误不能伪装成完整备份。

## Windows 用户环境（v1.4）

- 仅 Windows 且启用 `includeEnvironment`（默认 true）时采集；只处理非敏感白名单及显式追加且通过名称/值检查的变量。不采集 sessions、浏览器状态、凭证、令牌、代理 URL 凭据、HKLM、系统 PATH 或服务配置。
- 环境操作与文件操作分开预览；只有调用方显式传入 `environmentActions` 才修改环境，省略时环境零写入。应用前用 `stateHash` 重新核对当前状态。
- 首次环境写入前生成 `<备份目录>/environment/environment-rollback.json`，文件重写另有逐文件备份；适配器写入后返回 `ok:false` 时，外层安装结果为失败并保留报告与结果文件，不以“进程跑完”代替成功。
- 环境清单与 `manifest.json` 记录哈希并在安装前校验；旧 vault 没有环境子树时保持文件安装行为。

## 新机使用

1. 复制 zip 到新机（独立脚本无需解压，会解压到临时目录）。
2. **新版插件目录**：安装好目标机 DSH 后，从设置页选择 zip 预览并打开外部控制台确认；它会通过目标 DSH 自带安装器补齐/重装/校准插件。独立 PowerShell 脚本会拒绝含 `manifest.plugins` 的 zip，不能用它绕过。
3. **仅旧式文件 vault**：可先运行 `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Zip <zip> -WhatIf` 预览，再追加 `-Confirm`；精确同步追加 `-DeleteExtras`；显式目标 `-TargetProcessHome <dir> -TargetUserHome <dir>`。
4. 装错了用备份目录里的 `pre-install-*.zip` 回滚；环境变更按 `environment/environment-rollback.json` 与适配器结果处理。任何非零退出都应视为未成功，不依赖自动重启判断。
