import { runEvaluationCommand } from "./entry.js";

// Harbor invokes this snapshot entry inside the task's dedicated container.
await runEvaluationCommand("task-container");
