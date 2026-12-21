import { Service, type Context } from "@deepseek-ai/cordis";
import { randomUUID } from "node:crypto";
import { TrialProgress } from "./progress.js";
import { TrialTrace } from "./trace.js";
import { PluginWorkOwner } from "../boot/plugin-control/work-owner.js";
import { trialUsage } from "./usage.js";
import type { EvaluationConfig, EvaluationTask, EvaluationResult } from "./protocol.js";

/** One task enters the same Application, Session and AgentLoop as a product Run. */
export default class Evaluation extends Service {
  static readonly inject = ["application", "modelAttemptLedger", "sessions"];
  private readonly closing = new AbortController();
  private readonly work: PluginWorkOwner;

  constructor(ctx: Context) {
    super(ctx, "evaluation");
    this.work = new PluginWorkOwner(ctx, { code: "evaluation", beforeDrain: () => this.closing.abort() });
  }

  run(task: EvaluationTask, config: EvaluationConfig, secrets: ReadonlyMap<string, string>, stop: AbortSignal): Promise<EvaluationResult> {
    return this.work.run(async () => {
      const signal = AbortSignal.any([stop, this.closing.signal]);
      signal.throwIfAborted();
      const application = await this.ctx.application.open({
        ...(config.maxSteps === undefined ? {} : { maxRunSteps: config.maxSteps }),
        modelCredential: reference => secrets.get(reference),
      });
      try {
        const session = await application.createSession({ workspaceRoot: task.workspace, signal });
        await application.sessionPermissions?.select(session.sessionId, config.permissionProfile, signal);
        const runId = randomUUID();
        const owner = { parentAgentId: session.agentId, parentSessionId: session.sessionId, parentRunId: runId, workspaceRoot: session.scope };
        const archive = await TrialTrace.start(this.ctx, owner, task, secrets).catch(() => undefined);
        let archiveStatus: import("./views.js").TraceArchiveStatus = "unavailable";
        const handle = await application.startRun({ sessionId: session.sessionId, runId, signal, inputSource: "user",
          payload: { text: task.instruction } }).catch(async error => {
            await archive?.finish("start_failed");
            throw error;
          });
        archive?.watch(application, handle);
        const progress = new TrialProgress(task);
        try { progress.watch(this.ctx, application, owner); } catch { /* Optional telemetry. */ }
        const abort = () => application.controlRun(handle.runId, { type: "abort", source: "evaluation", reason: "Evaluation stopped" });
        signal.addEventListener("abort", abort, { once: true });
        try {
          if (signal.aborted) abort();
          const completion = await handle.completion.catch(async error => {
            await archive?.finish("failed");
            throw error;
          });
          if (archive) archiveStatus = await archive.finish(completion.status);
          const attempts = await this.ctx.modelAttemptLedger.list({ runId: handle.runId });
          const history = await application.readSessionHistory({ sessionId: session.sessionId });
          const toolsByStep = new Map<string, Set<string>>();
          for (const record of history.records) {
            if (record.kind !== "message" || record.runId !== handle.runId || !record.message.toolCalls?.length) continue;
            const tools = toolsByStep.get(record.stepId) ?? new Set<string>();
            for (const call of record.message.toolCalls) if (/^[a-zA-Z0-9_.-]{1,100}$/u.test(call.name)) tools.add(call.name);
            toolsByStep.set(record.stepId, tools);
          }
          // This is the compact legacy preview. The independent paged archive has no step limit.
          const trace = attempts.slice(0, 100).map(attempt => ({ step: attempt.stepId, status: attempt.status,
            tools: [...(toolsByStep.get(attempt.stepId) ?? [])].slice(0, 32) }));
          // Report the last successful parent call. The archive retains every
          // attempt, including fallbacks and independent child model choices.
          const last = attempts.filter(attempt => attempt.status === "completed").at(-1);
          const model = last?.billedModel ?? last?.requestedModel;
          const effective = model && model.provider + "/" + model.model;
          let error: string | undefined;
          if (completion.status === "aborted") error = "run_aborted";
          if (completion.status === "failed") {
            error = completion.error.message.includes("run_step_limit_exceeded")
              ? "run_step_limit_exceeded" : attempts.at(-1)?.error?.code ?? "run_failed";
          }
          return { schema_version: 1, status: completion.status === "completed" ? "completed" : "failed",
            trace, archive: archiveStatus, combination_digest: config.combination.digest,
            ...(effective && /^[\w.:/-]{1,200}$/u.test(effective) && { effective_model: effective }),
            ...(config.knowledge && { knowledge_digest: config.knowledge.digest }),
            usage: await trialUsage(this.ctx, owner, attempts),
            session_id: session.sessionId, run_id: handle.runId,
            ...(error === undefined ? {} : { error }) };
        } finally {
          signal.removeEventListener("abort", abort);
          await progress.finish().catch(() => {});
        }
      } finally {
        await application.runGeneration?.retire();
      }
    });
  }
}

declare module "@deepseek-ai/cordis" { interface Context { evaluation: Evaluation } }
