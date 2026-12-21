import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { EvaluationClient, EvaluationApiError } from "./client.js";
import { isObject } from "./protocol.js";
import { indexTrials } from "./statistics.js";
import { isNetworkMode, networkTargets, type NetworkChecks, trialPhases, type TrialProgressView, type NetworkPolicy, type EvaluationCatalog, type TaskSuite, type TrialScore } from "./views.js";

/** connection.env is a data file. Never execute shell text from it. */
export async function connectionEnvironment(ctx: Context) {
  const home = ctx.launch.homeDirectory;
  const settings: NodeJS.ProcessEnv = {};
  const file = join(home, ".config/wish-eval/agent-lab/connection.env");
  let content = "";
  try { content = await readFile(file, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  for (const line of content.split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?(WISH_EVAL_(?:URL|CA_FILE|TOKEN_FILE|RUN_TOKEN_FILE))=(?:'([^']*)'|"([^"]*)"|([^\s#]+))\s*(?:#.*)?$/u.exec(line);
    if (match) settings[match[1]!] = (match[2] ?? match[3] ?? match[4]!).replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/u, home);
  }
  for (const key of ["WISH_EVAL_URL", "WISH_EVAL_CA_FILE", "WISH_EVAL_TOKEN_FILE", "WISH_EVAL_RUN_TOKEN_FILE"]) {
    if (ctx.launch.environment[key] !== undefined) settings[key] = ctx.launch.environment[key];
  }
  return settings;
}

export function publicError(error: unknown): string {
  if (error instanceof EvaluationApiError) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "EACCES") return "请检查评测连接、证书和令牌文件是否可读。";
  if (code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENOTFOUND" || code === "ETIMEDOUT") return "无法连接评测服务，请检查服务地址和网络。";
  if (error instanceof Error && (error.message.startsWith("缺少模型凭据") || error.message.startsWith("评测") || error.message.startsWith("Set WISH_EVAL_RUN_TOKEN_FILE"))) return error.message;
  return "评测请求未完成，请检查 Host 与评测端的连接和作业状态。";
}

function networkChecks(value: unknown): NetworkChecks | undefined {
  if (!isObject(value)) return;
  const checks: NetworkChecks = {};
  for (const target of networkTargets) {
    const status = value[target];
    if (status === "reachable" || status === "blocked" || status === "unavailable") checks[target] = status;
  }
  if (Object.keys(checks).length) return checks;
}

function limit(value: unknown) { return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : 1; }

export async function catalog(ctx: Context, includeLegacy = false): Promise<EvaluationCatalog> {
  try {
    const env = await connectionEnvironment(ctx);
    if (!env.WISH_EVAL_URL) return { suites: [], connected: false, ready: false, canSubmit: false, message: "请在 Wish Host 配置 WISH_EVAL_URL 和发现令牌。" };
    const info = await (await EvaluationClient.connect(true, env)).capabilities();
    const suites: TaskSuite[] = [];
    const networks: NetworkPolicy[] = Array.isArray(info.agent_networks)
      ? [...new Set(info.agent_networks.filter((v): v is NetworkPolicy => isNetworkMode(v) || (includeLegacy && v === "direct")))] : ["proxy"];
    const reported = info.network_checks;
    const checks = Object.fromEntries(networks.flatMap(mode => {
      const check = isObject(reported) && networkChecks(reported[mode]);
      return check ? [[mode, check]] : [];
    }));
    const features = { networks, networkChecks: checks,
      ...(typeof info.max_request_bytes === "number" && info.max_request_bytes > 0 && { maxRequestBytes: limit(info.max_request_bytes) }),
      ...(typeof info.max_repetitions === "number" && info.max_repetitions > 0 && { maxRepetitions: limit(info.max_repetitions) }) };
    function capacity(value: Record<string, unknown>) {
      return { concurrency: limit(value.max_concurrency),
        ...(typeof value.available_concurrency === "number" && Number.isSafeInteger(value.available_concurrency) && value.available_concurrency >= 0 &&
          { available: Math.min(value.available_concurrency, limit(value.max_concurrency)) }),
        ...(typeof value.revision === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/u.test(value.revision) && { revision: value.revision }) };
    }
    if (isObject(info.suites)) for (const [id, suite] of Object.entries(info.suites)) {
      if (!isObject(suite)) continue;
      suites.push({ ...capacity(suite), id, tasks: [id], count: 1, ready: true, benchmark: false });
    }
    if (isObject(info.benchmarks)) for (const [id, value] of Object.entries(info.benchmarks)) {
      if (!isObject(value) || !Array.isArray(value.task_ids) || !value.task_ids.every(item => typeof item === "string")) continue;
      suites.push({ ...capacity(value), id, tasks: value.task_ids, count: Number(value.task_count), ready: value.ready === true, benchmark: true });
    }
    const ready = info.runtime_ready === true;
    if (env.WISH_EVAL_RUN_TOKEN_FILE) {
      try { await EvaluationClient.connect(false, env); }
      catch (error) { return { ...features, suites, connected: true, ready, canSubmit: false, message: publicError(error) }; }
    }
    const canSubmit = !!env.WISH_EVAL_RUN_TOKEN_FILE && ready;
    return { ...features, suites, connected: true, ready, canSubmit, message: !env.WISH_EVAL_RUN_TOKEN_FILE ? "提交需要在 Wish Host 配置 WISH_EVAL_RUN_TOKEN_FILE。" : !ready ? "评测端尚未准备好运行镜像。" : null };
  } catch (error) { return { suites: [], connected: false, ready: false, canSubmit: false, message: publicError(error) }; }
}

/** Only accept the live display contract. These hints never create score records. */
export function trialProgress(response: Record<string, unknown>, tasks: string[], benchmark: boolean): TrialProgressView[] {
  if (!isObject(response.progress) || !Array.isArray(response.progress.trials)) return [];
  const rows = new Map<string, TrialProgressView>();
  const selected = new Set(tasks);
  const stamp = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v) && Number.isFinite(Date.parse(v));
  for (const row of response.progress.trials) {
    if (!isObject(row) || !trialPhases.some(phase => phase === row.phase)) continue;
    const task = !benchmark && tasks.length === 1 ? tasks[0] : row.task_id;
    if (typeof task !== "string" || !selected.has(task)) continue;
    const progress: TrialProgressView = { task, phase: row.phase as TrialProgressView["phase"],
      tools: Array.isArray(row.tools) ? row.tools.filter((tool): tool is string =>
        typeof tool === "string" && /^[a-zA-Z0-9_.-]{1,100}$/u.test(tool)).slice(0, 32) : [] };
    for (const [key, value] of [["step", row.step], ["seconds", row.seconds],
      ["runningChildren", row.running_children], ["endedChildren", row.ended_children]] as const) {
      if (typeof value === "number" && value >= 0 && Number.isSafeInteger(value)) progress[key] = value;
    }
    if (stamp(row.heartbeat_at)) progress.heartbeatAt = String(row.heartbeat_at);
    if (stamp(row.last_activity_at)) progress.lastActivityAt = String(row.last_activity_at);
    rows.set(task, progress);
  }
  return [...rows.values()];
}

export function scores(response: Record<string, unknown>, tasks: string[], benchmark: boolean): TrialScore[] {
  if (!isObject(response.summary) || !Array.isArray(response.summary.trials)) return [];
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
  const token = (v: unknown) => typeof v === "string" && /^[\w.:/-]{1,200}$/u.test(v) ? v : null;
  const rows = response.summary.trials.filter(isObject).map((t): TrialScore => {
    const name = token(t.task_id) ?? token(t.task)?.split("/").at(-1);
    const checks = networkChecks(t.network_checks);
    const metadata = isObject(t.wish) ? t.wish : {};
    const model = token(t.effective_model) ?? token(metadata.effective_model);
    return { task: !benchmark && tasks.length === 1 ? tasks[0]! : name ?? "unknown",
      status: token(t.status) ?? "unscored", reward: num(t.reward), seconds: num(t.seconds),
      input: t.n_input_tokens_complete === false ? null : num(t.n_input_tokens), output: t.n_output_tokens_complete === false ? null : num(t.n_output_tokens),
      ...(checks && { networkChecks: checks }),
      ...(t.failure_type === "infrastructure" && { infrastructure: true }),
      ...(token(t.task_digest) && { taskDigest: token(t.task_digest)! }),
      ...(token(t.image_digest) && { imageDigest: token(t.image_digest)! }),
      ...(model && { model }),
      error: token(metadata.error) ?? token(t.exception_type),
      ...(metadata.archive === "complete" || metadata.archive === "partial" || metadata.archive === "unavailable"
        ? { archive: metadata.archive } : {}),
      trace: Array.isArray(metadata.trace) ? metadata.trace.slice(0, 100).filter(isObject).map(s => ({
        step: token(s.step) ?? "?", status: token(s.status) ?? "unknown",
        tools: Array.isArray(s.tools) ? s.tools.slice(0, 32).map(token).filter((v): v is string => v !== null) : [],
      })) : [] };
  });
  return [...indexTrials(tasks, rows).values()];
}
