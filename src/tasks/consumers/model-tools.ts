import { ManagedToolOwner } from "../../tools/managed.js";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition } from "../../core/tools/tool.js";
import { assertActiveToolAuthorizationGrant } from "../../core/tools/authorization.js";
import type { WishToolExecutionContext } from "../../composition/tool-context.js";
import type { Plan } from "../../plan/types.js";
import { normalizeTasks, readyTasks } from "../graph.js";
import type { Tasks, TaskSpec } from "../types.js";

type TaskToolName = "tasks_read" | "tasks_update";

function definitions(tasks: Tasks, names: readonly TaskToolName[], plan?: Plan | (() => Plan | undefined)): readonly ToolDefinition<string, any, unknown, WishToolExecutionContext>[] {
  return names.map((name) => ({
    name, description: name === "tasks_read" ? "Read the versioned task graph and runtime-owned execution states."
      : "Save an independent dependency graph. Set attachToPlan for a version-bound human review. Defaults to attachment only while planning with a saved document. Each task declares dependencies and execution role/readOnly/timeoutMs. Does not execute tasks.",
    inputSchemaJson: JSON.stringify(name === "tasks_read" ? { type: "object", properties: {}, additionalProperties: false } : {
      type: "object", properties: { attachToPlan: { type: "boolean" }, expectedVersion: { type: "integer", minimum: 0 }, tasks: { type: "array", maxItems: 100, items: {
        type: "object", properties: { id: { type: "string" }, title: { type: "string" }, description: { type: "string" },
          dependencies: { type: "array", items: { type: "string" } }, execution: { type: "object", properties: {
            role: { type: "string" }, readOnly: { type: "boolean" }, timeoutMs: { type: "integer", minimum: 1, maximum: 86400000 },
          }, required: ["role", "readOnly"], additionalProperties: false } }, required: ["id", "title", "dependencies", "execution"], additionalProperties: false,
      } } }, required: ["expectedVersion", "tasks"], additionalProperties: false,
    }), executionMode: "sequential" as const, recoveryPolicy: name === "tasks_read" ? "retry-safe" as const : "needs-reconciliation" as const,
    parse(input) {
      try {
        const keys = name === "tasks_read" ? [] : ["tasks", "expectedVersion", "attachToPlan"];
        if (Object.keys(input).some((key) => !keys.includes(key))) throw new Error("Unknown task input");
        if (name === "tasks_update") {
          if (input.attachToPlan !== undefined && typeof input.attachToPlan !== "boolean") throw new Error("Invalid attachToPlan");
          normalizeTasks(input.tasks as TaskSpec[]);
          if (!Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion as number) < 0) throw new Error("Invalid expected graph version");
        }
        return { ok: true as const, input };
      } catch (error) { return { ok: false as const, message: String(error) }; }
    },
    resolveCapabilities(_input, context) { return { requirements: [{ capability: name === "tasks_read" ? "runtime.read" : "runtime.control", resources: [`tasks.${name}:${context.permissions.subject.sessionId}`] }] }; },
    async execute(input, context, grant) {
      assertActiveToolAuthorizationGrant(grant!);
      const sessionId = context.permissions.subject.sessionId;
      if (name === "tasks_update") {
        const plans = typeof plan === "function" ? plan() : plan;
        const current = await plans?.get({ sessionId });
        const attach = input.attachToPlan ?? !!(current?.active && current.document);
        if (attach && !current?.document) throw new Error("Save a Plan before attaching tasks");
        const graph = await tasks.replace(sessionId, input.tasks, input.expectedVersion, !attach);
        if (attach && plans && current?.document) await plans.update({ sessionId, expectedPlanVersion: current.document.version, markdown: current.document.markdown, artifacts: [
          ...(current.document.artifacts ?? []).filter((ref) => ref.kind !== "tasks"),
          { kind: "tasks", id: sessionId, version: graph.version, digest: graph.digest },
        ] });
      }
      const graph = await tasks.get(sessionId);
      return { content: [{ type: "text", text: JSON.stringify({ graph, ready: graph ? readyTasks(graph).map((task) => task.id) : [] }) }] };
    },
  }));
}

export function createTaskReadTool(tasks: Tasks) { return definitions(tasks, ["tasks_read"])[0]!; }
export function createTaskUpdateTool(tasks: Tasks, plan?: Plan | (() => Plan | undefined)) { return definitions(tasks, ["tasks_update"], plan)[0]!; }
/** Standalone composition compatibility; product entries register these slices separately. */
export function createTaskTools(tasks: Tasks, plan: Plan): readonly ToolDefinition<string, any, unknown, WishToolExecutionContext>[] {
  return definitions(tasks, ["tasks_read", "tasks_update"], plan);
}

export default { name: "task-tools", inject: ["tools", "tasks"], apply(ctx: Context) {
  const owner = new ManagedToolOwner(ctx, { code: "task_read_tool", codeReload: true });
  owner.register(createTaskReadTool(ctx.tasks), undefined, { requires: ["tasks.state"] });
} };
