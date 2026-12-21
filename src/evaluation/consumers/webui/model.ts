import { ClientApiError, type ClientConnection } from "../../../apps/webui/client/connection.js";
import { SnapshotStore } from "../../../apps/webui/client/model/store.js";
import { activeEvaluation, evaluationListItem, type EvaluationActivity, type EvaluationCatalog, type EvaluationDraft, type EvaluationListItem, type EvaluationRun, type EvaluationSelection, type PluginChoice } from "../../views.js";

const control = "/api/controls/evaluation/default";
const query = "/api/queries/evaluation/default";
type Action = "capture" | "open" | "save" | "submit" | "retry" | "delete" | "cancelGroup";
interface WorkspaceState {
  history: EvaluationListItem[] | null;
  drafts: EvaluationListItem[];
  draft: EvaluationDraft | null;
  editorKey: number;
  run: EvaluationRun | null;
  action: Action | null;
  error: string;
  refreshError: string;
  draftConflict: boolean;
}

export class EvaluationWorkspace extends SnapshotStore<WorkspaceState> {
  private revision = 0;
  private submissionId = "";
  private reading: { revision: number; partial: boolean; promise: Promise<void> } | undefined;

  constructor(private readonly connection: ClientConnection) {
    super({ history: null, drafts: [], draft: null, editorKey: 0, run: null, action: null, error: "", refreshError: "", draftConflict: false });
  }

  private async request<T>(path: string, body: unknown): Promise<T> {
    return (await this.connection.request<{ value: T }>(path, body)).value;
  }
  private update(change: Partial<WorkspaceState>) { this.publish({ ...this.getSnapshot(), ...change }); }
  catalog() { return this.request<EvaluationCatalog>(query, { action: "catalog" }); }
  plugins(id: string) { return this.request<PluginChoice[]>(query, { action: "plugins", id }); }
  trace(id: string, job: string, task: string, offset: number) {
    return this.request<import("../../views.js").TracePage>(query, { action: "trace", id, job, task, offset });
  }

  refresh(onlyActive = false): Promise<void> {
    const { action, run, draft, history } = this.getSnapshot();
    if (action) return Promise.resolve();
    const revision = this.revision;
    if (this.reading?.revision === revision) {
      if (!onlyActive && this.reading.partial) return this.reading.promise.then(() => this.refresh());
      return this.reading.promise;
    }
    // Fast polls refresh only known active records. Focus, actions and the slower
    // discovery timer still reconcile the full list, including other Hosts' edits.
    const ids = onlyActive && history ? new Set(history.filter(item => activeEvaluation(item.status)).map(item => item.id)) : undefined;
    if (ids && run && activeEvaluation(evaluationListItem(run).status)) ids.add(run.id);
    if (ids && !ids.size) return Promise.resolve();
    const promise = this.request<EvaluationActivity>(query, { action: "activity", id: run?.id ?? draft?.saved?.id, ...(ids && { ids: [...ids] }) })
      .then(activity => {
        if (revision !== this.revision) return;
        if (ids && history) {
          const changes = new Map(activity.history.map(item => [item.id, item]));
          this.update({ history: history.flatMap(item => ids.has(item.id) ? changes.get(item.id) ?? [] : item),
            ...(run && ids.has(run.id) && { run: activity.run }), refreshError: "" });
        } else this.update({ ...activity, ...(draft?.saved && activity.run && { draft: null, draftConflict: false, error: "" }), refreshError: "" });
      }).catch((error: unknown) => {
        if (revision === this.revision) this.update({ refreshError: error instanceof Error ? error.message : String(error) });
      }).finally(() => { if (this.reading?.revision === revision) this.reading = undefined; });
    this.reading = { revision, partial: !!ids, promise };
    return promise;
  }

  private async act(action: Action, work: () => Promise<void>) {
    if (this.getSnapshot().action) return;
    this.revision++;
    this.update({ action, error: "", refreshError: "", draftConflict: false });
    try { await work(); }
    catch (error) {
      if (error instanceof ClientApiError && error.code === "evaluation_missing") {
        this.update({ draft: null, run: null });
      }
      this.update({ error: error instanceof Error ? error.message : String(error), draftConflict: error instanceof ClientApiError && error.code === "evaluation_draft_changed" });
    } finally {
      this.update({ action: null });
      void this.refresh();
    }
  }

  showHistory() {
    if (this.getSnapshot().action) return;
    this.revision++;
    this.update({ draft: null, run: null, error: "" });
    void this.refresh();
  }

  capture() {
    const current = this.getSnapshot().draft;
    if (current && !current.saved) return;
    return this.act("capture", async () => {
      const draft = await this.request<EvaluationDraft>(control, { action: "capture" });
      this.submissionId = crypto.randomUUID();
      this.update({ draft, run: null, editorKey: this.getSnapshot().editorKey + 1 });
    });
  }

  private showRun(run: EvaluationRun) {
    const item = evaluationListItem(run), { history, drafts } = this.getSnapshot();
    this.update({ run, draft: null, drafts: drafts.filter(d => d.id !== run.id), history: history && (history.some(i => i.id === run.id)
      ? history.map(i => i.id === run.id ? item : i) : [item, ...history]) });
  }

  open(id: string) {
    if (this.getSnapshot().run?.id === id) return;
    return this.act("open", async () => this.showRun(await this.request<EvaluationRun>(query, { id })));
  }
  openDraft(id: string) {
    return this.act("open", async () => {
      const draft = await this.request<EvaluationDraft>(query, { action: "draft", id });
      this.submissionId = id;
      this.update({ draft, run: null, editorKey: this.getSnapshot().editorKey + 1 });
    });
  }
  save(selection: EvaluationSelection) {
    const { draft } = this.getSnapshot();
    if (draft) return this.act("save", async () => {
      const saved = await this.request<EvaluationDraft>(control, { action: "saveDraft", id: this.submissionId, base: draft.id, revision: draft.saved?.revision ?? 0, ...selection });
      this.update({ draft: saved });
    });
  }
  submit(selection: EvaluationSelection) {
    const { draft } = this.getSnapshot();
    if (draft) return this.act("submit", async () => this.showRun(await this.request<EvaluationRun>(control,
      { action: "submit", id: this.submissionId, base: draft.id, revision: draft.saved?.revision, ...selection })));
  }
  reproduce(id: string, options?: { job: string } | { currentWish: true }) {
    return this.act("open", async () => {
      const body = options && "currentWish" in options ? { action: "compare", id } : { action: "reproduce", id, job: options?.job };
      const draft = await this.request<EvaluationDraft>(control, body);
      this.submissionId = draft.saved!.id;
      this.update({ draft, run: null, editorKey: this.getSnapshot().editorKey + 1 });
    });
  }
  retry(id: string) {
    return this.act("retry", async () => this.showRun(await this.request<EvaluationRun>(control, { action: "retry", id })));
  }
  cancelGroup(id: string, job: string) {
    return this.act("cancelGroup", async () => this.showRun(await this.request<EvaluationRun>(control, { action: "cancelGroup", id, job })));
  }
  remove(id: string) {
    return this.act("delete", async () => {
      await this.request(control, { action: "delete", id });
      const { history, drafts, draft, run } = this.getSnapshot();
      this.update({ history: history?.filter(item => item.id !== id) ?? null, drafts: drafts.filter(d => d.id !== id),
        draft: draft?.saved?.id === id ? null : draft, run: run?.id === id ? null : run });
    });
  }
}
