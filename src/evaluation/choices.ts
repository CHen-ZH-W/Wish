import type { GroupChoice, KnowledgeInfo, PluginChoice } from "./views.js";

type Switch = Pick<PluginChoice, "id" | "enabled">;

/** Shared by the draft, the Host and the sealed trial providers. */
export function knowledgeSupport(plugins: readonly Switch[], changes: GroupChoice["changes"] = {}) {
  const on = (id: string) => plugins.some(p => p.id === id && (changes[id] ?? p.enabled));
  const memory = on("memory-storage");
  return { memory, skills: on("skills-local"), generated: memory && on("memory-skills") };
}

export function availableKnowledge(info: KnowledgeInfo | undefined, plugins: readonly Switch[], changes?: GroupChoice["changes"]) {
  const { skills, memory, generated } = knowledgeSupport(plugins, changes);
  return {
    skills: info && skills ? Math.max(0, info.skills - (generated ? 0 : info.generated ?? 0)) : 0,
    memory: info && memory ? info.memory : 0,
  };
}

export function withAvailableKnowledge<T extends GroupChoice>(group: T, info: KnowledgeInfo | undefined, plugins: readonly Switch[]): T {
  if (!group.skills && !group.memory) return group;
  const available = availableKnowledge(info, plugins, group.changes);
  return { ...group, ...(group.skills && !available.skills && { skills: false }), ...(group.memory && !available.memory && { memory: false }) };
}
