# dsh-vault 环境采集与新机适配设计

- 版本：v1.0.0
- 日期：2026-12-16
- 状态：已通过需求与设计确认，待实现
- 适用平台：Windows x64

## 1. 目标

扩展现有 dsh-vault，使其在打包 DSH 配置时同时采集影响 DSH 在新电脑上运行的**非敏感环境信息与依赖清单**，并在新环境加载时生成可预览、可逐项确认、可回滚的适配计划。

本次交付必须满足：

1. 密码、密钥、Token、Cookie、登录态、会话历史和其他凭据类数据不进入 vault。
2. 采集 PATH、用户级环境变量、代理设置、npm/pnpm/Git 配置、DSH/Node/pnpm/Git/PowerShell 版本与可执行文件位置等白名单信息。
3. 新机加载先展示环境差异、冲突、跳过原因和将执行的写入项，用户确认后才应用。
4. 只修改用户级环境变量和用户级配置；不修改系统级注册表、不请求 UAC 提权、不自动安装软件、不执行登录。
5. 旧 vault 没有环境信息时继续按现有流程加载，不破坏兼容性。
6. 环境写入前保存回滚信息，失败时停止并清晰报告。

## 2. 非目标

- 不制作完整系统镜像，不迁移 Windows 用户账户、系统服务、计划任务、驱动或已安装软件。
- 不自动安装 Node.js、Git、pnpm、Python、FFmpeg 等运行依赖；只记录版本、路径和缺失项，提示用户在新机预先准备。
- 不采集或迁移密码、密钥、Token、Cookie、浏览器登录数据、SSH 密钥、云凭据、包管理器认证令牌或聊天记录。
- 不做 YAML/JSON 内部深度合并，仍按文件级覆盖或保留。
- 不全文替换旧路径，只在明确允许的配置文件中应用预览过的旧路径到新路径映射。
- 不支持 macOS 或 Linux。

## 3. 当前基线

现有插件已经具备：

- 打包当前 DSH 配置根，支持 process-home/user-home 合并。
- 按文件名排除部分凭据，但 `sessions/` 仍会保留。
- 加载目标始终取新机当前 DSH_HOME，不采用 vault 中记录的旧机器路径。
- 文件级预览、预备份、覆盖/新增/删除/跳过策略和回滚报告。
- 设置页、Agent 工具和独立 PowerShell 安装入口。

本次扩展保持上述行为不变，只增加可选的环境信息包和适配阶段。

## 4. 总体架构

### 4.1 Vault 新增内容

新 vault 在 ZIP 根目录增加可选目录：

```text
environment/
  manifest.json
  adapt-environment.ps1
  README.md
```

`manifest.json` 是环境采集的单一数据源，`adapt-environment.ps1` 是新机适配器。ZIP 格式标识继续使用 `dsh-config-vault/1`，通过可选目录实现向后兼容；旧安装器不处理 `environment/` 目录，新安装器兼容没有该目录的旧 vault。

### 4.2 模块划分

- `lib/environment-collect.js`：调用只读采集器，校验、脱敏并生成环境清单。
- `lib/environment-plan.js`：读取清单和新机当前状态，生成新增、变更、冲突、跳过和缺失依赖项。
- `lib/environment-apply.js`：校验确认计划、调用 PowerShell 适配器、记录结果与回滚句柄。
- `scripts/collect-environment.ps1`：Windows 只读采集脚本，输出结构化 JSON。
- `scripts/adapt-environment.ps1`：Windows 用户级适配脚本，支持预览、确认应用和回滚。
- `lib/pack.js`：将环境目录加入 ZIP，并在 manifest 中记录环境包元数据。
- `lib/install.js`：在文件安装计划之外附加环境适配计划，确认后按选定项执行。
- `lib/routes.js` / `lib/tools.js`：暴露环境采集选项、环境预览和环境确认参数。
- `client.js`：增加采集选项、环境差异列表、逐项选择和执行确认。

## 5. 环境清单格式

`environment/manifest.json` 至少包含：

```json
{
  "schema": "dsh-vault-environment/1",
  "createdAt": "2026-12-16T10:00:00.000Z",
  "source": {
    "platform": "win32",
    "arch": "x64",
    "computerName": "SOURCE-PC",
    "userName": "source-user",
    "dshHome": "D:\\DSH\\dsh-home"
  },
  "runtimes": [
    {
      "name": "node",
      "version": "24.22.3",
      "path": "C:\\Program Files\\nodejs\\node.exe",
      "required": true
    }
  ],
  "userEnvironment": [
    {
      "name": "HTTP_PROXY",
      "value": "http://proxy.example:8080",
      "scope": "User"
    }
  ],
  "pathEntries": [
    "C:\\Program Files\\nodejs"
  ],
  "packageManagers": {
    "npm": { "registry": "https://registry.npmjs.org/" },
    "pnpm": { "registry": "https://registry.npmjs.org/" }
  },
  "git": {
    "core.autocrlf": "true",
    "init.defaultBranch": "main"
  },
  "pathMappings": [
    {
      "kind": "dsh-home",
      "source": "D:\\DSH\\dsh-home",
      "target": "",
      "status": "resolve-on-target"
    }
  ],
  "excluded": {
    "sensitiveValues": 0,
    "sessions": true,
    "notes": [
      "Credentials and login state are never included."
    ]
  }
}
```

约束：

- 清单中不得出现密码、Token、密钥、Cookie 或认证 URL。
- 用户名和计算机名只用于诊断与新机差异展示，不作为写入值。
- 旧路径只作为映射来源记录，安装时由新机当前 DSH_HOME 解析目标。
- `DSH_HOME` / `DSH_PROCESS_HOME` 仅作为路径映射来源，不直接写入源值；只有解析为新机当前路径且用户确认后才可设置。
- PATH 中不存在于新机的源路径默认标记为 `missing-path`，不自动创建目录或写入无效项。
- 所有采集项必须带来源类型和白名单类别，未识别项不进入清单。

## 6. 采集范围与敏感信息过滤

### 6.1 默认采集

- 用户级 `PATH`。
- 用户级环境变量白名单：`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`、`NODE_ENV`、`DSH_HOME`、`DSH_PROCESS_HOME` 及明确以 `DSH_` 开头且不含敏感语义的变量。
- npm/pnpm registry、proxy、store-dir、cache-dir 等非认证配置。
- Git 非敏感配置：`core.autocrlf`、`core.eol`、`init.defaultBranch`、`credential.helper` 仅记录存在性，不记录可能包含命令或令牌的值。
- Node、npm、pnpm、Git、PowerShell 和 DSH 的版本与可执行文件路径。
- DSH_HOME、当前工作区、备份输出目录等已知路径的旧到新映射。

### 6.2 默认排除

- 数据文件名或路径包含：`password`、`passwd`、`secret`、`token`、`credential`、`cookie`、`apikey`、`private-key` 等敏感语义；源代码文件不因名称含 `auth`、`session`、`token` 等词而排除。
- 凭据文件：`.env*`、`.credentials.*`、`credentials.*`、`token*`、`id_rsa*`、`*.pem`、`*.key`、`*.cert`、`*.pfx`、`*.p12`、`*.keystore`、`*.apikey`。
- 目录：`sessions/`、`.dsh-memory/`、`backups/`、`.ssh/`、`.gnupg/`、`.aws/`、`.azure/`、`.kube/`、浏览器 `Network/`、`Cookies`、`Local Storage`、`Session Storage` 等。
- 实际的会话数据和登录态目录排除；插件源代码、测试代码和文档不因目录或文件名含 `session`、`auth`、`login` 等词而误排除。
- 值模式：JWT、Bearer Token、私钥头、连接串中的密码、`https://user:pass@host`、长十六进制或 Base64 凭证串。

### 6.3 用户可见配置项

设置页展示“将采集的环境项”和“已排除的敏感项数量”。默认只勾选安全白名单；其他环境变量必须由用户显式添加，并在保存前再次进行名称和值模式过滤。

## 7. 打包流程

1. 解析当前 DSH_HOME 和输出目录。
2. 调用 `collect-environment.ps1` 只读采集 Windows 用户级环境和工具版本。
3. `environment-collect.js` 对结果做白名单校验和敏感值过滤；发现疑似敏感值时丢弃并计数，不写入 ZIP。
4. 生成 `environment/manifest.json`。
5. 将 `adapt-environment.ps1` 和说明文件加入 `environment/`。
6. 在现有文件扫描中排除 `sessions/` 及其他新增敏感目录，确保聊天历史不进入 vault。
7. 继续执行现有 ZIP 写入和 manifest 生成流程。

采集失败时默认中止打包并说明原因；用户明确选择“仅打包 DSH 配置”时，可以不生成环境目录，但必须显示警告。

## 8. 新机预览与适配流程

### 8.1 预览

安装预览除文件动作外，还生成环境计划：

- `add`：新机不存在，可新增。
- `update`：新机存在但值不同，需用户确认。
- `conflict`：新机已有不同值或路径映射不明确，默认不执行。
- `unchanged`：已一致，跳过。
- `missing-runtime`：新机缺少必要运行时，只提示，不自动安装。
- `missing-path`：源 PATH 项在新机不存在，默认跳过并提示。
- `skip-sensitive`：因敏感或平台不支持而跳过。

预览必须零写入，展示源值、目标当前值、建议动作和风险说明。

### 8.2 确认应用

用户可逐项勾选或取消。默认只选中无冲突的新增项；变更和冲突项必须显式选择。确认后：

1. 校验计划句柄、manifest 哈希和新机当前状态，防止预览后环境变化。
2. 保存被修改项的原值到用户级回滚 JSON。
3. 通过受支持的 Windows 用户环境 API 写入用户级环境变量和 PATH。
4. 应用 npm/pnpm/Git 的非敏感用户级配置。
5. 执行已确认的旧路径映射改写。
6. 写入结果报告；任何关键失败立即停止后续写入，并提示可用回滚句柄恢复。

### 8.3 回滚

回滚文件只包含本次实际修改项的原值，保存在新机用户配置目录或备份目录中，不进入分享用 vault。回滚脚本恢复原值或删除本次新增项，并生成报告。

## 9. 路径适配

- 默认映射：vault 中记录的 DSH_HOME → 新机当前 DSH_HOME。
- 可选映射：备份输出目录、当前工作区、用户配置目录等已知路径。
- 只处理明确允许的文本配置文件：插件 Config、YAML/JSON 配置、`.ps1`/`.cmd`/`.bat` 脚本和明确标记的路径字段。
- 不处理 `node_modules`、二进制文件、会话历史、证书和未知代码文件。
- 每个改写文件在预览中列出，应用前备份原文件；无法确认的路径保持原样并报告。

## 10. 权限与安全边界

- 采集阶段只读。
- 适配阶段只写 HKCU 用户级环境和用户级配置文件。
- 不写 HKLM、不修改系统 PATH、不请求管理员权限、不安装软件、不执行登录。
- 所有外部命令使用参数数组或严格转义，不拼接未信任输入。
- 计划文件和回滚文件不得记录敏感值；写入前再次过滤。
- 环境变量值若包含认证信息、密码或 Token，直接跳过并提示用户手工配置。

## 11. 界面与工具接口

### 11.1 设置页

- 打包区增加“包含电脑环境配置（推荐）”，默认开启。
- 显示将采集的白名单项和敏感项排除数量。
- 预览区增加“环境适配”列表，逐项显示新增、变更、冲突、缺失依赖和跳过原因。
- 确认区增加“应用已选环境项”和回滚说明。

### 11.2 Agent 工具

- `vault_pack` 增加可选 `includeEnvironment`，默认 `true`。
- `vault_install_preview` 返回 `environmentPlan`。
- `vault_install` 增加可选 `environmentActions`，仅应用预览中确认的项。
- 旧调用不传新参数时保持兼容；环境适配在存在环境清单时默认进入预览，但不会自动执行有冲突的写入。

### 11.3 HTTP 路由

保持现有路由兼容，新增或扩展现有 preview/apply 请求体即可；不引入新的外部服务。

## 12. 错误处理

- 采集命令失败：记录 stderr 摘要，不输出环境变量全量或敏感值。
- 清单校验失败：拒绝生成环境计划，不影响旧 vault 文件加载。
- 目标状态变化：计划失效，要求重新预览。
- 单项写入失败：停止后续环境写入，保留已写入项和回滚文件，报告失败项。
- 回滚失败：明确报告，不伪装成功。
- 软件缺失：只加入 `missing-runtime` 提示，不自动下载或安装。

## 13. 测试计划

### 13.1 自动测试

- 敏感名称和值模式过滤：密码、Token、JWT、认证 URL、私钥、Cookie 均被排除。
- `sessions/`、`.ssh/`、`.aws/` 等目录不进入 ZIP。
- 环境清单 schema 校验和未知字段处理。
- 旧 vault 无 `environment/` 时兼容加载。
- 路径映射预览：DSH_HOME、工作区、备份目录的旧到新映射。
- 环境计划生成：add、update、conflict、unchanged、missing-runtime、skip-sensitive。
- 用户选择与计划句柄校验。
- PATH 合并不重复、不删除新机原有项。
- 回滚文件只包含实际修改项，且不含敏感值。
- 保留并运行现有 56 项 vault 回归测试。

### 13.2 PowerShell 适配器测试

- `-WhatIf` 零写入并输出计划。
- 在隔离测试状态上验证用户级环境变量新增、更新和回滚。
- 验证冲突项默认不执行。
- 验证系统级环境和系统 PATH 不被修改。
- 验证失败时停止并生成可读报告。

### 13.3 运行时验证

- 使用真实 DSH 0.3.0-rc.2 运行时验证工具注册和客户端模块加载。
- 在临时 DSH_HOME 上打包并加载含环境清单的 vault，确认文件与环境计划分离。
- 对真实 Windows 用户环境仅执行只读预览，不修改当前用户配置。

## 14. 发布与回滚

- 插件版本升级至 v1.4.0，新增功能和不兼容的安全排除策略写入 VERSION_LOG。
- 发布说明明确：`sessions/` 不再打包；环境适配仅 Windows 用户级；软件需预先安装。
- 如新功能出现问题，可回滚插件版本；已生成的 vault 仍可由旧版本加载文件配置部分，但旧版本不会应用环境目录。
