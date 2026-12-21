import { useState } from "react";
import { useLanguage, useText } from "../../../apps/webui/client/i18n.js";
import { groupResults, repeatStatistics } from "../../statistics.js";
import { activeEvaluation, activeJob, evaluationStatus, type EvaluationRun, type PluginChoice, type TrialScore, type TrialProgressView } from "../../views.js";
import { evaluationErrorText, evaluationStateText, revisionLabel } from "./messages.js";
import { networkModeLabel, NetworkReport } from "./network.js";
import { FilteredPlugins } from "./filtered-plugins.js";
import { TraceDialog, type Selection } from "./trace.js";
import type { EvaluationWorkspace } from "./model.js";

const phaseNames = {
  queued: ["排队中", "Queued"], preparing: ["准备环境", "Preparing environment"],
  solving: ["解题中", "Solving"], waiting: ["等待子 Agent", "Waiting for children"],
  finishing: ["等待评分", "Awaiting grading"], verifying: ["评分中", "Grading"], finished: ["已结束，等待汇总", "Finished, awaiting summary"],
} as const;

function liveCell(progress: TrialProgressView, t: ReturnType<typeof useText>, now: number) {
  const { phase, step, seconds, runningChildren, endedChildren, tools } = progress;
  const label = phaseNames[phase];
  const solving = phase === "solving" || phase === "waiting";
  function ago(value: string) {
    const seconds = Math.max(0, Math.floor((now - Date.parse(value)) / 1000));
    return t(`${seconds} 秒前`, `${seconds}s ago`);
  }
  return <div className="eval-live" data-phase={phase}>
    <strong>{t(label[0], label[1])}</strong>
    {solving && step ? <span>Step {step}</span> : null}
    {solving && tools.length ? <code>{tools.join(", ")}</code> : null}
    {seconds !== undefined && <small>{t("解题用时", "Agent time")} {Math.floor(seconds / 60)}m {seconds % 60}s</small>}
    {solving && (runningChildren || endedChildren) ? <small>{t("子 Agent", "Children")} · {runningChildren ?? 0} {t("运行中", "running")} · {endedChildren ?? 0} {t("已结束", "ended")}</small> : null}
    {solving && progress.lastActivityAt && <small>{t("最近活动", "Last activity")} {ago(progress.lastActivityAt)}</small>}
    {solving && progress.heartbeatAt && <small>{t("心跳", "Heartbeat")} {ago(progress.heartbeatAt)}</small>}
  </div>;
}

export function Results({ model, run, retry, busy, retrying, original, cancelGroup }: {
  model: EvaluationWorkspace;
  run: EvaluationRun; retry: () => void; busy: boolean; retrying: boolean;
  original: () => Promise<PluginChoice[]>; cancelGroup: (job: string) => void;
}) {
  const t = useText(), language = useLanguage();
  const [plugins, setPlugins] = useState<PluginChoice[] | null>(null);
  const [issue, setIssue] = useState("");
  const [selection, select] = useState<Selection>();
  const status = (s: string) => evaluationStateText(s, t);
  const repeated = (run.repetitions ?? 1) > 1;
  const groups = run.groups.map(g => repeated ? { ...g, label: g.label + " · " + t("第 " + g.round + " 轮", "Round " + g.round) } : g);
  const format = (n: number | null) => n === null ? "—" : n.toFixed(3);
  const results = groupResults(run);
  const now = Date.now();
  const state = evaluationStatus(run.groups);
  const reported = results.reduce((sum, group) => sum + group.trials.size, 0);
  const total = run.tasks.length * run.groups.length;
  function cell(groupStatus: string, trial?: TrialScore, progress?: TrialProgressView) {
    if (!trial && progress) return liveCell(progress, t, now);
    if (!trial) return <span className="eval-muted">{activeEvaluation(groupStatus) ? t("等待结果", "Awaiting result") : t("暂无结果", "No result")}</span>;
    return <><strong>{trial.reward === null ? "—" : trial.reward}</strong> · {status(trial.status)}
      <small>{trial.seconds ?? "—"} s · {t("输入", "in")} {trial.input ?? "—"} / {t("输出", "out")} {trial.output ?? "—"} tokens</small>
      <NetworkReport checks={trial.networkChecks} />
      {trial.error && <small className="eval-error">{evaluationErrorText(trial.error, t)}</small>}
      {trial.trace.length > 0 && <details><summary>{t("轨迹摘要", "Trace preview")} ({trial.trace.length})</summary><ol>{trial.trace.map((step, i) =>
        <li key={i}>{status(step.status)}{step.tools.length ? " · " + step.tools.join(", ") : ""}</li>)}</ol></details>}</>;
  }
  return <section><div className="eval-progress" data-state={state} role="status" aria-atomic="true">
    <b>{run.suite}</b>
    <strong className="eval-state" data-state={state}>{activeEvaluation(state) && <span className="wish-loading-spinner" aria-hidden="true" />}{status(state)}</strong>
    {results.some(group => group.live.size > 0) && <span>{Object.entries(phaseNames).flatMap(([phase, label]) => {
      const count = results.reduce((sum, group) => sum + (group.phases[phase] ?? 0), 0);
      return count ? [`${t(label[0], label[1])} ${count}`] : [];
    }).join(" · ")}</span>}
    <span>{t(`已返回 ${reported} / ${total} 项结果`, `${reported} / ${total} results received`)}</span>
  </div><div className="eval-meta"><span>{run.model}</span><span>{t("每组并行", "Concurrency")} {run.concurrency ?? 1}</span>
    {run.permission && <span>{run.permission === "read-only" ? t("只读工作区", "Read-only workspace") : t("可读写工作区", "Writable workspace")}</span>}
    <time dateTime={run.created}>{new Date(run.created).toLocaleString(language)}</time></div>
    <details onToggle={event => {
      if (event.currentTarget.open && !plugins) void original().then(setPlugins).catch(() => setIssue(t("读取原配置失败。", "Could not load original configuration.")));
    }}><summary>{t("复制时的插件配置", "Original plugin configuration")}</summary>
      {plugins ? <div className="eval-checks">{plugins.map(p => <span key={p.id}><code>{p.id}</code> · {p.enabled ? t("启用", "on") : t("停用", "off")}</span>)}</div> : <small>{issue || t("读取中…", "Loading…")}</small>}</details>
    <div className="eval-actions">
      <button disabled={busy} onClick={() => model.reproduce(run.id)}>{t("按原配置创建草稿", "Create draft from this run")}</button>
      {run.suiteRevision && <>
        <button disabled={busy} onClick={() => model.reproduce(run.id, { currentWish: true })}>
          {t("用当前 Wish 创建对比草稿", "Compare with current Wish in a new draft")}
        </button>
        <small>{t("题集版本", "Suite revision")} · {revisionLabel(run.suiteRevision)}</small>
      </>}
    </div>
    {repeated && <div className="eval-groups">{repeatStatistics(run, results).map(s => <section key={s.label}>
      <h3>{s.label}</h3>
      <p>pass@1 {format(s.passAt1)} · pass@{s.k} {format(s.passAtK)}</p>
      <p>{t("平均得分", "Mean reward")} {format(s.meanReward)} · {t("题内标准差均值", "Mean within-task SD")} {format(s.meanTaskStdDev)}</p>
      <small>{t("有效评分", "Scored")} {s.scored} / {s.expected} · {t("完整题目", "Complete tasks")} {s.completeTasks} / {run.tasks.length} · {t("通过结果有变化", "Mixed outcomes")} {s.variableTasks}</small>
    </section>)}</div>}
    <div className="eval-groups">{groups.map((g, index) => <section key={index}><h3>{g.label} <span className="eval-state" data-state={g.status}>{status(g.status)}</span>
      {g.job && activeJob(g.status) && <button type="button" disabled={busy}
        aria-label={t(`停止本组「${g.label}」`, `Stop group “${g.label}”`)} onClick={() => {
          if (g.job && window.confirm(t(`停止「${g.label}」中所有待执行和运行中的题目？`,
            `Stop all queued and running tasks in “${g.label}”?`))) cancelGroup(g.job);
        }}>{t("停止本组", "Stop group")}</button>}</h3>
      <p>{t("通过", "Passed")} {results[index]!.passed} / {run.tasks.length}
        <small> · {t("已评分", "Scored")} {results[index]!.scored}</small></p>
      <p>{Object.entries(g.changes).map(([id, on]) => (on ? "+ " : "− ") + id).join(" · ") || t("沿用评测基线", "Uses the evaluation baseline")}</p>
      <small>{networkModeLabel(g.network ?? "proxy", t)}{g.skills && " · Skills"}{g.memory && " · Memory"}</small>
      <NetworkReport checks={g.networkChecks} />
      {g.job && !activeJob(g.status) && results[index]!.retryable &&
        <button disabled={busy} onClick={() => model.reproduce(run.id, { job: g.job! })}>{t("为基础设施错误创建补跑草稿", "Draft retry for infrastructure errors")}</button>}
      <FilteredPlugins plugins={run.filteredPlugins} changes={g.changes} partial={!!run.partialPluginRecord} />
      {g.error && <p className="eval-error">{evaluationErrorText(g.error, t)}</p>}</section>)}</div>
    {run.groups.some(g => g.status === "submission_error") && <button onClick={retry} disabled={busy}>{retrying ? t("正在提交评测…", "Submitting evaluation…") : t("继续提交", "Resume submission")}</button>}
    <h3>{t("逐题结果", "Results by task")}</h3>
    <div className="eval-table-wrap"><table><thead><tr><th>{t("任务 ID", "Task ID")}</th>{groups.map((g, i) => <th key={i}>{g.label} · {t("得分", "Reward")}</th>)}</tr></thead>
      <tbody>{run.tasks.map(id => <tr key={id}><th scope="row"><code>{id}</code></th>{results.map(({ trials, live }, i) => {
        const { job, label, status } = groups[i]!, trial = trials.get(id);
        return <td key={i}>{cell(status, trial, live.get(id))}
          {job && <button className="eval-trace-open" aria-label={t(`查看轨迹 · ${label} · ${id}`, `View trace · ${label} · ${id}`)}
            onClick={() => select({ job, task: id, label })}>{t("查看轨迹", "View trace")}</button>}
          {trial?.archive === "partial" && <small>{t("轨迹不完整", "Partial trace")}</small>}
          {trial?.archive === "unavailable" && <small>{t("轨迹未归档", "Archive unavailable")}</small>}
        </td>;
      })}</tr>)}</tbody></table></div>
    {selection && <TraceDialog model={model} id={run.id} selection={selection} close={() => select(undefined)} />}
  </section>;
}
