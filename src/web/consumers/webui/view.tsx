import { useState } from "react";
import { ErrorNotice, readableError, useSnapshot } from "../../../apps/webui/client/ui/primitives.js";
import { useText } from "../../../apps/webui/client/i18n.js";
import type { CredentialStatus } from "../../../credentials/types.js";
import { SectionEditor } from "../../../settings/consumers/webui/view.js";
import { settingOptionLabel, settingOptionValue } from "../../../settings/types.js";
import { searchProvider, type SearchProviderDefinition } from "../../search-providers.js";
import type { WebSearchSettingsModel } from "./model.js";

const fieldLabels: Readonly<Record<string, string>> = {
  "max-results": "Maximum results", "timeout-seconds": "Request timeout (seconds)",
  "max-response-bytes": "Maximum response size (bytes)",
};

export function WebSearchSettingsPage({ model }: { model: WebSearchSettingsModel }) {
  const t = useText();
  const state = useSnapshot(model), settings = useSnapshot(model.settings), management = useSnapshot(model.management), connection = useSnapshot(model.connection);
  const entries = management.data?.inspection.entries ?? [];
  const active = entries.some(entry => entry.id === "include:web-search" && entry.phase === "active");
  const selection = model.selection;
  const providerField = selection?.fields.find(field => field.key === "provider");
  const options = providerField?.type === "enum" ? providerField.options : [];
  const service = searchProvider(selection?.value.provider);
  const section = service && settings.sections.find(view => view.namespace === `web-search-${service.id}`);
  const credential = state.credentials.find(item => item.reference === service?.credentialReference);
  const pending = state.pending || settings.pending || management.pending;
  const disabled = pending || !connection.online || !settings.writable;
  const tool = entries.find(entry => entry.id === "include:tool-web-search");
  const enabled = active && tool?.phase === "active";
  const configured = credential?.configured === true;
  const running = enabled && configured;
  const target = "include:web-search";
  const canEnable = management.data?.writable && management.data.status === "ready" && [target, "include:tool-web-search"].every(id =>
    entries.some(entry => entry.id === id && entry.enabled === true) || management.data?.controls[id]?.canEnable);
  const canDisable = management.data?.writable && management.data.status === "ready" && entries.some(entry =>
    [target, "include:tool-web-search"].includes(entry.id) && management.data?.controls[entry.id]?.canDisable);
  return <section className="settings-page">
    <header className="page-heading"><h1>{t("网页搜索", "Web search")}</h1></header>
    <ErrorNotice text={state.error || settings.error || management.error ? readableError(state.error ?? settings.error ?? management.error!) : null} />
    <section className="settings-section">
      <header className="section-heading"><h2>{t("搜索服务", "Search service")}</h2><span role="status">
        {enabled && service ? `${service.name} · ` : ""}{enabled ? (running ? t("运行中", "Running") : t("待配置", "Needs configuration")) : t("未运行", "Not running")}
      </span></header>
      {enabled && service && !configured ? <p className="notice warning">{t(`请填写 ${service.name} 搜索 API 密钥。保存后即可搜索，无需重启。`, `Enter the ${service.label} key. Saving enables search without a restart.`)}</p> : null}
      <div className="setting-row"><label htmlFor="web-search-provider">{t("服务提供方", "Provider")}</label><div className="setting-input">
        <select id="web-search-provider" value={String(selection?.value.provider ?? "")} disabled={disabled || !options.length}
          onChange={event => { void model.selectProvider(event.currentTarget.value).catch(() => {}); }}>
          {options.map(option => <option key={settingOptionValue(option)} value={settingOptionValue(option)}>{settingOptionLabel(option)}</option>)}
        </select>
      </div></div>
      {service && <SearchCredential key={service.id} service={service} credential={credential} disabled={disabled} model={model} />}
      <footer className="setting-row">{pending ? <p className="muted" role="status">{t("正在应用…", "Applying…")}</p> : null}<div className="setting-input">
        <button disabled={disabled || !service || !canEnable || running} onClick={() => { void model.enable().catch(() => {}); }}>{t("启用搜索", "Enable search")}</button>
        <button disabled={disabled || !canDisable} onClick={() => { void model.disable().catch(() => {}); }}>{t("停用搜索", "Disable search")}</button>
      </div></footer>
    </section>
    {section ? <SectionEditor key={section.namespace} view={{ ...section, fields: section.fields.map(field => ({ ...field, label: t(field.label, fieldLabels[field.key] ?? field.label) })) }} writable={!disabled} pending={pending} save={model.settings.save} /> : <p>{t("正在读取搜索配置…", "Loading search configuration…")}</p>}
  </section>;
}

function SearchCredential({ service, credential, disabled, model }: {
  service: SearchProviderDefinition; credential: CredentialStatus | undefined; disabled: boolean; model: WebSearchSettingsModel;
}) {
  const t = useText(), [key, setKey] = useState("");
  const save = (value: string | null) => {
    setKey("");
    void model.credential(service, value).catch(() => {});
  };
  return <div className="setting-row"><div><label htmlFor="search-api-key">{t(`${service.name} 搜索 API 密钥`, `${service.label} key`)}</label>
    {credential?.source === "environment" ? <p className="muted">{t("由启动环境提供，页面只读。", "Provided by the startup environment; read-only here.")}</p> : null}
  </div><div className="setting-input credential-input">
    <input id="search-api-key" type="password" autoComplete="new-password" spellCheck={false} value={key} onChange={event => setKey(event.target.value)}
      onBlur={() => { if (key.trim()) save(key); }} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
      disabled={disabled || !credential?.writable} placeholder={credential?.configured ? t("已配置；输入新值可替换", "Configured; enter a replacement") : t("输入 API 密钥", "Enter API key")} />
    {credential?.source === "stored" ? <button className="quiet-action" disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => save(null)}>{t("清除", "Clear")}</button> : null}
  </div></div>;
}
