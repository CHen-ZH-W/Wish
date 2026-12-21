import type { Context } from "@deepseek-ai/cordis";
import { configJson } from "../agent-profiles/composition.js";
import { formatModelReference, loadModelsConfiguration, resolveConfiguredModel } from "../models/config.js";
import { DEEPSEEK_RESPONSES_PROTOCOL } from "../models/providers/protocols.js";
import { SEARCH_PROVIDERS } from "../web/search-providers.js";

const gatewayModel = "deepseek/deepseek-flash";
const gatewayUrl = "https://wish-model-gateway:8443";

/** Derive the closed group from the frozen selection, never the live Host.
 * Children receive this same single-model catalogue via --models-config. */
export function closedBookModel(base: { model: string; configuration: Record<string, unknown>; credentials: readonly string[] }) {
  if (base.model !== gatewayModel || base.configuration.defaultModel !== gatewayModel || base.configuration.schemaVersion !== 1) return;
  let frozen;
  try { frozen = loadModelsConfiguration({ json: base.configuration }); }
  catch { return; } // An incompatible saved catalogue must not fall back to Host settings.
  const { ref, protocol, spec, auth, request, developerRoleMode } = resolveConfiguredModel(frozen, gatewayModel);
  if (protocol !== DEEPSEEK_RESPONSES_PROTOCOL || auth.type !== "bearer" || !base.credentials.includes(auth.apiKeyEnv) ||
      SEARCH_PROVIDERS.some(p => p.credentialReference === auth.apiKeyEnv)) return;

  // Per-model overrides otherwise take precedence over the gateway. Only the
  // selected Bearer credential is valid here, including on same-model retries.
  const { baseUrl: _url, auth: _auth, headers: _headers, request: _request, ...model } = spec;
  const provider = {
    id: ref.provider, protocol, baseUrl: gatewayUrl, auth, developerRoleMode,
    request: { ...request, extraBody: {} }, defaultModel: ref.model, models: [model],
  };
  return {
    configuration: { schemaVersion: 1, defaultModel: gatewayModel, providers: [provider], fallbackModels: [], maxRetries: frozen.maxRetries },
    credentials: [auth.apiKeyEnv],
  };
}

export async function freezeModel(ctx: Context) {
  const { models, dataDirectory } = await ctx.application.resolve();
  const live = ctx.models.open(models).configuredModel;
  const model = formatModelReference(live.getDefaultModel());
  const fallbackModels = live.getFallbackModels().map(formatModelReference).filter(ref => ref !== model);
  const used = new Set([model, ...fallbackModels]);
  const credentials = new Set<string>();
  const providers = models.providers.flatMap(provider => {
    const selected = provider.models.filter(m => used.has(provider.id + "/" + m.id)).map(m => {
      const ref = provider.id + "/" + m.id;
      const resolved = live.resolve(ref);
      if (resolved.auth.type !== "none") credentials.add(resolved.auth.apiKeyEnv);
      for (const header of Object.values(resolved.headers)) if (typeof header !== "string") credentials.add(header.fromEnv);
      return { ...m, contextWindowTokens: live.getContextWindowTokens(ref), defaultMaxOutputTokens: live.getDefaultMaxOutputTokens(ref) };
    });
    if (!selected.length) return [];
    return [{ ...provider, defaultModel: selected[0]!.id, models: selected }];
  });
  const configuration = configJson({ schemaVersion: 1, providers, defaultModel: model, fallbackModels, maxRetries: models.maxRetries }, "", true) as Record<string, unknown>;
  return { dataDirectory, model, configuration, credentials: [...credentials].sort() };
}
