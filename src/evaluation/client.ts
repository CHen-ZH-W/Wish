import { readFile, stat } from "node:fs/promises";
import { request } from "node:https";
import { freezeJson } from "../agent-profiles/validation.js";
import { isObject, parseConfig, PROTOCOL, SNAPSHOT_ID } from "./protocol.js";
import { MAX_UPLOAD, sha256 } from "./snapshot.js";
import { activeJobStates, traceKinds, type TracePage, type TraceRow } from "./views.js";

// Only trust objects frozen recursively and validated here. Unprepared API
// callers still go through the full parser on every request.
const validated = new WeakSet<object>();
export function freezeRunConfig<T extends Record<string, unknown>>(value: T): T {
  const config = freezeJson(value);
  parseConfig(config);
  validated.add(config);
  return config;
}

export class EvaluationApiError extends Error {
  constructor(readonly status: number, code: string) { super(`Evaluation API returned HTTP ${status} (${code})`); }
}

export class EvaluationClient {
  private constructor(private readonly origin: URL, private readonly token: string, private readonly ca?: Buffer) {}

  static async connect(discovery = false, env = process.env): Promise<EvaluationClient> {
    if (!env.WISH_EVAL_URL) throw new Error("Set WISH_EVAL_URL to the HTTPS service origin");
    const origin = new URL(env.WISH_EVAL_URL);
    if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      throw new Error("WISH_EVAL_URL must be an HTTPS service origin");
    }
    const path = discovery ? env.WISH_EVAL_TOKEN_FILE || env.WISH_EVAL_RUN_TOKEN_FILE : env.WISH_EVAL_RUN_TOKEN_FILE;
    if (!path) throw new Error(discovery ? "Set a discovery or run token file" : "Set WISH_EVAL_RUN_TOKEN_FILE");
    const token = (await readFile(path, "utf8")).trim();
    if (!token || /\s/u.test(token)) throw new Error("Invalid evaluation token file");
    return new EvaluationClient(origin, token, env.WISH_EVAL_CA_FILE ? await readFile(env.WISH_EVAL_CA_FILE) : undefined);
  }

  private async call(method: string, path: string, body?: Buffer, headers: Record<string, string> = {}, timeoutMs = 120_000): Promise<Record<string, unknown>> {
    return new Promise((accept, reject) => {
      const req = request(new URL(path, this.origin), { method, ca: this.ca, agent: false, rejectUnauthorized: true,
        signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: `Bearer ${this.token}`,
          ...(body && { "Content-Type": "application/json", "Content-Length": body.length }), ...headers } }, response => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () => {
          try {
            const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!isObject(data)) throw new Error();
            const status = response.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              const code = typeof data.error === "string" && /^[a-z_]{1,80}$/u.test(data.error) ? data.error : "request_failed";
              reject(new EvaluationApiError(status, code));
            } else accept(data);
          } catch { reject(new Error(`Invalid evaluation API response (HTTP ${response.statusCode})`)); }
        });
      });
      req.once("error", reject);
      req.end(body);
    });
  }

  async capabilities() {
    const info = await this.call("GET", "/v1/capabilities", undefined, {}, 7000);
    if (info.protocol !== PROTOCOL || info.schema_version !== 1) throw new Error("Unsupported evaluation protocol");
    return info;
  }

  async upload(path: string, expected?: string) {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_UPLOAD) throw new Error("Invalid snapshot file size");
    const bytes = await readFile(path);
    if (!bytes.length || bytes.length > MAX_UPLOAD) throw new Error("Invalid snapshot file size");
    const digest = sha256(bytes);
    if (expected !== undefined && digest !== expected) throw new Error("评测快照校验失败。");
    let receipt;
    try { receipt = await this.call("GET", "/v1/snapshots/" + digest); }
    catch (error) {
      if (!(error instanceof EvaluationApiError) || error.status !== 404) throw error;
      receipt = await this.call("POST", "/v1/snapshots", bytes, { "Content-Type": "application/zip", "X-Content-SHA256": digest });
    }
    if (receipt.snapshot_id !== digest) throw new Error("Snapshot receipt did not match the uploaded bytes");
    return receipt;
  }

  async submit(body: Record<string, unknown>, key: string) {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/u.test(key)) throw new Error("Invalid idempotency key");
    if (body.schema_version !== 1 || typeof body.snapshot_id !== "string" || !SNAPSHOT_ID.test(body.snapshot_id)) {
      throw new Error("Run request requires schema_version 1 and a snapshot_id");
    }
    if (!isObject(body.config)) throw new Error("Run request requires a configuration");
    if (!validated.has(body.config)) parseConfig(body.config);
    const receipt = await this.call("POST", "/v1/runs", Buffer.from(JSON.stringify(body)), { "Idempotency-Key": key });
    if (typeof receipt.id !== "string" || !RUN_ID.test(receipt.id) || !RUN_STATES.includes(String(receipt.status)) || receipt.snapshot_id !== body.snapshot_id) {
      throw new Error("Invalid run receipt");
    }
    return receipt;
  }

  async trace(id: string, index: number, offset: number, task: string, snapshot: string): Promise<TracePage> {
    if (!RUN_ID.test(id) || !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("Invalid trace selection");
    }
    const page = await this.call("GET", `/v1/runs/${id}/trace/${index}?offset=${offset}`);
    if (page.id !== id || page.task !== task || page.snapshot_id !== snapshot ||
        !Array.isArray(page.rows) || page.rows.length > 64 || !page.rows.every(isTraceRow) ||
        typeof page.next !== "number" || !Number.isSafeInteger(page.next) || page.next < offset ||
        typeof page.more !== "boolean" || ((page.more || page.rows.length > 0) && page.next === offset) ||
        (page.state !== "complete" && page.state !== "partial" && page.state !== "recording")) {
      throw new Error("Invalid trace response");
    }
    return { rows: page.rows, next: page.next, more: page.more, state: page.state };
  }

  async run(id: string, action: "show" | "cancel") {
    if (!RUN_ID.test(id)) throw new Error("Invalid evaluation run ID");
    const path = "/v1/runs/" + id;
    const job = action === "cancel" ? await this.call("POST", path + "/cancel", Buffer.from("{}")) : await this.call("GET", path);
    if (job.id !== id || typeof job.status !== "string" || !RUN_STATES.includes(job.status)) throw new Error("Invalid run status");
    return job;
  }
}

function isTraceRow(row: unknown): row is TraceRow {
  return isObject(row) && row.v === 1 && typeof row.seq === "number" && Number.isSafeInteger(row.seq) && row.seq > 0 &&
    typeof row.runId === "string" && typeof row.sessionId === "string" && traceKinds.some(k => row.kind === k) &&
    [row.childId, row.parentRunId, row.role].every(value => value === undefined || typeof value === "string") && isObject(row.data);
}

const RUN_ID = /^run-[0-9a-f]{32}$/u;
const RUN_STATES = [...activeJobStates, "completed", "failed", "cancelled", "interrupted"];
