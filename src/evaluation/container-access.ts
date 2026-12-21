import type { Context } from "@deepseek-ai/cordis";

/** Private providers are selected by the container entry, including for its CLI children. */
export function hasTaskAccess(ctx: Context): boolean {
  const { surface, argv, environment } = ctx.launch;
  if (surface !== "evaluation" && !(surface === "cli" && argv[0] === "child")) {
    throw new Error("Task container providers require an evaluation or its CLI child");
  }
  return environment.WISH_PERMISSION_PROFILE === "full-access";
}
