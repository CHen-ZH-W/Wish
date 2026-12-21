# Subagent 模型工具 Consumer

本模块把 `SubagentsService` 的能力暴露为七个工具。
`spawn_agent` 创建子 Agent，`list_agents`、`capture_agent`、`send_agent`、`stop_agent`、
`wait_agent` 和 `collect_agent` 用于观察、交互、停止、等待和读取结果。

`spawn_agent` 默认直接调用 Subagents，无需 Plan、Coordinator 或 Workflow。
仅在明确指定 `dispatch: "workflow"` 时使用已加载的 `workflow-subagent-tools` 适配器。
适配器不可用时显式派发会报错。插件启停不改变普通调用的路径和基础工具集合。

此 Consumer 由 Subagents 领域维护，不属于 `src/tools`。
`WISH_SUBAGENT_TOOLS_ENABLED=0` 可独立卸载它。
停用或删除 Consumer 会保留 Subagents 领域能力。

模型提供任务、角色、可选的已配置模型、权限配置和工具允许列表。
可执行文件、tmux socket、数据根目录、执行 Provider、父级身份和工作区根目录由 Host 启动器
与不可变的 Step 上下文确定，不能由模型选择。
未显式指定模型时，子 Agent 继承当前 Step 的有效模型及不含凭据的 Models 配置。

无论直接派发还是通过 Workflow 调度，在启动子 Agent 前，Host 都会根据父级委派上限、
当前已注册工具、已委派能力和所选子运行时的功能组装工具集合。
工具 Consumer 可以在注册时声明所需运行时功能和能力，资源 Provider 则声明其子资源可提供的功能。
未显式选择工具时，会排除所需功能不可用的工具贡献；显式请求这类工具时，
会在启动前失败并报告缺少的功能名称。
当前 CLI 子 Agent 是一次性执行，不提供 Plan 审核或 Session 恢复功能，
没有 Plan 状态时也不会装配草稿工具。
解析后的集合会作为子 Agent 的显式允许列表传入，并继续接受正常的执行授权检查。

读取操作需要 `runtime.read`；创建、发送输入和停止需要 `runtime.control`，
经过正常的 Permissions 决策，并在派发前立即检查有效的一次性 Grant。
子 Agent 的生命周期由 `SubagentsService` 管理，不是 Bash 的后台执行模式；
实际进程仍可通过返回的终端目标独立观察。

每次操作都会把当前 Agent、Session、Run 和 Workspace 身份传给 `SubagentsService`。
领域 Runtime 负责归属校验，对不属于调用方的 ID 返回未找到，避免泄露其存在。

`spawn_agent` 通过 `RunContinuation` 登记后台任务。父 Agent 可以继续工作，
子 Agent 完成后把结构化结果送入当前 UserTurn 的下一 Step。结果桥接器先订阅事件再读回记录，
覆盖派发后立即结束的情况。父 Agent 尝试结束回复时，仍有未交付结果才等待，取消会唤醒等待。
结果转交不设置默认倒计时，关闭桥接器会释放等待，保留可独立观察的终端。

需要依赖结果时调用 `wait_agent`，可指定本 Run 的 `ids`、`mode: "any" | "all"` 和可选的 `timeoutMs`。
默认等待调用时仍在运行的任一子 Agent。没有待等任务时立即返回。超时和用户新指令均不会停止子 Agent。
`collect_agent` 用于读取完整结果。会话来源标识区分内部结果与用户消息。

直接派发允许多个有写权限的子 Agent 共同工作，仍遵守 Host 和 Subagents 的并发上限。
它们共享同一工作区。分工时应避免同时修改同一文件，系统没有自动合并或独立 worktree。
显式 Workflow 的并发与写入规则见 [Workflow](../../../workflow/README.md)。

## 验证

```bash
npm run test:subagent-tools
npm run test:runtime
npm run test:subagent:runtime-real
```
