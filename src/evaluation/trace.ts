import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { WishApplication, WishRunHandle } from "../apps/types.js";
import { decodeEvent as decodeLifecycle, RUNTIME_LIFECYCLE_JOURNAL_NAMESPACE } from "../core/runtime/durability/journal.js";
import type { ModelAttemptRecord } from "../models/pricing/attempts.js";
import { applyModelAttemptEntry, MODEL_ATTEMPT_JOURNAL_NAMESPACE } from "../models/pricing/ledger.js";
import { FileSessionStore, type CommittedHistoryCursor } from "../sessions/providers/file/store.js";
import { FileStorageBackend } from "../storage/providers/file/backend.js";
import type { FileJournalCursor } from "../storage/providers/file/journal.js";
import { FileSubagentExchange } from "../subagents/files.js";
import type { SubagentOwner, SubagentRecord } from "../subagents/types.js";
import { decodeSnapshot as decodePrompt, SYSTEM_PROMPT_HISTORY_NAMESPACE } from "../system-prompt/history/ledger.js";
import { BlobToolResultArchive } from "../tools/results/providers/blob.js";
import { decodeLocator } from "../tools/results/artifacts/providers/blob.js";
import { isObject, type EvaluationTask } from "./protocol.js";
import type { TraceArchiveStatus, TraceKind } from "./views.js";

type Actor = { sessionId: string; runId: string; parentRunId?: string; childId?: string; role?: string };
interface TracePosition {
  history?: CommittedHistoryCursor;
  attempts?: FileJournalCursor;
  running?: Map<string, ModelAttemptRecord>;
  prompts?: FileJournalCursor;
  lifecycle?: FileJournalCursor;
  terminal?: boolean;
}
const hidden = "[REDACTED]";
const sensitiveKey = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passphrase|(?:x[_-]?)?(?:api|private)[_-]?key|secret|token|(?:access|refresh|auth)[_-]?token|credentials|secrets)$/i;

/** Only domain records cross this boundary. Never copy the data directory or the credential envelopes. */
export function traceRedactor(secrets: ReadonlyMap<string, string>) {
  const values = [...new Set([...secrets.values()].filter(Boolean))].sort((a, b) => b.length - a.length)
    .map(value => value.length >= 4 ? value : new RegExp("(?<!\\w)" + value.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&") + "(?!\\w)", "gu"));
  function text(value: string): string {
    for (const secret of values) value = value.replaceAll(secret, hidden);
    return value
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9_+./~=-]+/gi, "$1 " + hidden)
      .replace(/(https?:\/\/)[^\s/]+:[^\s/]+@/gi, "$1" + hidden + "@")
      .replace(/((?:^|[\s"'?&,{])(?:[\w.-]*[_-])?(?:api[_-]?key|password|passphrase|secret|(?:access[_-]?|auth[_-]?|refresh[_-]?)?token|cookie|authorization)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}]+)/gi, "$1" + hidden)
      .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?-----END [^\n]*PRIVATE KEY-----/g, hidden);
  }
  function clean(value: unknown): unknown {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [text(key), sensitiveKey.test(key) || secrets.has(key) ? hidden : clean(item)]));
  }
  return clean;
}

/** One append-only file in Harbor's per-trial bind mount. A reader ignores an unfinished last line. */
export class TrialTrace {
  private readonly seen = new Set<string>();
  private readonly positions = new Map<string, TracePosition>();
  private readonly completedChildren = new Set<string>();
  private readonly clean: ReturnType<typeof traceRedactor>;
  private readonly parent: Actor;
  private timer?: NodeJS.Timeout;
  private pending: Promise<void> | undefined;
  private stopped = false;
  private lastRead = 0;
  private broken = false;
  private partial = false;
  private count = 0;

  private constructor(private file: FileHandle, private ctx: Context, private owner: SubagentOwner, secrets: ReadonlyMap<string, string>) {
    this.parent = { sessionId: owner.parentSessionId, runId: owner.parentRunId };
    this.clean = traceRedactor(secrets);
  }

  static async start(ctx: Context, owner: SubagentOwner, task: EvaluationTask, secrets: ReadonlyMap<string, string>) {
    const file = await open(join(task.output_dir, "wish-trace.jsonl"), "wx", 0o600);
    const trace = new TrialTrace(file, ctx, owner, secrets);
    try {
      await trace.append(trace.parent, "start", { snapshot: task.snapshot_id, workspace: task.workspace });
      await file.sync();
      return trace;
    } catch (error) { await file.close(); throw error; }
  }

  watch(application: WishApplication, handle: WishRunHandle) {
    // The event stream only wakes the reader. Canonical records come from durable stores,
    // including retries and child processes that the parent's event stream does not contain.
    this.timer = setInterval(() => this.schedule(), 3000);
    this.timer.unref();
    void (async () => {
      for await (const event of application.observeRun(handle.runId)) {
        if (this.stopped) return;
        if (event.type === "runtime.transition" && event.payload.type === "step.completed") this.schedule();
      }
    })().catch(() => { /* A missed wakeup is covered by the timer and final drain. */ });
  }

  private schedule() {
    if (this.pending || this.stopped || this.broken || Date.now() - this.lastRead < 1000) return;
    this.lastRead = Date.now();
    this.pending = this.capture(false).catch(() => { /* Retry incomplete transactions on the next pass. */ })
      .finally(() => { this.pending = undefined; });
  }

  private async append(actor: Actor, kind: TraceKind, data: unknown) {
    if (this.broken) throw new Error("Trace output unavailable");
    const sanitized = this.clean(data) as Record<string, unknown>;
    if (kind === "start") sanitized.snapshot = (data as { snapshot: string }).snapshot;
    const serialized = JSON.stringify({ v: 1, seq: this.count + 1, kind, ...actor, data: sanitized });
    // Keep individual frames pageable. The concatenated parts recover the original sanitized record.
    if (Buffer.byteLength(serialized) > 512 * 1024) {
      const parts: string[] = [];
      for (let start = 0; start < serialized.length;) {
        let end = Math.min(start + 64 * 1024, serialized.length);
        if (/[\uD800-\uDBFF]/.test(serialized[end - 1]!)) end--;
        parts.push(serialized.slice(start, end));
        start = end;
      }
      for (const [index, content] of parts.entries()) {
        await this.write(JSON.stringify({ v: 1, seq: this.count + 1, kind: "part", ...actor,
          data: { source: kind, part: index + 1, total: parts.length, content } }));
      }
    } else await this.write(serialized);
  }

  private async write(serialized: string) {
    try { await this.file.writeFile(serialized + "\n"); }
    catch (error) { this.broken = true; throw error; }
    this.count++;
  }

  private async once(actor: Actor, kind: TraceKind, id: string, data: unknown) {
    const key = JSON.stringify([actor.runId, kind, id]);
    if (this.seen.has(key)) return;
    await this.append(actor, kind, data);
    this.seen.add(key);
  }

  private async capture(final: boolean) {
    const before = this.count;
    const data = this.ctx.sessions.dataDirectory;
    await this.readActor(this.parent, data, final);
    const exchange = new FileSubagentExchange(data);
    const children = await this.ctx.get("subagents")?.observeSession(this.owner) ?? [];
    for (const child of children) {
      if (child.parentRunId !== this.owner.parentRunId || (!final && this.completedChildren.has(child.id))) continue;
      const actor = { sessionId: child.childSessionId, runId: child.childRunId, childId: child.id,
        parentRunId: child.parentRunId, role: child.role };
      await this.once(actor, "child", child.status, childFacts(child));
      const complete = await this.readActor(actor, exchange.childDataDirectory(child.id), final);
      if (complete && child.result) this.completedChildren.add(child.id);
      if (final && !child.result) await this.issue(actor, "child_unfinished");
    }
    if (this.count !== before && !final) await this.file.sync();
  }

  private async issue(actor: Actor, code: string) {
    this.partial = true;
    await this.once(actor, "gap", code, { code });
  }

  private async readActor(actor: Actor, directory: string, final: boolean) {
    const { runId, sessionId } = actor;
    const backend = new FileStorageBackend({ rootDirectory: join(directory, "storage") });
    // Live reads only follow committed appends. Revalidate every domain from
    // the beginning on finish, including completed children, and fill any gaps.
    const position: TracePosition = final ? {} : this.positions.get(runId) ?? {};
    if (!final) this.positions.set(runId, position);
    const journal = (namespace: string, cursor: FileJournalCursor) => final
      ? backend.journal.open({ namespace }).read() : backend.journal.readCommitted(namespace, cursor);
    let complete = true;
    const collect = async (source: string, work: () => Promise<void>) => {
      try { await work(); }
      catch {
        complete = false;
        if (this.broken) throw new Error("Trace output unavailable");
        if (final) await this.issue(actor, source);
      }
    };
    try {
      await collect("session", async () => {
        const store = new FileSessionStore({ rootDirectory: join(directory, "sessions") });
        const cursor = { ...position.history };
        const history = await store.readCommittedHistory(sessionId, final ? undefined : cursor);
        const archive = new BlobToolResultArchive({ storage: { backend: () => backend }, backendId: backend.id });
        for (const record of history) {
          if (record.kind === "message" && record.runId !== runId) continue;
          await this.once(actor, record.kind, record.recordId, record);
          if (record.kind !== "message") continue;
          if (!record.toolResultArchive) {
            if (record.message.role === "tool") await this.issue(actor, "missing_tool_result:" + record.recordId);
            continue;
          }
          const ref = record.toolResultArchive;
          if (this.seen.has(ref.locator)) continue;
          await collect("tool_result:" + record.recordId, async () => {
            const archived = await archive.read(ref);
            if (archived.sessionId !== sessionId || archived.runId !== runId || archived.stepId !== record.stepId ||
                archived.userTurnId !== record.userTurnId ||
                archived.result.callId !== ref.toolCallId) throw new Error("Tool identity mismatch");
            await this.once(actor, "tool", record.recordId, archived);
            // Bash stores the output reference in its domain result, including error details.
            const { result } = archived;
            const details = result.ok ? result.output : result.error.details;
            const nested = isObject(details) ? details.artifact : undefined;
            const artifact = result.artifact ?? (isObject(nested) && typeof nested.kind === "string" &&
              typeof nested.locator === "string" ? { kind: nested.kind, locator: nested.locator } : undefined);
            if (artifact) {
              const value = await backend.blob.get({ reference: decodeLocator(artifact) });
              if (!value) throw new Error("Missing output artifact");
              const content = new TextDecoder("utf-8", { fatal: true }).decode(value);
              await this.once(actor, "output", record.recordId, { stepId: record.stepId, callId: ref.toolCallId, artifact, content });
            } else if (result.toolName === "bash" && isObject(details) && isObject(details.truncation) && details.truncation.truncated) {
              await this.issue(actor, "output_unavailable:" + ref.toolCallId);
            }
            this.seen.add(ref.locator);
          });
        }
        if (complete) position.history = cursor;
      });
      await collect("attempts", async () => {
        const cursor = { ...position.attempts };
        const entries = [];
        for await (const entry of journal(MODEL_ATTEMPT_JOURNAL_NAMESPACE, cursor)) entries.push(entry.value);
        const attempts = new Map(cursor.restarted ? undefined : position.running);
        for (const value of entries) applyModelAttemptEntry(attempts, value, backend.id);
        for (const attempt of attempts.values()) {
          if (attempt.status !== "running") attempts.delete(attempt.attemptId);
          if (attempt.sessionId !== sessionId || attempt.runId !== runId) continue;
          await this.once(actor, "attempt", attempt.attemptId + "/" + attempt.status, attempt);
          if (attempt.status === "running") {
            complete = false;
            if (final) await this.issue(actor, "attempt_unfinished");
          }
        }
        position.running = attempts;
        position.attempts = cursor;
      });
      await collect("lifecycle", async () => {
        const cursor = { ...position.lifecycle };
        let terminal = false;
        for await (const entry of journal(RUNTIME_LIFECYCLE_JOURNAL_NAMESPACE, cursor)) {
          const event = decodeLifecycle(entry.value, backend.id);
          if (event.runId !== runId) continue;
          await this.once(actor, "lifecycle", String(entry.cursor), event);
          if (/^run\.(completed|failed|aborted|interrupted)$/.test(event.type)) terminal = true;
        }
        position.lifecycle = cursor;
        position.terminal = terminal || (!cursor.restarted && !!position.terminal);
        if (!position.terminal) {
          complete = false;
          if (final) await this.issue(actor, "missing_terminal");
        }
      });
      await collect("prompts", async () => {
        const cursor = { ...position.prompts };
        for await (const entry of journal(SYSTEM_PROMPT_HISTORY_NAMESPACE, cursor)) {
          const prompt = decodePrompt(entry.value);
          if (prompt.sessionId === sessionId && prompt.runId === runId) await this.once(actor, "prompt", String(entry.cursor), prompt);
        }
        position.prompts = cursor;
      });
    } finally { await backend.close(); }
    return complete;
  }

  async finish(status: string): Promise<TraceArchiveStatus> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.pending;
    try {
      try { await this.capture(true); }
      catch { await this.issue(this.parent, "collection_failed"); }
      const state = this.partial ? "partial" : "complete";
      await this.append(this.parent, "end", { state, status, records: this.count });
      await this.file.sync();
      return state;
    } catch { return "partial"; }
    finally { await this.file.close().catch(() => {}); }
  }
}

function childFacts(child: SubagentRecord) {
  const { id, role, task, model, status, createdAt, updatedAt, endedAt, exitCode, failure, result, parentSessionId } = child;
  return { id, role, task, model, status, createdAt, updatedAt, endedAt, exitCode, failure, result, parentSessionId };
}
