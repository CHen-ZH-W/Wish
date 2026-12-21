import type { Context } from "@deepseek-ai/cordis";
import { LocalFilesystem, type Config } from "../filesystem/providers/local.js";
import { hasTaskAccess } from "./container-access.js";

export default class TaskContainerFilesystem extends LocalFilesystem {
  static readonly inject = ["launch"];

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, config, hasTaskAccess(ctx) ? ctx.launch.cwd : undefined);
  }
}
