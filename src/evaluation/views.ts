export interface PluginChoice { id: string; enabled: boolean; configurable: boolean }
export type PluginFilterReason = "human-review" | "plan-mode" | "interaction" | "evaluation-host" | "host" | "local-experiment" | "plugin-policy";
/** A plugin that was on in the Host and was excluded from the evaluation baseline. */
export interface FilteredPlugin { id: string; reason: PluginFilterReason }
export type TrialPermission = "read-only" | "workspace-write";
export interface KnowledgeInfo { digest: string; skills: number; generated: number; memory: number; skipped: number }
export const networkModes = ["proxy", "closed-book"] as const;
export type NetworkPolicy = typeof networkModes[number] | "direct";
export const isNetworkMode = (mode: unknown): mode is typeof networkModes[number] => networkModes.some(value => value === mode);
export const networkTargets = ["model", "search", "web_fetch", "bash"] as const;
export type NetworkChecks = Partial<Record<typeof networkTargets[number], "reachable" | "blocked" | "unavailable">>;
export interface EvaluationDraft {
  knowledge?: KnowledgeInfo;
  searchProvider?: string;
  id: string;
  snapshot: string;
  model: string;
  plugins: PluginChoice[];
  filteredPlugins?: FilteredPlugin[];
  partialPluginRecord?: true;
  saved?: { id: string; revision: number; selection: EvaluationSelection; suiteRevision?: string; baselineSnapshot?: string };
}
export interface TaskSuite { revision?: string; available?: number; concurrency: number; id: string; tasks: string[]; count: number; ready: boolean; benchmark: boolean }
export interface EvaluationCatalog {
  suites: TaskSuite[];
  networks?: NetworkPolicy[];
  networkChecks?: Partial<Record<NetworkPolicy, NetworkChecks>>;
  maxRequestBytes?: number;
  maxRepetitions?: number;
  connected: boolean;
  ready: boolean;
  canSubmit: boolean;
  runnerBlock?: "disabled" | "unavailable";
  message: string | null;
}
export interface GroupChoice { network?: NetworkPolicy; skills?: boolean; memory?: boolean; label: string; changes: Record<string, boolean> }
export interface EvaluationSelection { repetitions?: number; concurrency: number; suite: string; tasks: string[]; groups: GroupChoice[] }

// A comparison may request an older revision than today's default. The evaluator
// must still advertise revision support and either serve the exact pin or reject it.
export function canRequestRevision(record: { suiteRevision?: string; baselineSnapshot?: string }, advertised?: string) {
  if (record.baselineSnapshot) return !!record.suiteRevision && !!advertised;
  return !record.suiteRevision || record.suiteRevision === advertised;
}

export interface TraceStep { step: string; status: string; tools: string[] }
export type TraceArchiveStatus = "complete" | "partial" | "unavailable";
export const traceKinds = ["start", "message", "checkpoint", "tool", "output", "child", "attempt", "lifecycle", "prompt", "gap", "part", "end"] as const;
export type TraceKind = typeof traceKinds[number];
export interface TraceRow {
  v: 1; seq: number; kind: TraceKind; sessionId: string; runId: string;
  childId?: string; parentRunId?: string; role?: string; data: Record<string, unknown>;
}
export interface TracePage { rows: TraceRow[]; next: number; more: boolean; state: TraceArchiveStatus | "recording" }
export interface TrialScore {
  infrastructure?: boolean;
  networkChecks?: NetworkChecks;
  taskDigest?: string;
  imageDigest?: string;
  model?: string;
  task: string;
  status: string;
  reward: number | null;
  seconds: number | null;
  input: number | null;
  output: number | null;
  error: string | null;
  trace: TraceStep[];
  archive?: TraceArchiveStatus;
}
export const trialPhases = ["queued", "preparing", "solving", "waiting", "finishing", "verifying", "finished"] as const;
export interface TrialProgressView {
  task: string;
  phase: typeof trialPhases[number];
  step?: number;
  tools: string[];
  runningChildren?: number;
  endedChildren?: number;
  seconds?: number;
  heartbeatAt?: string;
  lastActivityAt?: string;
}
export interface EvaluationGroup extends GroupChoice {
  /** Closed-book runs freeze the effective switches in changes and retain the draft overrides for copying. */
  onlineChanges?: Record<string, boolean>;
  round?: number;
  choiceIndex?: number;
  knowledgeDigest?: string;
  configDigest?: string;
  networkChecks?: NetworkChecks;
  progress?: TrialProgressView[];
  digest: string;
  job: string | null;
  status: string;
  trials: TrialScore[];
  error: string | null;
}
export interface EvaluationRun {
  repetitions?: number;
  suiteRevision?: string;
  /** The first Wish snapshot in a comparison, independent of the pinned benchmark revision. */
  baselineSnapshot?: string;
  retryOf?: { id: string; job: string };
  concurrency: number;
  /** Older evaluations recorded an explicit Wish workspace restriction. */
  permission?: TrialPermission;
  id: string;
  base: string;
  snapshot: string;
  model: string;
  filteredPlugins?: FilteredPlugin[];
  partialPluginRecord?: true;
  created: string;
  suite: string;
  tasks: string[];
  groups: EvaluationGroup[];
}
export type EvaluationListItem = Pick<EvaluationRun, "id" | "created" | "suite" | "model"> & { labels: string[]; taskCount: number; status: string };
export interface EvaluationActivity { history: EvaluationListItem[]; drafts: EvaluationListItem[]; run: EvaluationRun | null }
export const activeJobStates: readonly string[] = ["queued", "preparing", "running"];
export const activeJob = (status: string) => activeJobStates.includes(status);
export const activeEvaluation = (status: string) => status === "pending" || activeJob(status);

export function evaluationStatus(groups: EvaluationGroup[]): string {
  const statuses = new Set(groups.map(group => group.status));
  for (const status of ["running", "preparing", "queued", "pending", "submission_error"]) {
    if (statuses.has(status)) return status;
  }
  if (statuses.has("completed") && statuses.size > 1) return statuses.has("failed") ? "partial_failure" : "partial_completion";
  for (const status of ["failed", "interrupted", "aborted", "cancelled"]) if (statuses.has(status)) return status;
  return statuses.size === 1 && statuses.has("completed") ? "completed" : "unknown";
}

export function evaluationListItem(run: EvaluationRun): EvaluationListItem {
  return { id: run.id, created: run.created, suite: run.suite, model: run.model, labels: run.groups.filter(g => (g.round ?? 1) === 1).map(g => g.label),
    taskCount: run.tasks.length, status: evaluationStatus(run.groups) };
}
