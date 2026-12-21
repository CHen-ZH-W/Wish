import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import { ProfileRecordStore } from "../agent-profiles/store.js";
import { AgentProfileError, digest } from "../agent-profiles/validation.js";
import type { PluginWorkOwner } from "../boot/plugin-control/work-owner.js";
import { StorageConflictError } from "../storage/errors.js";
import { baseForDraft, checkComparison, draftConfiguration, draftItem, draftSelection, EvaluationError, filterReport, invalid,
  originalChoice, originalChoices, pluginChoices, sameRetry, selection, type Base, type RunRecord, type StoredDraft, type StoredRun } from "./drafts.js";
import { runRequest, Submission, type JobPlan } from "./submission.js";
import { captureKnowledge } from "./knowledge.js";
import { parseSearch } from "./search.js";
import { EvaluationApiError, EvaluationClient } from "./client.js";
import { assertCompatibleCombination, captureCombination } from "./composition.js";
import { catalog, connectionEnvironment, publicError, scores, trialProgress } from "./connection.js";
import { freezeModel } from "./frozen-model.js";
import { isObject, SNAPSHOT_ID } from "./protocol.js";
import { cacheSnapshot } from "./snapshot.js";
import { retryTasks } from "./statistics.js";
import { activeJob, activeJobStates, canRequestRevision, evaluationListItem, type EvaluationActivity, type EvaluationCatalog, type EvaluationDraft, type EvaluationGroup, type EvaluationListItem, type EvaluationRun, type EvaluationSelection } from "./views.js";

export { EvaluationError };

const missing = () => new EvaluationError(404, "evaluation_missing", "找不到这次评测。");
const stale = () => new EvaluationError(409, "evaluation_draft_changed", "草稿已变更，请重新打开后再操作。");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[48][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
function runId(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value)) throw invalid("无效的评测记录。");
  return value;
}
function remoteError(response: Record<string, unknown>): string | null {
  return typeof response.error === "string" && /^[a-zA-Z0-9_:-]{1,140}$/u.test(response.error) ? response.error : null;
}
function updatedGroup(run: StoredRun, index: number, fields: Partial<StoredRun["groups"][number]>): StoredRun {
  return { ...run, groups: run.groups.map((group, i) => i === index ? { ...group, ...fields } : group) };
}
function publicRun({ origin: _origin, benchmark: _benchmark, sessionId: _session, draftRevision: _revision, ...run }: StoredRun): EvaluationRun { return run; }
function isDraft(record: RunRecord | undefined): record is StoredDraft { return !!record && "kind" in record && record.kind === "draft"; }
function isRun(record: RunRecord | undefined): record is StoredRun { return !!record && "origin" in record; }
function requireRun(record: RunRecord | undefined): StoredRun {
  if (!isRun(record)) throw missing();
  return record;
}
function newestFirst(a: { created: string; id: string }, b: { created: string; id: string }) { return b.created.localeCompare(a.created) || b.id.localeCompare(a.id); }
export class EvaluationWorkbench {
  private readonly bases: ProfileRecordStore<Base>;
  private readonly runs: ProfileRecordStore<RunRecord>;
  readonly close: () => void;
  private readonly pending = new Map<string, { submit: boolean; promise: Promise<void> }>();

  constructor(private readonly ctx: Context, private readonly work: PluginWorkOwner) {
    const lease = ctx.storageBackend.acquire(ctx.storageBackend.id, { kv: { list: true } });
    this.bases = new ProfileRecordStore(lease, lease.id, "evaluation/bases/v1", value => {
      if (!isObject(value) || !isObject(value.combination) || !Array.isArray(value.credentials) || !isObject(value.configuration)) throw invalid("评测配置记录损坏。");
      return value as unknown as Base;
    });
    this.runs = new ProfileRecordStore<RunRecord>(lease, lease.id, "evaluation/runs/v1", value => {
      if (!isObject(value) || typeof value.id !== "string" || !uuid.test(value.id)) throw invalid("评测历史记录损坏。");
      if (value.deleted === true) return { id: value.id, deleted: true };
      if (!Array.isArray(value.tasks) || !Array.isArray(value.groups)) throw invalid("评测历史记录损坏。");
      if (value.kind === "draft") return value as unknown as StoredDraft;
      return value as unknown as StoredRun;
    });
    this.close = () => { lease.release(); };
  }

  private displayRun(run: StoredRun, submittingAtRead = false): EvaluationRun {
    const submitting = submittingAtRead || this.pending.get(run.id)?.submit;
    return publicRun({ ...run, groups: run.groups.map(group => {
      if (group.job) return group;
      if (submitting) return { ...group, status: "pending", error: null };
      // A Host restart can leave an unsent group without a submission worker.
      return group.status === "pending" ? { ...group, status: "submission_error" } : group;
    }) });
  }

  async history() {
    return (await this.runs.list()).filter(isRun).sort(newestFirst).map(run => evaluationListItem(this.displayRun(run)));
  }

  async activity(id?: unknown, ids?: unknown): Promise<EvaluationActivity> {
    const selected = id === undefined ? undefined : runId(id);
    if (ids !== undefined && !Array.isArray(ids)) throw invalid("无效的评测记录。");
    const records = ids === undefined ? await this.runs.list()
      : await Promise.all([...new Set(ids.map(runId))].map(key => this.runs.get(key)));
    const runs = records.filter(isRun).sort(newestFirst).map(run => this.displayRun(run));
    for (const record of runs) {
      if (record.groups.some(g => g.job && activeJob(g.status))) this.enqueue(record.id, false);
    }
    return { history: runs.map(evaluationListItem), drafts: records.filter(isDraft).sort(newestFirst).map(draftItem), run: runs.find(run => run.id === selected) ?? null };
  }

  async catalog(): Promise<EvaluationCatalog> {
    const result = await catalog(this.ctx);
    if (result.canSubmit) {
      try { await this.checkRunner(); }
      catch (error) {
        if (!(error instanceof EvaluationError)) throw error;
        return { ...result, canSubmit: false, runnerBlock: error.code === "evaluation_disabled" ? "disabled" : "unavailable", message: error.message };
      }
    }
    return result;
  }

  private async checkRunner() {
    try { await this.ctx.root.get("systemPluginPolicy")?.assertEnabled(["include:evaluation"]); }
    catch (error) {
      if (error instanceof Error && error.message === "system_plugin_disabled:include:evaluation") throw new EvaluationError(409, "evaluation_disabled", "评测执行插件已停用。");
      throw new EvaluationError(409, "evaluation_policy_unavailable", "评测插件启停状态暂时不可用，请稍后重试。");
    }
  }

  configurablePlugins() {
    return captureCombination(this.ctx).plugins.filter(p => p.configurable).map(({ id, enabled }) => ({ id, enabled }));
  }

  async capture(): Promise<EvaluationDraft> {
    if (this.ctx.launch.environment.WISH_AGENT_PROFILE) throw invalid("当前 Host 使用独立的 Agent Profile。请在普通 Wish 插件配置上创建评测。");
    const { sourcePlugins, ...combination } = captureCombination(this.ctx);
    const { model, configuration, credentials, dataDirectory } = await freezeModel(this.ctx);
    const snapshot = await cacheSnapshot(dataDirectory);
    const knowledge = await captureKnowledge(this.ctx, dataDirectory);
    const settings = this.ctx.get("webSearchSettings")?.current();
    const base: Base = { combination, sourcePlugins, model, configuration, credentials, snapshot,
      knowledge, ...(settings && { search: parseSearch(settings) }) };
    const id = digest(base);
    await this.bases.create(id, base);
    return { id, ...draftConfiguration(base) };
  }

  private async readRun(id: string) {
    return requireRun(await this.runs.get(id));
  }

  private async base(id: unknown) {
    if (typeof id !== "string" || !SNAPSHOT_ID.test(id)) throw invalid("请选择已复制的配置。");
    const base = await this.bases.get(id);
    if (!base) throw new EvaluationError(404, "evaluation_base_missing", "找不到复制时的插件配置。");
    return base;
  }

  private async draftView(record: StoredDraft): Promise<EvaluationDraft> {
    const base = baseForDraft(await this.base(record.base));
    return { id: record.base, ...draftConfiguration(base),
      saved: { id: record.id, revision: record.revision, selection: draftSelection(record),
        ...(record.suiteRevision && { suiteRevision: record.suiteRevision }),
        ...(record.baselineSnapshot && { baselineSnapshot: record.baselineSnapshot }) } };
  }

  async openDraft(id: unknown) {
    const record = await this.runs.get(runId(id));
    if (!record || "deleted" in record) throw missing();
    if (!isDraft(record)) throw stale();
    return this.draftView(record);
  }

  async saveDraft(body: Readonly<Record<string, unknown>>, sessionId?: string): Promise<EvaluationDraft> {
    const id = runId(body.id), base = baseForDraft(await this.base(body.base));
    const choices = selection(body, base, "save");
    const current = await this.runs.get(id);
    if (current && (("deleted" in current) || (sessionId && current.sessionId !== sessionId))) throw missing();
    if (current && (!isDraft(current) || current.base !== body.base)) throw stale();
    checkComparison(current, choices.suite, choices.tasks);
    if (current && digest(draftSelection(current)) === digest(choices)) return this.draftView(current);
    if (body.revision !== (current?.revision ?? 0)) throw stale();
    const origin = current?.sessionId ?? sessionId;
    const next: StoredDraft = { ...choices, kind: "draft", id, base: body.base as string, model: base.model,
      ...(current?.suite === choices.suite && current.suiteRevision && { suiteRevision: current.suiteRevision }),
      ...(current?.baselineSnapshot && { baselineSnapshot: current.baselineSnapshot }),
      ...sameRetry(current, choices),
      created: current?.created ?? new Date().toISOString(), revision: (current?.revision ?? 0) + 1, ...(origin && { sessionId: origin }) };
    try {
      if (!current) await this.runs.create(id, next, false);
      else await this.runs.update(id, previous => {
        if (!isDraft(previous) || previous.revision !== current.revision) throw stale();
        return next;
      });
    } catch (error) {
      if (error instanceof StorageConflictError || (error instanceof AgentProfileError && error.code === "profile_record_exists")) throw stale();
      throw error;
    }
    return this.draftView(next);
  }

  private async sessionRecords(sessionId: string) {
    return (await this.runs.list()).filter((r): r is StoredDraft | StoredRun => !("deleted" in r) && r.sessionId === sessionId).sort(newestFirst);
  }

  private async sessionRecord(sessionId: string, id?: unknown, kind?: unknown) {
    const matches = (r: RunRecord) => !kind || (kind === "draft" ? isDraft(r) : isRun(r));
    const record = id === undefined ? (await this.sessionRecords(sessionId)).find(matches) : await this.runs.get(runId(id));
    if (!record || "deleted" in record || record.sessionId !== sessionId) throw missing();
    if (!matches(record)) throw missing();
    return record;
  }

  async sessionHistory(sessionId: string) {
    return (await this.sessionRecords(sessionId)).map(r => isDraft(r) ? draftItem(r) : evaluationListItem(this.displayRun(r)));
  }

  async sessionDraft(sessionId: string, id: string, body: Readonly<Record<string, unknown>>) {
    const current = await this.runs.get(runId(id));
    if (current && ("deleted" in current || current.sessionId !== sessionId)) throw missing();
    if (current && !isDraft(current)) throw stale();
    if (!current && body.revision !== undefined) throw missing();
    const base = current?.base ?? (await this.capture()).id;
    const defaults = current ? draftSelection(current) : { suite: "", tasks: [], concurrency: 1, groups: [{ label: "基线", changes: {} }] };
    if (typeof body.suite === "string" && body.suite !== defaults.suite && body.tasks === undefined) {
      const selected = (await this.catalog()).suites.find(s => s.id === body.suite);
      defaults.tasks = selected?.tasks.length === 1 ? [...selected.tasks] : [];
    }
    return this.saveDraft({ ...defaults, ...body, id, base, revision: body.revision ?? 0 }, sessionId);
  }

  async submitSessionDraft(sessionId: string, id: unknown, revision: unknown) {
    const record = await this.sessionRecord(sessionId, id);
    if (!isDraft(record)) {
      if (revision !== record.draftRevision) throw stale();
      return this.displayRun(record);
    }
    return this.submit({ ...draftSelection(record), id: record.id, base: record.base, revision });
  }

  async sessionStatus(sessionId: string, id?: unknown, kind?: unknown): Promise<EvaluationDraft | EvaluationRun> {
    const record = await this.sessionRecord(sessionId, id, kind);
    if (isDraft(record)) return this.draftView(record);
    if (this.pending.get(record.id)?.submit || !record.groups.some(g => g.job && activeJob(g.status))) return this.displayRun(record);
    await this.enqueue(record.id, false);
    return this.displayRun(await this.readRun(record.id));
  }

  async deleteHistory(id: unknown) {
    const key = runId(id);
    // Keep only the submission key so a delayed retry cannot recreate a deleted evaluation.
    for (;;) {
      try {
        await this.runs.update(key, () => ({ id: key, deleted: true }));
        return { deleted: true };
      } catch (error) {
        if (error instanceof StorageConflictError) continue;
        if (error instanceof AgentProfileError && error.code === "profile_record_missing") return { deleted: false };
        throw error;
      }
    }
  }

  /** A paid rerun always starts as a fresh, reviewable draft. */
  async reproduce(id: unknown, job?: unknown) {
    const run = await this.readRun(runId(id));
    const group = job === undefined ? undefined : run.groups.find(g => g.job === job && typeof job === "string");
    if (job !== undefined && (!group || activeJob(group.status))) throw invalid("请选择已结束的作业。");
    return this.draftFromRun(run, group);
  }

  /** Change only the Wish code. Do not recapture the live model, plugin switches or local knowledge. */
  async compare(id: unknown) {
    const run = await this.readRun(runId(id));
    if (!run.suiteRevision) throw invalid("原评测未记录题集版本，无法创建跨版本对比草稿。");
    const original = baseForDraft(await this.base(run.base));
    try { assertCompatibleCombination(original.combination); }
    catch { throw invalid("原评测的插件组合与当前 Wish 版本不兼容，无法沿用原配置。"); }
    const snapshot = await cacheSnapshot(this.ctx.sessions.dataDirectory);
    const base = { ...original, snapshot, ...(run.permission && { permission: run.permission }) };
    const key = digest(base);
    await this.bases.create(key, base);
    return this.draftFromRun({ ...run, base: key, snapshot, baselineSnapshot: run.baselineSnapshot ?? run.snapshot });
  }

  private async draftFromRun(run: StoredRun, group?: EvaluationGroup) {
    const tasks = group ? retryTasks(run.tasks, group.trials) : run.tasks;
    if (!tasks.length) throw invalid("没有评测端确认的未评分基础设施错误。");
    const draft: StoredDraft = { kind: "draft", id: randomUUID(), base: run.base, revision: 1, created: new Date().toISOString(),
      model: run.model, suite: run.suite, tasks, concurrency: Math.min(tasks.length, run.concurrency),
      groups: group ? [originalChoice(group)] : originalChoices(run), repetitions: group ? 1 : run.repetitions ?? 1,
      ...(run.baselineSnapshot && { baselineSnapshot: run.baselineSnapshot }),
      ...(run.suiteRevision && { suiteRevision: run.suiteRevision }), ...(group?.job && { retryOf: { id: run.id, job: group.job } }) };
    await this.runs.create(draft.id, draft, false);
    return this.draftView(draft);
  }

  async originalPlugins(id: unknown) {
    const run = await this.readRun(runId(id));
    const base = await this.base(run.base);
    return base.sourcePlugins ?? pluginChoices(base);
  }

  async submit(body: Readonly<Record<string, unknown>>): Promise<EvaluationRun> {
    const id = runId(body.id);
    const record = await this.runs.get(id);
    if (record && "deleted" in record) throw missing();
    const source = await this.base(body.base);
    // A replay of a submitted run uses the policy frozen at submission.
    const base = isRun(record) && record.base === body.base ? source : baseForDraft(source);
    const baseId = base === source ? body.base as string : digest(base);
    const { groups: choices, tasks, suite, concurrency, repetitions = 1 } = selection(body, base, isRun(record) ? "replay" : "submit");
    const permission = body.permission ?? base.permission;
    if (permission !== undefined && permission !== "workspace-write" && permission !== "read-only") throw invalid("无效的试题工作区权限。");
    if (isRun(record)) {
      if (record.draftRevision !== body.revision) throw stale();
      if (record.base !== baseId || record.permission !== permission || record.concurrency !== concurrency || record.suite !== suite || digest(tasks) !== digest(record.tasks) ||
          (record.repetitions ?? 1) !== repetitions || digest(choices) !== digest(originalChoices(record))) throw invalid("评测编号已用于另一份配置。");
      return this.displayRun(record);
    }
    if (body.revision !== record?.revision || (record && record.base !== body.base)) throw stale();
    checkComparison(record, suite, tasks);
    await this.checkRunner();
    const available = await catalog(this.ctx);
    const selected = available.suites.find(s => s.id === suite);
    if (!available.canSubmit || !selected?.ready || (!record?.baselineSnapshot && tasks.some(t => !selected.tasks.includes(t)))) {
      throw invalid(available.message ?? "所选题集或任务在评测端不可用。");
    }
    if (concurrency > Math.min(tasks.length, selected.concurrency)) throw invalid("并行数超过所选题数或评测端上限。");
    const env = await connectionEnvironment(this.ctx);
    await EvaluationClient.connect(false, env);
    if (available.maxRepetitions && repetitions > available.maxRepetitions) throw invalid("重复次数超过评测端上限。");
    const suiteRevision = record?.suite === suite ? record.suiteRevision ?? selected.revision : selected.revision;
    if (record?.suite === suite && !canRequestRevision(record, selected.revision)) throw invalid("评测端未提供原题集版本，无法按原配置提交。");
    const plan: JobPlan = { id, suite, tasks, benchmark: selected.benchmark, concurrency, snapshot: base.snapshot, repetitions,
      ...(suiteRevision && { suiteRevision }), ...sameRetry(record, { suite, tasks, groups: choices, repetitions, concurrency }) };
    const submission = new Submission(this.ctx, base, permission);
    const prepared = await submission.preflight(plan, choices, available);
    if (base !== source) await this.bases.create(baseId, base);
    const run: StoredRun = { ...plan, base: baseId, model: base.model, ...filterReport(base), origin: new URL(env.WISH_EVAL_URL!).origin,
      ...(record?.baselineSnapshot && { baselineSnapshot: record.baselineSnapshot }),
      ...(record && { draftRevision: record.revision }), ...(record?.sessionId && { sessionId: record.sessionId }),
      created: new Date().toISOString(), ...(permission && { permission }),
      groups: Array.from({ length: repetitions }, (_, round) => prepared.map(choice => ({
        ...choice, round: round + 1, job: null, status: "pending", error: null, trials: [],
      }))).flat() };
    try {
      if (!record) await this.runs.create(id, run, false);
      else await this.runs.update(id, current => {
        if (!isDraft(current) || current.revision !== record.revision) throw stale();
        return run;
      });
    } catch (error) {
      if (error instanceof StorageConflictError || error instanceof EvaluationError ||
          (error instanceof AgentProfileError && error.code === "profile_record_exists")) {
        const winner = await this.runs.get(id);
        if (isRun(winner)) return this.submit(body);
        if (winner && "deleted" in winner) throw missing();
        throw stale();
      }
      throw error;
    }
    this.enqueue(id, true, submission);
    return publicRun(run);
  }

  private enqueue(id: string, submit: boolean, submission?: Submission): Promise<void> {
    const existing = this.pending.get(id);
    if (existing) {
      if (submit && !existing.submit) return existing.promise.then((): Promise<void> => this.enqueue(id, true, submission));
      return existing.promise;
    }
    const operation = this.work.run(() => this.synchronize(id, submit, submission)).finally(() => this.pending.delete(id));
    this.pending.set(id, { submit, promise: operation });
    // A later inspection can always recover from a disconnected Host or a failed storage write.
    void operation.catch(() => {});
    return operation;
  }

  async inspect(id: unknown, action: "read" | "retry") {
    const key = runId(id);
    const submittingAtRead = this.pending.get(key)?.submit;
    const run = await this.readRun(key);
    if (action === "retry") {
      if (run.groups.some(group => !group.job)) await this.checkRunner();
      void this.enqueue(key, true).catch(() => {});
    } else if (run.groups.some(g => g.job && activeJob(g.status))) {
      this.enqueue(key, false);
    }
    return this.displayRun(run, submittingAtRead);
  }

  private async runClient(run: StoredRun) {
    const env = await connectionEnvironment(this.ctx);
    if (!env.WISH_EVAL_URL || new URL(env.WISH_EVAL_URL).origin !== run.origin) {
      throw new Error("评测端地址已更改，请恢复原连接后重试。");
    }
    return EvaluationClient.connect(false, env);
  }

  async trace(id: unknown, job: unknown, task: unknown, offset: unknown): Promise<import("./views.js").TracePage> {
    const run = await this.readRun(runId(id));
    const index = typeof task === "string" ? run.tasks.indexOf(task) : -1;
    if (typeof job !== "string" || !run.groups.some(group => group.job === job) || index < 0 ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw invalid("无效的评测轨迹请求。");
    try {
      const client = await this.runClient(run);
      return await client.trace(job, index, offset, run.tasks[index]!, run.snapshot);
    } catch (error) {
      if (error instanceof EvaluationApiError && error.status === 404) {
        return { rows: [], next: offset, more: false, state: "unavailable" };
      }
      throw new EvaluationError(409, "evaluation_trace_failed", publicError(error));
    }
  }

  async cancelGroup(id: unknown, job: unknown): Promise<EvaluationRun> {
    const run = await this.readRun(runId(id));
    const index = run.groups.findIndex(group => group.job === job);
    if (typeof job !== "string" || index < 0) throw invalid("找不到本次评测的组合。");
    if (!activeJob(run.groups[index]!.status)) return this.displayRun(run);
    // Do not wait behind a poll or another group's upload. A terminal receipt
    // cannot be overwritten by an older poll in recordGroup.
    let receipt;
    try {
      const client = await this.runClient(run);
      receipt = await client.run(job, "cancel");
    } catch (error) {
      throw new EvaluationError(409, "evaluation_cancel_failed", publicError(error));
    }
    await this.recordGroup(run.id, index, job, {
      status: String(receipt.status), error: remoteError(receipt),
      ...(receipt.summary ? { trials: scores(receipt, run.tasks, run.benchmark) } : {}),
    });
    return this.displayRun(await this.readRun(run.id));
  }

  private async recordGroup(id: string, index: number, queriedJob: string | null, fields: Partial<StoredRun["groups"][number]>) {
    for (;;) {
      try {
        await this.runs.update(id, record => {
          const run = requireRun(record), latest = run.groups[index]!;
          // A second Host may already have recorded a receipt or a newer poll.
          if (latest.job !== queriedJob || (latest.job && !activeJob(latest.status))) return run;
          if (fields.status && activeJob(fields.status) && activeJobStates.indexOf(fields.status) < activeJobStates.indexOf(latest.status)) return run;
          if (fields.status && !activeJob(fields.status)) return updatedGroup(run, index, { ...fields, progress: [] });
          return updatedGroup(run, index, fields);
        });
        return;
      } catch (error) { if (!(error instanceof StorageConflictError)) throw error; }
    }
  }

  private async synchronize(id: string, submit: boolean, submission?: Submission) {
    const run = await this.readRun(id);
    let client: EvaluationClient | undefined;
    let uploaded = false;
    let capabilities: EvaluationCatalog | undefined;
    for (const [i, group] of run.groups.entries()) {
      if (group.job ? !activeJob(group.status) : !submit) continue;
      let fields: Partial<typeof group>;
      try {
        client ??= await this.runClient(run);
        if (group.job) {
          const response = await client.run(group.job, "show");
          fields = { status: String(response.status), trials: scores(response, run.tasks, run.benchmark), error: remoteError(response) };
          const progress = trialProgress(response, run.tasks, run.benchmark);
          if (progress.length || group.progress) fields.progress = progress;
        } else {
          await this.checkRunner();
          // Only an already frozen job can resume with a legacy network policy.
          capabilities ??= await catalog(this.ctx, true);
          const suite = capabilities.suites.find(s => s.id === run.suite);
          if (!capabilities.canSubmit || !suite?.ready || !capabilities.networks?.includes(group.network ?? "proxy") ||
              !canRequestRevision(run, suite.revision)) throw invalid("评测端的题集版本或联网能力不可用，请检查连接后再继续提交。");
          submission ??= new Submission(this.ctx, await this.base(run.base), run.permission);
          const { config, configDigest, secrets } = await submission.payload(group);
          if (group.configDigest && configDigest !== group.configDigest) throw invalid("评测配置校验失败。");
          if (!uploaded) {
            const cache = join(this.ctx.sessions.dataDirectory, "evaluation/snapshots", run.snapshot + ".zip");
            await client.upload(cache, run.snapshot);
            uploaded = true;
          }
          // The user can remove the history entry while its snapshot is uploading.
          await this.readRun(id);
          await this.checkRunner();
          const receipt = await client.submit(runRequest(run, group, i, config, secrets), "wish-" + id + "-" + i);
          fields = { job: String(receipt.id), status: String(receipt.status), trials: scores(receipt, run.tasks, run.benchmark), error: remoteError(receipt) };
        }
      } catch (error) {
        fields = { error: publicError(error), ...(group.job ? {} : { status: "submission_error" }) };
      }
      if (!isDeepStrictEqual(group, { ...group, ...fields })) await this.recordGroup(id, i, group.job, fields);
    }
  }
}
