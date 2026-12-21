# Tasks

`src/tasks` 管理版本化任务定义、依赖校验、任务图冻结和任务执行状态转换。
进程启动、重试调度和 Workflow Attempt 由其他能力负责。工具是可选的 Consumer，
领域能力的实现独立于工具注册。

## 契约

- 每个 Session 拥有一组受 CAS 保护的任务图版本。编辑会追加新草稿，已有定义和结果继续保留。
  新版本从待执行状态开始。
- 每张任务图最多包含 100 个任务，任务 ID 必须唯一，依赖必须存在，且不能形成环。
  每个任务都声明角色和只读意图。超时是可选项；显式提供时校验范围为 1 毫秒至 24 小时。
  任务没有默认截止时间。
- `freeze` 核对版本、digest 和图的来源。独立图带有 `standalone: true`，绑定图还需批准引用。
  旧图没有独立标记时沿用审核要求。冻结后定义不可改写。
  运行时状态转换会拒绝尚未满足依赖的任务和过期 Attempt。
- Workflow 拥有权威 Attempt 账本，其调度器将 Attempt 结果幂等投影到 Tasks；
  两次写入之间发生崩溃时，从 Workflow 恢复投影。尚未派发的依赖阻塞和取消使用
  带控制身份的 `projectPending`，不会伪造 Attempt。新任务图版本不会清除旧结果。
- `tasks_read` 和 `tasks_update` 可以脱离 Plan 使用。保存任务图不触发执行。
  只有处于规划模式且已保存文档时才默认附加到当前 Plan，可显式设置 `attachToPlan`。
  更新附件会修改文档版本并使原审核失效。跨模块写入中断时，未附加成功的绑定图不能以独立图启动。
- `workflow_start({graphVersion, graphDigest})` 指定独立图。`workflow_start({})` 读取已经批准的绑定图。
  两种启动都需要先退出规划模式。
- Session Feature 在批准前展示 Plan 所附加的确切任务图，包括执行约束。

## 配置与验证

默认 Storage 数据域是 `tasks/sessions`，使用 KV 和进程内写入者。
任务图版本保留到所属 Session 被删除，删除 Session 会移除整个集合。
版本数量没有固定上限。CLI 和 WebUI 不能同时写入同一个数据目录。

`WISH_TASKS_ENABLED=0` 停用领域能力；`WISH_TASK_TOOLS_ENABLED=0` 只隐藏模型控制工具。
停用 Plan 后仍可读写独立任务图。
Storage Provider 接受 `backendId`，默认配置使用 file 后端。
运行 `npm run test:tasks` 和 `npm run test:workflow`，验证状态与投影行为。
