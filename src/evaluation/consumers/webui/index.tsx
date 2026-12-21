import type { Context } from "@deepseek-ai/cordis";
import { useContext, useEffect, useState } from "react";
import { useText } from "../../../apps/webui/client/i18n.js";
import { Icon, useSnapshot } from "../../../apps/webui/client/ui/primitives.js";
import { SnapshotVisibility } from "../../../apps/webui/client/ui/snapshot-visibility.js";
import { activeEvaluation, evaluationStatus, type EvaluationCatalog } from "../../views.js";
import { DraftEditor } from "./draft.js";
import { EvaluationHistory, EvaluationSidebar } from "./history.js";
import { evaluationErrorText } from "./messages.js";
import { EvaluationWorkspace } from "./model.js";
import { Results } from "./results.js";

function EvaluationPage({ model }: { model: EvaluationWorkspace }) {
  const t = useText(), visible = useContext(SnapshotVisibility);
  const { history, run, draft, editorKey, action, error, refreshError, draftConflict } = useSnapshot(model);
  const [discovery, setDiscovery] = useState<EvaluationCatalog | "checking" | "unavailable">("checking");
  const catalog = typeof discovery === "object" ? discovery : null;
  const busy = action !== null;
  const currentActive = !!run && activeEvaluation(evaluationStatus(run.groups));
  const tracking = currentActive || !!history?.some(row => activeEvaluation(row.status));
  useEffect(() => {
    if (!visible) return;
    let current = true, pending = false;
    async function checkConnection() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const value = await model.catalog();
        if (current) setDiscovery(value);
      } catch {
        if (current) setDiscovery("unavailable");
      } finally { pending = false; }
    }
    function refresh() {
      if (!document.hidden) { void model.refresh(); void checkConnection(); }
    }
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [visible, model]);
  useEffect(() => {
    if (!visible || !tracking) return;
    let current = true;
    async function poll() {
      if (!document.hidden) await model.refresh(true);
      if (current) timer = window.setTimeout(poll, 2500);
    }
    let timer = window.setTimeout(poll, 700);
    return () => { current = false; window.clearTimeout(timer); };
  }, [visible, tracking, model]);
  const connectionText = discovery === "checking" ? t("正在检查评测端连接…", "Checking evaluation service connection…")
    : discovery === "unavailable" ? t("无法获取评测端连接状态", "Evaluation service status unavailable")
    : discovery.connected ? t("评测端已连接", "Evaluation service connected") : t("评测端未连接", "Evaluation service disconnected");
  const title = draft?.saved ? t("评测草稿", "Evaluation draft") : draft ? t("新建评测", "New evaluation") : currentActive ? t("评测进度", "Evaluation progress")
    : run ? t("评测结果", "Evaluation results") : t("评测", "Evaluation");
  const issue = error || refreshError;
  return <section key={draft ? "draft" : run?.id ?? "history"} className="feature-page eval-page">
    <header className="feature-page-header"><div className="eval-heading"><h1>{title}</h1>
      <small role="status" className="eval-connection" data-connected={catalog?.connected}>{connectionText}</small></div>
      {draft || run ? <button className="eval-header-action" disabled={busy} onClick={() => model.showHistory()}>{t("返回评测历史", "Back to history")}</button>
        : <button className="primary eval-header-action" disabled={busy} onClick={() => void model.capture()}><Icon name="plus" />
          {action === "capture" ? t("正在复制配置…", "Copying configuration…") : t("新建评测", "New evaluation")}</button>}
    </header>
    {issue && <p role="alert" className="eval-error">{evaluationErrorText(issue, t)}</p>}
    {draftConflict && draft?.saved && <button disabled={busy} onClick={() => void model.openDraft(draft.saved!.id)}>{t("重新载入草稿", "Reload draft")}</button>}
    {draft ? <DraftEditor key={editorKey} draft={draft} catalog={catalog} busy={busy}
      submitting={action === "submit"} save={selection => void model.save(selection)} submit={selection => void model.submit(selection)} />
      : run ? <Results key={run.id} model={model} run={run} original={() => model.plugins(run.id)} busy={busy} retrying={action === "retry"}
        retry={() => void model.retry(run.id)} cancelGroup={job => void model.cancelGroup(run.id, job)} />
      : <EvaluationHistory model={model} />}
  </section>;
}

export const EvaluationClientUi = {
  name: "ui-evaluation", inject: ["wishUiSlots", "wishConnection"],
  apply(ctx: Context) {
    const model = new EvaluationWorkspace(ctx.wishConnection), slots = ctx.wishUiSlots;
    ctx.effect(() => slots.panel({ id: "evaluation", label: "评测", labelEn: "Evaluation", area: "workspace", navigation: "rail", railPosition: "end", preserveState: true,
      Icon: () => <Icon name="clipboard-check" />, Sidebar: () => <EvaluationSidebar model={model} navigate={() => slots.openPanel("evaluation")} />,
      View: () => <EvaluationPage model={model} /> }), "Evaluation UI contribution");
  },
};
