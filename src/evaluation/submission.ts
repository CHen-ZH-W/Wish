import { constants as bufferLimits } from "node:buffer";
import type { Context } from "@deepseek-ai/cordis";
import { digest } from "../agent-profiles/validation.js";
import { searchProvider } from "../web/search-providers.js";
import { freezeRunConfig } from "./client.js";
import { selectCombination } from "./composition.js";
import { invalid, type Base, type StoredRun } from "./drafts.js";
import { closedBookModel } from "./frozen-model.js";
import { selectedKnowledge } from "./knowledge.js";
import { parseSecrets } from "./protocol.js";
import { effectiveChanges, usesSearch, webPluginPairs, type SearchSettings } from "./search.js";
import type { EvaluationCatalog, EvaluationRun, GroupChoice, TrialPermission } from "./views.js";

export type JobPlan = Pick<StoredRun, "id" | "suite" | "tasks" | "benchmark" | "concurrency" | "snapshot" | "suiteRevision" | "retryOf" | "repetitions">;
type GroupPlan = Omit<EvaluationRun["groups"][number], "job" | "status" | "trials" | "error">;

export function runRequest(run: JobPlan, group: GroupPlan, index: number, config: Record<string, unknown>, secrets: Record<string, string>) {
  return { schema_version: 1, snapshot_id: run.snapshot, suite: run.suite, ...(run.benchmark && { task_ids: run.tasks }),
    attempts: 1, concurrency: run.concurrency, agent_network: group.network ?? "proxy", config, secrets,
    metadata: { evaluation: run.id, group: index, combination_digest: group.digest,
      ...(group.configDigest && { choice: group.choiceIndex, round: group.round, repetitions: run.repetitions, config_digest: group.configDigest,
        task_ids_digest: digest(run.tasks), ...(group.knowledgeDigest && { knowledge_digest: group.knowledgeDigest }),
        ...(run.suiteRevision && { suite_revision: run.suiteRevision }), ...(run.retryOf && { retry_of: run.retryOf.job }) }) },
  };
}

/** Created for one submission or one retry. Only immutable config and credential
 * references survive between rounds. Secrets are resolved at each send. */
export class Submission {
  private readonly configs = new Map<string, Awaited<ReturnType<Submission["prepare"]>>>();

  constructor(private readonly ctx: Context, private readonly base: Base, private readonly permission?: TrialPermission) {}

  async preflight(plan: JobPlan, choices: GroupChoice[], available: EvaluationCatalog) {
    const repetitions = plan.repetitions ?? 1;
    const prepared: GroupPlan[] = [];
    for (const [choiceIndex, choice] of choices.entries()) {
      if (!available.networks?.includes(choice.network ?? "proxy")) throw invalid("评测端未声明支持所选联网策略。");
      const effective = choice.network === "closed-book"
        ? { ...choice, onlineChanges: choice.changes, changes: effectiveChanges(this.base.combination.plugins, choice) }
        : choice;
      const { config, configDigest, secrets } = await this.payload(effective);
      const networkChecks = available.networkChecks?.[choice.network ?? "proxy"];
      const group = { ...effective, choiceIndex, ...(networkChecks && { networkChecks }), digest: config.combination.digest, configDigest,
        ...(config.knowledge && { knowledgeDigest: config.knowledge.digest }) };
      // Size the largest envelope for each choice, including its last round.
      const request = runRequest(plan, { ...group, round: repetitions }, (repetitions - 1) * choices.length + choiceIndex, config, secrets);
      if (Buffer.byteLength(JSON.stringify(request)) > (available.maxRequestBytes ?? 2 * 1024 * 1024)) {
        throw invalid("评测请求超过评测端接收上限，请缩小知识快照或提高评测端接收上限。");
      }
      prepared.push(group);
    }
    // Each round expands to independent task-indexed jobs. The local record
    // must be serializable as one JSON string, even with a corrupt remote limit.
    if (JSON.stringify(prepared).length * repetitions > bufferLimits.MAX_STRING_LENGTH) throw invalid("重复次数超过作业记录容量。");
    return prepared;
  }

  async payload(choice: GroupChoice) {
    const key = digest([choice.network ?? "proxy", !!choice.skills, !!choice.memory, choice.changes]);
    let prepared = this.configs.get(key);
    if (!prepared) {
      prepared = await this.prepare(choice);
      this.configs.set(key, prepared);
    }
    const { config, configDigest, credentials } = prepared;
    return { config, configDigest, secrets: this.secrets(credentials, config.search) };
  }

  private async prepare(choice: GroupChoice) {
    const { base, permission } = this;
    const combination = selectCombination(base.combination, choice.changes);
    const closed = choice.network === "closed-book";
    // Old unsent runs may still have providers enabled. Never resume one with callable web tools.
    if (closed && webPluginPairs.some(({ tool }) => combination.plugins.some(p => p.id === tool && p.enabled))) {
      throw invalid("闭卷组合包含已启用的网页工具，请重新创建评测草稿。");
    }
    const route = closed ? closedBookModel(base) : base;
    if (!route) throw invalid("评测闭卷网关仅支持 deepseek/deepseek-flash、deepseek-responses 协议和独立的 Bearer 模型凭据。");
    const search = !closed && usesSearch(combination) ? base.search : undefined;
    let knowledge;
    try { knowledge = await selectedKnowledge(this.ctx.sessions.dataDirectory, base.knowledge, choice, combination); }
    catch { throw invalid("评测知识快照缺失、损坏或与插件组合不匹配，请重新复制配置。"); }
    const config = freezeRunConfig({ combination, model: base.model, models: route.configuration, ...(permission && { permissionProfile: permission }),
      ...(search && { search }), ...(knowledge && { knowledge }) });
    return { config, configDigest: digest(config), credentials: route.credentials };
  }

  private secrets(credentials: readonly string[], search?: SearchSettings) {
    const result: Record<string, string> = {};
    for (const ref of credentials) {
      const value = this.ctx.get("credentials")?.resolve(ref) ?? this.ctx.launch.environment[ref];
      if (!value) throw invalid("缺少模型凭据 " + ref + "，请先在 Wish Host 配置。");
      result[ref] = value;
    }
    if (search) {
      const ref = searchProvider(search.provider)!.credentialReference;
      const value = this.ctx.get("credentials")?.resolve(ref) ?? this.ctx.launch.environment[ref];
      if (!value?.trim() || /[\r\n\0]/u.test(value)) throw invalid("评测组合启用了网页搜索，请先配置 " + ref + " 或关闭该组合的搜索工具。");
      result[ref] = value;
    }
    try { parseSecrets(result); } catch { throw invalid("评测凭据格式无效，请检查模型和搜索服务配置。"); }
    return result;
  }
}
