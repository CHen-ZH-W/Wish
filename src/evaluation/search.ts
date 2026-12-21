import { searchProvider } from "../web/search-providers.js";
import type { WebSearchSettings } from "../web/settings.js";
import type { Combination } from "./composition.js";
import type { GroupChoice, PluginChoice } from "./views.js";

export const webPluginPairs = [
  { provider: "web-search", tool: "tool-web-search", serviceName: ["网页搜索服务", "Web search provider"], toolName: ["网页搜索工具", "Web search tool"] },
  { provider: "web-fetch-http", tool: "tool-web-fetch", serviceName: ["网页抓取服务", "Web fetch provider"], toolName: ["网页抓取工具", "Web fetch tool"] },
] as const;
export const webNames = new Map<string, readonly [string, string]>(webPluginPairs.flatMap(pair => [
  [pair.provider, pair.serviceName] as const, [pair.tool, pair.toolName] as const,
]));

/** Keep the user's online overrides in the draft. Only the effective switches go to the trial. */
export function effectiveChanges(plugins: readonly PluginChoice[], group: GroupChoice) {
  if (group.network !== "closed-book") return group.changes;
  const changes = { ...group.changes };
  for (const plugin of plugins) {
    if (!webNames.has(plugin.id)) continue;
    if (plugin.enabled) changes[plugin.id] = false;
    else delete changes[plugin.id];
  }
  return changes;
}

export type SearchSettings = ReturnType<WebSearchSettings["current"]>;
export function parseSearch(input: unknown): SearchSettings {
  const value = input as SearchSettings;
  const provider = searchProvider(value?.provider);
  if (!provider || !Number.isSafeInteger(value.maxResults) || value.maxResults < 1 || value.maxResults > provider.maxResults ||
      !Number.isFinite(value.timeoutSeconds) || value.timeoutSeconds < 1 || value.timeoutSeconds > 300 ||
      !Number.isSafeInteger(value.maxResponseBytes) || value.maxResponseBytes < 1 || value.maxResponseBytes > 20000000) {
    throw new Error("Invalid evaluation search settings");
  }
  return { provider: provider.id, maxResults: value.maxResults, timeoutSeconds: value.timeoutSeconds, maxResponseBytes: value.maxResponseBytes };
}

export function usesSearch(combination: Combination) {
  return ["web-search", "tool-web-search"].every(id => combination.plugins.some(p => p.id === id && p.enabled));
}
