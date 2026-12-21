import type {
  ContextItem,
  ContextProvider,
} from "../core/context/projector.js";
import type { ContextInput } from "../context/types.js";
import type { Plan } from "./types.js";

export const PLAN_CONTEXT_PROVIDER_ID = "plan-mode";

export class PlanContextProvider implements ContextProvider<ContextInput> {
  readonly id = PLAN_CONTEXT_PROVIDER_ID;

  constructor(private readonly plan: Plan) {}

  async provide(
    input: ContextInput,
    signal?: AbortSignal,
  ): Promise<readonly ContextItem[]> {
    signal?.throwIfAborted();
    const state = await this.plan.get({
      sessionId: input.sessionId,
      ...(signal === undefined ? {} : { signal }),
    });
    if (state?.active !== true) return Object.freeze([]);
    const document = state.document;
    const facts = Object.freeze({
      sessionId: state.sessionId,
      stateVersion: state.version,
      ...(state.review === undefined ? {} : { review: state.review }),
      ...(state.goal === undefined ? {} : { goal: state.goal }),
      ...(document === undefined
        ? {}
        : { planVersion: document.version, planDigest: document.digest }),
    });
    return Object.freeze([Object.freeze({
      id: `${PLAN_CONTEXT_PROVIDER_ID}:active`,
      kind: "instruction" as const,
      placement: "dynamic_tail" as const,
      message: Object.freeze({
        role: "developer" as const,
        content: [
          "Plan mode is active for this Session.",
          'Inspect only. Do not change the project. For native bash explicitly set permissions to {"filesystem":"read","network":false,"externalSideEffect":false,"destructive":false}. For child investigations set permissionProfile to "read-only", dispatch directly, and use read/grep.',
          "Deliver completed read-only analysis and evidence directly. No Plan update or approval is needed to answer. Do not turn analysis into a deferred file-writing task.",
          "Use update_plan to save a draft and read_plan to recover it. Only use request_plan_review for explicit human review. Do not submit merely to finish a response.",
          "When the user requests execution or exit, use exit_plan_mode if there is no outstanding review. It retains the draft without approving it. Use the next Step for authorized work.",
          ...(state.review?.status === "pending" ? [
            "This Plan is awaiting human review. End your response and await the user. Do not poll, resubmit or execute. Use the human review controls for a decision.",
          ] : []),
          "After changes requested, revise the plan before resubmission. Only a human review decision approves the document. Approval alone does not start a Workflow.",
          "Current Plan facts:",
          JSON.stringify(facts, null, 2),
        ].join("\n"),
      }),
    })]);
  }
}
