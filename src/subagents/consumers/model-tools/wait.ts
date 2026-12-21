import type { SubagentOwner, SubagentRecord, Subagents } from "../../types.js";

export interface WaitAgentsInput {
  readonly ids?: readonly string[];
  readonly mode?: "any" | "all";
  readonly timeoutMs?: number;
}

function settled(record: SubagentRecord) {
  return !!record.result || (record.status !== "starting" && record.status !== "running");
}

/** Freeze the selection once. Never accept an event for a different owner. */
export async function waitForAgents(subagents: Subagents, owner: SubagentOwner, input: WaitAgentsInput, signal?: AbortSignal, onSteering?: (listener: () => void) => () => void) {
  signal?.throwIfAborted();
  let interrupted = false;
  const terminal = new Map<string, SubagentRecord>();
  let wake: (() => void) | undefined;
  const unsubscribe = subagents.subscribe(({ record }) => {
    if (record.parentAgentId !== owner.parentAgentId || record.parentRunId !== owner.parentRunId ||
        record.parentSessionId !== owner.parentSessionId || record.workspaceRoot !== owner.workspaceRoot || !settled(record)) return;
    terminal.set(record.id, record);
    wake?.();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => wake?.();
  signal?.addEventListener("abort", cancel, { once: true });
  let removeSteering: (() => void) | undefined;
  try {
    removeSteering = onSteering?.(() => { interrupted = true; wake?.(); });
    const records = await subagents.list({ ...owner, ...(signal ? { signal } : {}) });
    signal?.throwIfAborted();
    const byId = new Map(records.map(record => [record.id, record]));
    const ids = input.ids ?? records.filter(record => !settled(record) || terminal.has(record.id)).map(record => record.id);
    if (ids.some(id => !byId.has(id))) throw new Error("Unknown child Agent for this Run");
    for (const record of records) if (settled(record)) terminal.set(record.id, record);
    const ready = () => ids.length === 0 || (input.mode === "all"
      ? ids.every(id => terminal.has(id)) : ids.some(id => terminal.has(id)));
    let timedOut = false;
    if (input.timeoutMs !== undefined) timer = setTimeout(() => { timedOut = true; wake?.(); }, input.timeoutMs);
    while (!ready() && !timedOut && !interrupted) {
      await new Promise<void>(resolve => { wake = resolve; });
      signal?.throwIfAborted();
    }
    return { timedOut, interrupted, agents: ids.map(id => terminal.get(id) ?? byId.get(id)!) };
  } finally {
    removeSteering?.();
    unsubscribe();
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
