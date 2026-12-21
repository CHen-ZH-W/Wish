import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ModelAttemptRecord } from "../models/pricing/attempts.js";
import { parseSearch, type SearchSettings } from "./search.js";
import { validateProfileResources, type ProfileResources } from "../agent-profiles/resources.js";

export const PROTOCOL = "wish-eval-v1";
export const SNAPSHOT_ID = /^[a-f0-9]{64}$/u;

export interface EvaluationTask {
  readonly deadline_at?: string;
  readonly time_limit_sec?: number;
  readonly instruction: string;
  /** Names supplied by the evaluator from this task's Compose definition. */
  readonly task_services?: readonly string[];
  readonly workspace: string;
  readonly config_path: string;
  readonly secrets_path: string;
  readonly output_dir: string;
  readonly snapshot_id: string;
}

export interface EvaluationConfig {
  readonly combination: { readonly plugins: readonly unknown[]; readonly digest: string };
  readonly model?: string;
  readonly models?: Record<string, unknown>;
  readonly maxSteps?: number;
  readonly search?: SearchSettings;
  readonly knowledge?: ProfileResources;
  readonly permissionProfile: "workspace-write" | "read-only" | "full-access";
}

export interface EvaluationResult {
  readonly schema_version: 1;
  readonly status: "completed" | "failed";
  readonly usage: ReturnType<typeof evaluationUsage> | null;
  readonly session_id?: string;
  readonly run_id?: string;
  readonly error?: string;
  readonly combination_digest?: string;
  readonly effective_model?: string;
  readonly knowledge_digest?: string;
  readonly trace?: import("./views.js").TraceStep[];
  readonly archive?: import("./views.js").TraceArchiveStatus;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readObject(path: string): Promise<Record<string, unknown>> {
  const text = await readFile(path, "utf8");
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("Invalid JSON file"); }
  if (!isObject(value)) throw new Error("Expected a JSON object");
  return value;
}

export function parseTask(raw: Record<string, unknown>): EvaluationTask {
  const { instruction, workspace, config_path, secrets_path, output_dir, snapshot_id } = raw;
  const services = raw.task_services;
  if (services !== undefined && (!Array.isArray(services) || !services.every(name =>
    typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(name)))) {
    throw new Error("Invalid task services");
  }
  if (raw.schema_version !== 1 || raw.protocol !== PROTOCOL ||
      typeof instruction !== "string" || !instruction.trim() ||
      typeof snapshot_id !== "string" || !SNAPSHOT_ID.test(snapshot_id)) {
    throw new Error("Invalid evaluation task");
  }
  function path(value: unknown): string {
    if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) throw new Error("Invalid evaluation path");
    return value;
  }
  const { deadline_at, time_limit_sec } = raw;
  if (deadline_at !== undefined && (typeof deadline_at !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(deadline_at) ||
      !Number.isFinite(Date.parse(deadline_at)))) throw new Error("Invalid solving deadline");
  if (time_limit_sec !== undefined && (typeof time_limit_sec !== "number" || !Number.isFinite(time_limit_sec) || time_limit_sec <= 0)) {
    throw new Error("Invalid solving duration");
  }
  return { instruction, snapshot_id, ...(deadline_at && { deadline_at, ...(time_limit_sec && { time_limit_sec }) }), ...(services === undefined ? {} : { task_services: services }),
    workspace: path(workspace), config_path: path(config_path),
    secrets_path: path(secrets_path), output_dir: path(output_dir) };
}

export class InvalidCombinationError extends Error {}

export function parseConfig(raw: Record<string, unknown>, defaultProfile: "workspace-write" | "full-access" = "workspace-write"): EvaluationConfig {
  const { model, models, combination, maxSteps, permissionProfile } = raw;
  if (Object.keys(raw).some(key => !["model", "models", "maxSteps", "permissionProfile", "combination", "search", "knowledge"].includes(key)) ||
      (model !== undefined && (typeof model !== "string" || !model.trim())) ||
      (models !== undefined && !isObject(models)) ||
      (maxSteps !== undefined && (typeof maxSteps !== "number" || !Number.isSafeInteger(maxSteps) || maxSteps < 1)) ||
      (permissionProfile !== undefined && permissionProfile !== "workspace-write" && permissionProfile !== "read-only")) {
    throw new Error("Invalid Wish evaluation config");
  }
  if (!isObject(combination) || !Array.isArray(combination.plugins) || !combination.plugins.length ||
      typeof combination.digest !== "string" || !SNAPSHOT_ID.test(combination.digest)) {
    throw new InvalidCombinationError("Evaluation requires a captured plugin combination");
  }
  return { combination: { plugins: combination.plugins, digest: combination.digest },
    ...(raw.search !== undefined && { search: parseSearch(raw.search) }),
    ...(raw.knowledge !== undefined && { knowledge: validateProfileResources(raw.knowledge) }),
    ...(model === undefined ? {} : { model }), ...(models === undefined ? {} : { models }),
    ...(maxSteps === undefined ? {} : { maxSteps }), permissionProfile: permissionProfile ?? defaultProfile };
}

export function parseSecrets(raw: Record<string, unknown>): ReadonlyMap<string, string> {
  const secrets = new Map<string, string>();
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || typeof value !== "string" || !value || /[\r\n\0]/u.test(value)) {
      throw new Error("Invalid model credential");
    }
    secrets.set(name, value);
  }
  return secrets;
}

/** A partial ledger must not turn an unknown trial total into a reported zero. */
export function evaluationUsage(attempts: readonly ModelAttemptRecord[]) {
  function total(select: (attempt: ModelAttemptRecord) => number | undefined, tokens = true): number | null {
    if (!attempts.length) return null;
    let sum = 0;
    for (const attempt of attempts) {
      const value = select(attempt);
      if (value === undefined || !Number.isFinite(value) || value < 0) return null;
      sum += value;
    }
    return Number.isFinite(sum) && (!tokens || Number.isSafeInteger(sum)) ? sum : null;
  }
  return {
    n_input_tokens: total(attempt => attempt.usage?.source === "provider" ? attempt.usage.inputTokens : undefined),
    n_cache_tokens: total(attempt => attempt.usage?.source === "provider" ? attempt.usage.cachedInputTokens : undefined),
    n_output_tokens: total(attempt => attempt.usage?.source === "provider" ? attempt.usage.outputTokens : undefined),
    cost_usd: total(attempt => attempt.cost?.status === "available" && attempt.cost.currency === "USD" &&
      attempt.usage?.source === "provider" ? attempt.cost.totalCost : undefined, false),
  };
}
