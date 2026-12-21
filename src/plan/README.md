# Plan

`src/plan` 管理 Session 范围的规划状态和模式边界。它是一项独立的业务能力，
模型工具和 Workflow 通过各自的适配器使用它。

## 草稿、规划与审核

`PlanRuntime` 通过 Storage KV 保存 Session 状态，用 CAS 检查并发更新。
文档、只读模式和人工审核可以分别使用。Plan 不会启动 Workflow。

- `update_plan` 在普通模式和规划模式都能保存完整 Markdown。保存只更新内容版本，不切换模式或请求审核。
  `read_plan` 读取最新状态、文档版本和 digest。
- `enter_plan_mode` 进入只读规划。切换模式保留文档与已有批准记录，编辑后原批准不再生效。只读分析可以直接回复用户。
  `exit_plan_mode({})` 退出普通规划并保留草稿，未写文档时也能退出。
  没有待处理审核时，用户单独发送「开始做吧」等明确指令也可以直接退出。
- 只有明确需要人工审核时才调用 `request_plan_review`。传入已保存的版本号即可，若附带正文会额外比对内容。提交后进入规划模式并返回待审请求。
  人工决定绑定 reviewId、版本和 digest。修改正文或附件会使原请求失效。
  模型不能批准计划，也不能用退出工具绕过已提交的审核。
- CLI `/review` 和 WebUI 的会话卡片共用 Session Feature。用户可以批准、提出修改意见，或取消审核并退出。
  单独批准只冻结该版本。「批准并执行」还会向原会话发送带有版本和审核标识的执行请求。

## 权限与集成

`PlanContextProvider` 在每个 Step 投影模式指令。`createPlanPermissionPolicy` 只收紧已有权限。
进入规划后立即拦截旧 Step 的写调用，退出后在下一 Step 恢复原权限。
只改草稿不会使同一步的权限快照失效。旧记录缺少模式版本时使用状态版本。

规划时允许在原生沙箱中明确声明只读、无网络、无外部副作用且无破坏性的 Bash 调查。
直接委派必须指定 `permissionProfile: "read-only"`，可以观察、等待和停止子 Agent。
写入、通过 Workflow 派发以及启动任务图仍被禁止。可选模块通过 `registerModeControl` 注册受限操作。

任务图可以独立保存。附加到计划的图使用精确版本和 digest，修改附件产生新文档版本。
执行已绑定的图还需核对批准记录和引用。详见 [Tasks](../tasks/README.md) 与 [Workflow](../workflow/README.md)。

## 配置与验证

- 设置 `WISH_PLAN_ENABLED=0` 可停用 Provider 及其常规产品接线。
- 设置 `WISH_PLAN_TOOLS_ENABLED=0` 可保留 Host 能力，同时隐藏模型控制工具。
- 运行 `npm run test:plan`，验证状态、持久化、Context、工具和强制权限策略。
