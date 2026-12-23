# 2026-12-22 — 从审查到可信恢复结果

## 设计取舍
沿用现有的预览 → 显式执行 → 本地备份 → 环境选择协议，不更换依赖、不增加网络操作。先修复能证实影响用户恢复的路径：失败后不重启；隔离环境状态预检失败与文件写入失败；环境回滚用有备份记录的路径、在无记录时撤掉本次新建项；处理缺失目录、空可选列表、锁文件恢复与取消 ZIP 选择。

## 计划与验证
- 在隔离工作树为上述行为补模块和路线回归，保持已有成功路径不变。
- 继续检查 CLI 包装与环境预览/回填边界；文档以实际能力和未验证范围为准，不承诺跨机迁移凭据。
- 本地验证通过后报出差异、测试及运行中插件的同步边界；没有用户授权不推远程。

## 实现细化（修改前）
- 安装器把失败建模为已有的 `ok:false` / `errors` / `environment.ok`，而非混合一个成功布尔和环境成功数组。环境结果不可跳过；文件步骤若已有错误仍允许独立的选定环境尝试，两段结果都写报告，避免一次文件写入阻断可独立恢复的设置。
- 保留预览与实际参数相同的全局绑定（句柄加状态摘录校验）。可逆性不强求清空写了一半的文件；报告标明错误和回滚范围，取消的重启不丢安装报告。回滚额外支持删除本次新建的普通文件（没有旧备份不可声称恢复旧内容）。
- 取消 ZIP 读取对子目录权限报错的静默忽略，否则截断的备份可能被当作完整快照。核对生产目录与干净工作树的差异只用源文件、不引入 `.bak`。
- 检查差异时发现生产目录仍有 v1.2 版本的读取器改动，而 npm 依赖已指向较早的主线提交；运行中包与本地生产目录也不等同。不据此声称已上线：保留现有安装和 GitHub 状态，报告可同步边界。
- 首轮回归明确暴露出两个既有缺口：直接调用预览时缺少嵌套父目录的创建，以及可选的 `packageManagers: null` 被误判为无可用变更。测试改用真实条目 ZIP，而不是假定预览只读便不需要输入归档。
- 测试新增异步 ZIP 夹具后，Node 25 在加载阶段校验 `await` 的上下文。为环境报告用例补上异步测试标记，以区分加载错误与真实行为失败。
- 上次补丁误改了另一用例的异步标记；按读取到的用例位置，为可选数组测试补 async，再跑真实 ZIP 夹具回归。
- 夹具回归已能加载，失败为真实前置校验：清单 `entry` 必须位于 `homes/process-home/` 下。先修正夹具归档入口，不改源码行为，以继续验证缺失目录、`null` 选项与失败回报三个修复点。
- 用例分开验证“当前环境完全缺失”（应安全降级为不可用）与“对象存在但可选数组为 null”（应保持可用）；同时把环境清单暴露给断言。下一步依据红灯修生产逻辑。
- 改动点：`applyInstall` 返回真实 `ok`，任意文件写入错误或环境适配器 `ok:false` 都为失败；工具与 HTTP 不再硬编码成功。外部 CLI 与直装 CLI 统一按真实结果判定退出码，外部控制台失败时禁止自动重启。根因是“调用返回”被误当成“安装成功”，修复比改展示文案更能避免误报。
- 复跑发现标量环境字段仍抛原始 `.map is not a function`。将可选数组统一为 null/缺失→空数组、非数组→明确中文错误；测试中的假适配器同步写出结果文件，避免把“没有结果文件”误当产品缺陷。
- 改 `install-console.ps1`：Node 成功必须同时满足退出码 0、结果 JSON 可读且 `ok:true`；任何失败或缺失 restore-report 都在重启前失败退出，不再先报成功再自动拉起 DSH。旧 PowerShell 路径继续兼容，但同样以退出码与报告为准。
- 控制台脚本恢复 UTF-8 BOM 并通过 PowerShell 解析器。补真实外部控制台失败用例（无效 zip、缺失 dshExe 哨兵），确认非零退出且不会走到“找不到 dshExe/尝试重启”分支。
- Node 测试进程在受限环境中启子进程 EPERM；用例对 EPERM 明确跳过（不伪装通过），并另用可用的 PowerShell 终端执行同一场景验证真实退出码。

## 2026-12-22 — 文档对账与本地提交（授权后）

- 用户选择「更新文档并整理提交，不推送」：仅修改隔离工作树的 README.md、docs/DETAIL.md，并为历史 DESIGN.md 补版本横幅；运行中的生产插件和 GitHub 远端保持不动。
- 文档以实际代码路径与行为为准，不把历史宣传语当事实：顶层 `sessions/`、凭证与浏览器状态排除；代码扩展名不因名称含 `token` 被误删；环境清单默认只在 Windows 采集；失败的安装不报告 `ok:true`、不自动重启。
- 版本记录按既有“最新在上”排版补 v1.4.1；只追加新条目，不改历史版本条目。package.json 同步 1.4.1，index.js/client.js 头部版本注释从陈旧的 v1.3.0 对齐到 v1.4.1。
- 设计文档前半是原始方案（旧双 home、直接删除），保留作历史记录而不重写；顶部明确以 README、DETAIL、VERSION_LOG 为当前规范，避免用大段改写抹去决策过程。
- 文档与元数据写入前生成独立的预改备份（不纳入提交）；提交仅包含源码、测试与文档，不包含 .bak、.settings.json 或运行日志。
- 验证结果：目标回归 `node --test --test-isolation=none tests/restore-reliability.test.mjs tests/environment-plan.test.mjs tests/install-environment.test.mjs tests/environment-apply.test.mjs` 为 24 项中 23 通过、1 项因沙箱阻止 Node 创建 PowerShell 子进程而明确跳过；旧版 `node scripts/_test_vault.mjs` 输出 ALL TESTS PASSED。独立 CLI 已由真实临时目录手工核验：成功退出 0；把目标路径故意变成目录触发写入错误时退出 1、`ok:false`、报告仍生成。受限环境中的跳过未计作通过。
- 文档 UTF-8 解码无替换字符；过时关键词（旧 `E:\aidata` 示例、sessions 保留、v1.1 唯一版本提示等）不再命中；package、index、client 版本均为 1.4.1。
- `npm pack --dry-run` 发现本地备份 `README.md.bak` 即使不在 `files` 白名单也会随 README 自动进包；将工作树内 43 个 `.bak*` 备份原样移到同级临时备份目录（不提交），工作树内残留 0，随后重跑打包清单验证。

## 2026-12-22 完整回归补齐（放宽沙箱后）

- 在完全访问环境运行全部 13 个测试文件，54 项中 51 通过、3 失败；之前的跳过项已通过（真实 PowerShell 子进程验证失败不重启），但暴露出两条原环境覆盖不到的旧环境同步路径：独立规划器对 `rewrite:*` 动作报 `Unknown environment action`，以及 PowerShell 用户环境应用/回滚时报 `Get-FileHash` 不可用。先记录再定位，不把 51 通过当作全套通过。

- 定位：两处失败同源，`scripts/environment-plan.ps1` 在收集重写候选时调用 `Get-FileHash` 且置于吞异常的 `try/catch`，命令不可用时静默丢弃候选，最终才表现为未知动作；`scripts/adapt-environment.ps1` 在备份重写文件时直接调用同一命令。它们让纯 .NET 脚本依赖 PowerShell 模块自动加载，在 `-NoProfile -NonInteractive` 的 Node 子进程里不稳定。
- 改动点：两份脚本各自增加自包含的 SHA-256 文件流辅助函数（`[IO.File]::OpenRead` + `SHA256.Create()` + `BitConverter`，finally 释放流和哈希对象），分别替换候选哈希与回滚备份名处的 `Get-FileHash`；算法/摘要格式（小写十六进制）不变，不引入依赖。现有真实 PowerShell 回归已覆盖两条路径，随后重跑全套。
- 验证结果：完整 13 个测试文件重跑，`tests 54 / pass 54 / fail 0 / skipped 0`，三条真实 PowerShell 用例（standalone planner、isolated apply、rollback）均转绿；失败到通过对应文件流哈希替换。随后另立提交，避免把测试修复混入上一版功能提交。
- 差异复核发现补丁工具去掉了两份 `.ps1` 文件首行的 UTF-8 BOM（diff 首行多出 BOM 删除）；按本机编码规范仅重写文件编码为 UTF-8 with BOM，不改脚本内容，再检查 `git diff --check`、BOM 与前缀。`npm pack --dry-run` 首次在沙箱内因 `npm-cache` EPERM 失败，换用工作树缓存复验，不视为代码失败。
- 最终复核：两份脚本字节前缀均为 `EF BB BF`，`git diff --check` 通过；工作树缓存 dry-run 成功，`dsh-vault-1.4.1.tgz` 清单 36 文件 / 283713 字节，包含两份修复脚本，仍不含 `.bak`、`DEV_LOG.md`、`.settings.json`；临时缓存已清理。BOM 恢复后最终全套再次 `54/54` 通过，准备以独立修复提交送往功能分支。

## 2026-12-23 插件目录同步（v1.5.0）

- 需求：vault 不再复制插件实现文件，只记录插件目录；新环境加载时比较版本，迁移旧版插件并安装缺失插件。插件自己能够生成/升级的环境文件和 profile 元数据交给 DSH 插件管理器维护，不用旧快照覆盖。
- 目录只收实际安装的 DSH bundle（存在 `dsh.bundle`），保存名称、精确请求来源、已安装版本、来源类别和选择状态。注册表/文件类记录 `name@version` 并在安装时加 `--save-exact`；Git 保留已安装包解析出的精确 commit 来源。本机 `file:`/`link:`/相对路径不跨机器移植，只报告不可用，不猜路径。
- 旧版按 `dsh` 版本比较：仅目标旧于清单（或同版本但安装损坏/依赖缺失）时先卸载再安装；目标已更新则保留并告警；同版本只校准启用选择状态。仅操作清单内的插件，默认保留目标上未记录的插件；禁用 `keepExtras` 也不会据此删除未知插件。
- 不把 `profiles/<name>/package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`node_modules`、`.plugin-manager` 复制过去。`package.json` 中非托管字段（如桌面选择器和用户设置）由安装结束后的合并逻辑写入，依赖和 bundles 始终取安装器刚生成的状态；这就是“让安装器自己写”，不是用归档字节覆盖。
- 预览只读：校验压缩包内插件目录及受管文件是否齐全，输出逐插件动作和警告；安装先完整备份目标，再让驱动（运行中服务或冷启动 CLI）卸载/安装/启停，最后核对结果并写恢复报告。任何驱动/核对失败都令 `ok:false`，不因部分写入成功就报全绿。
- 首次先写纯规则与测试，再接驱动；不改 PowerShell 回退安装器为假成功：带插件目录的归档若无法执行驱动必须明确失败。
- 首轮单测暴露两个实现偏差：安装动作只带 desiredVersion，构造 registry 精确 spec 时却读取 version，已改为读取 desiredVersion；目标 `package.json` 已声明但磁盘缺包时单用 install 可能被安装器判定已在清单中，应改用 replace（remove→install）。补记后再重跑 11 项。
- 第二轮 10/11：规格、安装动作与核对测试已通过；replace 计数期望误写成 3，实际只有 older 与 broken 两项目标不可用/过期，missing 是纯 install，修正为 2。随后接入打包与服务层。
- 第三轮只剩断言：install 计数实际为 2，含无包的 `missing` registry 和完全没有目标包的 git url 插件 `weird`；不是实现漏装。把期望改为 2。
- 第四轮仅 unavailable 断言差一：`local-ok` 在目标已正确安装，按期望选择 disable，并非不可移植缺失；只有 `local-missing` 是 unavailable，所以应为 1。
- 纯目录 11/11 通过，开始接运行时。打包只对当前激活 profile 排除安装器所有物（package.json、锁、workspace/npmrc、node_modules、.plugin-manager），仍保留 settings 等环境文件；清清单记录插件目录与清洗后的偏好，不写插件代码。安装预览过滤归档中的受管文件，不动 `keepExtras:false` 下的目标受管目录；对目标磁盘版本生成插件计划，应用时交给驱动先删旧再装期望版本并读盘核对，最后才合并非受管偏好。新增服务驱动（ctx 注入 pluginManager，调用 installBundle/removeBundle/setBundleEnabled，以 expected 锁版本并检查失败字段）与外部驱动（DSH 自带 Electron Node 导入 plugin-manager operations.runPluginCommand，pnpm add/remove；用 saveManifest 维护 bundles，失败不报成功）。脚本审批 allowBuilds 属安全确认，不盲目复制；外部安装若缺依赖或失败则显式报错。PowerShell 回退也要对含插件动作的 vault 明确失败。
- 新增 plugin-drivers，写后复核发现外部安装调用漏传 expected，补上 `{name, version}` 锁定，避免 Git/标签来源漂移后仍报成功。服务驱动只投影 changed/application/version/warnings 等必要字段，避免把安装日志整段带回对话；卸载后还主动清理 bundle 选择，替换时再由安装按目录恢复选择。
- 调整 applyPluginPlan：安装驱动一旦开始就标为已改动，即使 add 成功而随后启用失败，也必须读盘核对，不能因异常跳过验证；驱动的 install 已携带 enabled，去掉多打一次 setEnabled，减少重复写和竞态。
- 打包接插件目录：只对归档实际收集的 home 内激活 profile 收集目录，不把外部环境的 profile 混进自定义 homes 的测试/归档；跳过该 profile 下由 pnpm/DSH 管理的文件与整棵 node_modules/.plugin-manager，保留 settings 等偏好。manifest 写入 plugins 目录供安装端对账；受管文件不复制是本次核心，不提供旧开关绕过。
- 受管路径识别增加可选 profilePrefix，兼容 home 根恰好是 profile 目录、或 profile 位于自定义相对目录；缺省仍是 profiles/<name>，旧调用不变。
- 安装计划接插件目录：有 plugins 才启用，校验目录并读目标真实已装版本；旧归档无目录仍保持原行为。含目录时在文件循环及 keepExtras:false 的删除面再兜底过滤受管文件，防旧/手工归档覆盖；插件变更也要先纳入现有整 home 备份。应用顺序为文件→插件驱动+读盘核对→仅在插件核对成功时合并非受管偏好；失败计入 errors 使 ok=false，并把结果写回 restore-report。
- applyInstall 也把“将要合并偏好”纳入备份触发，避免仅有偏好、插件全 keep 时无备份直接改 package.json；报告新增 plugins 与 preferences 状态，错误标明 phase 便于定位是安装器还是偏好。
- 工具层暴露插件目录摘要/对账计划而不回显整份偏好；工具安装通过注入的 getPluginDriver 懒取真实 manager 服务，预览零写入。索引将用 ctx.inject 获取 manager，保证服务就绪顺序，不在 apply 时一次性快照空值。
- 工具输出修正：打包结果不伪造动作汇总，只给已记录插件条目（安装来源隐藏，仅标记已写 vault）与警告；真实重装计划由预览里的 pluginPlan 给出。
- 运行时接线计划：index 通过 `ctx.inject(['pluginManager'])` 捕获实时服务，工具和 HTTP 路由用 getter 每次执行时构造服务驱动；打包/路由传当前 profile 信息。外部控制台转交 DSH_PROFILE/PROFILE_DIR/INSTALL_DIR，CLI 仅在确需驱动时懒建外部驱动；PowerShell 回退见到 plugins 目录必须拒绝，避免绕过安装器直接拷贝。
- 已新增 `lib/plugin-catalog.js`：采集/校验插件目录，按 semver 比较生成 keep/install/replace/enable/disable/unavailable 计划；应用阶段通过可替换 driver 执行先卸载再安装，安装后读盘核对并聚合错误；偏好合并时始终保留目标的依赖与 bundles，避免旧快照把安装器管理的字段覆盖回去。目录与服务/CLI 尚未接线，下一步先写测试锁住规则。
- index 已完成服务监听与两个入口接线；路由继续保持旧接口默认参数，外部配置补目标 profile 信息，设置页预览可见插件计划，安装把驱动传进同一 applyInstall，服务缺失时由计划报错而不是假装成功。
- 外部安装配置要显式带上目标 profile 目录与 DSH 安装位置；控制台启动 Electron Node 前注入这三个环境变量，避免依赖父进程环境恰巧存在，也避免等 DSH 退出后变量丢失。
- 外部 CLI 只在计划确有插件动作或受管偏好需要安装时创建外部驱动；用计划记录的目标 profile 目录，DSH 安装位置取参数/环境变量/可执行文件旁 resources/app.asar。这样纯文件恢复无需启动 DSH 安装器，缺安装器时在应用前给出明确错误。
- 旧 PowerShell 安装器缺少插件安装能力；一旦清单带 plugins 目录就在解压后立即拒绝，保留旧归档回退兼容，但绝不让新格式借回退路径把插件代码或受管文件直接写入目标 profile。
- 首轮回归暴露：旧 vault 没有 pluginPlan/null，requiresPluginDriver 必须安全返回 false；驱动安装已携带启用状态，测试不再要求重复 setEnabled；apply_patch 保存后两份中文 .ps1 丢了 UTF-8 BOM，Windows PowerShell 5.1 解析失败，恢复 BOM 后重跑真实脚本用例。
- 第二轮补验证：驱动保留注入点，仅用于以假安装器测试外部 pnpm 与 manifest 调用，不改变生产路径；增加真实 ZIP 的集成用例，确认打包归档不含插件代码、依赖和锁文件但保留用户偏好，安装时优先让驱动更新版本，再合并自己拥有的字段。另补旧 PowerShell 回退对插件目录的拒绝，设置页预览显示逐插件动作/原由/版本差异，README 与详情文档同步新语义和已知边界。
- 外部驱动增加 `options.operations` 注入点（不传时仍动态加载 DSH 自身模块），以假 pnpm 验证精确版本安装、先卸载再安装、启用选择写回、退出码/包不符/超时失败不报成功及日志凭据脱敏；同时锁服务驱动的 expected 参数和错误透传。首跑 2/3：失败用例正则多写了空格，实际 error 为“安装 foo@2.1.0失败”（凭据已脱敏），仅校正测试匹配，不放宽对失败或脱敏的断言。
- 下一步集成测试：用真实 ZIP 验证源码归档仅含插件目录、非受管偏好/设置，绝不含插件实现、node_modules、pnpm 锁和 .plugin-manager；目标旧版插件先卸载再由假安装器写回新版和缺包插件，随后仅合并偏好且不覆盖安装器依赖/bundles。再锁驱动缺失时整体 ok:false、偏好不落盘。
- 已添加 plugin-integration 测试文件，覆盖真实归档和安装器写入顺序。复核发现第二例末尾误写了无意义的依赖断言，须改为断言驱动生成的精确版本/启用集合、非受管偏好合并、目标自定义字段保留；并补缺驱动时失败且不合并偏好的用例。
- 已对照真实 DSH 2026-12-23 运行时源码验证：`installBundle` 接受 `enabled/saveExact`，并不消费 `expected`；版本一致性完全依赖安装后的独立磁盘核对，因此从服务适配器移除无效的 expected 参数，不用假契约充当保障。真实 `runProfilePnpm` 的 `unmet` 是字符串、`incompatible` 是对象数组；外部驱动改用 DSH 同样的 `execution:'service'` 以捕获诊断、启用空闲超时并使用净化环境，不能误用 `cli`（它使超时失效且继承全部环境）。同步修正错误格式化并补真实形状测试。
- 已改 `lib/plugin-drivers.js` 并开始同步 `tests/plugin-drivers.test.mjs`：测试断言外部驱动走 service；用真实字符串 unmet 与含 name/version/runtimeVersion/requirements 的对象数组验证诊断，防止 `[object Object]`；服务驱动名称改为如实描述（服务自身不锁版本，最终由安装后核对负责）。
- 新测试首跑 5/6：成功/失败/偏好两个用例均通过；真实归档用例仅夹具遗漏返回 `packed`，测试读不到 manifest，补入夹具返回值后重跑。
- 再跑 5/6：计划计数断言误算 keep=2；四项目录中仅 keep-plugin 在目标同版本且已启用，local-plugin 不可移植、new-plugin 缺失、old-plugin 为旧版，故 keep 应为 1。实现行为正确，改期望并重跑。
- 第三轮 5/6：真实归档准备通过，首个用例的最后断言错误假设“有插件失败就不执行其它动作”。实际按计划仍安装 new 并替换 old，再因 local-plugin 不可移植令总结果失败且跳过偏好合并；这正是要验证的部分成功不报全绿。修正断言为新版依赖/选择已写回、目标偏好仍为 light、源码偏好未合并。
- 真实接口形状修正已落地，定向 `node tests/plugin-drivers.test.mjs`（包括新真实形状用例）3/3 通过。整库串行首跑受当前 workspace-write 的 Windows 子进程 EPERM 限制：64 项通过、19 项失败、1 项跳过，失败全部集中于需要启动 PowerShell 子进程的文件，不能据此判功能回归；后续需在获准的非子进程限制环境复跑，不能算全绿。
- 复核预览到应用之间目标可能变化：插件计划只按预览瞬间版本生成，若 preview 后用户/安装器已升级插件，直接应用可能用旧目录把新版本降级。下一步把已计算的 pluginStateHash 留在计划上，应用前重新读盘生成计划并比对；变化时在任何备份、文件或插件写入前拒绝并要求重新预览。另核实“Git 精确 commit”并非已实现：当前只保存依赖声明中的原始可移植 Git/URL 规格，不读取 lockfile 或锁定 commit；文档和交付说明不得宣称已锁定 Git commit。
- 验证边界：真实 DSH 服务与 pnpm 尚未在本次改动后实际执行安装/卸载（会产生外部写入），只完成运行时 API 形状核对和注入式测试；不将此说成端到端真机迁移通过。
- 已把计划态哈希落到 `previewInstall` 结果，`applyInstall` 在备份/文件/插件任何写入之前重新读盘规划并比较，发现预览后插件被升级或选择变更就拒绝并提示重新预览，防止旧计划反向降级目标；改为共享 `pluginStateFingerprint`，handle 仍绑定同一哈希。下一步补“预览后升级则拒绝且零备份/驱动调用”的回归。
- 回归已补并通过 `node tests/plugin-integration.test.mjs`：4/4（含真实归档不携带插件代码、驱动顺序、缺驱动失败不合并偏好、过期计划拒绝且零备份/驱动）。核对 `client.js` 后发现设置页预览没有渲染后端已返回的 pluginPlan；下一步补逐插件动作/版本/原由/警告展示，并修正 locale 描述和 README/VERSION_LOG，避免把未实现的 Git commit 固定写成保证。
- 设置页预览已补插件同步块：逐插件显示动作徽标、目标版本→记录版本、启用状态、本地化原因，并列出插件警告；打包完成提示加入已记录插件数量。接着加无真实 DSH 启动的虚拟渲染回归，再更新 locale、README、CHANGELOG/VERSION_LOG 与包版本。
- 虚拟渲染回归 `node tests/client-pack.test.mjs` 2/2 通过（含 TDZ 旧回归与插件计划/版本/原由/警告展示）。下一步只读核对当前 DSH 0.3.x 的 plugin-manager 真实 API，确认服务/外部驱动参数无偏差；若需要放临时只读检查脚本，仅用于输出片段，不进入提交。
- 只读查看真实 plugin-manager `lib/index.js` 的 `saveManifest`/`reconcile` 与 `operations.js` 的 `runPluginCommand`: 佐证外部驱动所调 API 存在；进一步定位到真实 `PluginManager` 的 `installBundle(spec, {saveExact, enabled, expected, registry, requestId})`、`removeBundle(name)`、`setBundleEnabled(name, enabled)`，且内部已有 `updateBundle` 事务：旧版本时先 remove 再 install，安装新版本失败/取消会重装旧版（必要时清理新包），并支持 git 精确定位与恢复。确认我们驱动手工 remove+install 与真实方法语义有差距，计划改用 `updateBundle`（或至少复用安装的自动回滚）来落实“旧版重装同新装”。继续只读确认 `updateBundle` 签名、默认参数及平台/registry 行为，再定最小改动并补测试。
- 已确认真实 `updateBundle(name, version, options)` 仅接受 `semver.gt(version, installed)`，按安装来源（git 必须 pin 到完整 commit）调用 installBundle，目标安装失败会恢复到旧版；而当前驱动的“有声明但不落盘”先 remove 会被真实 API 拒绝。下一步把只读源码片段导出到 `.dsh-tmp` 核对 `installBundle` 结果形状与返回/抛错契约，再按真实事务语义修改外部 driver，保留快捷 `runPluginCommand` 作为非兼容情况兜底。
- 临时只读导出脚本首次把 `dump:` 前缀拼进了源文件路径，未产生副作用；修正这个只读工具的小错误后继续核对真实 API，不涉及交付代码。
- 已读真实 `dsh-plugin-manager/lib/index.js`（`installBundle` L3209、`removeBundle` L3403、`updateBundle` L2847）和项目驱动/目录/测试。决定优化如下：① service driver 首次安装给 `installBundle` 传 `expected:{name,version}`，让 DSH/pnpm 自己核对精确版本；②对已安装旧版的 `replace/target-older`，优先调用真实 `updateBundle(name, version, options)`：它先检查来源/版本，更新时按 DSH 事务执行、失败会恢复旧版本；Git 必须由 `options.spec` 固定到完整 commit，只有它在检查阶段以 `invalid-spec` 拒绝（例如目录记录的是未固定分支或 mock 无事务方法）才回退 remove→install。更新包装结果 `{result}` 必须检查内部 `application` 和 error，不能把外层对象当成功；③其余安装/修复仍走 install 或旧 remove→install，外部离线 CLI 不强行依赖服务；④安装后核对所有可移植类型的目标版本，不止 registry。接下来只改 `lib/plugin-drivers.js`、`lib/plugin-catalog.js` 与相应测试，保持“插件代码/安装器生成文件不直接恢复，由安装动作生成”的边界。
- 已实现上述驱动优化：service `install` 带 expected；有 `updateBundle` 时新增 `driver.update`，展开内部结果、抛出安装/取消或恢复失败，并在检查阶段 `invalid-spec` 时回退 remove→install；`applyPluginPlan` 仅对已安装且目标更旧的 replace 优先 `driver.update`，其他情况维持原卸载/安装；安装后校验所有可移植类型的版本。接下来更新驱动/目录单元测试覆盖事务更新、回退、嵌套失败和版本不一致，然后跑定向与全套回归。
- 定向回归：`plugin-drivers.test.mjs` 5/5 通过。`plugin-catalog.test.mjs` 新增用例 11/12，其中失败是测试数据把 `registry('broken','1.0.0')` 的期望启用值写成默认 true，却断言安装 false；实现正确传递目录 enabled，修正测试夹具为 false 后重跑，不改实现。
- 完整回归（经许可允许 PowerShell 子进程）16 个测试文件全部通过，共 76 项；首轮无子进程权限的 EPERM 只是环境限制。随后复核真实 `updateBundle` L2847–2980：成功更新沿用旧包的 `enabled`，不会按备份目录校准选择；且版本不再比当前新时会返回 `check/invalid-spec`，与未固定 Git 同码。若直接 fallback，存在预览后并发升级被降级的窗口。下一步在 `plugin-drivers.update` 成功后补 `setEnabled(entry.name, entry.enabled)`，并仅在 `compareSemver(result.from, entry.version) === -1`（确认目标仍更旧）时走 invalid-spec fallback；新增选择校准与并发追平/更新版本不降级的测试。
- 驱动已补更新成功后校准启用选择，并只在观测版本确实更旧时对 invalid-spec 回退；新增并发已升至更新版本的拒绝用例。定向复跑 plugin-drivers 6/6、plugin-catalog 12/12、plugin-integration 4/4 全通过；本次未执行真实插件卸载/重装，真实服务与冷启动 CLI 的最终验证仍在提交后按需进行。
- 代码复审发现两个边界：仅启用/停用已有插件时，安装后核对应保持该插件原有精确版本（SemVer 构建元数据可能使显示字符串不同），不能误用记录版本；偏好合并对嵌套 `dsh.profile` 应无条件保留目标值，验证归档时也只接受净化后的偏好字段。下一步最小修补并补回归，再更新 README/DETAIL/VERSION_LOG/版本号。
- 已修补 `lib/plugin-catalog.js`：选择动作核对目标原精确版本；`validatePluginCatalog` 净化偏好并拒绝安装器字段；合并永远保留目标 `dsh.profile`。`lib/pack.js` 更新注释。新增两个回归（构建元数据等价版本的选择核对、归档偏好剥离/防注入），待跑定向与完整测试。
- 定向回归通过：plugin-catalog 14/14、plugin-integration 4/4、plugin-drivers 6/6。下一步仅文档/版本元数据更新，然后全量测试与远端同步。
- 运行时只读复核后用 Electron Node 在临时 profile 实测 `runPluginCommand`：`pnpm.cmd` 与 `pnpm` 均可启动并返回 11.22.0，外部驱动走 service 捕获输出的路径可用，未触碰正在运行的 profile。
- 复核对账边界发现三处应收紧：①仅 `node_modules` 里有同名包、但不在 profile 的直接 `dependencies` 中，不应算已安装（DSH 只按直接依赖加载）；②归档中的 profile 名不能是 `.`/`..` 或点开头，否则预览会拼出 profiles 之外的目录；③来源凭据过滤需覆盖 fragment 中的 `#token=`/`#access_token=` 等。另给偏好临时文件加失败清理，避免写入中断遗留 `.tmp`。只做局部最小修补并补单测，不改变成功流程。
- 已改 `lib/plugin-catalog.js`：直接依赖声明与磁盘包同时满足才算 installed；校验 profile 名拒绝对点路径、点前缀与尾点；凭据参数识别扩展到 fragment/分号；偏好原子替换失败时清理自身临时文件。下一步在 `tests/plugin-catalog.test.mjs` 增加这些边界的回归并跑全套。
- 边界回归已补并验证：定向 4 个测试文件 28/28 通过；完整 `node --test "tests/*.test.mjs"` 16 个文件 **81/81 通过，0 失败、0 跳过，25.3 秒**；旧版 `node scripts/_test_vault.mjs` 全部 PASS；`install.ps1`、`install-console.ps1`、`adapt-environment.ps1`、`environment-plan.ps1` 均带 UTF-8 BOM，主要 JS 文件 `node --check` 通过。真实目标机上会退出当前 DSH 的外部重装演练仍未执行，不把它算作已验证。
- 收尾只同步交付文档与版本日志中的实测数字（79→81，插件目录 14→16），记录本轮三项边界加固；不改运行时行为，不把本地提交当成已发布。
