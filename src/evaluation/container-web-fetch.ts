import type { Context } from "@deepseek-ai/cordis";
import s from "@deepseek-ai/schemastery";
import { HttpWebFetch, httpFetchConfigFields, type Config } from "../web/providers/http-fetch.js";
import { hasTaskAccess } from "./container-access.js";

type TaskConfig = Config & { readonly taskServices?: string[] };

export default class TaskContainerWebFetch extends HttpWebFetch {
  static readonly inject = ["launch"];
  static override readonly Config: s<TaskConfig> = s.object({ ...httpFetchConfigFields, taskServices: s.array(s.string()) });

  constructor(ctx: Context, config: TaskConfig = {}) {
    super(ctx, config, hasTaskAccess(ctx) ? config.taskServices ?? [] : "public-only");
  }
}
