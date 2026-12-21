import type { ClientConnection } from "../../../apps/webui/client/connection.js";
import type { PluginManagementModel } from "../../../apps/webui/client/model/management.js";
import { RefreshQueue, SnapshotStore } from "../../../apps/webui/client/model/store.js";
import type { CredentialStatus } from "../../../credentials/types.js";
import type { SettingsClientModel } from "../../../settings/consumers/webui/model.js";
import { SEARCH_PROVIDERS, searchProvider, type SearchProviderDefinition } from "../../search-providers.js";

const credentialReferences = SEARCH_PROVIDERS.map(service => service.credentialReference);
const provider = "include:web-search";
const tool = "include:tool-web-search";
interface SearchSettingsSnapshot { readonly credentials: readonly CredentialStatus[]; readonly pending: boolean; readonly error: string | null }

/** Configuration writes and lifecycle commands keep their existing Host owners. */
export class WebSearchSettingsModel extends SnapshotStore<SearchSettingsSnapshot> {
  private readonly refreshQueue: RefreshQueue;
  private readonly unsubscribe: () => void;
  private closed = false;
  constructor(readonly settings: SettingsClientModel, readonly management: PluginManagementModel, readonly connection: ClientConnection) {
    super({ credentials: [], pending: false, error: null });
    this.refreshQueue = new RefreshQueue(async current => {
      try {
        const { credentials } = await connection.request<{ credentials: CredentialStatus[] }>("/api/management/credentials/describe", { references: credentialReferences });
        if (current()) this.publish({ ...this.getSnapshot(), credentials });
      } catch (error) {
        if (current()) this.publish({ ...this.getSnapshot(), credentials: [], error: message(error) });
      }
    });
    this.unsubscribe = connection.onInvalidation(() => { void this.refreshQueue.request(); });
    void this.refreshQueue.request();
  }

  get selection() { return this.settings.getSnapshot().sections.find(section => section.namespace === "web-search"); }

  selectProvider = (id: string): Promise<void> => this.run(async () => {
    const selection = this.selection;
    if (!selection || !searchProvider(id)) throw new Error("搜索配置当前不可用");
    await this.settings.save(selection, { ...selection.user, provider: id });
  });

  credential = (service: SearchProviderDefinition, value: string | null): Promise<void> => this.run(async () => {
    const result = await this.connection.request<{ credential: CredentialStatus }>(
      `/api/management/credentials/${value === null ? "delete" : "set"}`,
      { reference: service.credentialReference, ...(value === null ? {} : { value }) });
    if (!this.closed) {
      const state = this.getSnapshot();
      this.publish({ ...state, credentials: [...state.credentials.filter(item => item.reference !== service.credentialReference), result.credential] });
    }
  });

  enable = (): Promise<void> => this.run(async () => {
    const service = searchProvider(this.selection?.value.provider);
    if (!service || !this.settings.getSnapshot().sections.some(view => view.namespace === `web-search-${service.id}`)) throw new Error("搜索配置当前不可用");
    await this.refreshQueue.request();
    if (!this.getSnapshot().credentials.some(item => item.reference === service.credentialReference && item.configured)) throw new Error(`请先配置 ${service.name} 搜索 API 密钥`);
    await this.management.refresh();
    const missing = this.entries().filter(entry => [provider, tool].includes(entry.id) && entry.enabled !== true).map(entry => entry.id);
    if (missing.length) await this.change(missing, "enabled");
    const entries = this.entries();
    if (![provider, tool].every(target => entries.some(entry => entry.id === target && entry.phase === "active"))) {
      throw new Error("搜索尚未运行，请查看插件状态");
    }
  });

  disable = (): Promise<void> => this.run(async () => {
    await this.management.refresh();
    const ids = this.entries().filter(entry => [provider, tool].includes(entry.id) && entry.enabled === true).map(entry => entry.id);
    if (ids.length) await this.change(ids, "disabled");
  });

  private entries() { return this.management.getSnapshot().data?.inspection.entries ?? []; }
  private async change(ids: readonly string[], preference: "enabled" | "disabled"): Promise<void> {
    const data = this.management.getSnapshot().data;
    if (this.closed || !data) throw new Error("management_unavailable");
    await this.management.change([...ids].sort(), preference, { revision: data.revision, instanceId: data.inspection.instanceId });
  }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.closed || this.getSnapshot().pending || this.settings.getSnapshot().pending || !this.connection.getSnapshot().online) throw new Error("搜索设置当前不可写");
    this.publish({ ...this.getSnapshot(), pending: true, error: null });
    try { await action(); }
    catch (error) { if (!this.closed) this.publish({ ...this.getSnapshot(), error: message(error) }); throw error; }
    finally { if (!this.closed) this.publish({ ...this.getSnapshot(), pending: false }); }
  }
  close(): void { this.closed = true; this.refreshQueue.close(); this.unsubscribe(); }
}
function message(error: unknown): string { return error instanceof Error ? error.message : "搜索设置修改失败"; }
