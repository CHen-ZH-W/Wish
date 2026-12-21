import { digest } from "../agent-profiles/validation.js";
import { availableKnowledge } from "./choices.js";
import { planExclusion, pluginChanges, type Combination, type SourcePlugin } from "./composition.js";
import { isObject } from "./protocol.js";
import { webPluginPairs, type SearchSettings } from "./search.js";
import { isNetworkMode, type EvaluationDraft, type EvaluationGroup, type EvaluationListItem, type EvaluationRun, type EvaluationSelection, type GroupChoice, type TrialPermission } from "./views.js";

export interface Base {
  search?: SearchSettings;
  knowledge?: NonNullable<EvaluationDraft["knowledge"]>;
  permission?: TrialPermission;
  combination: Combination;
  sourcePlugins?: SourcePlugin[];
  partialPluginRecord?: true;
  snapshot: string;
  model: string;
  configuration: Record<string, unknown>;
  credentials: string[];
}
export interface StoredRun extends EvaluationRun { origin: string; benchmark: boolean; sessionId?: string; draftRevision?: number }
export interface StoredDraft extends EvaluationSelection {
  retryOf?: { id: string; job: string };
  suiteRevision?: string;
  baselineSnapshot?: string;
  kind: "draft"; id: string; base: string; model: string; created: string; revision: number; sessionId?: string;
}
export type RunRecord = StoredRun | StoredDraft | { id: string; deleted: true };

export class EvaluationError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) { super(message); }
}
export const invalid = (msg: string) => new EvaluationError(400, "invalid_evaluation", msg);
function choiceOf({ label, changes, network, skills, memory }: GroupChoice): GroupChoice {
  return { label, changes, ...(network && network !== "proxy" && { network }), ...(skills && { skills }), ...(memory && { memory }) };
}
export function originalChoice(group: EvaluationGroup) {
  return choiceOf({ ...group, changes: group.onlineChanges ?? group.changes });
}
export function originalChoices(run: EvaluationRun) {
  return run.groups.filter(g => (g.round ?? 1) === 1).map(originalChoice);
}
export function draftSelection({ groups, suite, tasks, concurrency, repetitions = 1 }: StoredDraft): EvaluationSelection {
  return { groups: groups.map(g => choiceOf({ ...g,
    changes: Object.fromEntries(Object.entries(g.changes).filter(([id]) => !planExclusion(id))),
  })), suite, tasks, concurrency, repetitions };
}
export function sameRetry(draft: StoredDraft | undefined, selection: EvaluationSelection) {
  return draft?.retryOf && selection.suite === draft.suite && (selection.repetitions ?? 1) === 1 &&
    digest(selection.tasks) === digest(draft.tasks) && digest(selection.groups) === digest(draft.groups)
    ? { retryOf: draft.retryOf } : {};
}
export function checkComparison(draft: StoredDraft | undefined, suite: string, tasks: string[]) {
  if (!draft?.baselineSnapshot) return;
  if (!draft.suiteRevision || suite !== draft.suite || digest(tasks) !== digest(draft.tasks)) {
    throw invalid("跨版本对比须沿用首次评测的题集版本和题目。");
  }
}

export function draftItem(draft: StoredDraft): EvaluationListItem {
  return { id: draft.id, created: draft.created, model: draft.model, suite: draft.suite, labels: draft.groups.map(g => g.label), taskCount: draft.tasks.length, status: "draft" };
}
export function pluginChoices(base: Base) { return base.combination.plugins.map(({ id, enabled, configurable }) => ({ id, enabled, configurable })); }
export function baseForDraft(base: Base): Base {
  if (!base.combination.plugins.some(p => (p.enabled || p.configurable) && planExclusion(p.id))) return base;
  // Older snapshot runners require every original slot. Freeze excluded slots off when submitting an old draft.
  const plugins = base.combination.plugins.map(p => planExclusion(p.id) ? { ...p, enabled: false, configurable: false } : p);
  const source = base.sourcePlugins ?? pluginChoices(base);
  return { ...base, combination: { plugins, digest: digest(plugins) },
    sourcePlugins: source.map(p => {
      const reason = planExclusion(p.id);
      return reason ? { ...p, configurable: false, ...(p.enabled && { filteredBy: reason }) } : p;
    }), ...(!base.sourcePlugins && { partialPluginRecord: true }) };
}
export function filterReport(base: Base) {
  if (!base.sourcePlugins) return {};
  return { filteredPlugins: base.sourcePlugins.flatMap(({ id, filteredBy }) => filteredBy ? [{ id, reason: filteredBy }] : []),
    ...(base.partialPluginRecord && { partialPluginRecord: base.partialPluginRecord }) };
}
export function draftConfiguration(base: Base) {
  return { snapshot: base.snapshot, model: base.model, ...(base.knowledge && { knowledge: base.knowledge }),
    ...(base.search && { searchProvider: base.search.provider }), plugins: pluginChoices(base).filter(p => !planExclusion(p.id)), ...filterReport(base) };
}
function groupChoices(value: unknown, base: Base, replay: boolean): GroupChoice[] {
  if (!Array.isArray(value) || !value.length || value.length > 8) throw invalid("请选择 1 到 8 个插件组合。");
  const labels = new Set<string>();
  return value.map(raw => {
    if (!isObject(raw) || typeof raw.label !== "string" || !isObject(raw.changes)) throw invalid("无效的插件组合。");
    const label = raw.label.trim();
    if (!label || label.length > 64 || labels.has(label)) throw invalid("组合名不能为空、重复或超过 64 字。");
    labels.add(label);
    let changes: Record<string, boolean>;
    try { changes = pluginChanges(base.combination, raw.changes); }
    catch {
      if (Object.keys(raw.changes).some(id => planExclusion(id))) throw invalid("无人值守评测已筛除 Plan 审核和任务图组件，无法调整这些插件。");
      throw invalid("该组合包含不可切换的插件。");
    }
    const { network, skills, memory } = raw;
    if (network === "direct" && !replay) throw invalid("请重新选择联网模式或闭卷模式。");
    if (network !== undefined && network !== "direct" && !isNetworkMode(network)) throw invalid("无效的联网策略。");
    if ((skills !== undefined && typeof skills !== "boolean") || (memory !== undefined && typeof memory !== "boolean")) throw invalid("无效的知识选择。");
    const on = (id: string) => base.combination.plugins.some(p => p.id === id && (changes[id] ?? p.enabled));
    const available = availableKnowledge(base.knowledge, base.combination.plugins, changes);
    if (skills && !available.skills) throw invalid("没有可用的 Skills 快照或对应插件已关闭。");
    if (memory && !available.memory) throw invalid("没有可用的 Memory 快照或对应插件已关闭。");
    if (network !== "closed-book" && webPluginPairs.some(({ tool, provider }) => on(tool) && !on(provider))) {
      throw invalid("网页工具需要同时开启对应的服务。");
    }
    return choiceOf({ label, changes, ...(network && { network }), ...(skills && { skills }), ...(memory && { memory }) });
  });
}
export function selection(body: Readonly<Record<string, unknown>>, base: Base, action: "save" | "submit" | "replay"): EvaluationSelection {
  const { suite, tasks, concurrency = 1, repetitions = 1 } = body;
  if (typeof suite !== "string" || !Array.isArray(tasks) || tasks.some(t => typeof t !== "string" || !t.trim()) ||
      new Set(tasks).size !== tasks.length || (!suite && tasks.length) || (action !== "save" && (!suite || !tasks.length))) throw invalid("请选择同一题集中的题目。");
  if (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1) throw invalid("无效的每组并行数。");
  const groups = groupChoices(body.groups, base, action === "replay");
  if (typeof repetitions !== "number" || !Number.isSafeInteger(repetitions) || repetitions < 1 ||
      !Number.isSafeInteger(repetitions * groups.length * Math.max(1, tasks.length))) throw invalid("每题重复次数必须是正整数。");
  return { suite, tasks: [...tasks], concurrency, repetitions, groups };
}
