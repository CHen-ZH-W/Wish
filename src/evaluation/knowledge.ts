import { knowledgeSupport } from "./choices.js";
import type { Context } from "@deepseek-ai/cordis";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freezeMemoryInitialState, validateProfileResources, type ProfileResources } from "../agent-profiles/resources.js";
import { digest } from "../agent-profiles/validation.js";
import { workspaceDocuments } from "../memory/files.js";
import type { MemoryDocument } from "../memory/types.js";
import { emptyState, hash } from "../memory/validation.js";
import { createSkillPackageSnapshot } from "../skills/local.js";
import type { SkillPackageSnapshot } from "../skills/types.js";
import type { Combination } from "./composition.js";
import type { GroupChoice, KnowledgeInfo } from "./views.js";

// Reject whole files/packages. Partial redaction could turn runnable Skill resources
// into a different program. This is a precaution, not an authorization to export.
const sensitive = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w-]{20,}|AKIA[A-Z0-9]{16}|Bearer\s+[\w._-]{12,})|(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["']?[^\s"']{8,}|(?:swe[-_ ]?bench|terminal[-_ ]?bench|\/logs\/verifier|\/solution\/solve\.sh)/iu;
const unsafePath = /(?:^|\/)(?:\.env(?:\..*)?|\.git|\.ssh|credentials?\.json|id_rsa|[^/]+\.(?:key|pem|p12))$/iu;
const memoryPath = /^(?:MEMORY\.md|memory_summary\.md|rollout_summaries\/[^/\\]+\.md)$/u;
const emptyWorkspaceFingerprint = hash({});

function emptyMemoryFile(doc: MemoryDocument): boolean {
  const body = doc.content.trim();
  if (!body || (doc.path === "memory_summary.md" && body === "v1")) return true;
  if (doc.path !== "MEMORY.md" && doc.path !== "memory_summary.md") return false;
  // Initial consolidation with no inputs records only the empty workspace diff.
  // A direct edit adds its own evidence, even before the next consolidation.
  const source = doc.evidence?.[0];
  return doc.evidence?.length === 1 && source?.kind === "operator" && source.id === "memory-workspace" &&
    source.revision === emptyWorkspaceFingerprint && source.digest === emptyWorkspaceFingerprint;
}

export function resources(packages: readonly SkillPackageSnapshot[], memory: ProfileResources["memory"]) {
  const body = { schemaVersion: 1, coverage: "complete", skills: { packages, digest: digest(packages) }, memory };
  return validateProfileResources({ ...body, digest: digest(body) });
}

export async function captureKnowledge(ctx: Context, data: string): Promise<KnowledgeInfo> {
  const skipped: string[] = [];
  let packages: SkillPackageSnapshot[] = [];
  let memory = freezeMemoryInitialState(null);
  try {
    const source = await ctx.get("skills")?.snapshot({ cwd: ctx.launch.cwd }) ?? [];
    packages = source.flatMap(({ skill, resources }) => {
      if (!skill.modelInvocable || skill.enabled === false) return [];
      if (resources.some(r => unsafePath.test(r.path) || sensitive.test(r.content))) {
        skipped.push("Skill"); return [];
      }
      return [createSkillPackageSnapshot({ ...skill, location: "skills/" + skill.name + "/SKILL.md" },
        Object.fromEntries(resources.map(r => [r.path, r.content])))];
    });
  } catch { skipped.push("Skills"); }
  try {
    const docs = await ctx.get("memory")?.modelFiles() ?? [];
    const files: Record<string, string> = {};
    for (const doc of docs) {
      if (doc.status !== "accepted" || !doc.path || !memoryPath.test(doc.path) || emptyMemoryFile(doc)) continue;
      if (sensitive.test(doc.content)) { skipped.push("Memory"); continue; }
      files[doc.path] = doc.content;
    }
    if (Object.keys(files).length) memory = freezeMemoryInitialState({ schemaVersion: 1, libraryId: "evaluation", revision: 0,
      documents: workspaceDocuments(emptyState("evaluation"), files) });
  } catch { skipped.push("Memory"); }
  const result = resources(packages, memory);
  const directory = join(data, "evaluation", "knowledge");
  if (packages.length || memory.kind !== "empty") {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, result.digest + ".json");
    try { await writeFile(file, JSON.stringify(result), { flag: "wx", mode: 0o600 }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || validateProfileResources(JSON.parse(await readFile(file, "utf8"))).digest !== result.digest) throw e;
    }
  }
  return { digest: result.digest, skills: packages.length, generated: packages.filter(p => p.skill.source === "memory").length,
    memory: memory.kind === "empty" ? 0 : memory.snapshot.documents.length, skipped: skipped.length };
}

export function assertKnowledgeScope(data: ProfileResources, combination: Combination) {
  const support = knowledgeSupport(combination.plugins);
  if ((data.memory.kind !== "empty" && !support.memory) || (data.skills.packages.length && !support.skills) ||
      data.skills.packages.some(({ skill }) => !skill.modelInvocable || skill.enabled === false ||
        (skill.source === "memory" && !support.generated)) ||
      (data.memory.kind === "accepted-snapshot" && data.memory.snapshot.documents.some(d => !d.path || !memoryPath.test(d.path)))) {
    throw new Error("Invalid evaluation knowledge scope");
  }
}

export async function selectedKnowledge(directory: string, info: KnowledgeInfo | undefined, group: GroupChoice, combination: Combination) {
  if (!group.skills && !group.memory) return undefined;
  if (!info || !/^[a-f0-9]{64}$/u.test(info.digest)) throw new Error("Missing knowledge snapshot");
  const frozen = validateProfileResources(JSON.parse(await readFile(join(directory, "evaluation", "knowledge", info.digest + ".json"), "utf8")));
  if (frozen.digest !== info.digest) throw new Error("Changed knowledge snapshot");
  const { generated } = knowledgeSupport(combination.plugins);
  const packages = group.skills ? frozen.skills.packages.filter(p => p.skill.source !== "memory" || generated) : [];
  if ((group.skills && !packages.length) || (group.memory && frozen.memory.kind === "empty")) throw new Error("Missing selected resources");
  const selected = resources(packages, group.memory ? frozen.memory : freezeMemoryInitialState(null));
  assertKnowledgeScope(selected, combination);
  return selected;
}
