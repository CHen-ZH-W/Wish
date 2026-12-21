import type { Context } from "@deepseek-ai/cordis";
import { useState } from "react";
import type {} from "../../../apps/webui/client/plugins.js";
import { useLanguage, useText } from "../../../apps/webui/client/i18n.js";
import { ErrorNotice, readableError, useSnapshot } from "../../../apps/webui/client/ui/primitives.js";

function PlanCard({ ctx, sessionId }: { ctx: Context; sessionId: string }) {
  const state = useSnapshot(ctx.wishFeatures);
  const language = useLanguage(), t = useText();
  const view = state.sessionId === sessionId ? state.views.find(item => item.key === "plan") : undefined;
  const [feedback, setFeedback] = useState({ id: "", text: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!view) return <ErrorNotice text={error} />;
  const id = String(view.token.reviewId);
  const text = id === feedback.id ? feedback.text : "";
  const pending = view.actions.some(action => action.name === "approve");
  const plan = view.data as { markdown: string; feedback: string; graph?: { version: number; digest: string } } | undefined;
  const graph = plan?.graph;
  const tasks = graph && state.views.find(item => item.key === "tasks" && item.token.version === graph.version && item.token.digest === graph.digest);
  const disabled = !state.available || state.pending || busy;
  async function act(action: string, execute = false) {
    if (!view || disabled) return;
    setBusy(true);
    setError(null);
    let decided = false;
    try {
      await ctx.wishFeatures.act(sessionId, view, action, action === "keep-planning" ? text.trim() : "");
      decided = true;
      if (execute) {
        const version = String(view.token.expectedPlanVersion);
        await ctx.wishSession.send(t(
          `请读取并执行我已批准的第 ${version} 版计划（评审 ${id}）。如版本已变化，请先确认。`,
          `Read and implement the approved plan v${version} (review ${id}). Confirm first if the version changed.`), "queue", sessionId);
      } else if (action === "keep-planning") {
        await ctx.wishSession.send(text.trim(), "queue", sessionId);
      }
    } catch (cause) {
      const message = readableError(cause instanceof Error ? cause.message : String(cause));
      setError(decided ? t("决定已保存，请检查会话是否收到后续请求。", "Decision saved. Check whether the follow-up arrived.") + " " + message : message);
    } finally { setBusy(false); }
  }
  return <section className="conversation-card plan-card">
    <header><strong>{language === "en-US" ? view.titleEn : view.title}</strong>
      {typeof view.token.expectedPlanVersion === "number" && <small>v{view.token.expectedPlanVersion}</small>}</header>
    {view.text && <div className="plan-text">{plan?.markdown ?? view.text}</div>}
    {plan?.feedback && <p>{plan.feedback}</p>}
    {graph && <details><summary>{t("绑定的任务图", "Attached graph")} v{graph.version}</summary>
      <div className="plan-text">{tasks?.text ?? t("无法读取此版本的任务图。", "Graph unavailable.")}</div>
    </details>}
    {pending && <textarea disabled={disabled} rows={2} value={text} aria-label={t("修改意见", "Feedback")}
      placeholder={t("需要调整时，写下修改意见", "Describe any requested changes")}
      onChange={event => setFeedback({ id, text: event.target.value })} />}
    <div className="plan-actions">
      {pending && <button className="primary" disabled={disabled || (!!graph && !tasks) || !!text.trim()} onClick={() => void act("approve", true)}>
        {t("批准并执行", "Approve and run")}</button>}
      {view.actions.map(action => <button key={action.name} disabled={disabled || (!!action.feedback && !text.trim()) || (action.name === "approve" && ((!!graph && !tasks) || !!text.trim()))}
        onClick={() => void act(action.name)}>{language === "en-US" ? action.labelEn ?? action.label : action.label}</button>)}
    </div>
    <ErrorNotice text={error} />
  </section>;
}

export const PlanClientUi = {
  name: "ui-plan",
  inject: ["wishFeatures", "wishSession", "wishUiSlots"],
  apply(ctx: Context) {
    ctx.effect(() => ctx.wishUiSlots.conversationCard({
      id: "plan", order: 5,
      View: ({ sessionId }) => <PlanCard key={sessionId} ctx={ctx} sessionId={sessionId} />,
    }));
  },
};
