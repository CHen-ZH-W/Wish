import type { Context } from "@deepseek-ai/cordis";
import { LinuxNativeShell, type Config } from "../shell/providers/linux-native.js";
import { hasTaskAccess } from "./container-access.js";

/** Harbor owns process isolation for a trial. CLI children load the same private profile. */
export default class TaskContainerShell extends LinuxNativeShell {
  static override readonly inject = ["filesystem", "launch"];

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, config, hasTaskAccess(ctx) ? "task-container" : "linux-native");
  }
}
