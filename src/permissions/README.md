# Permissions

Permissions 是 Tool Capability 与具体执行后端之间的策略 seam。Provider 在每个 Step
开始时把 Agent 配置、运行身份和 Workspace Snapshot 解析成一个深冻结的
`PermissionSnapshot`；Core ToolExecutor 通过通用 Capability authority 发放并消费一次性
Grant。

可选业务模块通过 `registerPolicy()` 注册单调策略贡献：Step projection 只能缩小 Tool 与
capability ceiling，调用时策略只能拒绝，不能绕过 profile、SandboxPolicy 或审批。贡献集
generation 和每份领域 revision 都进入 `PermissionSnapshot`；插件卸载或模式状态改变会在
authorize/revalidate/commit 三个执行前检查点 fail closed。Plan 通过该接口让只读限制立即生效，退出时下一 Step 恢复原权限。
Coordinator 仅校验自己的模式控制调用。Permissions 不导入这些业务模块。

Snapshot 同时提供 `delegation`（委派范围），与当前 Agent 的直接执行范围分开。默认情况下，
每份策略的直接限制也限制委派；策略可显式声明自己的委派投影，但仍只能缩小 Host 基础
Tool/capability 集合，并与所有其他策略取交集。Coordinator 不改变父 Agent 编辑或委派能力。
只读 Host、其他策略和审批边界仍然有效。两种范围
共同进入 `authorityVersion`，业务 Tool 无权自行放宽。

当前内置 Provider：

- `read-only`：自动允许只读能力；只读 scope 的进程命令可审批，write/network/Web/
  external side effect 与 runtime control 是不可由审批越过的硬边界。
- `approval-required`：自动允许普通只读能力，其他能力请求审批。
- `workspace-write` 需要 path-scoped Linux Native Shell。能力上限、业务策略和 SandboxPolicy 检查
  通过后自动放行，切换 Plan 模式无需额外审批。正式的计划审核由 Plan 独立管理。
  允许跨工作区读取普通文件，写入仍限于工作区。
- `full-access`：不进行权限审批，允许在单次 Grant 明确声明的工作区外路径写入；仍执行敏感路径
  保护、Landlock/seccomp、能力上限和业务策略。Native 命令使用干净环境，网络按调用声明授权。

普通读取不以工作区为边界。四个档位的文件工具和原生 Shell 共用 Filesystem 的敏感名称与绝对路径锁。
在独立评测容器中，默认的 `full-access` 命令使用容器的文件和网络边界。详见[评测入口](../evaluation/README.md)。

WebUI 的权限选择由 Permissions 自己拥有：通用设置保存“之后创建的 Session”的默认值，
新建会话 composer 可在首个 Run 前覆盖它，现有会话 composer 修改该 Session 的持久选择。
Application 在新 Run 入场时把选择固定进 `WishRunPayload`；同一 Run 的后续 UserTurn、引导和
已排队消息继续使用已固定的 profile，只有下一次新 Run 才读取 Session 的新选择。没有持久
选择的历史 Session 继续使用部署时的 Agent/default profile，不会被后来修改的通用默认值
追溯改变。

可选项来自当前 Shell policy，而不是前端常量。Linux Native 只公开 `read-only`、
`approval-required`、`workspace-write` 和“完全访问（保留敏感保护）”，这些档位统一通过
原生后端执行命令并遵守部署设置的敏感路径保护规则。

能力上限是 Agent 的硬 ceiling，审批不能越过。`authorityVersion` 绑定 Agent、Session、
Run、UserTurn、Step、工具集合、能力上限、Workspace fingerprint/revision 和 Filesystem
policy version、Shell policy version 和 SandboxPolicy version。

授权顺序固定为：先检查 profile 与 capability ceiling，再调用 SandboxPolicy preflight，
然后匹配 ApprovalRule 或询问当前进程表面。无法由当前 Provider 强制执行的范围不会弹出
审批。批准 `once` 只作用于本次调用；`run/session/workspace` 在 Core 最终 snapshot 检查
之后、Grant 签发之前提交到 ApprovalRuleStore。

规则复用仍会重新 preflight，并精确绑定 profile、policy、Tool、capability digest、Agent、
Workspace，以及 scope 所需的 Run/Session 身份。任何查找、持久化或复核错误都 fail closed。

本模块不扫描文件、不执行命令。Session profile 通过模块自有的 Storage Domain 持久化；
Filesystem/Shell/Web Provider 消费
同一个 Permission Snapshot 和 `CapabilityAuthorizationGrant` 完成执行点校验，不依赖
Tool Core；Tool 只是当前 Grant subject 的一种来源。ApprovalRuleStore 通过独立 Storage
Domain 保存长期规则，相关契约和 Provider 收纳在 `src/permissions/rules/`。
