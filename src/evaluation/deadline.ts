import type { Context } from "@deepseek-ai/cordis";
import s from "@deepseek-ai/schemastery";
import { registerManagedContextProvider } from "../context/managed.js";

export interface TaskClock { deadline_at: string; time_limit_sec?: number }

export function remainingTime(clock: TaskClock, now = Date.now()) {
  const remaining = Math.max(0, Math.ceil((Date.parse(clock.deadline_at) - now) / 1000));
  return "Evaluation solving time remaining: " + remaining + " seconds" +
    (clock.time_limit_sec === undefined ? "" : " (total " + clock.time_limit_sec + " seconds)") +
    ". Shared deadline for all agents: " + clock.deadline_at + ".";
}

// The evaluator owns enforcement. Compute from the same absolute time for every
// projection, including child steps and resumptions after long tool calls.
export default {
  name: "evaluation-deadline", inject: ["contextEngine"],
  Config: s.object({ deadline_at: s.string().required(), time_limit_sec: s.number() }),
  apply(ctx: Context, clock: TaskClock) {
    registerManagedContextProvider(ctx, { id: "evaluation-time", async provide() {
      return [{ id: "evaluation-time:remaining", kind: "state", placement: "dynamic_tail",
        message: { role: "developer", content: remainingTime(clock) } }];
    } });
  },
};
