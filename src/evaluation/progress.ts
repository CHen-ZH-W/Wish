import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { WishApplication } from "../apps/types.js";
import type { EvaluationTask } from "./protocol.js";
import type { SubagentOwner } from "../subagents/types.js";

/** Best-effort telemetry. Never include model text, task content, tool input or child output. */
export class TrialProgress {
  private readonly started = Date.now();
  private activity = this.started;
  private step = 0;
  private waiting = false;
  private readonly tools = new Map<string, string>();
  private readonly children = new Map<string, boolean>();
  private timer?: NodeJS.Timeout;
  private pending: Promise<void> | undefined;
  private unsubscribe: (() => void) | undefined;
  private closed = false;

  constructor(private readonly task: Pick<EvaluationTask, "output_dir" | "snapshot_id">) {}

  watch(ctx: Context, application: WishApplication, owner: SubagentOwner) {
    this.timer = setInterval(() => this.publish(), 2000);
    this.timer.unref();
    this.publish();
    this.unsubscribe = ctx.get("subagents")?.subscribe(({ record }) => {
      if (this.closed || record.parentRunId !== owner.parentRunId || record.parentAgentId !== owner.parentAgentId ||
          record.parentSessionId !== owner.parentSessionId || record.workspaceRoot !== owner.workspaceRoot) return;
      const active = !record.result && (record.status === "starting" || record.status === "running");
      if (this.children.get(record.id) !== active) this.activity = Date.now();
      this.children.set(record.id, active);
    });
    void (async () => {
      for await (const event of application.observeRun(owner.parentRunId)) {
        if (this.closed) return;
        if (event.type === "runtime.transition") {
          const transition = event.payload;
          if (transition.type === "step.started") {
            this.step = transition.ordinal;
            this.waiting = false;
            this.tools.clear();
          } else if (transition.type === "step.completed") {
            this.waiting = transition.reason === "awaiting_child_result";
            this.tools.clear();
          } else continue;
        } else if (event.type === "tool.lifecycle") {
          const { type, call } = event.payload;
          if (type === "tool.dispatched" && /^[a-zA-Z0-9_.-]{1,100}$/u.test(call.name)) this.tools.set(call.id, call.name);
          else if (type === "tool.completed" || type === "tool.failed" || type === "tool.aborted") this.tools.delete(call.id);
          else continue;
        } else continue;
        this.activity = Date.now();
      }
    })().catch(() => { /* Progress is independent of completion and archival. */ });
  }

  private publish() {
    if (this.pending || this.closed) return;
    this.pending = this.write(false).catch(() => {}).finally(() => { this.pending = undefined; });
  }

  private async write(finished: boolean) {
    const now = Date.now();
    const running = [...this.children.values()].filter(Boolean).length;
    const tools = [...new Set(this.tools.values())].slice(0, 32);
    const body = { schema_version: 1, snapshot_id: this.task.snapshot_id, finished, step: this.step,
      waiting: !finished && (this.waiting || tools.includes("wait_agent")), tools: finished ? [] : tools,
      running_children: running, ended_children: this.children.size - running,
      seconds: Math.floor((now - this.started) / 1000),
      last_activity_at: new Date(this.activity).toISOString(), heartbeat_at: new Date(now).toISOString() };
    const path = join(this.task.output_dir, "wish-progress.json");
    const temporary = join(this.task.output_dir, `.progress-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(body), { flag: "wx", mode: 0o600 });
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async finish() {
    this.closed = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    await this.pending;
    await this.write(true).catch(() => {});
  }
}
