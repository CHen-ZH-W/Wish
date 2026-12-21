import {
  assertActiveToolAuthorizationGrant,
  type ToolAuthorizationGrant,
} from "../../../core/tools/authorization.js";
import { ToolExecutionError } from "../../../core/tools/executor.js";
import type {
  ToolDefinition,
  ToolInputParseResult,
} from "../../../core/tools/tool.js";
import type { WishToolExecutionContext } from
  "../../../composition/tool-context.js";
import { PlanError } from "../../errors.js";
import type { Plan, PlanState } from "../../types.js";

export interface PlanToolOutput {
  readonly content: readonly {
    readonly type: "text";
    readonly text: string;
  }[];
  readonly plan?: PlanState;
}

export interface EnterPlanToolInput {
  readonly goal?: string;
}

export interface UpdatePlanToolInput {
  readonly plan: string;
}

export interface RequestPlanReviewToolInput {
  readonly plan?: string;
  readonly expectedPlanVersion: number;
  readonly summary?: string;
}

const ENTER_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    goal: { type: "string", minLength: 1, description: "Optional planning goal" },
  },
  additionalProperties: false,
});

const EMPTY_SCHEMA = JSON.stringify({
  type: "object",
  properties: {},
  additionalProperties: false,
});

const UPDATE_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    plan: { type: "string", minLength: 1, description: "Complete current Plan in Markdown" },
  },
  required: ["plan"],
  additionalProperties: false,
});

const REVIEW_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    plan: {
      type: "string",
      minLength: 1,
      description: "Optional exact text check. Omit to submit the stored version without repeating it.",
    },
    expectedPlanVersion: { type: "integer", minimum: 1 },
    summary: { type: "string", minLength: 1 },
  },
  required: ["expectedPlanVersion"],
  additionalProperties: false,
});

export function createPlanTools(
  plan: Plan,
): readonly ToolDefinition<string, any, PlanToolOutput, WishToolExecutionContext>[] {
  return Object.freeze([
    {
      name: "enter_plan_mode",
      description:
        "Enter read-only planning when requested. It is optional for saving a plan or delegating. Use exit_plan_mode to leave without approval when no formal review is outstanding.",
      inputSchemaJson: ENTER_SCHEMA,
      executionMode: "sequential",
      recoveryPolicy: "needs-reconciliation",
      parse: parseEnter,
      resolveCapabilities(_input, context) {
        return capability("runtime.control", `plan.enter:${sessionId(context)}`);
      },
      async execute(input: EnterPlanToolInput, context, grant, signal) {
        const resource = `plan.enter:${sessionId(context)}`;
        assertCapability(grant, "enter_plan_mode", "runtime.control", resource);
        try {
          return stateOutput("Plan mode entered.", await plan.enter({
            sessionId: sessionId(context),
            ...(input.goal === undefined ? {} : { goal: input.goal }),
            ...(signal === undefined ? {} : { signal }),
          }));
        } catch (error: unknown) {
          throw toolError(error);
        }
      },
    },
    {
      name: "read_plan",
      description:
        "Read the durable Plan state for the current Session, including the saved version and digest.",
      inputSchemaJson: EMPTY_SCHEMA,
      executionMode: "parallel",
      recoveryPolicy: "retry-safe",
      parse: parseEmpty,
      resolveCapabilities(_input, context) {
        return capability("runtime.read", `plan.read:${sessionId(context)}`);
      },
      async execute(_input: Record<string, never>, context, grant, signal) {
        const resource = `plan.read:${sessionId(context)}`;
        assertCapability(grant, "read_plan", "runtime.read", resource);
        try {
          const state = await plan.get({
            sessionId: sessionId(context),
            ...(signal === undefined ? {} : { signal }),
          });
          return state === undefined
            ? textOutput("No Plan state exists for the current Session.")
            : stateOutput(formatState(state), state);
        } catch (error: unknown) {
          throw toolError(error);
        }
      },
    },
    {
      name: "update_plan",
      description:
        "Save or revise the complete plan in either mode. This never starts a review, switches mode or launches work. Only use request_plan_review when a human review is required.",
      inputSchemaJson: UPDATE_SCHEMA,
      executionMode: "sequential",
      recoveryPolicy: "needs-reconciliation",
      parse: parseUpdate,
      resolveCapabilities(_input, context) {
        return capability("runtime.control", `plan.update:${sessionId(context)}`);
      },
      async execute(input: UpdatePlanToolInput, context, grant, signal) {
        const resource = `plan.update:${sessionId(context)}`;
        assertCapability(grant, "update_plan", "runtime.control", resource);
        try {
          const state = await plan.update({
            sessionId: sessionId(context),
            markdown: input.plan,
            ...(signal === undefined ? {} : { signal }),
          });
          return stateOutput("Plan draft saved.\n" + formatState(state), state);
        } catch (error: unknown) {
          throw toolError(error);
        }
      },
    },
    {
      name: "exit_plan_mode",
      description: "Leave planning and keep the draft, even with no saved document. Use when the user requests execution or exit. Does not approve or override a formal review. Previous permissions return next Step.",
      inputSchemaJson: EMPTY_SCHEMA,
      executionMode: "sequential",
      recoveryPolicy: "needs-reconciliation",
      parse: parseEmpty,
      resolveCapabilities(_input, context) {
        return capability("runtime.control", `plan.exit:${sessionId(context)}`);
      },
      async execute(_input, context, grant, signal) {
        assertCapability(grant, "exit_plan_mode", "runtime.control", `plan.exit:${sessionId(context)}`);
        try {
          const state = await plan.exit({ sessionId: sessionId(context), ...(signal ? { signal } : {}) });
          return stateOutput("Left planning mode. Saved draft retained. No approval granted.", state);
        } catch (error: unknown) { throw toolError(error); }
      },
    },
    {
      name: "request_plan_review",
      description:
        "Request human review of the saved Plan by expectedPlanVersion only when the user needs an approved plan. Do not call merely to finish an analysis response. Returns immediately with a durable pending review; stay in Plan mode and await feedback. Only the human review surface can approve or request changes.",
      inputSchemaJson: REVIEW_SCHEMA,
      executionMode: "sequential",
      recoveryPolicy: "needs-reconciliation",
      parse: parseReview,
      resolveCapabilities(_input, context) {
        return capability("runtime.control", `plan.review:${sessionId(context)}`);
      },
      async execute(input: RequestPlanReviewToolInput, context, grant, signal) {
        const resource = `plan.review:${sessionId(context)}`;
        assertCapability(grant, "request_plan_review", "runtime.control", resource);
        try {
          const state = await plan.review({
            sessionId: sessionId(context),
            ...(input.plan === undefined ? {} : { markdown: input.plan }),
            expectedPlanVersion: input.expectedPlanVersion,
            ...(input.summary === undefined ? {} : { summary: input.summary }),
            ...(signal === undefined ? {} : { signal }),
          });
          return stateOutput(
            "Plan submitted for review. Still in Plan mode. Await user feedback; do not resubmit unchanged or execute.\n" +
              formatState(state),
            state,
          );
        } catch (error: unknown) {
          throw toolError(error);
        }
      },
    },
  ]);
}

function parseEnter(
  input: Readonly<Record<string, unknown>>,
): ToolInputParseResult<EnterPlanToolInput> {
  const unknown = unknownKey(input, ["goal"]);
  if (unknown !== undefined) return invalid(`Unknown field: ${unknown}`);
  if (input.goal !== undefined && !nonBlank(input.goal)) {
    return invalid("goal must not be empty");
  }
  return { ok: true, input: Object.freeze({
    ...(input.goal === undefined ? {} : { goal: input.goal as string }),
  }) };
}

function parseEmpty(
  input: Readonly<Record<string, unknown>>,
): ToolInputParseResult<Record<string, never>> {
  const unknown = unknownKey(input, []);
  return unknown === undefined
    ? { ok: true, input: Object.freeze({}) }
    : invalid(`Unknown field: ${unknown}`);
}

function parseUpdate(
  input: Readonly<Record<string, unknown>>,
): ToolInputParseResult<UpdatePlanToolInput> {
  const unknown = unknownKey(input, ["plan"]);
  if (unknown !== undefined) return invalid(`Unknown field: ${unknown}`);
  if (!nonBlank(input.plan)) return invalid("plan must not be empty");
  return { ok: true, input: Object.freeze({ plan: input.plan }) };
}

function parseReview(
  input: Readonly<Record<string, unknown>>,
): ToolInputParseResult<RequestPlanReviewToolInput> {
  const unknown = unknownKey(input, ["plan", "expectedPlanVersion", "summary"]);
  if (unknown !== undefined) return invalid(`Unknown field: ${unknown}`);
  if (input.plan !== undefined && !nonBlank(input.plan)) return invalid("plan must not be empty");
  if (!Number.isSafeInteger(input.expectedPlanVersion) || (input.expectedPlanVersion as number) < 1) {
    return invalid("expectedPlanVersion must be a positive safe integer");
  }
  if (input.summary !== undefined && !nonBlank(input.summary)) {
    return invalid("summary must not be empty");
  }
  return { ok: true, input: Object.freeze({
    ...(input.plan === undefined ? {} : { plan: input.plan }),
    expectedPlanVersion: input.expectedPlanVersion as number,
    ...(input.summary === undefined ? {} : { summary: input.summary as string }),
  }) };
}

function capability(
  kind: "runtime.read" | "runtime.control",
  resource: string,
) {
  return Object.freeze({ requirements: Object.freeze([Object.freeze({
    capability: kind,
    resources: Object.freeze([resource]),
  })]) });
}

function assertCapability(
  grant: ToolAuthorizationGrant,
  toolName: string,
  kind: "runtime.read" | "runtime.control",
  resource: string,
): void {
  assertActiveToolAuthorizationGrant(grant, { toolName });
  if (!grant.capabilities.requirements.some((requirement) =>
    requirement.capability === kind && requirement.resources.includes(resource)
  )) throw new Error(`Tool authorization Grant does not allow ${resource}`);
}

function sessionId(context: WishToolExecutionContext): string {
  return context.permissions.subject.sessionId;
}

function stateOutput(text: string, state: PlanState): PlanToolOutput {
  return Object.freeze({
    content: Object.freeze([Object.freeze({ type: "text" as const, text })]),
    plan: state,
  });
}

function textOutput(text: string): PlanToolOutput {
  return Object.freeze({
    content: Object.freeze([Object.freeze({ type: "text" as const, text })]),
  });
}

function formatState(state: PlanState): string {
  return [
    `Plan mode: ${state.active ? "active" : "inactive"}`,
    `State version: ${state.version}`,
    ...(state.review === undefined ? [] : [`Review: ${state.review.id} (${state.review.status})`,
      ...(state.review.feedback === undefined ? [] : [`User feedback: ${state.review.feedback}`])]),
    ...(state.goal === undefined ? [] : [`Goal: ${state.goal}`]),
    ...(state.document === undefined ? ["Document: not saved"] : [
      `Plan version: ${state.document.version}`,
      `Plan digest: ${state.document.digest}`,
      "Plan:",
      state.document.markdown,
    ]),
  ].join("\n");
}

function toolError(error: unknown): ToolExecutionError {
  if (error instanceof ToolExecutionError) return error;
  if (error instanceof PlanError) {
    const code = error.code === "plan_not_found"
      ? "not_found"
      : error.code === "plan_invalid_input"
        ? "invalid_input"
        : error.code === "plan_conflict" || error.code === "plan_inactive"
          ? "conflict"
          : "execution_failed";
    return new ToolExecutionError(code, error.message);
  }
  return new ToolExecutionError(
    "execution_failed",
    error instanceof Error ? error.message : String(error),
  );
}

function unknownKey(
  input: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): string | undefined {
  return Object.keys(input).find((key) => !allowed.includes(key));
}

function invalid<Input>(message: string): ToolInputParseResult<Input> {
  return { ok: false, message };
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
