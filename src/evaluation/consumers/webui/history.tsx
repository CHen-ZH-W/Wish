import { useMemo } from "react";
import { useLanguage, useText } from "../../../apps/webui/client/i18n.js";
import { Icon, useSnapshot } from "../../../apps/webui/client/ui/primitives.js";
import { activeEvaluation, type EvaluationListItem } from "../../views.js";
import { evaluationStateText } from "./messages.js";
import type { EvaluationWorkspace } from "./model.js";

function HistoryRow({ row, selected, busy, open, remove }: {
  row: EvaluationListItem; selected?: boolean; busy: boolean; open: () => void; remove: () => void;
}) {
  const t = useText(), language = useLanguage(), labels = row.labels.join(" / ");
  const date = useMemo(() => new Date(row.created).toLocaleString(language, { dateStyle: "short", timeStyle: "medium" }), [language, row.created]);
  const suite = row.suite || t("未选题集", "No suite selected");
  const name = `${suite} · ${labels} · ${date}`;
  const status = evaluationStateText(row.status, t);
  return <div className="eval-history-row" data-selected={selected || undefined}>
    <button type="button" className="eval-history-open" aria-current={selected ? "page" : undefined}
      aria-label={`${name} · ${status}`} disabled={busy} onClick={open}>
      <span className="eval-history-heading"><b>{suite}</b><span className="eval-state" data-state={row.status}>{status}</span></span>
      <small>{labels} · {row.taskCount} {t("题", "tasks")} · <time dateTime={row.created}>{date}</time></small>
    </button>
    <button type="button" className="eval-history-delete" disabled={busy} aria-label={t(`删除评测记录「${name}」`, `Delete evaluation “${name}”`)}
      title={t("删除评测记录", "Delete evaluation")} onClick={() => {
        const warning = activeEvaluation(row.status) ? t(" 评测端会继续运行。要停止作业，请先在进度页选择“停止本组”。",
          " Remote jobs will keep running. To stop them, use “Stop group” on the progress page first.") : "";
        if (window.confirm(t(`从 Wish 评测历史中删除「${name}」？`, `Delete “${name}” from Wish evaluation history?`) + warning)) remove();
      }}><Icon name="close" /></button>
  </div>;
}

export function EvaluationHistory({ model }: { model: EvaluationWorkspace }) {
  const t = useText(), { history, drafts, action, refreshError } = useSnapshot(model);
  return <>{drafts.length > 0 && <section><h2>{t("草稿", "Drafts")}</h2><div className="eval-history">{drafts.map(row =>
    <HistoryRow key={row.id} row={row} busy={action !== null} open={() => void model.openDraft(row.id)} remove={() => void model.remove(row.id)} />)}</div></section>}
    <section><h2>{t("评测历史", "Evaluation history")}</h2>
    {history === null ? refreshError ? <button onClick={() => void model.refresh()}>{t("重新读取", "Try again")}</button> : <p>{t("读取中…", "Loading…")}</p>
      : !history.length ? <p className="eval-muted">{t("暂无评测记录。新建评测会复制当前 Wish 的插件配置。", "No evaluations yet. Start one from your current Wish plugin configuration.")}</p>
      : <div className="eval-history">{history.map(row => <HistoryRow key={row.id} row={row} busy={action !== null}
        open={() => void model.open(row.id)} remove={() => void model.remove(row.id)} />)}</div>}
  </section></>;
}

export function EvaluationSidebar({ model, navigate }: { model: EvaluationWorkspace; navigate: () => void }) {
  const t = useText(), { history, drafts, action, draft, run } = useSnapshot(model);
  const busy = action !== null, records = history ?? [];
  const active = records.filter(row => activeEvaluation(row.status));
  const recent = records.filter(row => !activeEvaluation(row.status)).slice(0, 5);
  function recordGroup(title: string, rows: EvaluationListItem[]) {
    return rows.length > 0 && <section className="eval-nav-group" aria-label={title}><h2>{title}</h2>
      {rows.map(row => <HistoryRow key={row.id} row={row} selected={run?.id === row.id || draft?.saved?.id === row.id} busy={busy}
        open={() => { if (row.status === "draft") void model.openDraft(row.id); else void model.open(row.id); navigate(); }} remove={() => void model.remove(row.id)} />)}
    </section>;
  }
  return <nav className="eval-navigation" aria-label={t("评测导航", "Evaluation navigation")}>
    <div className="panel-navigation">
      <button className={draft && !draft.saved ? "navigation-item selected" : "navigation-item"} aria-current={draft && !draft.saved ? "page" : undefined}
        disabled={busy} onClick={() => { void model.capture(); navigate(); }}><Icon name="plus" />
        {action === "capture" ? t("正在复制配置…", "Copying configuration…") : t("新建评测", "New evaluation")}</button>
      <button className={!draft && !run ? "navigation-item selected" : "navigation-item"} aria-current={!draft && !run ? "page" : undefined}
        disabled={busy} onClick={() => { model.showHistory(); navigate(); }}><Icon name="archive" />{t("评测历史", "Evaluation history")}</button>
    </div>
    {recordGroup(t("进行中", "In progress"), active)}
    {recordGroup(t("草稿", "Drafts"), drafts.slice(0, 5))}
    {recordGroup(t("最近评测", "Recent evaluations"), recent)}
  </nav>;
}
