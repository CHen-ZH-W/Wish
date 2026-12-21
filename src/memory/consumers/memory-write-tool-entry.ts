import type { Context } from "@deepseek-ai/cordis";
import { ManagedToolOwner } from "../../tools/managed.js";
import type { WishToolExecutionContext } from "../../composition/tool-context.js";
import type { MemoryEvidence } from "../types.js";
import { hash } from "../validation.js";
import { createMemoryTools, type MemoryProposalEvidenceSource } from "./model-tools.js";

/** The composition root supplies the active Session lease; default storage roots are never guessed. */
export async function captureCurrentSessionEvidence(context: WishToolExecutionContext, signal?: AbortSignal): Promise<readonly MemoryEvidence[]> {
    if (!context.sessionHistory) throw new Error("Memory note requires a Host-bound current Session history view");
    const subject = context.permissions.subject;
    const history = await context.sessionHistory.read(signal);
    if (history.sessionId !== subject.sessionId) throw new Error("Memory evidence Session does not match the current Step");
    const records = history.records.filter(item => item.kind === "message" && item.runId === subject.runId);
    if (!records.length) throw new Error("Memory note requires committed Session evidence");
    return Object.freeze([{ kind: "session" as const, id: `${subject.sessionId}:${subject.runId}`, revision: history.historyRevision, digest: hash(records), throughSequence: records.at(-1)!.sequence }]);
}
export const MemoryWriteTool = { name: "memory-write-tool", inject: ["memory", "tools", "memoryCuration"], apply(ctx: Context) {
  const evidence: MemoryProposalEvidenceSource = { capture: captureCurrentSessionEvidence };
  new ManagedToolOwner(ctx, { code: "memory_write_tool", codeReload: true })
    .register(createMemoryTools(ctx.memory, evidence, ctx.memoryCuration).find(tool => tool.name === "memory_write")!, undefined, {
      requires: ["memory.read"], requiredCapabilities: ["runtime.read", "runtime.control"],
    });
} };

export default MemoryWriteTool;
