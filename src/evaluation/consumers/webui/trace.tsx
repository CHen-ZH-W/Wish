import { useEffect, useRef, useState } from "react";
import { useText } from "../../../apps/webui/client/i18n.js";
import { MarkdownContent } from "../../../apps/webui/client/ui/markdown.js";
import { GenericToolDetails } from "../../../apps/webui/client/ui/tool.js";
import type { TracePage, TraceRow } from "../../views.js";
import { evaluationErrorText, evaluationStateText } from "./messages.js";
import type { EvaluationWorkspace } from "./model.js";

export interface Selection { job: string; task: string; label: string }
const text = (value: unknown) => typeof value === "string" ? value : "";
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const format = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2);

function RawRecord({ row }: { row: TraceRow }) {
  const t = useText();
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("查看原始记录", "View raw record")}</summary>
    {open && <pre>{format(row)}</pre>}
  </details>;
}

function RecordView({ row }: { row: TraceRow }) {
  const t = useText();
  const [expanded, setExpanded] = useState(false);
  const d = row.data, message = object(d.message), result = object(d.result);
  const calls = Array.isArray(message.toolCalls) ? message.toolCalls.map(object) : [];
  const agent = row.childId ? t("子 Agent", "Child") + " · " + (row.role || row.childId) : t("主 Agent", "Main");
  const step = text(d.stepId);
  const title = {
    start: t("开始执行", "Execution started"),
    message: message.role === "assistant" ? ["Wish", ...calls.map(c => text(c.name))].join(" · ")
      : message.role === "tool" ? t("工具返回消息", "Tool message") : d.inputSource === "continuation" ? t("内部续轮", "Continuation") : t("任务输入", "Task input"),
    checkpoint: t("上下文压缩", "Context checkpoint"),
    tool: text(result.toolName) + " · " + (result.ok ? t("已完成", "Completed") : t("失败", "Failed")),
    output: t("原始输出", "Original output"),
    child: t("子任务", "Child task") + " · " + evaluationStateText(text(d.status), t),
    attempt: t("模型请求", "Model request") + " · " + evaluationStateText(text(d.status), t),
    lifecycle: text(d.type) + (d.toolName ? " · " + text(d.toolName) : ""),
    prompt: t("系统提示词与运行状态", "System prompt and runtime state"),
    gap: t("记录不完整", "Missing data") + " · " + text(d.code),
    part: t("长记录分段", "Record segment") + " · " + text(d.source) + " " + Number(d.part) + "/" + Number(d.total),
    end: t("执行结束", "Execution finished") + " · " + evaluationStateText(text(d.status), t),
  }[row.kind];
  const error = row.kind === "gap" || result.ok === false || d.status === "failed" || text(d.type).endsWith(".failed");
  const content = text(message.content);
  return <details className="eval-trace-row" onToggle={event => {
    if (event.target === event.currentTarget) setExpanded(event.currentTarget.open);
  }}>
    <summary><small>#{row.seq} · {agent}</small> <strong className={error ? "eval-error" : ""}>{title}</strong> {step && <code>{step}</code>}</summary>
    {expanded && <div className="eval-trace-body">
      {content && (message.role === "assistant" ? <div className="message-markdown"><MarkdownContent source={content} /></div> : <pre>{content}</pre>)}
      {calls.map((call, i) => <div key={i}><b>{text(call.name)}</b><pre>{text(call.argumentsJson)}</pre></div>)}
      {row.kind === "tool" && <GenericToolDetails block={{ id: text(result.callId), turnId: text(d.userTurnId), stepId: step,
        time: text(d.createdAt), kind: "tool", title, text: format(result.ok ? result.output : result.error) }} />}
      {(row.kind === "part" || row.kind === "output") && <pre>{text(d.content)}</pre>}
      {row.kind === "child" && <pre>{text(d.task)}</pre>}
      {row.kind === "prompt" && Array.isArray(d.sections) && d.sections.map((s, i) => <pre key={i}>{text(object(s).content)}</pre>)}
      {content || calls.length || ["tool", "output", "part", "child"].includes(row.kind) ||
        (row.kind === "prompt" && Array.isArray(d.sections) && d.sections.length > 0)
        ? <RawRecord row={row} /> : <pre>{format(row)}</pre>}
    </div>}
  </details>;
}

export function TraceDialog({ model, id, selection, close }: {
  model: EvaluationWorkspace; id: string; selection: Selection; close: () => void;
}) {
  const t = useText(), ref = useRef<HTMLDialogElement>(null), list = useRef<HTMLDivElement>(null);
  const [{ offsets, refresh }, setPosition] = useState({ offsets: [0], refresh: 0 });
  const offset = offsets.at(-1)!;
  const [page, setPage] = useState<TracePage>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    let current = true;
    setBusy(true);
    setError("");
    void model.trace(id, selection.job, selection.task, offset).then(value => {
      if (!current) return;
      setPage(value);
      list.current?.scrollTo(0, 0);
    }).catch((reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [model, id, selection, offset, refresh]);
  const state = !page ? "" : page.more ? t("还有更多记录", "More records available")
    : page.state === "complete" ? t("已归档", "Archived") : page.state === "recording" ? t("记录中", "Recording")
    : page.state === "partial" ? t("部分记录，执行中断或存在缺失", "Partial trace, interrupted or missing data")
    : t("暂无轨迹文件。", "No archive available.");
  return <dialog className="eval-trace" ref={ref} aria-labelledby="eval-trace-title" onCancel={close}>
    <header><h2 id="eval-trace-title">{t("执行轨迹", "Execution trace")} · {selection.label}</h2>
      <button onClick={close}>{t("关闭", "Close")}</button></header>
    <div className="eval-meta"><code>{selection.task}</code>
      <span role="status">{busy ? t("正在读取…", "Loading…") : error ? "" : state}</span></div>
    <div className="eval-trace-list" ref={list} aria-busy={busy}>
      {error ? <p role="alert" className="eval-error">{error === "Set WISH_EVAL_RUN_TOKEN_FILE"
        ? t("查看轨迹需要可用的运行凭据。", "A run credential is required to view the trace.")
        : evaluationErrorText(error, t)}</p>
        : page?.rows.map(row => <RecordView key={row.seq} row={row} />)}
    </div>
    <footer>
      <button disabled={busy || offsets.length === 1} onClick={() => setPosition({ offsets: offsets.slice(0, -1), refresh })}>{t("上一页", "Previous")}</button>
      <span>{t(`第 ${offsets.length} 页`, `Page ${offsets.length}`)}</span>
      <button disabled={busy || !!error || !page?.more} onClick={() => setPosition({ offsets: [...offsets, page!.next], refresh })}>{t("下一页", "Next")}</button>
      <button disabled={busy} onClick={() => setPosition({ offsets, refresh: refresh + 1 })}>{t("刷新", "Refresh")}</button>
    </footer>
  </dialog>;
}
