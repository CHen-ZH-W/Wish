import { registerManagedSessionFeature } from "../../apps/session-feature-owner.js";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionFeature } from "../../apps/session-features.js";
import type { Plan } from "../types.js";

export function createPlanSessionFeature(plan: Plan): SessionFeature {
  return {
    purgeOrder: 60,
    purgeSession(sessionId) { return plan.clear({ sessionId }); },
    async inspect(sessionId) {
      const state = await plan.get({ sessionId });
      if (!state?.active) return undefined;
      const pending = state.review?.status === "pending";
      const document = state.document;
      const text = document?.markdown ?? state.goal ?? "";
      const artifacts = document?.artifacts?.length ? JSON.stringify(document.artifacts, null, 2) : "";
      const feedback = state.review?.feedback ?? "";
      const graph = document?.artifacts?.find(ref => ref.kind === "tasks" && ref.id === sessionId);
      return {
        key: "plan", title: pending ? "计划等待评审" : "规划模式", titleEn: pending ? "Plan awaiting review" : "Planning",
        text: [text, artifacts, feedback].filter(Boolean).join("\n\n"),
        data: { markdown: text, feedback, ...(graph ? { graph } : {}) },
        token: { stateVersion: state.version, reviewId: pending ? state.review!.id : `draft-${state.version}`,
          ...(document && { expectedPlanVersion: document.version, digest: document.digest }) },
        actions: pending ? [
          { name: "approve", label: "批准此版本", labelEn: "Approve this version" },
          { name: "keep-planning", label: "继续规划", labelEn: "Keep planning", feedback: true },
          { name: "cancel", label: "取消评审并退出", labelEn: "Cancel review and exit" },
        ] : [{ name: "exit", label: document && !document.approvedAt ? "保留草稿并退出" : "退出规划", labelEn: document && !document.approvedAt ? "Keep draft and exit" : "Exit planning" }],
      };
    },
    async act(sessionId, action, token, feedback) {
      if (action === "exit") {
        if (typeof token.stateVersion !== "number") throw new Error("Plan version is required");
        await plan.exit({ sessionId, expectedStateVersion: token.stateVersion, withdrawReview: true });
        return;
      }
      if (action !== "approve" && action !== "keep-planning" && action !== "cancel") throw new Error("Unknown Plan review action");
      if (typeof token.reviewId !== "string" || typeof token.expectedPlanVersion !== "number" || typeof token.digest !== "string") throw new Error("Review identity is required");
      await plan.decide({ sessionId, reviewId: token.reviewId, expectedPlanVersion: token.expectedPlanVersion,
        digest: token.digest, decision: action, actor: "human-session-surface", ...(feedback === undefined ? {} : { feedback }),
      });
    },
    async beforeInput(sessionId, text, context) {
      if (context?.inputSource && context.inputSource !== "user") return;
      // Never interpret a conversational instruction as approval of a versioned review.
      if (/^(?:开始做吧?|开始执行吧?|可以开始做了?|按计划执行吧?|退出规划模式|go ahead|start implementation|exit plan mode)[。.!！]?$/iu.test(text.trim())) {
        const current = await plan.get({ sessionId });
        if (current?.active && (!current.review || current.review.status === "approved")) await plan.exit({ sessionId, expectedStateVersion: current.version });
        return;
      }
      await plan.feedback({ sessionId, text, actor: "human-message" });
    },
  };
}

export default {
  name: "plan-session-feature", inject: ["application", "plan"],
  apply(ctx: Context) { registerManagedSessionFeature(ctx, "plan", createPlanSessionFeature(ctx.plan), { codeReload: true }); },
};
