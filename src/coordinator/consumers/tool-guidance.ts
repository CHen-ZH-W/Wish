import type { Context } from "@deepseek-ai/cordis";
import { PluginWorkOwner } from "../../boot/plugin-control/work-owner.js";

export default {
  name: "coordinator-tool-guidance",
  inject: ["systemPrompt"],
  apply(ctx: Context): void {
    new PluginWorkOwner(ctx, { code: "coordinator_guidance", codeReload: true });
    ctx.systemPrompt.register({
      id: "coordinator.entry",
      order: 530,
      requiredTools: ["enter_coordinator_mode"],
      content: [
        "Delegate with spawn_agent directly. Optional Coordinator reminders are only needed when explicitly requested. They do not change your ability to perform independent work.",
      ].join("\n"),
    });
  },
};
