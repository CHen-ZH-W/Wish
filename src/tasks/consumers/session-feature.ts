import { registerManagedSessionFeature } from "../../apps/session-feature-owner.js";
import type { Context } from "@deepseek-ai/cordis";
export default { name: "tasks-session-feature", inject: ["application", "tasks"], apply(ctx: Context) {
  registerManagedSessionFeature(ctx, "tasks", {
    purgeOrder: 50,
    purgeSession(sessionId) { return ctx.tasks.clear(sessionId); },
    async inspect(sessionId) {
      const plan = await ctx.get("plan")?.get({ sessionId });
      const artifact = plan?.active ? plan.document?.artifacts?.find(ref => ref.kind === "tasks" && ref.id === sessionId) : undefined;
      const graph = await ctx.tasks.get(sessionId, artifact?.version);
      if (!graph) return undefined;
      if (artifact && artifact.digest !== graph.digest) throw new Error("Plan task artifact mismatch");
      return { key: "tasks", title: `任务图 v${graph.version} · ${graph.state}`, titleEn: `Task graph v${graph.version} · ${graph.state}`, text: JSON.stringify(graph, null, 2), token: { version: graph.version, digest: graph.digest }, actions: [] };
    },
    async act() { throw new Error("Task state is runtime-owned; revise task definitions with tasks_update"); },
  }, { codeReload: true });
} };
