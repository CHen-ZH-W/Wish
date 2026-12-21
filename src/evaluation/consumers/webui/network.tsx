import { useText } from "../../../apps/webui/client/i18n.js";
import { networkTargets, type NetworkChecks, type NetworkPolicy } from "../../views.js";

export function networkModeLabel(mode: NetworkPolicy, t: ReturnType<typeof useText>) {
  switch (mode) {
    case "proxy": return t("联网模式", "Online");
    case "closed-book": return t("闭卷模式", "Closed book");
    case "direct": return t("历史直连", "Legacy direct connection");
  }
}

export function NetworkReport({ checks }: { checks: NetworkChecks | undefined }) {
  const t = useText();
  if (!checks) return null;
  const names = { model: t("模型", "Model"), search: t("搜索", "Search"), web_fetch: t("网页抓取", "Fetch"), bash: "Bash" };
  const status = { reachable: t("可达", "reachable"), blocked: t("已限制", "blocked"), unavailable: t("不可达", "unavailable") };
  return <small>{t("评测端连通性检查", "Evaluator connectivity")} · {networkTargets.flatMap(target => {
    const state = checks[target];
    return state ? [names[target] + " " + status[state]] : [];
  }).join(" · ")}</small>;
}
