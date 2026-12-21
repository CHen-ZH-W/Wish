import type { Context } from "@deepseek-ai/cordis";
import { digest } from "../../agent-profiles/validation.js";
import { assertWishPluginConfig, type WishPluginConfigSchema as Schema } from "../../boot/plugin-control/manifest.js";
import type { WishToolExecutionContext } from "../../composition/tool-context.js";
import { assertActiveToolAuthorizationGrant } from "../../core/tools/authorization.js";
import { ToolExecutionError } from "../../core/tools/executor.js";
import type { ToolDefinition } from "../../core/tools/tool.js";
import { ManagedToolOwner } from "../../tools/managed.js";
import { effectiveChanges, webNames } from "../search.js";
import { publicError } from "../connection.js";
import type {} from "../host.js";
import { groupResults, repeatStatistics } from "../statistics.js";
import { evaluationStatus, networkModes, type EvaluationDraft, type EvaluationRun } from "../views.js";
import { EvaluationError, type EvaluationWorkbench } from "../workbench.js";

const string: Schema = { type: "string", minLength: 1 };
const revision: Schema = { type: "integer", minimum: 1 };
const offset: Schema = { type: "integer", minimum: 0 };
const group: Schema = { type: "object", properties: { label: { ...string, maxLength: 64 },
  network: { type: "string", enum: [...networkModes] }, skills: { type: "boolean" }, memory: { type: "boolean" }, changes: { type: "object", additionalProperties: { type: "boolean" } } },
  required: ["label", "changes"], additionalProperties: false };
type Input = Readonly<Record<string, unknown>>;
function page<T>(items: readonly T[], start = 0) {
  return { items: items.slice(start, start + 20), total: items.length, nextOffset: start + 20 < items.length ? start + 20 : null };
}
function summarizeDraft(draft: EvaluationDraft, offset = 0) {
  const { id, revision, selection } = draft.saved!;
  const review = draft.filteredPlugins?.filter(p => p.reason === "human-review").map(p => p.id);
  const groups = selection.groups.map(g => ({ ...g,
    ...(g.network === "closed-book" && { effectiveChanges: effectiveChanges(draft.plugins, g) }),
    ...(review && { filteredReviewTools: review }) }));
  return { kind: "draft", id, revision, model: draft.model, suite: selection.suite, concurrency: selection.concurrency,
    repetitions: selection.repetitions ?? 1, trials: selection.tasks.length * groups.length * (selection.repetitions ?? 1),
    knowledge: draft.knowledge, ...(groups.some(g => g.network !== "closed-book") && { searchProvider: draft.searchProvider }),
    tasks: page(selection.tasks, offset), groups };
}
function summarizeRun(run: EvaluationRun, task?: string) {
  if (task && !run.tasks.includes(task)) throw new EvaluationError(400, "invalid_evaluation_task", "这道题不在本次评测中。");
  const selected = task ?? (run.tasks.length === 1 ? run.tasks[0] : undefined);
  const results = groupResults(run);
  return { kind: "run", id: run.id, suite: run.suite, model: run.model, status: evaluationStatus(run.groups), taskCount: run.tasks.length,
    repetitions: run.repetitions ?? 1, statistics: repeatStatistics(run, results), suiteRevision: run.suiteRevision,
    groups: run.groups.map((g, index) => {
      const { trials, live, phases, passed, scored, meanScoredReward, inputTokens, outputTokens } = results[index]!;
      const score = selected && trials.get(selected);
      const progress = selected && live.get(selected);
      return { label: g.label, round: g.round ?? 1, network: g.network ?? "proxy", networkChecks: g.networkChecks, skills: !!g.skills, memory: !!g.memory,
        status: g.status, ...(live.size ? { phases } : {}), ...(progress && { progress }),
        passed, scored, meanScoredReward, inputTokens, outputTokens,
        ...(g.error && { error: g.error }), ...(score && { trial: { task: score.task, model: score.model, taskDigest: score.taskDigest, imageDigest: score.imageDigest, reward: score.reward, status: score.status, networkChecks: score.networkChecks,
          inputTokens: score.input, outputTokens: score.output, error: score.error } }) };
    }) };
}

// Replaying one tool dispatch after a lost response addresses the same saved draft.
function draftId(session: string, run: string, call: string) {
  const hex = digest([session, run, call]);
  return [hex.slice(0, 8), hex.slice(8, 12), "8" + hex.slice(13, 16), "a" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

export default {
  name: "evaluation-tools", inject: ["evaluationWorkbench", "tools", "launch"],
  apply(ctx: Context) {
    const owner = new ManagedToolOwner(ctx, { code: "evaluation_tools", codeReload: true });
    function register(name: string, description: string, properties: Record<string, Schema>, required: string[],
      capability: "runtime.read" | "runtime.control", execute: (bench: EvaluationWorkbench, input: Input, session: string, call: string, run: string) => Promise<unknown>) {
      const schema: Schema = { type: "object", properties, required, additionalProperties: false };
      const capabilities = name === "evaluation_submit" ? [capability, "external.side_effect" as const] : [capability];
      const resource = (session: string, input: Input) => name + ":" + session + ":" + digest(input);
      const definition: ToolDefinition<string, Input, unknown, WishToolExecutionContext> = {
        name, description, inputSchemaJson: JSON.stringify(schema),
        executionMode: capability === "runtime.read" ? "parallel" : "sequential", recoveryPolicy: "retry-safe",
        parse(input) {
          try { assertWishPluginConfig(schema, input); return { ok: true, input }; }
          catch { return { ok: false, message: "请按工具参数说明填写评测请求。" }; }
        },
        resolveCapabilities(input, context) {
          return { requirements: capabilities.map(c => ({ capability: c, resources: [resource(context.permissions.subject.sessionId, input)] })) };
        },
        async execute(input, context, grant, signal) {
          assertActiveToolAuthorizationGrant(grant, { toolName: name });
          const session = context.permissions.subject.sessionId, turn = context.userTurn;
          if (!turn || turn.parentRunId !== undefined || !(ctx.launch.surface === "webui" || (ctx.launch.surface === "cli" && ctx.launch.argv[0] !== "child")) ||
              !capabilities.every(c => grant.capabilities.requirements.some(r => r.capability === c && "resources" in r && r.resources.includes(resource(session, input))))) {
            throw new ToolExecutionError("permission_denied", "评测管理仅供发起会话的 Wish Host 使用。");
          }
          const human = turn.provenance.origin === "run_input" ? turn.inputSource === "user" : ["wish-webui", "wish-cli"].includes(turn.provenance.source);
          if (!human && capability === "runtime.control") throw new ToolExecutionError("permission_denied", "修改或提交评测需要来自用户会话的请求。");
          signal?.throwIfAborted();
          try {
            const value = await ctx.evaluationWorkbench.use(b => execute(b, input, session, grant.subject.id, turn.runId));
            return { content: [{ type: "text", text: JSON.stringify(value) }] };
          } catch (error) {
            if (error instanceof EvaluationError) throw new ToolExecutionError(error.status === 404 ? "not_found" : error.status === 409 ? "conflict" : "invalid_input", error.message);
            throw new ToolExecutionError("execution_failed", publicError(error));
          }
        },
      };
      owner.register(definition, undefined, { requires: ["evaluation.host"], requiredCapabilities: capabilities });
    }
    register("evaluation_catalog", "Discover the configured Wish evaluation suites. Pass suite for its task IDs, or plugins=true for configurable plugin IDs, evaluation defaults and Host switches. Filter and page with filter/offset.",
      { suite: string, plugins: { type: "boolean" }, filter: string, offset }, [], "runtime.read", async (b, input) => {
        const start = Number(input.offset ?? 0), filter = String(input.filter ?? "").toLowerCase();
        if (input.plugins && input.suite) throw new EvaluationError(400, "invalid_evaluation", "请分别查询插件和题集。");
        if (input.plugins) return page(b.configurablePlugins().map(p => ({ ...p, name: webNames.get(p.id)?.[0] ?? p.id }))
          .filter(p => [p.id, p.name].some(s => s.toLowerCase().includes(filter))), start);
        const { connected, canSubmit, message, suites, networks, networkChecks, maxRepetitions } = await b.catalog();
        if (input.suite) {
          const suite = suites.find(s => s.id === input.suite);
          if (!suite) throw new EvaluationError(404, "evaluation_suite_missing", message ?? "找不到这个题集。");
          return { networks, networkChecks, maxRepetitions, revision: suite.revision, availableConcurrency: suite.available, suite: suite.id, ready: suite.ready, maxConcurrency: suite.concurrency, ...page(suite.tasks.filter(id => id.toLowerCase().includes(filter)), start) };
        }
        return { connected, canSubmit, message, networks, networkChecks, maxRepetitions, ...page(suites.filter(s => s.id.toLowerCase().includes(filter)).map(({ id, ready, count }) => ({ id, ready, count })), start) };
      });
    register("evaluation_draft", "Create an evaluation draft from the current Host model and plugins, or edit a saved draft using its id and revision. Saving only creates a local draft visible in the evaluation page. Omitted fields are retained. Each group is a complete label and overrides against the evaluation baseline. Unattended evaluations exclude Plan review and task graph authoring and startup from every group. Only enable skills or memory when the user asks to send curated local resources. Each repetition runs all tasks and groups and can incur costs. Check catalog for network policies. Closed-book automatically disables web search and fetch tools and providers. Keep online preferences in changes. When asked to preview or only prepare, stop with the draft. Refer to drafts by suite and group names in replies.",
      { id: string, revision, suite: string, tasks: { type: "array", items: string }, concurrency: revision, repetitions: revision,
        groups: { type: "array", items: group, minItems: 1, maxItems: 8 } }, [], "runtime.control", async (b, input, session, call, run) => {
        if ((input.id === undefined) !== (input.revision === undefined)) throw new EvaluationError(400, "invalid_evaluation", "编辑草稿需要同时指定草稿和版本。");
        const id = typeof input.id === "string" ? input.id : draftId(session, run, call);
        return summarizeDraft(await b.sessionDraft(session, id, input));
      });
    register("evaluation_submit", "Submit the exact saved draft revision when the user asks to run it. Runs asynchronously and may use model tokens. Repeating a submission returns the same run. Report acceptance and the suite/group names. Use evaluation_status when results are requested.",
      { id: string, revision }, ["id", "revision"], "runtime.control", async (b, input, session) => summarizeRun(await b.submitSessionDraft(session, input.id, input.revision)));
    register("evaluation_status", "Check a draft or run in this conversation. Defaults to the most recent. Use kind=run for the most recent submitted evaluation, list=true to locate earlier records, or task for one task's live progress, scores and token usage. Live activity and heartbeat are observations only. Missing usage is unknown. Report group labels, not internal record IDs.",
      { id: string, kind: { type: "string", enum: ["run", "draft"] }, list: { type: "boolean" }, offset, task: string }, [], "runtime.read", async (b, input, session) => {
        if (input.list) return page((await b.sessionHistory(session)).filter(r => !input.kind || (input.kind === "draft") === (r.status === "draft")), Number(input.offset ?? 0));
        const record = await b.sessionStatus(session, input.id, input.kind);
        return "plugins" in record ? summarizeDraft(record, Number(input.offset ?? 0)) : summarizeRun(record, input.task as string | undefined);
      });
  },
};
