import { useRef, useState } from "react";
import { useText } from "../../../apps/webui/client/i18n.js";
import { Icon } from "../../../apps/webui/client/ui/primitives.js";
import { availableKnowledge, withAvailableKnowledge } from "../../choices.js";
import { effectiveChanges, webNames, webPluginPairs } from "../../search.js";
import { canRequestRevision, networkModes, type EvaluationCatalog, type EvaluationDraft, type EvaluationSelection, type GroupChoice, type PluginChoice } from "../../views.js";
import { networkModeLabel, NetworkReport } from "./network.js";
import { revisionLabel } from "./messages.js";
import { FilteredPlugins } from "./filtered-plugins.js";

const webTitle = ["网页搜索与抓取", "Web search and fetch"] as const;

interface DraftGroup extends GroupChoice { key: number }
export function DraftEditor({ draft, catalog, busy, submitting, save, submit }: {
  draft: EvaluationDraft; catalog: EvaluationCatalog | null; busy: boolean; submitting: boolean;
  save: (selection: EvaluationSelection) => void; submit: (selection: EvaluationSelection) => void;
}) {
  const t = useText();
  const saved = draft.saved?.selection;
  const baseline = draft.saved?.baselineSnapshot;
  const [repetitions, setRepetitions] = useState(saved?.repetitions ?? 1);
  const [parallel, setParallel] = useState(saved?.concurrency ?? 1);
  const [groups, setGroups] = useState<DraftGroup[]>(() => (saved?.groups ?? [{ label: t("基线", "Baseline"), changes: {} }]).map((g, key) => withAvailableKnowledge({ ...g, key }, draft.knowledge, draft.plugins)));
  const nextGroupKey = useRef(groups.length);
  const activeTab = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState(0);
  const [filter, setFilter] = useState("");
  const [taskFilter, setTaskFilter] = useState("");
  const [suiteId, setSuite] = useState(saved?.suite ?? "");
  const [tasks, setTasks] = useState<string[]>(saved?.tasks ?? []);
  const suite = catalog?.suites.find(s => s.id === suiteId);
  const pinnedRevision = suiteId === saved?.suite ? draft.saved?.suiteRevision : undefined;
  const versionBlocked = draft.saved && saved?.suite === suiteId && suite?.ready && !canRequestRevision(draft.saved, suite.revision);
  const listedTasks = baseline ? tasks : suite?.tasks ?? [];
  const maxParallel = Math.max(1, Math.min(tasks.length, suite?.concurrency ?? parallel));
  const concurrency = Math.min(parallel, maxParallel);
  const group = groups[active]!;
  const network = group.network ?? "proxy";
  const closed = network === "closed-book";
  const changesByGroup = groups.map(g => effectiveChanges(draft.plugins, g));
  const activeChanges = changesByGroup[active]!;
  function update(next: DraftGroup) { setGroups(groups.map((g, i) => i === active ? next : g)); }
  function removeGroup(index: number) {
    setGroups(groups.filter((_, i) => i !== index));
    if (index <= active) setActive(Math.max(0, active - 1));
    requestAnimationFrame(() => activeTab.current?.focus({ preventScroll: true }));
  }
  function enabled(plugin: PluginChoice) { return activeChanges[plugin.id] ?? plugin.enabled; }
  function setPluginsEnabled(plugins: readonly PluginChoice[], value: boolean) {
    const changes = { ...group.changes };
    for (const plugin of plugins) {
      if (value === plugin.enabled) delete changes[plugin.id];
      else changes[plugin.id] = value;
    }
    update(withAvailableKnowledge({ ...group, changes }, draft.knowledge, draft.plugins));
  }
  const query = filter.trim().toLowerCase();
  const editable = draft.plugins.filter(plugin => plugin.configurable);
  const webPlugins = editable.filter(plugin => {
    const name = webNames.get(plugin.id);
    return name && (plugin.id.includes(query) || t(...name).toLowerCase().includes(query));
  });
  const otherPlugins = editable.filter(plugin => !webNames.has(plugin.id) && plugin.id.includes(query));
  function renderPlugin(plugin: PluginChoice) {
    const checked = enabled(plugin);
    const name = webNames.get(plugin.id);
    return <label key={plugin.id}>
      <input type="checkbox" checked={checked} disabled={closed && webNames.has(plugin.id)} onChange={event => {
        const value = event.currentTarget.checked;
        const linkedId = value ? webPluginPairs.find(p => p.tool === plugin.id)?.provider
          : webPluginPairs.find(p => p.provider === plugin.id)?.tool;
        const linked = linkedId && editable.find(candidate => candidate.id === linkedId);
        setPluginsEnabled(linked ? [plugin, linked] : [plugin], value);
      }} />
      <span>{name && <>{t(...name)} </>}<code>{plugin.id}</code></span>
      {checked !== plugin.enabled && <small>{t("已改", "changed")}</small>}
    </label>;
  }
  const count = changesByGroup.reduce((n, changes) => n + Object.keys(changes).length, 0);
  const labels = groups.map(g => g.label.trim());
  const valid = labels.every(Boolean) && new Set(labels).size === labels.length;
  const selection = { groups: groups.map(({ key: _, ...g }) => ({ ...g, label: g.label.trim() })), suite: suiteId, tasks, concurrency, repetitions };
  const networks = catalog?.networks ?? ["proxy"];
  const legacyGroup = groups.find(g => g.network === "direct");
  const knowledge = draft.knowledge;
  const on = (id: string) => draft.plugins.some(p => p.id === id && enabled(p));
  const available = availableKnowledge(knowledge, draft.plugins, group.changes);
  const maxExceeded = catalog?.maxRepetitions !== undefined && repetitions > catalog.maxRepetitions;
  const savedValuesMatch = saved && (saved.repetitions ?? 1) === repetitions && saved.suite === suiteId && saved.concurrency === concurrency && saved.tasks.length === tasks.length &&
    saved.tasks.every((task, i) => task === tasks[i]) && saved.groups.length === groups.length && saved.groups.every((g, i) => {
      const current = selection.groups[i]!;
      return g.label === current.label && (g.network ?? "proxy") === (current.network ?? "proxy") &&
        !!g.skills === !!current.skills && !!g.memory === !!current.memory && Object.keys(g.changes).length === Object.keys(current.changes).length && Object.entries(g.changes).every(([id, on]) => current.changes[id] === on);
    });
  const submissionHint = legacyGroup ? t(`请为组合「${legacyGroup.label}」重新选择联网策略。`, `Choose a network mode for “${legacyGroup.label}”.`)
    : versionBlocked ? t("评测端未提供原题集版本，无法按原配置提交。", "The original suite revision is unavailable.")
    : valid && suite?.ready && tasks.length > 0 && catalog?.connected && !catalog.canSubmit
    ? catalog.runnerBlock === "disabled" ? t("评测执行插件已停用。", "The evaluation runner plugin is disabled.")
    : catalog.runnerBlock === "unavailable" ? t("暂时无法读取评测插件的启停状态。", "The evaluation plugin status is unavailable.")
    : catalog.ready ? t("提交评测需要可用的运行凭据。", "A run credential is required to submit.")
      : t("评测端的运行环境尚未就绪。", "The evaluation runtime is not ready.")
    : null;
  return <div className="eval-editor">
    <div className="eval-meta">
      <span>{baseline ? t("跨版本对比 · 沿用原评测配置", "Version comparison · Original evaluation settings")
        : t("复制自当前配置", "Copied from current configuration")}</span><b>{draft.model}</b>
      {baseline === draft.snapshot && <small>{t("Wish 源码与首次评测相同", "Same Wish source as the first run")}</small>}
    </div>
    <fieldset disabled={busy}><legend>{t("插件组合", "Plugin combinations")}</legend>
      <div className="eval-actions eval-tabs">{groups.map((g, i) => {
        const name = g.label.trim() || t(`组合 ${i + 1}`, `Group ${i + 1}`);
        const removeLabel = t(`移除组合「${name}」`, `Remove group “${name}”`);
        return <span className="eval-group-tab" key={g.key} data-selected={active === i}>
          <button className="eval-group-name" type="button" ref={active === i ? activeTab : undefined}
            aria-pressed={active === i} onClick={() => setActive(i)}>{name}</button>
          {groups.length > 1 && <button className="eval-group-close" type="button" aria-label={removeLabel} title={removeLabel}
            onClick={() => removeGroup(i)}><Icon name="close" /></button>}
        </span>;
      })}
        {groups.length < 8 && <button type="button" onClick={() => {
          let suffix = groups.length + 1;
          let label = t("对照 ", "Variant ") + suffix;
          while (labels.includes(label)) label = t("对照 ", "Variant ") + ++suffix;
          setGroups([...groups, { ...group, key: nextGroupKey.current++, label, changes: { ...group.changes } }]); setActive(groups.length);
        }}>{t("复制组合", "Duplicate group")}</button>}</div>
      <div className="eval-actions"><label>{t("组合名", "Group name")} <input maxLength={64} value={group.label} onChange={e => update({ ...group, label: e.target.value })} /></label></div>
      <div className="eval-actions">
        <label>{t("联网策略", "Network")} <select value={network === "direct" ? "" : network} aria-describedby="eval-network-hint" onChange={e => {
          const mode = networkModes.find(value => value === e.currentTarget.value);
          if (mode) update({ ...group, network: mode });
        }}>
          {network === "direct" && <option value="" disabled hidden>{t("请选择模式", "Choose a mode")}</option>}
          {networkModes.map(mode => <option key={mode} value={mode} disabled={!networks.includes(mode)}>
            {networkModeLabel(mode, t)}
          </option>)}
        </select></label>
        <small id="eval-network-hint">{network === "direct" ? t("原组合使用直连，请重新选择。", "This group used a direct connection. Choose a mode.")
          : closed ? t("禁止访问公网，仅保留模型调用和题目内部服务。", "Public internet access is blocked. Only model calls and internal task services are available.")
          : t("通过评测端代理联网。", "Connect through the evaluator’s proxy.")}</small>
        {draft.searchProvider && on("web-search") && on("tool-web-search") && <small>{t("搜索服务", "Search")} · {draft.searchProvider}</small>}
      </div>
      <NetworkReport checks={catalog?.networkChecks?.[network]} />
      {knowledge && <div className="eval-actions">
        <span>{t("随组发送只读快照", "Send read-only snapshot")}</span>
        <label><input type="checkbox" disabled={!available.skills}
          checked={!!group.skills} onChange={e => update({ ...group, skills: e.target.checked })} /> Skills ({available.skills})</label>
        <label><input type="checkbox" disabled={!available.memory}
          checked={!!group.memory} onChange={e => update({ ...group, memory: e.target.checked })} /> Memory ({available.memory})</label>
        {knowledge.skipped > 0 && <small>{t("已跳过含敏感信息或无法读取的内容", "Sensitive or unreadable content skipped")} · {knowledge.skipped}</small>}
      </div>}
      <FilteredPlugins plugins={draft.filteredPlugins} partial={!!draft.partialPluginRecord} />
      <details className="eval-choices" open><summary>{t("调整插件", "Edit plugins")} <small>{Object.keys(activeChanges).length} {t("项变更", "changes")}</small></summary>
        <input type="search" aria-label={t("筛选插件", "Filter plugins")} placeholder={t("筛选插件", "Filter plugins")} value={filter} onChange={e => setFilter(e.target.value)} />
        {webPlugins.length > 0 && <div className="eval-recommendations" role="group" aria-label={t(...webTitle)}>
          <div className="eval-actions"><strong>{t(...webTitle)}</strong>
            {closed && <small>{t("闭卷模式下已停用", "Disabled in closed-book mode")}</small>}</div>
          <div className="eval-checks">{webPlugins.map(renderPlugin)}</div>
        </div>}
        {otherPlugins.length > 0 && <div className="eval-checks">{otherPlugins.map(renderPlugin)}</div>}
      </details>
      <details>
        <summary>{t("固定运行组件", "Fixed runtime components")}</summary>
        <ul className="eval-meta eval-fixed-components">{draft.plugins.filter(plugin => !plugin.configurable).map(plugin =>
          <li key={plugin.id}><code>{plugin.id} · {enabled(plugin) ? t("开", "on") : t("关", "off")}</code></li>)}</ul>
      </details>
    </fieldset>
    <fieldset disabled={busy}><legend>{t("评测题目", "Evaluation tasks")}</legend>
      <label>{t("题集", "Suite")} <select value={suiteId} disabled={!!baseline} onChange={e => {
        setSuite(e.target.value); setTaskFilter("");
        const selected = catalog?.suites.find(s => s.id === e.target.value);
        setTasks(selected?.tasks.length === 1 ? [...selected.tasks] : []);
      }}><option value="">{t("选择题集", "Choose a suite")}</option>{suiteId && !suite && <option value={suiteId}>{suiteId}</option>}
        {catalog?.suites.map(s => <option key={s.id} value={s.id} disabled={!s.ready}>{s.id} · {s.count}{s.ready ? "" : t("（未就绪）", " (unavailable)")}</option>)}</select></label>
      {pinnedRevision && <small> {t("已锁定题集版本", "Pinned suite revision")} · {revisionLabel(pinnedRevision)}</small>}
      {suite && <div className="eval-choices"><div className="eval-actions"><input type="search" aria-label={t("筛选题目", "Filter tasks")} placeholder={t("按任务 ID 筛选", "Filter task IDs")} value={taskFilter} onChange={e => setTaskFilter(e.target.value)} />
        <small>{tasks.length} / {listedTasks.length}</small></div>
        <div className="eval-checks">{listedTasks.filter(id => id.toLowerCase().includes(taskFilter.trim().toLowerCase())).map(id =>
          <label key={id}><input type="checkbox" disabled={!!baseline} checked={tasks.includes(id)} onChange={e => setTasks(e.target.checked ? [...tasks, id] : tasks.filter(item => item !== id))} /><code>{id}</code></label>)}</div></div>}
      <div className="eval-actions"><label>{t("每组并行题数", "Concurrent tasks per group")} <input type="number" min={1} max={maxParallel}
        value={concurrency} disabled={maxParallel === 1} onChange={e => setParallel(Math.max(1, Math.min(maxParallel, Number(e.target.value) || 1)))} /></label>
        <label>{t("每题重复次数", "Repetitions per task")} <input type="number" min={1} max={catalog?.maxRepetitions} value={repetitions}
          onChange={e => setRepetitions(Math.max(1, Math.trunc(Number(e.target.value)) || 1))} /></label>
        {suite?.available !== undefined && <small>{t("当前可用并发", "Available concurrency")} {suite.available} / {suite.concurrency}</small>}
        {maxExceeded && <small>{t("超过评测端重复次数上限", "Exceeds server repetition limit")} {catalog?.maxRepetitions}</small>}
      </div>
    </fieldset>
    <div className="eval-actions"><button className="primary" disabled={busy || !valid || !!legacyGroup || versionBlocked || maxExceeded || !catalog?.canSubmit || !suite?.ready || !tasks.length}
      aria-describedby={submissionHint ? "eval-submit-hint" : undefined}
      aria-busy={submitting}
      onClick={() => submit(selection)}>
      {submitting && <span className="wish-loading-spinner" aria-hidden="true" />}{submitting ? t("正在提交评测…", "Submitting evaluation…") : t("提交评测", "Submit evaluation")}</button>
      <button type="button" disabled={busy || !valid || !!legacyGroup || !!savedValuesMatch} onClick={() => save(selection)}>
        {savedValuesMatch ? t("草稿已保存", "Draft saved") : t("保存草稿", "Save draft")}</button>
      {submissionHint && <small id="eval-submit-hint">{submissionHint}</small>}
      <small>{groups.length} {t("组", "groups")} × {tasks.length} {t("题", "tasks")} × {repetitions} {t("轮", "rounds")} = {groups.length * tasks.length * repetitions} {t("次解题", "trials")} · {count} {t("项插件变更", "plugin changes")}</small>
    </div>
    {!valid && <p role="alert">{t("各组合需要独立名称。", "Give each group a distinct name.")}</p>}
  </div>;
}
