import { createHash } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import s from "@deepseek-ai/schemastery";
import { PluginWorkOwner } from "../../../../boot/plugin-control/work-owner.js";

import type { ToolResultArtifact } from "../../../../core/tools/tool.js";
import type { BlobReference, BlobStorageBackend } from "../../../../storage/blob.js";
import type { StorageBackendLease } from "../../../../storage/backend.js";
import type { KvStorageBackend } from "../../../../storage/kv.js";
import { StorageClosedError } from "../../../../storage/errors.js";
import { ToolOutputArtifactsService } from "../service.js";
import type {
  GetToolOutputArtifactRequest,
  PutToolOutputArtifactRequest,
} from "../types.js";

const BLOB_NAMESPACE = "tool-results/output-artifacts";
const SESSION_NAMESPACE_PREFIX = `${BLOB_NAMESPACE}/session-`;
const LOCATOR_PREFIX = "wish-tool-output:v1:";
const OWNER_NAMESPACE = "tool-results/output-artifact-owners";

export interface Config {
  readonly backendId?: string;
}

export const Config: s<Config> = s.object({
  backendId: s.string(),
});

/** Content-addressed Tool output artifacts over the selected Blob Backend. */
export class BlobToolOutputArtifacts extends ToolOutputArtifactsService {
  static readonly inject = ["storageBackend"];
  static readonly Config = Config;

  private readonly lease: StorageBackendLease;
  private readonly blob: BlobStorageBackend;
  private readonly kv: KvStorageBackend;
  private released = false;
  private readonly work: PluginWorkOwner;

  constructor(ctx: Context, config: Config = {}) {
    super(ctx);
    const backendId = requireIdentifier(config.backendId ?? "file", "backendId");
    this.lease = ctx.storageBackend.acquire(backendId, {
      blob: { contentAddressed: true },
      kv: { list: true },
    });
    this.blob = this.lease.resolve(backendId, "blob");
    this.kv = this.lease.resolve(backendId, "kv");
    this.work = new PluginWorkOwner(ctx, { code: "tool_output_artifacts", codeReload: true, close: () => {
      this.released = true;
      this.lease.release();
    } });
  }

  put(request: PutToolOutputArtifactRequest): Promise<ToolResultArtifact> {
    return this.work.run(() => this.putAccepted(request));
  }

  get(request: GetToolOutputArtifactRequest): Promise<Uint8Array | undefined> {
    return this.work.run(() => this.getAccepted(request));
  }

  purgeSession(sessionId: string): Promise<void> {
    return this.work.run(async () => {
      this.assertOpen();
      if (!this.blob.deleteNamespace) throw new Error("Tool output artifact namespace deletion is unavailable");
      await this.blob.deleteNamespace(sessionNamespace(sessionId));
      const owner = await this.kv.get({ namespace: OWNER_NAMESPACE, key: sessionId });
      if (owner) await this.kv.delete({ namespace: OWNER_NAMESPACE, key: sessionId, precondition: { kind: "revision", revision: owner.revision } });
    });
  }

  private async putAccepted(request: PutToolOutputArtifactRequest): Promise<ToolResultArtifact> {
    this.assertOpen();
    validatePutRequest(request);
    // Persist ownership before payload publication, including interrupted calls
    // that never reach Tool Result archival.
    if (!await this.kv.get({ namespace: OWNER_NAMESPACE, key: request.sessionId })) {
      try {
        await this.kv.put({ namespace: OWNER_NAMESPACE, key: request.sessionId,
          value: new TextEncoder().encode(JSON.stringify({ sessionId: request.sessionId })), precondition: { kind: "absent" } });
      } catch (error) { if ((error as { code?: string }).code !== "storage_conflict") throw error; }
    }
    const reference = await this.blob.put({
      namespace: sessionNamespace(request.sessionId),
      value: request.value,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    this.assertOpen();
    return Object.freeze({
      kind: "blob",
      locator: encodeLocator(reference),
      metadata: Object.freeze({
        mediaType: request.mediaType,
        bytes: reference.size,
        sha256: reference.sha256,
      }),
    });
  }

  private async getAccepted(
    request: GetToolOutputArtifactRequest,
  ): Promise<Uint8Array | undefined> {
    this.assertOpen();
    const reference = decodeLocator(request?.artifact);
    const value = await this.blob.get({
      reference,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    this.assertOpen();
    return value;
  }

  override sweepDeletedSessions(wasDeleted: (sessionId: string) => Promise<boolean>, knownSessionIds: readonly string[] = []): Promise<void> {
    return this.work.run(async () => {
      const owners = new Set([...knownSessionIds, ...(await this.kv.list!({ namespace: OWNER_NAMESPACE })).map(item => item.key)]);
      for (const sessionId of owners) if (await wasDeleted(sessionId)) await this.purgeSession(sessionId);
    });
  }

  private assertOpen(): void {
    if (this.released || this.lease.released) {
      throw new StorageClosedError(this.lease.id, "blob");
    }
  }
}

function validatePutRequest(request: PutToolOutputArtifactRequest): void {
  if (request === null || typeof request !== "object") {
    throw new TypeError("Tool output artifact request must be an object");
  }
  requireIdentifier(request.sessionId, "sessionId");
  requireIdentifier(request.runId, "runId");
  requireIdentifier(request.userTurnId, "userTurnId");
  requireIdentifier(request.stepId, "stepId");
  requireIdentifier(request.toolCallId, "toolCallId");
  requireIdentifier(request.toolName, "toolName");
  requireIdentifier(request.mediaType, "mediaType");
  if (!(request.value instanceof Uint8Array)) {
    throw new TypeError("Tool output artifact value must be a Uint8Array");
  }
}

function encodeLocator(reference: BlobReference): string {
  return LOCATOR_PREFIX + Buffer.from(JSON.stringify(reference)).toString("base64url");
}

export function decodeLocator(artifact: ToolResultArtifact): BlobReference {
  if (
    artifact === null || typeof artifact !== "object" ||
    artifact.kind !== "blob" || typeof artifact.locator !== "string" ||
    !artifact.locator.startsWith(LOCATOR_PREFIX)
  ) {
    throw new TypeError("Tool output artifact reference is unsupported");
  }
  let value: unknown;
  try {
    value = JSON.parse(
      Buffer.from(artifact.locator.slice(LOCATOR_PREFIX.length), "base64url")
        .toString("utf8"),
    ) as unknown;
  } catch (error: unknown) {
    throw new TypeError("Tool output artifact locator is malformed", { cause: error });
  }
  if (!isRecord(value)) {
    throw new TypeError("Tool output artifact locator must contain an object");
  }
  const namespace = requireIdentifier(value.namespace, "artifact namespace");
  const locator = requireIdentifier(value.locator, "artifact Blob locator");
  const sha256 = requireSha256(value.sha256);
  if (!Number.isSafeInteger(value.size) || (value.size as number) < 0) {
    throw new TypeError("Tool output artifact size is invalid");
  }
  if (namespace !== BLOB_NAMESPACE && !/^tool-results\/output-artifacts\/session-[a-f0-9]{64}$/u.test(namespace)) {
    throw new TypeError("Tool output artifact namespace is unsupported");
  }
  return Object.freeze({
    namespace,
    locator,
    sha256,
    size: value.size as number,
  });
}

function sessionNamespace(sessionId: string): string {
  return `${SESSION_NAMESPACE_PREFIX}${createHash("sha256").update(requireIdentifier(sessionId, "sessionId")).digest("hex")}`;
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    throw new TypeError(`Tool output artifact ${label} must be non-empty trimmed text`);
  }
  return value;
}

function requireSha256(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError("Tool output artifact SHA-256 is invalid");
  }
  return value;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export default BlobToolOutputArtifacts;
