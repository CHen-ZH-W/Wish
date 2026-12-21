import { Service, type Context } from "@deepseek-ai/cordis";
import { PluginWorkOwner } from "../boot/plugin-control/work-owner.js";
import { EvaluationWorkbench } from "./workbench.js";

export default class EvaluationHost extends Service {
  static readonly inject = ["application", "launch", "sessions", "storageBackend", "models"];
  private readonly owner: PluginWorkOwner;
  private workbench?: EvaluationWorkbench;
  constructor(ctx: Context) {
    super(ctx, "evaluationWorkbench");
    this.owner = new PluginWorkOwner(ctx, {
      code: "evaluation_workbench",
      codeReload: true,
      close: () => this.workbench?.close(),
    });
  }
  use<T>(operation: (workbench: EvaluationWorkbench) => T | Promise<T>): Promise<T> {
    return this.owner.run(() => operation(this.workbench ??= new EvaluationWorkbench(this.ctx, this.owner)));
  }
}

declare module "@deepseek-ai/cordis" { interface Context { evaluationWorkbench: EvaluationHost } }
