# DSH 配置保险库（dsh-config-vault）

把 DSH 配置打包成一个自包含 zip，并可一键**加载到当前运行的 DSH 配置文件夹**。

## 做什么

- `vault_pack`：解析当前运行的 DSH 配置根（`DSH_HOME` → `DSH_PROCESS_HOME` → `~/.dsh`），按规则排除凭证后写入一个 zip，并生成含 sha256 的 `manifest.json`。
- `vault_install_preview`：给定 zip，目标始终取**当前运行的 DSH 配置根**，输出将创建/覆盖/删除/跳过的计数与清单，零写入。备份 zip 中记录的旧机器 `manifest.homes[].source` 只作溯源显示。
- `vault_install`：必须 `confirm:true` 且预览句柄一致；先把当前目标目录完整压缩备份，再按文件级加载——不同的覆盖、缺少的新建、相同的跳过；默认保留当前目录中多余的文件，`keepExtras:false` 才删除。凭证文件永不触碰。
- 设置页「确认安装」：打开独立命令窗口 → 关闭/结束 DSH（最多重试 3 轮，先优雅关闭再强制）→ 在 DSH 停止后运行 Node 安装核心（`install-external-cli.mjs`，支持长路径；找不到时回退 `install.ps1`）→ 成功后启动 `DSH NEXT.exe`；失败保留窗口、日志和报告，便于排查。
- `vault_list`：列出备份目录里的 vault 包。

## 加载到当前 DSH（v1.1 行为）

1. 目标解析：`DSH_HOME`（存在且为目录）→ `DSH_PROCESS_HOME` → `~/.dsh`；目标不存在则拒绝，不会回退到备份里的旧路径。
2. 单一配置根：vault 的 `homes/process-home/*` 与 `homes/user-home/*` 合并写入该根；相同相对路径以 process-home 为准，冲突计数 `skippedConflict`。
3. 默认覆盖式加载（保留当前环境独有文件）；UI 取消勾选或传 `keepExtras:false` 才精确同步删除多余文件。
4. `manifest.homes[].source` 只写入 `restore-report-*.json` 作溯源，绝不参与路径拼接。

## 安全边界

- 凭证按文件名排除（`.credentials.yaml`、`.env*`、`credentials.*`、`token*`、`id_rsa*`、`*.pem/.key/.cert/.pfx/.p12/.keystore/.apikey`），安装时目标侧同名凭证也永不覆盖/删除。
- 精确同步的“多余文件”判定沿用排除规则：`.dsh-memory/`、`backups/` 与凭证不会被删除。
- `sessions/` 与聊天记录**保留**（属于“全部配置”），但其中若有明文密钥，文件名过滤清不掉——请在分享 zip 前自行检查。
- 安装器默认保留多余文件，但**强制预备份**整个目标目录（含凭证）到时间戳 zip；需要精确镜像时显式 `-DeleteExtras`。
- 预备份读取时被其他进程独占的文件（如 Chromium `Network/Cookies`、LevelDB `LOCK`）会被跳过并记录到 `backupSkipped`；对应目标的覆盖/删除动作也会跳过（`skippedLocked`），保持占用文件原样，其余内容继续加载。

## 新机使用

1. 复制 zip 到新机（无需解压，脚本会解压到临时目录）。
2. 先预览：`powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -WhatIf`
3. 确认加载：`powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip <zip> -Confirm`
4. 精确同步：追加 `-DeleteExtras`；显式目标：`-TargetProcessHome <dir> -TargetUserHome <dir>`。
5. 装错了用备份目录里的 `pre-install-*.zip` 回滚。
