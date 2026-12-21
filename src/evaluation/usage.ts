import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ModelAttemptRecord } from "../models/pricing/attempts.js";
import { JournalModelAttemptLedger, MODEL_ATTEMPT_JOURNAL_NAMESPACE } from "../models/pricing/ledger.js";
import { FileStorageBackend } from "../storage/providers/file/backend.js";
import { FileSubagentExchange } from "../subagents/files.js";
import type { SubagentOwner, SubagentRecord } from "../subagents/types.js";
import { evaluationUsage } from "./protocol.js";

/** CLI children own separate journals under the trial's private data directory. */
export async function combinedUsage(dataDirectory: string, attempts: readonly ModelAttemptRecord[], children: readonly SubagentRecord[]) {
  const all = [...attempts];
  const exchange = new FileSubagentExchange(dataDirectory);
  for (const child of children) {
    if (!child.result) return null;
    const backend = new FileStorageBackend({ rootDirectory: join(exchange.childDataDirectory(child.id), "storage") });
    try {
      const journal = backend.journal.open({ namespace: MODEL_ATTEMPT_JOURNAL_NAMESPACE });
      const records = await new JournalModelAttemptLedger(journal, backend.id).list({ sessionId: child.childSessionId, runId: child.childRunId });
      if (!records.length || records.some(record => record.status === "running")) return null;
      all.push(...records);
    } finally { await backend.close(); }
  }
  return evaluationUsage(all);
}

export async function trialUsage(ctx: Context, owner: SubagentOwner, attempts: readonly ModelAttemptRecord[]) {
  try {
    const children = await ctx.get("subagents")?.observeSession(owner) ?? [];
    const owned = children.filter(child => child.parentRunId === owner.parentRunId);
    return owned.length ? await combinedUsage(ctx.sessions.dataDirectory, attempts, owned) : evaluationUsage(attempts);
  } catch { return null; }
}
