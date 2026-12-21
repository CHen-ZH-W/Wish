import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { bootstrap, type BootstrappedProcess } from "../boot/bootstrap.js";
import { isPathInside } from "../filesystem/path-policy.js";
import { InvalidCombinationError, parseConfig, parseSecrets, parseTask, readObject, type EvaluationResult } from "./protocol.js";
import type {} from "./service.js";
import { trialProfile } from "./composition.js";
import { CredentialsService } from "../credentials/service.js";
import { FileCredentialStore } from "../credentials/providers/file.js";

type ExecutionEnvironment = "local" | "task-container";

async function execute(requestPath: string, resultPath: string, signal: AbortSignal, environment: ExecutionEnvironment): Promise<EvaluationResult> {
  let stage = "invalid_task";
  let scratch: string | undefined;
  let booted: BootstrappedProcess | undefined;
  const masked = new Map<string, string>();
  try {
    const task = parseTask(await readObject(requestPath));
    if (!(await stat(task.workspace)).isDirectory()) throw new Error();
    if (environment === "local") {
      const workspace = await realpath(task.workspace);
      const privatePaths = await Promise.all([task.secrets_path, task.output_dir, dirname(resultPath), tmpdir()].map(path => realpath(path)));
      if (privatePaths.some(path => isPathInside(workspace, path))) throw new Error("Private trial paths must be outside the workspace");
    }
    // Only Harbor's per-trial copy is disposable. The shell permission profile
    // does not determine ownership of the input or whether a child can inherit it.
    const inputs = dirname(requestPath);
    const disposable = environment === "task-container" && /^wish-eval-[a-f0-9]{32}$/u.test(basename(inputs)) &&
      requestPath === join(inputs, "task.json") && task.secrets_path === join(inputs, "secrets.json");
    let config, secrets;
    try {
      stage = "invalid_config";
      config = parseConfig(await readObject(task.config_path), environment === "task-container" ? "full-access" : "workspace-write");
      stage = "invalid_secrets";
      secrets = parseSecrets(await readObject(task.secrets_path));
    } finally {
      if (disposable) {
        try { await unlink(task.secrets_path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") { stage = "cleanup_failed"; throw error; }
        }
      }
    }
    if (environment === "task-container") {
      for (const key of secrets.keys()) {
        const value = process.env[key];
        if (value !== undefined) {
          masked.set(key, value);
          delete process.env[key];
        }
      }
    }
    stage = "bootstrap_failed";
    scratch = await mkdtemp(join(tmpdir(), "wish-trial-"));
    const home = join(scratch, "home");
    await mkdir(home, { mode: 0o700 });
    signal.throwIfAborted();
    const protectedPaths = [requestPath, task.config_path, task.secrets_path, task.output_dir, resultPath, scratch];
    if (environment === "task-container") protectedPaths.push("/opt/wish", "/tests", "/solution", "/logs/verifier");
    const configurationFile = join(scratch, "evaluation.yml");
    stage = "invalid_combination";
    // The bundle location depends on the entrypoint. The selected providers check each Agent's permissions.
    const profile = trialProfile(config.combination, protectedPaths, environment, task.task_services, config, task);
    stage = "bootstrap_failed";
    await writeFile(configurationFile, profile, { mode: 0o600 });
    booted = await bootstrap({ surface: "evaluation", cwd: task.workspace, homeDirectory: home, configurationFile, environment: {
      PATH: process.env.PATH, HOME: home, TMPDIR: scratch, CORDIS_HMR: "0",
      WISH_DATA_DIR: join(scratch, "data"), WISH_PERMISSION_PROFILE: config.permissionProfile,
      WISH_MEMORY_CURATION_ENABLED: "0",
      WISH_SESSION_TITLE_ENABLED: "0",
      WISH_MODEL: config.model, WISH_MODELS_JSON: config.models && JSON.stringify(config.models),
    } });
    new CredentialsService(booted.context, await FileCredentialStore.open(join(scratch, "credentials.json")), Object.fromEntries(secrets));
    const evaluation = booted.surfaceContext.get("evaluation");
    if (!evaluation) throw new Error("Evaluation service unavailable");
    stage = "execution_failed";
    return await evaluation.run(task, config, secrets, signal);
  } catch (error) {
    // Provider errors and malformed inputs can contain raw prompts, headers or secrets.
    if (error instanceof InvalidCombinationError) stage = "invalid_combination";
    return { schema_version: 1, status: "failed", usage: null, error: signal.aborted ? "run_aborted" : stage };
  } finally {
    try { await booted?.dispose(); }
    finally {
      for (const [key, value] of masked) process.env[key] = value;
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
}

export async function runTaskEntry(argv: string[], signal: AbortSignal, environment: ExecutionEnvironment = "local"): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { request: { type: "string" }, result: { type: "string" } } });
  if (!values.request || !values.result) throw new Error("Usage: --request <task.json> --result <result.json>");
  const resultPath = resolve(values.result);
  if (resultPath === resolve(values.request)) throw new Error("Request and result must be separate files");
  const result = await execute(resolve(values.request), resultPath, signal, environment).catch((): EvaluationResult =>
    ({ schema_version: 1, status: "failed", usage: null, error: "cleanup_failed" }));
  const temporary = join(dirname(resultPath), `.wish-result-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(result) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, resultPath);
  } finally { await rm(temporary, { force: true }); }
  if (result.error) process.stderr.write(`wish-eval: ${result.error}\n`);
  return result.status === "completed" ? 0 : 1;
}

export async function runEvaluationCommand(environment: ExecutionEnvironment): Promise<void> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, abort);
  try { process.exitCode = await runTaskEntry(process.argv.slice(2), stop.signal, environment); }
  catch { process.stderr.write("wish-eval: invalid arguments or unwritable result file\n"); process.exitCode = 1; }
  finally { for (const signal of signals) process.off(signal, abort); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runEvaluationCommand("local");
}
