import type { useText } from "../../../apps/webui/client/i18n.js";

const states = new Map<string, readonly [string, string]>([
  ["draft", ["草稿", "Draft"]],
  ["pending", ["等待提交", "Pending submission"]], ["queued", ["排队中", "Queued"]], ["preparing", ["准备中", "Preparing"]],
  ["running", ["运行中", "Running"]], ["completed", ["已完成", "Completed"]], ["failed", ["失败", "Failed"]],
  ["partial_failure", ["部分组合失败", "Some groups failed"]], ["partial_completion", ["部分组合完成", "Some groups completed"]],
  ["cancelled", ["已取消", "Cancelled"]], ["aborted", ["已中止", "Aborted"]], ["interrupted", ["已中断", "Interrupted"]],
  ["submission_error", ["提交待重试", "Submission needs retry"]], ["passed", ["通过", "Passed"]],
  ["error", ["执行异常", "Execution error"]], ["unscored", ["未评分", "Unscored"]],
]);

export function evaluationStateText(state: string, t: ReturnType<typeof useText>): string {
  return t(...(states.get(state) ?? ["状态未知", "Unknown status"] as const));
}

export function revisionLabel(revision: string) {
  return /^[a-f0-9]{64}$/iu.test(revision) ? revision.slice(0, 10) + "…" : revision;
}

const failures = new Map<string, readonly [string, string]>([
  ["evaluation_failed_see_local_log", ["评测执行失败，详情见评测端日志。", "Evaluation failed. See the evaluation service logs for details."]],
  ["bootstrap_failed", ["Wish 在评测环境中启动失败。", "Wish could not start in the evaluation environment."]],
  ["invalid_task", ["评测题目或工作区无效。", "The task or its workspace is invalid."]],
  ["invalid_config", ["评测配置无效。", "The evaluation configuration is invalid."]],
  ["invalid_combination", ["插件组合无法用于本次评测。", "The plugin combination could not be used for this evaluation."]],
  ["invalid_secrets", ["评测凭据配置无效。", "The evaluation credentials are invalid."]],
  ["missing_api_key", ["缺少模型凭据。", "Model credentials are missing."]],
  ["run_step_limit_exceeded", ["已达到任务步数上限。", "The task reached its step limit."]],
  ["run_aborted", ["任务已中止。", "The task was stopped."]],
  ["run_failed", ["任务执行失败。", "The task failed."]],
  ["execution_failed", ["任务执行失败。", "The task failed."]],
  ["cleanup_failed", ["评测环境清理失败。", "The evaluation environment could not be cleaned up."]],
  ["context_overflow", ["任务超出模型的上下文长度。", "The task exceeded the model's context window."]],
  ["network_error", ["连接模型服务失败。", "Could not connect to the model service."]],
  ["provider_error", ["模型服务返回错误。", "The model service returned an error."]],
]);

export function evaluationErrorText(message: string, t: ReturnType<typeof useText>): string {
  const known = failures.get(message);
  if (known) return t(...known);
  const http = /^Evaluation API returned HTTP (\d{3}) /u.exec(message);
  if (http) {
    if (http[1] === "401" || http[1] === "403") return t("请检查评测凭据及其权限。", "Check the evaluation credentials and their permissions.");
    if (message.includes("revision")) return t("评测端无法提供指定的题集版本。", "The requested suite revision is unavailable.");
    return t("评测服务未能处理请求，请稍后重试。", "The evaluation service could not process the request. Try again later.");
  }
  if (message === "Set WISH_EVAL_RUN_TOKEN_FILE") return t("提交评测需要可用的运行凭据。", "A run credential is required to submit.");
  // Wish's validation and connection errors already carry a user-facing explanation.
  if (/\p{Script=Han}/u.test(message)) return message;
  return t("评测操作未完成，详情见评测日志。", "The evaluation operation failed. See the evaluation logs for details.");
}
