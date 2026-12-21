import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap } from "../../dist/boot/bootstrap.js";
import { captureCombination, selectCombination } from "../../dist/evaluation/composition.js";
import { createDefaultModelsConfigurationSource } from "../../dist/models/defaults.js";

/** Include an overriding endpoint, a header credential and both kinds of fallback. */
export function gatewayModels() {
  const provider = createDefaultModelsConfigurationSource().providers.find(p => p.id === "deepseek");
  const primary = provider.models.find(m => m.id === "deepseek-flash");
  const fallback = { ...primary, id: "other", auth: { type: "bearer", apiKeyEnv: "OTHER_KEY" } };
  const external = { ...provider, id: "external", baseUrl: "https://external.invalid",
    auth: { type: "bearer", apiKeyEnv: "EXTERNAL_KEY" }, models: [primary] };
  return {
    schemaVersion: 1, defaultModel: "deepseek/deepseek-flash", maxRetries: 1,
    fallbackModels: ["deepseek/other", "external/deepseek-flash"],
    providers: [{ ...provider, headers: { "X-Extra": { fromEnv: "HEADER_KEY" } },
      models: [{ ...primary, baseUrl: "https://model-override.invalid" }, fallback] }, external],
  };
}

/** Use a real, isolated Host baseline without reading the user's settings. */
export async function captureTrialCombination() {
  const directory = await mkdtemp(join(tmpdir(), "wish-eval-source-"));
  try {
    const host = await bootstrap({ surface: "cli", argv: ["--version"], cwd: directory, homeDirectory: directory,
      environment: { CORDIS_HMR: "0", WISH_DATA_DIR: join(directory, "data") } });
    try { return selectCombination(captureCombination(host.surfaceContext), {}); }
    finally { await host.dispose(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
