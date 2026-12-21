# Boot

`src/boot/` 是 CLI、WebUI 与单题评测入口共用的进程启动层。它负责创建 Cordis Root、提供启动事实、
加载配置树、转发进程信号和回收进程资源；Session、Storage、Workspace、Filesystem、权限、
Model、Context、Tool、Runtime 等业务能力仍由各自模块拥有。

```text
wish / wish-webui / evaluation task entry
        -> bootstrap()
        -> Cordis Root Context
        -> Loader -> Include -> cordis.yml
        -> isolated application group
        -> selected CLI, WebUI or evaluation surface
```

Wish 要求 Node `^22.19.0 || >=24.0.0`。Cordis 及相关插件直接使用 `package.json` 锁定的
npm 发布版本，仓库不维护框架副本。

## 文件职责

- `launch.ts`：定义并创建不可变的进程启动事实，包括 surface、argv、cwd、home、environment、
  配置来源、完成通道和信号订阅。
- `bootstrap.ts`：创建唯一 Root Context，安装 Loader 与内置插件，装载 profile，并确认所有
  启用条目和目标 surface 已激活。
- `plugin-catalog.ts`：声明 Host 与 Tool 插件的真实模块入口，按需交给 Loader 导入；
  Node 模块解析和 HMR 对同一个 `cordis:` 别名使用同一个模块地址。别名与 Entry ID
  保持稳定，既有启停偏好无需迁移。解析注册随 Root effect 注销，Boot 不静态导入业务实现。
- `plugin-control/`：Root-owned 插件检查端口，投影 Loader 条目、Fiber 状态与已绑定依赖，
  提供只读停用影响预览、显式条目选择与管理状态协议，以及缺省拒绝的 Host 条件评估；
  `pluginLifecycle.collect()` 向绑定到实际 Fiber 的模块查询资源条件，失活或过期报告拒绝复用；
  `pluginStops` 独立协调模块准入、清理与 Host 应用；生产配置／恢复适配器缺席时拒绝执行，
  不直接回写 profile、不替业务模块管理任务。详见
  [插件检查约定](plugin-control/README.md)。
- `config/cordis.yml` 描述默认业务依赖图与进程入口的启用条件。

正式 Application、CLI 和 WebUI 插件分别位于 `src/apps/service.ts`、
`src/apps/cli/plugin.ts` 和 `src/apps/webui/plugin.ts`。其他能力插件也放在自己的模块中，
不建立统一的插件容器。

## 配置来源

Cordis profile 按以下优先级选择：

1. `bootstrap({ configurationFile })`；
2. `CORDIS_CONFIG`；
3. 随构建发布的 `config/cordis.yml`。

字符串路径相对 `launch.cwd` 解析，URL 只接受 `file:`。最终路径与来源通过
`launch.configurationFile` 和 `launch.configurationSource` 暴露。Cordis profile、插件和
其中的 `!!js` 表达式可以执行本地代码，因此外部配置文件属于受信任代码边界。

默认 profile 在 Loader 边界把兼容的 `WISH_*` 环境变量显式映射到各插件配置；自定义
profile 不会隐式继承这些普通配置。Provider 凭据仍由 Model Adapter 在请求时从
`launch.environment` 读取，不进入配置快照或 Session。

可选功能可通过环境变量或受控管理面启用。默认 profile 可用 Wish 自有的
`management.activation: user` 将“默认关闭、但允许用户打开”的 gate 委托给受控管理面；
WebUI 只消费 Host 返回的启用权限，不按 Entry ID 猜测。支持 Memory Curation、它的
Runtime/Workflow Evidence Consumer，以及 HTTP Web Fetch 和 DeepSeek Search Provider/Tool。
显式关闭 Memory、子进程隔离等部署条件仍是硬约束，浏览器不能越过。详细语义见
[用户激活委托](plugin-control/README.md#用户激活委托)。

同一个 Include/EntryTree 中的 `id` 必须全局唯一。配置应使用带能力或隔离域前缀的稳定
ID，避免 Loader 把同名条目误判为移动或更新。

## 默认依赖图

默认 profile 在私有 `app` realm 中按依赖关系组合：

```text
sessionPersistence <- file session provider
sessions <- sessionPersistence
storage <- file storage backend (KV / Blob / Journal) -> storageBackend
runtimeLifecycle <- Journal Runtime Provider <- storageBackend
modelCatalogPersistence <- Storage Domain Provider <- storageBackend
modelAttemptLedger <- Pricing Journal Provider <- storageBackend
toolResultArchive <- Blob archive provider <- storageBackend
toolOutputArtifacts <- Blob artifact provider <- storageBackend
workspace <- local workspace provider
skills <- local package provider <- launch home + Host Workspace cwd
memory <- Journal library provider (read-only shared access in child processes)
memoryCuration <- scheduler + internal AgentLoop + file workspace <- memory + storageBackend + models + sessions
filesystem <- local filesystem provider
filesystemSearch <- local search provider <- filesystem policy generation
shell <- Linux Native provider <- filesystem policy generation
tmux <- local tmux provider <- private synchronous command runner
subagentExecution <- tmux adapter <- tmux
subagentLauncher <- CLI adapter <- launch + sessions
subagents <- domain Runtime <- subagentExecution + storageBackend; launcher is optional for spawn/results
approval <- process-surface answerer hub
approvalRules <- Storage Domain provider <- storageBackend KV
sandboxPolicy <- default preflight provider <- filesystem + shell policy generation
permissions <- default policy provider <- approval + approvalRules + sandboxPolicy
todo <- process-local UserTurn state <- runEngine
goal <- Session-keyed Storage Domain; goalRoundDriver <- goal + runEngine
plan <- Session-keyed Storage Domain; optional mode adapter -> Permissions + Context
coordinator <- Run-keyed Storage Domain; optional mode adapter -> Permissions + Context
tasks <- Session-keyed versioned graph Storage Domain
workflow <- Run snapshot + Attempt ledger Storage Domain
workflowScheduler <- workflow + subagents + current permission/workspace checks
workflowGraphScheduler <- workflowScheduler + workflow + tasks (plan optional)
models <- model adapter plugins + modelAttemptLedger
contextEngine + compaction
tools <- read/write/edit consumers <- filesystem
      <- grep consumer <- filesystemSearch
      <- bash consumer <- shell + toolOutputArtifacts
      <- subagent Tool consumer <- subagents + runtime completion control
      <- Todo Tool consumer <- todo
      <- Goal Tool consumer <- goal
      <- Plan Tool consumer <- plan
      <- Tasks / Workflow Tool consumers <- independent capability services
      <- workflow_start consumer <- workflowGraphScheduler
      <- Coordinator Tool consumer <- coordinator
agentLoop <- runtimeLifecycle
runEngine <- sessions + models + runtimeLifecycle (每 Step 动态获取 agentLoop)
agents
application
cli | webui | evaluation
```

Root 只共享 `launch`、Loader、Timer 和 HMR 等进程基础设施。`BootstrappedProcess.context`
始终指向 Root；`surfaceContext` 指向目标 surface 所在的隔离 realm，用于访问该业务图。
同一 Root 可以承载多套同名业务 service，而不会共享 Session、Registry、Agent 或 Runtime
配置。

显式 `bootstrap({ management })` 还在 Root 安装独立管理协调与恢复入口，业务树改由受控
profile 装载，保留部署原文并叠加单独持久化的启停偏好。Root 使用原生 HMR 的
`registerConfig()` 独立监听部署配置；默认 profile 的 WebUI 业务代码监听默认开启，
`CORDIS_HMR=0` 可关闭。CLI/子进程仍需 `CORDIS_HMR=1` 显式开启；代码替换经过受控重载事务。
WebUI 产品入口固定使用这套组合，并由 Apps 提供 Root HTTP 与 Settings，
Boot 不拥有具体 UI。业务 surface 缺席或 pending 时管理面仍可供检查；管理文件损坏、
独占锁冲突或部署配置无法解析属于启动错误，不假装业务已恢复。见
[受控配置与恢复](plugin-control/README.md#受控配置与恢复) 和 [WebUI](../apps/README.md#独立管理面)。

每个插件拥有自己的 Schemastery 配置：

- SessionPersistence：可替换 Session Store factory；Sessions：数据目录；
- Storage：具名 Backend 注册；File Provider：Backend ID、显式存储根目录与 Journal torn-tail 策略；
- RuntimeLifecycle：绑定的 Storage Backend ID；业务事件格式和恢复分类仍归 Runtime；
- ModelAttemptLedger：绑定的 Storage Backend ID 与记账币种（默认 CNY，
  `WISH_MODEL_PRICING_CURRENCY` 可覆盖）；attempt、quote、cost
  事件格式及恢复语义仍归 Models/Pricing；
- ToolResultArchive：绑定的 Storage Backend ID；
- ToolOutputArtifacts：绑定的 Blob Backend ID；
- Workspace：instruction 文件名、repository markers 与读取字节上限；
- Skills：用户根目录、包数量／文件字节上限；Context Consumer：目录条数／字符预算；
- Memory：Storage Backend 与共享库 ID；子进程仅接受 Host 注入的库读取授权、执行身份与资源 manifest；
- MemoryCuration：可由受控管理面启用，提炼／整理模型、闲置筛选、来源保留窗口和文件目录来自部署配置；
- Filesystem：文件大小上限与受保护目录/文件名称；
- FilesystemSearch：最大扫描文件数与目录数；
- Shell：native launcher、默认/最大 timeout；
- Tmux：可执行文件、socket、会话前缀与 capture 上限；
- SubagentExecution：透明执行 Provider；SubagentLauncher：host-owned child App 入口；
- Subagents Runtime：Storage Backend 与全局/每 Run 并发；持久记录不设数量上限；
- Approval：进程表面 answerer 的生命周期；ApprovalRuleStore：持久 backend 与规则上限；
- SandboxPolicy：当前 Filesystem/Shell generation 的审批前可执行性；
- Permissions：默认 profile 与 policy version；
- Todo：进程内 UserTurn 状态；Goal：Storage Backend 与默认轮次上限；
  GoalRoundDriver：Runtime 的 UserTurn 延续策略；
- Plan：Storage Backend；Coordinator：Storage Backend 与现有 Subagents capability；
- Models：配置来源、默认模型、fallback 与重试次数；
- ContextEngine / Compaction：各自的预算；
- Runtime：generation 排空期限；
- Agents：Agent ID、instructions、permission profile、Tool 可见范围与 capability ceiling；
- WebUI：host、port 与 workspace root；
- Application：不重复声明上游业务配置。

CLI 的显式参数作为 surface override 传给 Application，不改变字段的 service 所有权。

默认 profile 还映射 `WISH_TMUX_SOCKET`、`WISH_TMUX_ENABLED`、
`WISH_SUBAGENTS_ENABLED`、`WISH_SUBAGENT_TOOLS_ENABLED`、
`WISH_SUBAGENT_MAX_CONCURRENT`、
`WISH_SUBAGENT_MAX_CONCURRENT_PER_RUN`、`WISH_SUBAGENT_EXECUTABLE` 和
`WISH_SUBAGENT_CLI_ENTRY`。tmux、Subagents capability 与模型 Tool Consumer 分别启用；
两个 Subagent 并发上限默认都是 8；
`WISH_SUBAGENT_TOOLS_ENABLED=0` 只卸载模型入口。内部 child 进程将
`WISH_SUBAGENTS_ENABLED=0` 和 `WISH_SUBAGENT_TOOLS_ENABLED=0`，避免递归创建同一管理分支；
launcher 同时固定独立的 `WISH_DATA_DIR` 与
`WISH_STORAGE_FILE_ROOT`，不会与父进程共享 Session 或 Runtime Journal。

Plan 默认启用，可分别用 `WISH_PLAN_ENABLED=0` 和
`WISH_PLAN_TOOLS_ENABLED=0` 关闭能力或模型入口。Coordinator 默认在 Subagents 可用时启用；
`WISH_COORDINATOR_ENABLED=0` / `WISH_COORDINATOR_TOOLS_ENABLED=0` 分别关闭其能力和模型入口。
Plan 分别管理草稿、只读模式和显式审核。Coordinator 提供当前 Run 的协作指引，
不限制原有编辑权限，也不接管 tmux 或子 Agent 生命周期。

Todo 与 Goal 默认启用。Todo 的状态、Context、模型入口和 SessionFeature 分别由
`WISH_TODO_ENABLED`、`WISH_TODO_CONTEXT_ENABLED`、`WISH_TODO_TOOLS_ENABLED`、
`WISH_TODO_SESSION_FEATURE_ENABLED` 控制。Goal 对应使用 `WISH_GOAL_ENABLED`、
`WISH_GOAL_CONTEXT_ENABLED`、`WISH_GOAL_TOOLS_ENABLED`、
`WISH_GOAL_SESSION_FEATURE_ENABLED`；`WISH_GOAL_MAX_ROUNDS` 设置默认轮次上限，
`WISH_GOAL_AUTO_CONTINUE_ENABLED=0` 只卸载 GoalRoundDriver，
`WISH_GOAL_BLOCKED_AFTER_ROUNDS` 约束自动轮次报告阻塞的最低轮次。Todo 是当前 UserTurn
进度，不替代 Tasks；Goal 是 Session 持久目标，其 activation 和自动续轮不持久化。

Tasks 与 Workflow 默认启用；`WISH_TASKS_ENABLED=0` / `WISH_WORKFLOW_ENABLED=0` 分别关闭
能力，`WISH_TASK_TOOLS_ENABLED=0` / `WISH_WORKFLOW_TOOLS_ENABLED=0` 只隐藏相应模型入口。
`WISH_WORKFLOW_MAX_CONCURRENT` 设置 Scheduler 并发上限。`workflow-subagent-tools`
由插件管理启停。普通 `spawn_agent` 始终直接使用 Subagents，只有 `dispatch: "workflow"` 使用适配器。
`wait_agent` 按需等待依赖。独立任务图按确切版本和 digest 启动，绑定图还需校验 Plan 审核记录。
`exit_plan_mode` 保留草稿并退出普通规划，`request_plan_review` 单独发起审核。
Tasks、Workflow 状态和人工核对通过 Apps 的 Session Feature 接口展示。内部 child 禁用 Tasks/Workflow，保持独立数据目录。

Boot 的内置插件名录位于 `plugin-catalog.ts`，并明确分成 Host/Runtime capability 与
model Tool Consumer 两张表；`configuration.ts` 只解析配置文件来源，Loader 才拥有配置
求值和重载。Web Provider 与 Tool 暴露也分别控制：`WISH_WEB_FETCH_ENABLED=1` 和
`WISH_WEB_SEARCH_PROVIDER=deepseek` 启用能力，搜索凭据使用 `WISH_DEEPSEEK_SEARCH_API_KEY`；
`WISH_WEB_FETCH_TOOLS_ENABLED=0`、
`WISH_WEB_SEARCH_TOOLS_ENABLED=0` 可只隐藏模型入口。

## Skills 与 Memory 的可选装配

默认开启 Skills、Memory 能力、Context Consumer 和模型读取入口。模型的写 Tool
`memory_write` 记录用户明确要求的记忆变更笔记；后台流水线自动维护记忆和流程 Skills。
Plan 只允许读取，Coordinator 沿用原权限。以下开关彼此独立，值 `0` 表示禁用：

| 环境变量 | 禁用范围 |
| --- | --- |
| `WISH_SKILLS_ENABLED` | 整个 Skills 能力及其 Consumers |
| `WISH_SKILLS_CONTEXT_ENABLED` | Skill 目录上下文 |
| `WISH_SKILLS_TOOLS_ENABLED` | list_skills、read_skill |
| `WISH_SKILLS_SESSION_FEATURE_ENABLED` | 人类目录与正文查看面板 |
| `WISH_MEMORY_ENABLED` | 整个 Memory 能力及其 Consumers |
| `WISH_MEMORY_CONTEXT_ENABLED` | 记忆摘要与渐进读取上下文 |
| `WISH_MEMORY_TOOLS_ENABLED` | memory_search、memory_list、memory_read、memory_write |
| `WISH_MEMORY_WRITE_ENABLED` | 仅 memory_write 追加笔记 |
| `WISH_MEMORY_SUBAGENTS_ENABLED` | 父端知识快照委派和子候选回收 |

Skills 默认用户根目录使用 `launch.homeDirectory/.wish/skills`，可用绝对路径
`WISH_SKILLS_USER_ROOT` 覆盖；Skills 是 Wish 级能力，不扫描 Workspace 的 `.agents/skills`。
Memory 生成的包通过 `memory-skills` 进入同一目录，用户启停状态存于 `skills/activation` KV Domain。
`WISH_SKILLS_MAX_SKILLS`、`WISH_SKILLS_MAX_FILE_BYTES` 和
`WISH_SKILLS_CONTEXT_MAX_ENTRIES`／`WISH_SKILLS_CONTEXT_MAX_CHARACTERS` 分别约束
来源和目录投影。查看面板不激活 Skill，不执行 scripts，不把 manual-only 包自动
变成模型可调用能力。
WebUI `skills-webui-control` 提供无会话依赖的技能库与手动导入，默认范围取 WebUI
启动工作区；它与 `skills-session-feature` 分别装配，关闭后者不会撤销技能库入口。
导入落在本地 Provider 配置的用户根，不写入选中会话的项目目录。

父端 Memory 使用当前 Storage Backend 的 Journal，库 ID 默认 `default`，由
`WISH_MEMORY_LIBRARY_ID` 覆盖。整理维护数据根下 `memories/<libraryId>` 的 Markdown 文件镜像；
用户编辑在下一轮纳入自动整理，Journal 提交计划支持文件发布恢复。复用
`WISH_DATA_DIR`／`WISH_STORAGE_FILE_ROOT` 时需遵守 File Backend 进程内单写边界，
CLI 和 WebUI 不得作为两个写进程指向同一数据根。

内部 child 由 Host 固定 identity、Session／Run、独立数据目录和资源 manifest。
有 `wish.memory.library` 资源的 child 使用同一 `memory-storage` Provider 只读访问父级当前库，
每次读取重新访问已提交文件与 Journal，不复制内容。缺失、损坏、身份或 digest 不匹配会使启动失败。
没有资源的 child 不启用 Memory；child 不加载笔记 Tool、curation 或父端资源委派 Consumer。
这些 `WISH_CHILD_*` 是内部协议字段，不是用户选择任意库路径的配置入口。

根应用默认加载整理 Scheduler、Runtime 证据和用户 Run 触发器，Workflow 证据还要求
Workflow 启用。普通用户 Run 启动及完成后异步扫描其他闲置会话；后台先提炼原始记忆，
再由内部 Agent 增量维护记忆文件、摘要和 Skills，不创建待审核候选，也不等待前台空闲。
显式笔记、来源退出或文件编辑即使没有新会话也会进入整理。后续任务引用来源会更新
使用时间；`WISH_MEMORY_MAX_UNUSED_DAYS` 默认 30，`WISH_MEMORY_DIRECTORY` 可指定文件目录。
`WISH_MEMORY_AUTO_CURATION=0` 关闭自动唤醒，`WISH_MEMORY_CURATION_ENABLED=0`
关闭整套整理能力；child 始终不加载。
默认闲置窗口为 6 小时、最大年龄 10 天，通过 `WISH_MEMORY_CURATION_MIN_IDLE_MS`、
`WISH_MEMORY_CURATION_MAX_AGE_MS` 修改。`WISH_MEMORY_CURATION_MODEL` 指定提炼模型，
`WISH_MEMORY_CONSOLIDATION_MODEL` 可单独指定整理模型；未指定时沿用提炼模型／默认模型。
流水线没有固定任务数、记忆条数、字符、输出 tokens、超时或尝试次数预算。
一个库串行整理并原子提交，保留去重、版本校验、幂等恢复和取消排空。
重启恢复或失败重试依赖后续用户活动，没有独立周期轮询。提炼和整理不代替实际验证证据。

skills、memory、memoryCuration 与其余业务服务一样隔离在 app realm 内。
Context 在新 Step 捕获当前 Consumer 集合，同一 Step 重投影固定集合；卸载则取消
并排空进行中的读取。关闭 Tools 不关闭能力；关闭 Context 不删除持久记忆。

验收：`npm run test:skills`、`npm run test:memory`、`npm run test:memory:boot`。
真实 tmux 子进程验收为独立 `npm run test:memory-real`，不进入默认 `npm test`。
默认配置验收使用临时 home／Workspace／data root，不访问真实用户记忆库。

## 生命周期与重载

CLI 的执行 Promise、Terminal 和 signal subscription，以及 WebUI Server 的异步 setup，
都由对应 Cordis fiber 的 effect 持有。依赖消失时 consumer 进入 `PENDING`；依赖恢复后以
新的 service generation 激活。Root dispose 会回收信号监听、终端和 Server。

随构建发布的默认 profile 在 WebUI 启动时默认开启代码 HMR；`npm run webui`／`wish-webui`
先在独立运行副本中构建，代码、配置、依赖与工作区构建分离，运行副本路径由入口输出。
副本按内容摘要发布；相同内容核验后复用路径，修改过的副本保留而不复用。
`npm run webui:dev` 明确使用工作区原地构建和运行。
设置 `CORDIS_HMR=0` 显式关闭，`CORDIS_HMR=1` 显式开启。未设置变量时 CLI/子进程仍默认关闭；
其他显式值不启用。自定义 profile 及已保存的停用偏好不被启动脚本强制覆盖。
监听对象是实际运行副本的 `dist/` 模块；修改工作区 `src/` 并构建不会自动发布到该副本。
只有 `webui:dev` 的原地模式直接监听工作区构建。独立副本与外部 `CORDIS_CONFIG` 的范围见
[WebUI 入口](../apps/README.md#独立管理面)。
HMR 的 `base` 相对 profile 目录解析；把默认 profile 复制到别处时，应相应调整
`base` / `root`，不要意外监视工作区之外的父目录。
业务插件的稳定 `cordis:` 别名由 Loader 按需导入，并参与原生 HMR 模块图分析；
共享实现文件可能使多个入口一起替换，并不保证每个条目都是独立重载单元。
HMR 在分析模块图之前比较已加载文件的内容摘要；重写相同构建产物不会
触发替换或重启。真正修改共享基础设施仍可能需要重启，编译成功不代表热更新成功。
原生 HMR 的 `hmr/reload-prepare` 在实际卸载之前调用 Root 协调器，等待所有已登记 Runtime
的完整 Step 收尾，再按 Consumer → Provider 的依赖顺序暂停新调用、排空在途操作，
然后删除旧注册、等待 Loader 的完整异步激活链结束。当前声明支持 AgentLoop、五个基础 Tool 与 FS/Search/Shell、Web/Skills/Memory、
Context/SystemPrompt/Compaction、Plan/Tasks/Coordinator、权限与沙箱 Provider、协议 Adapter、
Workflow 存储/调度、Subagents Runtime、tmux Provider/执行适配器，以及 Runtime、Sessions、
Storage、Models、Agents、Application、Approval、Runtime Journal 和 CLI/WebUI surface。
未声明的目标及依赖传播影响一律拒绝，不按插件名称猜测安全性。Runtime、Session、Application、
Workflow 父 Run 等待关系分别通过 generation、lease 和持久状态 owner 收尾。
Subagent result relay 仍有待送达结果时拒绝替换，避免丢失父 Run 的回调。
三种在途时机（模型输出、审批、Tool 执行）下同一 Run 跨 Step 使用新实现已由原生文件修改测试覆盖。
Tool 自己修改代码时应返回“已受理”，不能等待需要它所在 Step 完成的替换结果。

`BootstrappedProcess.codeReload` 是只读状态与订阅端口，区分等待 Step、应用、成功、拒绝及恢复要求；
不暴露配置正文、模块对象或修改权限。导入失败保留旧实例；开始卸载后的确定性候选初始化失败
会先清理候选，再用保留的 module namespace/plugin callback 重建并核验旧代；核验成功后以拒绝
回执重新开放 Step。清理／初始化超时或旧代恢复失败会封闭后续 Step 与重载批次，不重放业务
副作用。HMR 的 `reloadTimeout` 默认为 30000ms，
只限制卸载/激活，不限制等待用户审批的时间；超时后的迟到清理不会继续激活新插件。
框架/启动入口修改只报告需要显式重启，不自动退出宿主。
Browser UI 使用独立的版本化 ESM 模块清单，不由 Host HMR 卸载；业务 UI 构建、失败隔离、
常驻 Client Models 及显式刷新边界见 [Browser Client](../apps/webui/client/README.md#界面代码更新)。
非 managed 配置更新由 Include 处理；失败时尝试恢复 last-known-good 配置，不代表
业务副作用回滚。`disabled` 会卸载目标 fiber。

managed 配置监听独立于业务树，与 WebUI 启停共用同一个协调器。每次组合最新部署内容
和已保存偏好，支持普通 Entry 的新增、删除、配置更新、实现名称替换，以及原生 Group 的
增删、嵌套移动、元数据更新、条目重排，以及普通插件与原生 Group 的双向类型转换。
身份未变时保留用户偏好与部署约束，删除／更换实现名称或类型后清除旧偏好。组变化会展开为
受影响后代；移动先收尾再绑定目标作用域，纯重排保留业务 Fiber。类型转换重新创建 Entry，
完整移除旧树及 subgroup 引用；保留的后代可在同一版配置中迁出。
managed Include 被递归读取并组合为同一管理树中的原生 Group，统一计算所有文件的摘要、
监听和偏好；拒绝文件环、重复 ID 和未命中的 patch。相对插件路径按来源文件解析。
Catalog 外部插件必须通过 `management.manifest` 引用 `wish.plugin/v1` 静态规范；仅声明
`class: managed` 不能获得 managed 权限。Host 在导入前核对实际入口、Config Schema、权限上限、
Sandbox 模式、drain/generation 和状态版本，并把 manifest 纳入同一摘要/监听。激活后仍以真实
Owner/Fiber 覆盖为准，替换模式不一致会回滚。manifest 不复制 Cordis inject，也不授予权限；
v1 只接受明确可信的进程内插件；未知代码由 [Candidates](../candidates/README.md) 在 Linux
子进程沙箱中验证和评测，显式批准后才可进入主进程。
自定义／带额外 inject 或非配置子 Fiber 的 Group、其他独立 EntryTree 不在受控修改范围内。删除 Provider 后依赖方保持 pending，加回 Provider 后由 Cordis
自动重新初始化。受影响的活动所有者必须先通过现有准入与收尾检查，忙碌或不支持者拒绝
更新，不隐式中止 Run；稳定且没有 effects 的未激活实例允许直接修改或删除。
无效文件保留最后接受版本，仍可基于该版本执行受控启停；确定性候选失败会尝试重建并核验
最后接受版本，成功则保存回滚拒绝回执；清理未知、提交不确定或恢复失败保留 pending 隔离意图，
要求显式恢复且不自动重放。结构变更意图记录前后部署摘要与条目身份，类型转换
额外记录转换前后的类型。重启可以核对已经删除的目标，不强求条目存在；其余普通目标保持停用，
原生 Group 保持挂载以便寻址和
恢复子条目。API 的 `configuration` 区分监听、应用、拒绝与恢复状态，
只提供已接受版本摘要和稳定诊断 code，不返回配置正文。
旧代清理失败时，事务和配置状态均保持 `recovery-required`，不把部分关闭报告成未改变的拒绝。
`pending.failure` 保存停止操作 ID、稳定错误码、运行态和清理结果，重启后仍可核对；
诊断保存失败也不会解除隔离。旧格式中仍带 pending 的 rejected 操作在读取时归入恢复状态。

managed 模式下，原生 `hmr/reload-batch` 在模块分析、缓存更新与导入前取得同一写锁，
代码更新、文件配置与 WebUI 启停不能交叠。文件更新等待当前操作；并发 UI 启停返回 busy，
不代表停用已经受理，调用方须在操作结束后重新提交。原生 HMR 的自动 Include 配置监听
被关闭，只保留 Root 独立 `registerConfig()` 路径，直接模块地址加载 HMR 也不能绕过。
完成 Step 排空后、实际卸载前保存 `code-reload:` pending，替换验证与成功回执落盘后才
开放下一 Step、新调度器的后台派发及对应 Session Feature；不修改用户偏好。新调度器初始化
只核对持久记录，不能同步等待自身重载事务；`startWhenReady()` 在成功回执之后开放其准入。
保存失败时新调度器保持停接，父 Run 等待关系保留，允许显式取消，不偷偷重派发。
仅更新已停用实现的缓存不创建活动目标意图，也不打开 gate。
确定性候选激活失败在候选清理和旧代核验完成后保存回滚拒绝回执；保存结果不确定、清理超时
或旧代恢复失败沿用重启隔离与显式保持停用的恢复入口，不重放 Run/Tool。
`snapshot().codeReload` 随现有管理 API/SSE 提供稳定 code 和 Entry IDs，不返回源码或原始错误。

HMR 的最小框架扩展固定于 `@deepseek-ai/cordis-plugin-hmr@1.0.17`，源码、运行产物和类型补丁
保存在 `scripts/patches/`。安装、构建、类型检查都会应用补丁；版本和文件摘要不匹配时拒绝继续，
升级 Cordis 后必须重新核对接口及生命周期验收，不允许仅手改 `node_modules`。
Boot 会核对框架协调接口版本 5，缺少补丁时拒绝启动，不能通过跳过安装脚本退回无保护重载。
补丁安装器支持精确摘要匹配的前一补丁版本升级，其余未知改动仍拒绝覆盖。
验证入口为 `npm run test:code-reload` 与 `npm run test:managed-code-reload`。后者覆盖真实管理
HTTP、同一 Run、停用偏好、并发文件修改、SSE 通知和保存失败后的新 Root 隔离恢复；不等于
强杀进程后的残留锁恢复验收。这些验证使用本地确定性 Model Adapter 与临时目录，
`npm run test:stateful-code-reload:real` 另外覆盖真实 Wish 父/子 Run、tmux PID、Attempt、
Coordinator 状态、在途命令、多文件更新、激活失败及回执保存失败。不代表外部 Provider、
跨进程 Run 恢复或浏览器 UI 代码替换已经验收。

WebUI generation 切换会串行释放旧 Server，避免两个 generation 同时占用监听端口。
Loader 同时更新 Provider/Consumer 配置时，受管 Fiber 按 UID 串行，并在执行自己的 restart
前等待依赖传播中的代际稳定，防止配置已更新但插件主体仍运行旧代。CLI 的 owner 同样支持
Host 存活期间的停启与换代；一次性命令完成后仍按正常进程语义退出。

## Run generation 安全边界

`runEngine.open()` 创建稳定的 Core Runtime 与唯一 `RunGeneration`，执行实现按 Step 获取。
Host 可通过 `runEngine.execution.replace()` 等当前 Step 持久化收尾后替换 AgentLoop／Tool，
保留同一 Run、队列和取消状态。此入口不自行加载代码、不绕过能力撤销，也不是 HMR 开关。
Runtime 自身更新、关闭或稳定依赖丢失仍遵循退休流程：

```text
accepting
  -> retiring: 同步拒绝新 Run
  -> 每个活动 Run 只发送一次 abort
  -> 等待原 completion，不重放 Run 或 Tool
  -> retired
  -> 激活新 generation
```

排空期限由 Runtime 的 `generationDrainTimeoutMs` 控制，默认 30000ms。超时会以
`run_generation_drain_timeout` 使切换失败，但不会把旧代伪装成已排空，也不会放行新代。
未知 Tool side effect 必须通过显式 reconciliation 处理，不能由 HMR 自动重试。

## 验证

```bash
npm run typecheck
npm run test:permissions
npm run test:sandbox
npm run test:cordis-baseline
npm run test:cordis-boot
npm run test:cordis-config
npm run test:plugin-module-reload
npm run test:managed-config
npm run test:plugin-inspection
npm run test:cordis-lifecycle
npm run test:cordis-isolation
npm run test:run-generation
npm run test:step-execution
npm run test:todo
npm run test:goal
npm run test:goal-round-driver
npm run test:goal-todo-cordis
npm run test:tmux
npm run test:subagents
npm run test:subagent-tools
```
