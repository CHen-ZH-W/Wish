import type { Context } from "@deepseek-ai/cordis";
import { PluginWorkOwner } from "../../boot/plugin-control/work-owner.js";

export default {
  name: "tasks-tool-guidance",
  inject: ["systemPrompt"],
  apply(ctx: Context): void {
    new PluginWorkOwner(ctx, { code: "tasks_guidance", codeReload: true });
    ctx.systemPrompt.register({
      id: "tasks.plan-graph",
      order: 540,
      requiredTools: ["tasks_update"],
      content: [
        "Use tasks_update only for structured dependencies. Standalone graphs need no Plan. For human review, save a Plan and use attachToPlan before submitting that version.",
        "tasks_update defines dependencies and execution roles; it does not execute tasks. A turn-local Todo list is not a task graph.",
      ].join("\n"),
    });
  },
};
