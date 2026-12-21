import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import { entryListSchema } from "@deepseek-ai/cordis-plugin-include";
import { isJsExpr, type Entry, type EntryOptions } from "@deepseek-ai/cordis-plugin-loader";
import { configJson } from "../agent-profiles/composition.js";
import { AgentProfileError, digest } from "../agent-profiles/validation.js";
import { readManagedProfile } from "../boot/plugin-control/profile-input.js";
import { MODEL_TOOL_PLUGIN_CATALOG } from "../boot/plugin-catalog.js";
import { DEFAULT_PROTECTED_PATHS } from "../filesystem/providers/local.js";
import { webNames } from "./search.js";
import { assertKnowledgeScope, resources } from "./knowledge.js";
import type { EvaluationTask, EvaluationConfig } from "./protocol.js";
import type { PluginChoice, PluginFilterReason } from "./views.js";

export interface FrozenPlugin {
  id: string;
  name: string;
  enabled: boolean;
  configurable: boolean;
  config: Record<string, unknown>;
}
export interface Combination { plugins: FrozenPlugin[]; digest: string }
export interface SourcePlugin extends PluginChoice { filteredBy?: PluginFilterReason }

const yaml = createRequire(import.meta.url)("js-yaml") as { dump(input: unknown, opts: object): string };
const profilePath = fileURLToPath(new URL("../config/cordis.yml", import.meta.url));
// Harbor installs the snapshot under /opt/wish. Its private binaries must stay off the task's PATH.
const bundledTmux = fileURLToPath(new URL("../../.eval-bin/tmux", import.meta.url));
// These entries use the snapshot's own activation gates, including services needed by optional tools.
const trialInfrastructure = new Set(["cli", "evaluation", "timer", "web-search-settings"]);
const reviewTools = new Set(["tool-plan", "tool-tasks-update", "tool-workflow-start"]);
const planComponents = new Set([
  "plan-storage", "plan-mode-adapters", "plan-tool-guidance", "tasks-tool-guidance", "workflow-graph-scheduler",
  "skills-plan-controls", "memory-plan-controls", "tasks-plan-controls", "workflow-plan-controls",
]);
const hostOnly = /(?:webui|user-terminal|workspace-files|session-title|session-feature)|^(?:hmr|agent-profile-cli)$/u;
const toolAliases = new Set(Object.keys(MODEL_TOOL_PLUGIN_CATALOG));
const relocated = new Set(["directory", "dataDirectory", "rootDirectory", "socketPath", "launcherPath", "childExecutable", "childCliEntry", "userRoot", "configurationPath"]);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function template() { return readManagedProfile(profilePath).entries; }

function walk(rows: EntryOptions[], visit: (row: EntryOptions) => void) {
  for (const row of rows) {
    if (row.group && Array.isArray(row.config)) walk(row.config, visit);
    else visit(row);
  }
}

export function planExclusion(id: string): "human-review" | "plan-mode" | undefined {
  if (reviewTools.has(id)) return "human-review";
  if (planComponents.has(id)) return "plan-mode";
}

function exclusionReason(row: EntryOptions): PluginFilterReason | undefined {
  const plan = planExclusion(row.id);
  if (plan) return plan;
  const matches = (pattern: RegExp) => pattern.test(row.id) || pattern.test(row.name.slice(7));
  if (matches(/interactions?/u)) return "interaction";
  if (matches(/candidate|experiment/u)) return "local-experiment";
  const optedOut = (row as EntryOptions & { experiment?: string }).experiment?.includes("exclude");
  if (optedOut || matches(hostOnly)) {
    if (row.id === "tool-evaluation" || row.id.startsWith("evaluation-")) return "evaluation-host";
    return optedOut ? "plugin-policy" : "host";
  }
}

function configurable(row: EntryOptions) {
  return row.disabled !== undefined || toolAliases.has(row.name.replace(/^cordis:/u, "")) ||
    ["system-prompt-base", "system-prompt-context", "compaction-model-summary"].includes(row.id);
}

function resolved(entry: Entry, value: unknown): unknown {
  if (isJsExpr(value)) return entry.evaluate(value.__jsExpr);
  if (Array.isArray(value)) return value.map(x => resolved(entry, x));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolved(entry, child)]));
  return value;
}

function literal(value: unknown): void {
  if (Array.isArray(value)) value.forEach(literal);
  else if (object(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (["__jsExpr", "__proto__", "prototype", "constructor"].includes(key)) throw new Error("invalid_plugin_config");
      literal(child);
    }
  }
}

/** Copy the live Loader gates and their resolved settings, keyed by the shipped module identity. */
export function captureCombination(ctx: Context): Combination & { sourcePlugins: SourcePlugin[] } {
  const shipped = new Map<string, EntryOptions>();
  walk(template(), row => shipped.set(row.id, row));
  const entries = new Map([...ctx.root.loader.entries()].map(e => [e.id, e]));
  for (const entry of entries.values()) {
    if (entry.id === "include" || entry.options.group || entry.disabled) continue;
    const source = shipped.get(entry.options.id);
    if (!source || source.name !== entry.options.name) throw new AgentProfileError("evaluation_plugin_unavailable", "当前源码快照未收录运行中的插件 " + entry.id + "，请将该插件加入 Wish 构建后再复制。");
  }
  const plugins: FrozenPlugin[] = [];
  const sourcePlugins: SourcePlugin[] = [];
  for (const row of shipped.values()) {
    const entry = entries.get("include:" + row.id);
    const hostEnabled = !!entry && !entry.disabled;
    const runtime = trialInfrastructure.has(row.id);
    const excluded = exclusionReason(row);
    const adjustable = !runtime && !excluded && !!entry && configurable(row);
    sourcePlugins.push({ id: row.id, enabled: hostEnabled, configurable: adjustable, ...(hostEnabled && excluded && { filteredBy: excluded }) });
    if (runtime || excluded) continue;
    const raw = entry ? resolved(entry, entry.options.config) : {};
    const config = object(raw) ? { ...raw } : {};
    for (const key of relocated) delete config[key];
    if (row.id === "agents") delete config.permissionProfile;
    if (row.id === "models") delete config.configurationJson; // A resolved catalogue is frozen separately.
    const settings = configJson(config) as Record<string, unknown>;
    literal(settings);
    plugins.push({ id: row.id, name: row.name, enabled: hostEnabled, configurable: adjustable, config: settings });
  }
  return { plugins, digest: digest(plugins), sourcePlugins };
}

export function pluginChanges(base: Combination, raw: Record<string, unknown>) {
  const byId = new Map(base.plugins.map(plugin => [plugin.id, plugin]));
  const changes: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    const plugin = byId.get(key);
    if (!plugin?.configurable || typeof value !== "boolean") throw new Error("无效的插件选择：" + key);
    if (plugin.enabled !== value) changes[key] = value;
  }
  return changes;
}

export function selectCombination(base: Combination, raw: Record<string, unknown>): Combination {
  const changes = pluginChanges(base, raw);
  const plugins = base.plugins.map(p => ({ ...p, enabled: Object.hasOwn(changes, p.id) ? Boolean(changes[p.id]) : p.enabled }));
  return { plugins, digest: digest(plugins) };
}

/** Only the snapshot's own modules and child-process expressions may enter the Loader. */
function applyCombination(rows: EntryOptions[], value: unknown): void {
  if (!object(value) || !Array.isArray(value.plugins) || value.digest !== digest(value.plugins)) throw new Error("invalid_combination");
  const mapped = new Map<string, Record<string, unknown>>();
  for (const p of value.plugins) {
    if (!object(p) || typeof p.id !== "string" || mapped.has(p.id) || !object(p.config) ||
        typeof p.enabled !== "boolean") throw new Error("invalid_plugin");
    literal(p.config);
    mapped.set(p.id, p);
  }
  walk(rows, row => {
    if (trialInfrastructure.has(row.id)) return;
    const excluded = exclusionReason(row);
    if (excluded) {
      row.disabled = true;
      // Earlier snapshots included these slots in the wire format. Accept a matching disabled slot.
      const legacy = mapped.get(row.id);
      if (legacy && (excluded === "human-review" || excluded === "plan-mode")) {
        if (legacy.enabled || legacy.name !== row.name) throw new Error("invalid_combination");
        mapped.delete(row.id);
      }
      return;
    }
    const plugin = mapped.get(row.id);
    if (!plugin || plugin.name !== row.name) throw new Error("plugin_identity_mismatch");
    mapped.delete(row.id);
    const original = object(row.config) ? row.config : {};
    const config = { ...plugin.config as Record<string, unknown> };
    // Rebind Host filesystem/process locations and per-child credentials/policy to this trial.
    for (const key of relocated) {
      delete config[key];
      if (Object.hasOwn(original, key)) config[key] = original[key];
    }
    if (row.id === "models") row.config = original;
    else if (row.id === "agents") {
      for (const key of ["scopePresetJson", "availableTools", "allowedCapabilities", "childPresetsJson"]) {
        const expression = original[key];
        if (isJsExpr(expression)) config[key] = { __jsExpr: "launch.surface === 'cli' ? (" + expression.__jsExpr + ") : " + (JSON.stringify(config[key]) ?? "undefined") };
      }
      config.permissionProfile = original.permissionProfile;
      row.config = config;
    } else row.config = config;
    const enabledGate: unknown = !plugin.enabled ? true : isJsExpr(row.disabled)
      ? { __jsExpr: "launch.surface === 'cli' && (" + row.disabled.__jsExpr + ")" } : false;
    Object.assign(row, { disabled: enabledGate });
  });
  if (mapped.size) throw new Error("unknown_plugin");
}

/** Check a previous release's plugin identities against this release before offering a comparison. */
export function assertCompatibleCombination(combination: Combination) {
  applyCombination(template(), combination);
}

export function trialProfile(combination: EvaluationConfig["combination"], privatePaths: readonly string[],
  environment: "local" | "task-container" = "local", taskServices: readonly string[] = [],
  runtime: Pick<EvaluationConfig, "knowledge" | "search"> = {}, clock?: Pick<EvaluationTask, "deadline_at" | "time_limit_sec">): string {
  const rows = template();
  applyCombination(rows, combination);
  if (clock?.deadline_at) {
    const app = rows.find(row => row.id === "app");
    if (!Array.isArray(app?.config)) throw new Error("Missing evaluation app");
    app.config.push({ id: "evaluation-deadline", name: "cordis:evaluation-deadline",
      config: { deadline_at: clock.deadline_at, ...(clock.time_limit_sec && { time_limit_sec: clock.time_limit_sec }) } });
  }
  const knowledge = runtime.knowledge ?? resources([], { kind: "empty" });
  assertKnowledgeScope(knowledge, combination as Combination);
  const shareMemory = (combination as Combination).plugins.some(p => p.id === "memory-subagent-resources" && p.enabled);
  walk(rows, row => {
    // Bind sealed providers even for an empty control group. Never discover
    // packages in the problem workspace or open a writable Memory library.
    if (row.id === "skills-local") {
      row.name = "cordis:skills-evaluation";
      row.config = { resourcesJson: JSON.stringify(resources(knowledge.skills.packages, { kind: "empty" })), mode: "sealed" };
    }
    if (row.id === "memory-storage") {
      row.name = "cordis:memory-evaluation";
      row.config = { resourcesJson: JSON.stringify(resources([], knowledge.memory)), readOnly: true };
    }
    if (row.id.startsWith("memory-") && isJsExpr(row.disabled)) {
      // A sealed child needs no live host-library reference. Keep all other scope gates.
      if (shareMemory) row.disabled.__jsExpr = row.disabled.__jsExpr.replace("!!launch.environment.WISH_CHILD_RESOURCES_FILE", "true");
      else row.disabled.__jsExpr = "launch.surface === 'cli'";
    }
    if (row.id === "web-search-settings" && runtime.search) row.config = { frozenJson: JSON.stringify(runtime.search) };
    if (webNames.has(row.id) && isJsExpr(row.disabled)) {
      row.disabled = false; // Child inherits the validated selection. Tool and capability scopes still apply.
    }
    // Only the trusted entrypoint selects providers, after all wire identities have been checked.
    if (environment === "task-container") {
      // Both tmux_start and CLI subagents use this provider, including in the inherited child profile.
      if (row.id === "tmux-local") {
        row.config = { ...(object(row.config) ? row.config : {}), executable: bundledTmux, forceUtf8: true };
      }
      if (row.id === "shell-linux-native") row.name = "cordis:shell-task-container";
      if (row.id === "filesystem-local") row.name = "cordis:filesystem-task-container";
      if (row.id === "web-fetch-http") {
        row.name = "cordis:web-fetch-task-container";
        row.config = { ...(object(row.config) ? row.config : {}), taskServices: [...taskServices] };
      }
    }
    if (row.id !== "filesystem-local") return;
    const config = object(row.config) ? row.config : {};
    const configured = Array.isArray(config.protectedPaths) ? config.protectedPaths : [];
    row.config = { ...config, protectedPaths: [...new Set([...DEFAULT_PROTECTED_PATHS, ...configured, ...privatePaths])] };
  });
  return yaml.dump(rows, { schema: entryListSchema, noRefs: true });
}
