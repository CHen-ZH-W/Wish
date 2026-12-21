import { createHash } from "node:crypto";
import { createSkillPackageSnapshot } from "../../dist/skills/local.js";
import { freezeMemoryInitialState } from "../../dist/agent-profiles/resources.js";
import { resources } from "../../dist/evaluation/knowledge.js";
import { workspaceDocuments } from "../../dist/memory/files.js";
import { emptyState } from "../../dist/memory/validation.js";
const sha = value => createHash("sha256").update(value).digest("hex");

export function skill(name = "trial-skill", source = "user", extra = {}) {
  const body = "---\nname: " + name + "\ndescription: Pinned skill marker\n---\nRead references/detail.md";
  return createSkillPackageSnapshot({ source, location: "/host/private/" + name + "/SKILL.md",
    name, description: "Pinned skill marker", packageId: sha(name), digest: sha(body), modelInvocable: true },
    { "SKILL.md": body, "references/detail.md": "Pinned resource", ...extra });
}

export function knowledge() {
  return resources([skill(), skill("generated-skill", "memory")],
    freezeMemoryInitialState({ schemaVersion: 1, libraryId: "evaluation", revision: 0,
      documents: workspaceDocuments(emptyState("evaluation"), {
        "memory_summary.md": "v1\nPinned memory marker", "MEMORY.md": "library notes", "rollout_summaries/trial.md": "reference",
      }) }));
}
