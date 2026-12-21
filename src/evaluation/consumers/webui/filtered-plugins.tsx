import { useText } from "../../../apps/webui/client/i18n.js";
import type { FilteredPlugin, PluginFilterReason } from "../../views.js";

const reasons: Record<PluginFilterReason, readonly [string, string]> = {
  "human-review": ["无人值守评测不启用计划审核和任务图", "Plan review and task graphs are excluded in unattended trials"],
  "plan-mode": ["计划与任务图组件", "Planning and task graph components"],
  interaction: ["需要会话中的用户交互", "Requires a user in the conversation"],
  "evaluation-host": ["在 Wish Host 管理评测", "Manages evaluations on the Wish Host"],
  "local-experiment": ["管理本机实验与候选版本", "Manages local experiments and candidates"],
  "plugin-policy": ["插件配置声明排除评测", "Excluded by the plugin configuration"],
  host: ["用于宿主界面与会话", "Used by the Host interface and conversations"],
};

const names = new Map<string, readonly [string, string]>([
  ["tool-plan", ["Plan 审核工具", "Plan review tools"]],
  ["tool-tasks-update", ["任务图编辑", "Task graph editing"]],
  ["tool-workflow-start", ["任务图执行", "Task graph execution"]],
  ["interaction-tools", ["向用户提问", "Ask the user"]],
  ["evaluation-workbench", ["评测工作台", "Evaluation workbench"]],
  ["tool-evaluation", ["会话评测工具", "Conversation evaluation tools"]],
  ["evaluation-webui-control", ["评测页面接口", "Evaluation page controls"]],
]);

export function FilteredPlugins({ plugins, changes, partial }: { plugins: FilteredPlugin[] | undefined; changes?: Record<string, boolean>; partial: boolean }) {
  const t = useText();
  if (!plugins) return <small>{t("这份记录未保存自动筛除明细。", "This record has no saved filter details.")}</small>;
  const filtered = changes ? plugins.filter(p => changes[p.id] !== true) : plugins;
  return <details className="eval-filtered">
    <summary>{t("本组自动筛除的插件", "Automatically filtered plugins in this group")} <small>{filtered.length}</small></summary>
    {partial && <p><small>{t("旧配置仅保存了部分插件的原始开关，此处列出可核实的筛除项。", "This older configuration recorded a subset of the original switches. Only verified exclusions are listed.")}</small></p>}
    {filtered.length ? <dl>{(Object.keys(reasons) as PluginFilterReason[]).map(reason => {
      const members = filtered.filter(p => p.reason === reason);
      return members.length > 0 && <div key={reason}><dt>{t(...reasons[reason])}</dt><dd><ul className="eval-meta eval-fixed-components">
        {members.map(({ id }) => {
          const name = names.get(id);
          return <li key={id}>{name && <>{t(...name)} </>}<code>{id}</code></li>;
        })}
      </ul></dd></div>;
    })}</dl> : !partial && <small>{t("复制时启用的插件均已保留。", "All plugins enabled at capture were retained by the filter.")}</small>}
  </details>;
}
