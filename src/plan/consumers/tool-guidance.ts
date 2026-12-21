import type { Context } from "@deepseek-ai/cordis";
import { PluginWorkOwner } from "../../boot/plugin-control/work-owner.js";

/** Entry guidance is visible before Plan mode is active. */
export default {
  name: "plan-tool-guidance",
  inject: ["systemPrompt"],
  apply(ctx: Context): void {
    new PluginWorkOwner(ctx, { code: "plan_guidance", codeReload: true });
    ctx.systemPrompt.register({
      id: "plan.entry",
      order: 500,
      requiredTools: ["enter_plan_mode"],
      content: [
        "Save or revise a plan with update_plan in ordinary work. Planning, Todo, child delegation and execution do not require a mode switch or a task graph.",
        "Use enter_plan_mode only for a requested read-only planning phase. Exit with exit_plan_mode when the user wants to proceed. Only request_plan_review submits for explicit human review.",
        "For a read-only analysis request, inspect the evidence and deliver the findings directly in your response. A Plan review is not required to answer the user.",
      ].join("\n"),
    });
  },
};
