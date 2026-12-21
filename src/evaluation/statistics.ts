import { activeJob, type EvaluationRun, type TrialScore } from "./views.js";

export function scoredReward(trial: TrialScore | undefined) {
  return trial && !trial.infrastructure && trial.reward !== null && Number.isFinite(trial.reward) &&
    ["passed", "failed", "completed", "scored"].includes(trial.status) ? trial.reward : null;
}

const mean = (values: number[]) => values.length ? values.reduce((sum, item) => sum + item, 0) / values.length : null;
const passed = (reward: number) => reward >= 1;

// A job has one result per requested task. As in the task table, the last row wins.
export function indexTrials(tasks: readonly string[], rows: readonly TrialScore[]) {
  const byId = new Map(rows.map(row => [row.task, row]));
  const trials = new Map<string, TrialScore>();
  for (const id of tasks) {
    const trial = byId.get(id);
    if (trial) trials.set(id, trial);
  }
  return trials;
}

export function groupResults(run: EvaluationRun) {
  const selected = new Set(run.tasks);
  return run.groups.map(group => {
    const trials = indexTrials(run.tasks, group.trials);
    const rows = [...trials.values()];
    const rewards = rows.map(scoredReward).filter((r): r is number => r !== null);
    const live = new Map((activeJob(group.status) ? group.progress ?? [] : [])
      .filter(row => selected.has(row.task) && !trials.has(row.task)).map(row => [row.task, row]));
    const phases: Record<string, number> = {};
    for (const row of live.values()) phases[row.phase] = (phases[row.phase] ?? 0) + 1;
    function total(key: "input" | "output") {
      return rows.length === run.tasks.length && rows.every(t => Number.isFinite(t[key]))
        ? rows.reduce((sum, t) => sum + t[key]!, 0) : null;
    }
    return { trials, live, phases, retryable: rows.some(needsRetry), passed: rewards.filter(passed).length, scored: rewards.length,
      meanScoredReward: mean(rewards), inputTokens: total("input"), outputTokens: total("output") };
  });
}

const needsRetry = (trial: TrialScore) => trial.infrastructure && trial.reward === null;

export function retryTasks(tasks: string[], rows: TrialScore[]) {
  return [...indexTrials(tasks, rows).values()].filter(needsRetry).map(t => t.task);
}

/** Equal task weighting for pass@1. Only fully scored tasks contribute to
 * observed pass@k and within-task dispersion. */
export function repeatStatistics(run: EvaluationRun, results = groupResults(run)) {
  const k = run.repetitions ?? 1;
  const byLabel = new Map<string, Map<string, TrialScore>[]>();
  run.groups.forEach((group, i) => {
    const rounds = byLabel.get(group.label) ?? [];
    rounds.push(results[i]!.trials);
    byLabel.set(group.label, rounds);
  });
  return [...byLabel].map(([label, rounds]) => {
    const rates: number[] = [], rewards: number[] = [], deviations: number[] = [];
    let complete = 0, passedTasks = 0, variable = 0;
    for (const task of run.tasks) {
      const scores = rounds.map(round => scoredReward(round.get(task))).filter((n): n is number => n !== null);
      if (!scores.length) continue;
      const successes = scores.filter(passed).length;
      rates.push(successes / scores.length);
      rewards.push(...scores);
      if (scores.length !== k) continue;
      complete++;
      if (successes) passedTasks++;
      if (k > 1) {
        if (successes && successes < k) variable++;
        const average = mean(scores)!;
        deviations.push(Math.sqrt(mean(scores.map(n => (n - average) ** 2))!));
      }
    }
    return { label, k, passAt1: mean(rates), passAtK: complete ? passedTasks / complete : null,
      meanReward: mean(rewards), meanTaskStdDev: mean(deviations), scored: rewards.length, expected: run.tasks.length * k,
      scoredTasks: rates.length, completeTasks: complete, variableTasks: variable };
  });
}
