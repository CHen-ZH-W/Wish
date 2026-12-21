import type { Context } from "@deepseek-ai/cordis";
import { AgentProfileError } from "../../agent-profiles/validation.js";
import { registerManagedWebUiControl, WebUiControlError } from "../../apps/webui/controls.js";
import { EvaluationError, type EvaluationWorkbench } from "../workbench.js";
import type {} from "../host.js";

export default {
  name: "evaluation-webui-control", inject: ["evaluationWorkbench", "webUiControls"],
  apply(ctx: Context): void {
    async function use<T>(operation: (bench: EvaluationWorkbench) => Promise<T>) {
      try { return await ctx.evaluationWorkbench.use(operation); }
      catch (error) {
        if (error instanceof EvaluationError) throw new WebUiControlError(error.status, error.code, error.message);
        if (error instanceof AgentProfileError) throw new WebUiControlError(409, error.code,
          error.code === "evaluation_plugin_unavailable" ? error.message : "配置中有无法随评测复制的设置，请使用凭据引用并检查插件配置。");
        throw error;
      }
    }
    registerManagedWebUiControl(ctx, "evaluation", {
      inspectDefault: () => use(b => b.history()),
      queryDefault: (_app, body) => {
        switch (body.action) {
          case "catalog": return use(b => b.catalog());
          case "activity": return use(b => b.activity(body.id, body.ids));
          case "plugins": return use(b => b.originalPlugins(body.id));
          case "trace": return use(b => b.trace(body.id, body.job, body.task, body.offset));
          case "draft": return use(b => b.openDraft(body.id));
          default: return use(b => b.inspect(body.id, "read"));
        }
      },
      updateDefault: (_app, body) => {
        switch (body.action) {
          case "capture": return use(b => b.capture());
          case "saveDraft": return use(b => b.saveDraft(body));
          case "submit": return use(b => b.submit(body));
          case "reproduce": return use(b => b.reproduce(body.id, body.job));
          case "compare": return use(b => b.compare(body.id));
          case "retry": return use(b => b.inspect(body.id, "retry"));
          case "cancelGroup": return use(b => b.cancelGroup(body.id, body.job));
          case "delete": return use(b => b.deleteHistory(body.id));
          default: throw new WebUiControlError(400, "invalid_evaluation", "未知的评测操作。");
        }
      },
    });
  },
};
