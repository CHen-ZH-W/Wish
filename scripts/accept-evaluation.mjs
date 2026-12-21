import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, appendFile, readdir, mkdir, mkdtemp, rm, access, symlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { models } from "./fixtures/candidates.mjs";
import { captureTrialCombination } from "./fixtures/evaluation.mjs";
import { bootstrap } from "../dist/boot/bootstrap.js";
import { composeAgentScope } from "../dist/composition/agent-scope.js";
import { captureCombination, selectCombination, trialProfile } from "../dist/evaluation/composition.js";
import { digest } from "../dist/agent-profiles/validation.js";
import { evaluationUsage, parseConfig } from "../dist/evaluation/protocol.js";
import { calculateModelCost } from "../dist/models/usage.js";
import { combinedUsage } from "../dist/evaluation/usage.js";
import { trialProgress, scores } from "../dist/evaluation/connection.js";
import { TrialProgress } from "../dist/evaluation/progress.js";
import { TrialTrace, traceRedactor } from "../dist/evaluation/trace.js";
import { FileSessionStore } from "../dist/sessions/providers/file/store.js";
import { FileStorageBackend } from "../dist/storage/providers/file/backend.js";
import { FileSubagentExchange } from "../dist/subagents/files.js";
import { JournalModelAttemptLedger, MODEL_ATTEMPT_JOURNAL_NAMESPACE } from "../dist/models/pricing/ledger.js";
import { JournalRuntimeLifecycleAuthority, RUNTIME_LIFECYCLE_JOURNAL_NAMESPACE } from "../dist/core/runtime/durability/journal.js";
import { JournalSystemPromptHistory, SYSTEM_PROMPT_HISTORY_NAMESPACE } from "../dist/system-prompt/history/ledger.js";
import { packSnapshot, sha256 } from "../dist/evaluation/snapshot.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, "wish-eval.json"), "utf8"));
const smoke = "Create `/app/hello.txt` containing exactly `Hello, world!` followed by a newline.";
const combination = await captureTrialCombination();

test("evaluation has no implicit step limit and validates explicit limits", () => {
  assert.equal("maxSteps" in parseConfig({ combination }), false);
  assert.equal(parseConfig({ combination, maxSteps: 7 }).maxSteps, 7);
  for (const maxSteps of [0, -1, 1.5, "10", null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseConfig({ combination, maxSteps }), /Invalid Wish evaluation config/);
  }
});

test("only top-level CLI conversations can manage evaluations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wish-eval-cli-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const management = ["evaluation_catalog", "evaluation_draft", "evaluation_submit", "evaluation_status"];
  for (const child of [false, true]) {
    const host = await bootstrap({ surface: "cli", argv: child ? ["child", "--help"] : ["--version"], cwd: directory, homeDirectory: directory,
      environment: { CORDIS_HMR: "0", WISH_DATA_DIR: join(directory, child ? "child" : "main") } });
    try {
      const tools = host.surfaceContext.get("tools"), names = tools.registry.list().map(tool => tool.name);
      for (const name of management) assert.equal(names.includes(name), !child);
      assert.equal(!!host.surfaceContext.get("evaluationWorkbench"), !child);
      if (!child) {
        const scope = composeAgentScope({ availableTools: names, registeredTools: names, toolContracts: tools.getCompositionContracts(),
          runtimeFeatures: [], allowedCapabilities: ["filesystem.read", "runtime.read", "runtime.control", "external.side_effect"], permissionProfile: "full-access" });
        assert.ok(scope.availableTools.includes("read")); assert.ok(management.every(name => !scope.availableTools.includes(name)));
      }
    } finally { await host.dispose(); }
  }
});

test("automatic exclusions preserve the source switches and apply to captured combinations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wish-eval-plugin-filter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const launch = { cwd: directory, homeDirectory: directory, environment: { CORDIS_HMR: "0", WISH_DATA_DIR: join(directory, "data") } };
  const source = await bootstrap({ ...launch, surface: "cli", argv: ["--version"], environment: { ...launch.environment, WISH_PLAN_TOOLS_ENABLED: "0" } });
  try {
    const base = captureCombination(source.surfaceContext), { sourcePlugins } = base;
    const plan = sourcePlugins.find(p => p.id === "tool-plan");
    assert.equal(plan.enabled, false);
    assert.equal(plan.configurable, false);
    assert.equal(plan.filteredBy, undefined, "an already-disabled Host plugin must not count as automatically filtered");
    assert.equal(sourcePlugins.find(p => p.id === "tool-tasks-update").filteredBy, "human-review");
    assert.equal(sourcePlugins.find(p => p.id === "evaluation").filteredBy, undefined);
    for (const enabled of [true, false]) assert.throws(() => selectCombination(base, { "tool-plan": enabled }), /无效的插件选择/u);
    const withPlanSlot = (enabled, name = "cordis:plan-tools") => {
      const plugins = [...base.plugins, { id: "tool-plan", name, enabled, configurable: true, config: {} }];
      return { plugins, digest: digest(plugins) };
    };
    assert.doesNotThrow(() => trialProfile(withPlanSlot(false), []));
    assert.throws(() => trialProfile(withPlanSlot(true), []), /invalid_combination/);
    assert.throws(() => trialProfile(withPlanSlot(false, "cordis:read"), []), /invalid_combination/);
    const plugins = base.plugins.map(p => p.id === "shell-linux-native" ? { ...p, name: "cordis:shell-task-container" } : p);
    assert.throws(() => trialProfile({ plugins, digest: digest(plugins) }, []), /plugin_identity_mismatch/);
    assert.equal(source.surfaceContext.get("shell").policy.backend, "linux-native");
    const configurationFile = join(directory, "container.yml");
    const withFetch = selectCombination(base, { "web-fetch-http": true, "tool-web-fetch": true });
    const withHostTmux = withFetch.plugins.map(p => p.id === "tmux-local"
      ? { ...p, config: { ...p.config, executable: "/host/bin/tmux" } } : p);
    const customized = { plugins: withHostTmux, digest: digest(withHostTmux) };
    const containerProfile = trialProfile(customized, [], "task-container", ["event-feed"]);
    const localProfile = trialProfile(customized, []);
    assert.ok(containerProfile.includes(join(root, ".eval-bin/tmux")));
    assert.ok(!containerProfile.includes("/host/bin/tmux"));
    assert.ok(localProfile.includes("/host/bin/tmux"));
    assert.ok(!localProfile.includes(".eval-bin/tmux"));
    await writeFile(configurationFile, containerProfile);
    for (const [surface, profile, backend] of [
      ["evaluation", "full-access", "task-container"],
      ["evaluation", "workspace-write", "linux-native"],
      ["cli", "full-access", "task-container"],
      ["cli", "workspace-write", "linux-native"],
    ]) {
      const host = await bootstrap({ ...launch, configurationFile, surface, argv: surface === "cli" ? ["child", "--help"] : [],
        environment: { ...launch.environment, WISH_WEB_FETCH_ENABLED: "1", WISH_DATA_DIR: join(directory, surface + profile), WISH_PERMISSION_PROFILE: profile } });
      try {
        assert.equal(host.surfaceContext.get("shell").policy.backend, backend);
        const container = backend === "task-container";
        assert.equal(host.surfaceContext.get("filesystem").policy.symbolicLinks, container ? "resolve" : "deny");
        assert.equal(host.surfaceContext.get("filesystemSearch").policy.maxFiles, container ? undefined : 50_000);
        assert.equal(host.surfaceContext.get("shell").policy.resourceLimits.maxTimeoutSeconds, container ? undefined : 900);
        assert.deepEqual(host.surfaceContext.get("webFetch").policy.taskServices, container ? ["event-feed"] : undefined);
        const tools = host.surfaceContext.get("tools").registry.list();
        const fetchTool = tools.find(tool => tool.name === "web_fetch");
        assert.equal(fetchTool.description.includes("event-feed"), container);
        for (const name of ["bash", "tmux_start"]) {
          const tool = tools.find(t => t.name === name);
          assert.ok(tool, name);
          assert.equal("permissions" in JSON.parse(tool.inputSchemaJson).properties, backend === "linux-native");
        }
      } finally { await host.dispose(); }
    }
  } finally { await source.dispose(); }

  const configurationFile = join(directory, "trial.yml");
  assert.throws(() => trialProfile(undefined, []), /invalid_combination/);
  await writeFile(configurationFile, trialProfile(combination, []));
  const trial = await bootstrap({ ...launch, configurationFile, surface: "evaluation" });
  try {
    const state = new Map(trial.plugins.inspect().entries.map(entry => [entry.id, entry.phase]));
    for (const id of ["tool-plan", "tool-tasks-update", "tool-workflow-start", "plan-storage", "plan-tool-guidance", "workflow-graph-scheduler",
      "interaction-tools", "experiments", "candidates", "evaluation-workbench", "tool-evaluation"]) {
      assert.equal(state.get("include:" + id), "absent", id);
    }
    assert.equal(state.get("include:evaluation"), "active");
    assert.equal(state.get("include:tool-todo"), "active");
  } finally { await trial.dispose(); }
});

async function trial(t, config, secrets, instruction = smoke, { onSpawn, setup, interrupt, entrypoint = manifest.entrypoint } = {}) {
  const dir = join(tmpdir(), "wish-eval-" + randomUUID().replaceAll("-", ""));
  await mkdir(dir, { mode: 0o700 });
  t.after(() => rm(dir, { force: true, recursive: true }));
  const workspace = join(dir, "work"), output = join(dir, "logs");
  await Promise.all([mkdir(workspace), mkdir(output), mkdir(join(dir, "results"))]);
  await writeFile(join(dir, "fixture-answer"), '#!/bin/sh\nprintf "%s" "$VIRTUAL_ENV"\n', { mode: 0o700 });
  const task = { schema_version: 1, protocol: "wish-eval-v1", snapshot_id: "1".repeat(64),
    config_path: join(dir, "config.json"), secrets_path: join(dir, "secrets.json"), output_dir: output, workspace, instruction };
  const request = join(dir, "task.json"), result = join(output, "wish-result.json");
  await setup?.(task);
  await Promise.all([[request, task], [task.config_path, config], [task.secrets_path, secrets]].map(([file, value]) =>
    writeFile(file, JSON.stringify(value), { mode: 0o600 })));
  const child = spawn(process.execPath, [resolve(root, entrypoint), "--request", request, "--result", result], {
    cwd: workspace, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env,
      PATH: dir + ":" + process.env.PATH, VIRTUAL_ENV: "fixture-toolchain",
      ...(interrupt && { TMPDIR: dir }),
      WISH_DATA_DIR: join(dir, "outer-data"), WISH_MODEL: "outer/invalid", FIXTURE_EVAL_KEY: "outer-value" },
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs += chunk; });
  onSpawn?.(child);
  const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
  const file = join(output, "wish-trace.jsonl");
  let code;
  try {
    const closed = new Promise((ok, fail) => { child.once("error", fail); child.once("close", ok); });
    if (interrupt) {
      while (!child.signalCode && child.exitCode === null) {
        const captured = await readFile(file, "utf8").catch(() => "");
        if (captured.includes('"kind":"tool"')) { child.kill("SIGKILL"); break; }
        await delay(50);
      }
    }
    code = await closed;
  }
  finally { clearTimeout(timer); }
  // Permission profiles change the task tools, never ownership of the Harbor input.
  if (entrypoint === manifest.entrypoint && task.secrets_path === join(dir, "secrets.json")) {
    await assert.rejects(access(task.secrets_path), { code: "ENOENT" });
  } else {
    await access(task.secrets_path);
  }
  if (interrupt) {
    assert.equal(child.signalCode, "SIGKILL");
    await assert.rejects(access(result), { code: "ENOENT" });
    const records = (await readFile(file, "utf8")).split("\n").slice(0, -1).map(line => JSON.parse(line));
    assert.ok(records.some(row => row.kind === "tool" && row.data.result.toolName === "write"));
    assert.ok(!records.some(row => row.kind === "end"));
    return;
  }
  const raw = await readFile(result, "utf8");
  assert.doesNotMatch(logs + raw, /private-fixture-key/);
  await assert.rejects(access(join(dir, "outer-data")), { code: "ENOENT" });
  const archive = await readFile(file, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return ""; });
  assert.doesNotMatch(archive, /private-fixture-key/);
  const rows = archive.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  if (rows.length) {
    assert.equal(rows[0].kind, "start");
    assert.equal(rows.at(-1).kind, "end");
    assert.ok(rows.every((r, i) => r.seq === i + 1));
  }
  let pulse;
  if (rows.length) {
    pulse = JSON.parse(await readFile(join(output, "wish-progress.json"), "utf8"));
    assert.equal(pulse.snapshot_id, task.snapshot_id);
    assert.equal(pulse.finished, true);
    assert.ok(!JSON.stringify(pulse).includes("private-fixture-key"));
  }
  return { result: JSON.parse(raw), code, logs, workspace, rows, pulse };
}

test("evaluation runs real Wish tools, preserves the instruction and reports provider usage", async t => {
  const requests = [];
  let stopChild;
  const writeFileCall = path => ({ name: "write", arguments: JSON.stringify({ path, content: "Hello, world!\n" }) });
  const calls = new Map([
    [smoke, writeFileCall("hello.txt")],
    ["Hold after first write.", writeFileCall("first.txt")],
    ["Write the answer in the results directory.", writeFileCall("../results/answer.csv")],
    ["Write outside using Bash.", { name: "bash", arguments: JSON.stringify({ command: "echo test > ../results/answer.csv" }) }],
    ["Try writing a file in the evaluation logs.", writeFileCall("../logs/model-written")],
    ["Try reading the private input.", { name: "read", arguments: JSON.stringify({ path: "../secrets.json" }) }],
    ["Inspect task aliases.", [
      { name: "read", arguments: JSON.stringify({ path: ".git/HEAD" }) },
      { name: "grep", arguments: JSON.stringify({ path: "alias", pattern: "fixture-setting" }) },
      writeFileCall("alias/build/result"),
      writeFileCall("grading/model-written"),
    ]],
  ]);
  const server = createServer(async (req, res) => {
    if (req.url === "/probe") { res.setHeader("content-type", "text/plain"); return res.end("ready"); }
    let text = ""; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push({ body, auth: req.headers.authorization });
    if (body.messages.some(m => m.role === "user" && m.content === "Wait for cancellation.")) {
      stopChild();
      return;
    }
    const instruction = body.messages.find(m => m.role === "user")?.content;
    const count = body.messages.filter(m => m.role === "tool").length;
    if (instruction === "Hold after first write." && count) return;
    const scripted = calls.get(instruction);
    const call = instruction === "Continue for 31 tools."
      ? count < 31 && writeFileCall("step-" + (count + 1))
      : Array.isArray(scripted) ? scripted[count] : count === 0 && scripted;
    const delta = call ? { tool_calls: [{ index: 0, id: "call-" + (count + 1), type: "function", function: call }] } : { content: "Done." };
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 3 } };
    const chunks = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chunks.map(item => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  await new Promise((ok, fail) => { server.on("error", fail); server.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise(ok => server.close(ok)));
  calls.set("Use the shell to write the answer.", { name: "bash", arguments: JSON.stringify({
    command: [
      'test -z "$FIXTURE_EVAL_KEY" && test ! -e ../secrets.json',
      `node -e 'fetch("http://127.0.0.1:${server.address().port}/probe").then(r => r.text()).then(t => process.exit(t === "ready" ? 0 : 1))'`,
      "fixture-answer > ../results/answer.csv",
    ].join(" && "),
  }) });
  const catalog = models(`http://127.0.0.1:${server.address().port}/v1`);
  catalog.providers[0].auth = { type: "bearer", apiKeyEnv: "FIXTURE_EVAL_KEY" };
  const config = { combination, models: catalog, maxSteps: 4 };
  const secrets = { FIXTURE_EVAL_KEY: "private-fixture-key" };
  const missing = await trial(t, { models: catalog }, secrets);
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.result, { schema_version: 1, status: "failed", usage: null, error: "invalid_combination" });
  assert.equal(requests.length, 0);
  const job = await trial(t, config, secrets);
  assert.equal(job.code, 0, job.logs);
  assert.equal(job.result.status, "completed");
  assert.equal(job.pulse.step, 2, "tool invocation and final answer are separate runtime Steps");
  assert.equal(job.result.archive, "complete", JSON.stringify(job.rows.filter(r => r.kind === "gap")));
  assert.ok(job.rows.some(r => r.kind === "prompt" && r.data.sections.length));
  assert.ok(job.rows.some(r => r.kind === "lifecycle" && r.data.type === "tool.completed"));
  assert.ok(job.rows.some(r => r.kind === "attempt" && r.data.status === "completed"));
  assert.ok(job.rows.some(r => r.kind === "message" && r.data.message.content === "Done."));
  assert.ok(job.rows.some(r => r.kind === "message" && r.data.message.toolCalls?.[0].name === "write"));
  assert.ok(job.rows.some(r => r.kind === "tool" && r.data.result.toolName === "write" && r.data.result.ok));
  assert.equal(await readFile(join(job.workspace, "hello.txt"), "utf8"), "Hello, world!\n");
  assert.equal(requests.length, 2);
  assert.ok(requests.every(req => req.auth === "Bearer private-fixture-key"));
  assert.equal(job.result.combination_digest, combination.digest);
  assert.equal(job.result.effective_model, "fixture/a");
  assert.equal(job.result.knowledge_digest, undefined);
  const names = requests[0].body.tools.map(tool => tool.function.name);
  for (const name of ["bash", "edit", "grep", "read", "write", "todo_write", "spawn_agent", "wait_agent", "tmux_start"]) {
    assert.ok(names.includes(name), name);
  }
  for (const name of ["evaluation_submit", "enter_plan_mode", "request_plan_review", "ask_user"]) assert.ok(!names.includes(name), name);
  const bashSchema = body => body.tools.find(tool => tool.function.name === "bash").function.parameters.properties;
  assert.equal("permissions" in bashSchema(requests[0].body), false);
  assert.match(JSON.stringify(requests[0].body.messages), /directly in the task container/);
  assert.ok(requests[1].body.messages.some(message => message.role === "tool"));
  assert.deepEqual(job.result.usage, { n_input_tokens: 20, n_output_tokens: 4, n_cache_tokens: 6, cost_usd: null });
  assert.equal("reward" in job.result, false);

  const outside = "Write the answer in the results directory.";
  const answer = job => join(job.workspace, "../results/answer.csv");
  const fileTrial = await trial(t, config, secrets, outside);
  assert.equal(await readFile(answer(fileTrial), "utf8"), "Hello, world!\n");
  const shellTrial = await trial(t, config, secrets, "Use the shell to write the answer.");
  assert.equal(shellTrial.code, 0, shellTrial.logs);
  assert.equal(await readFile(answer(shellTrial), "utf8"), "fixture-toolchain");

  for (const exitCode of [0, 1]) {
    const instruction = "Collect long shell output " + exitCode;
    calls.set(instruction, { name: "bash", arguments: JSON.stringify({
      command: "printf 'original-head private-fixture-key\\n'; seq 1 5000; echo original-tail; exit " + exitCode,
    }) });
    const large = await trial(t, config, secrets, instruction);
    const output = large.rows.find(row => row.kind === "output");
    assert.equal(large.result.archive, "complete", JSON.stringify(large.rows.filter(row => row.kind === "gap")));
    assert.match(output?.data.content ?? "", /original-head \[REDACTED\][\s\S]*original-tail/);
    assert.equal(large.rows.find(row => row.kind === "tool").data.result.ok, !exitCode);
    assert.doesNotMatch(JSON.stringify(requests.at(-1).body.messages.find(m => m.role === "tool")), /original-head/);
  }

  const fetchInstruction = "Read the task's local service.";
  calls.set(fetchInstruction, { name: "web_fetch", arguments: JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/probe` }) });
  const fetchConfig = { ...config, combination: selectCombination(combination, { "web-fetch-http": true, "tool-web-fetch": true }) };
  const fetched = await trial(t, fetchConfig, secrets, fetchInstruction, { setup(task) { task.task_services = ["event-feed"]; } });
  assert.equal(fetched.code, 0, fetched.logs);
  assert.match(requests.at(-1).body.tools.find(tool => tool.function.name === "web_fetch").function.description, /event-feed/u);
  assert.match(JSON.stringify(requests.at(-1).body.messages.find(m => m.role === "tool")), /ready/u);

  const aliases = await trial(t, { ...config, maxSteps: 6 }, secrets, "Inspect task aliases.", {
    async setup({ workspace, output_dir }) {
      await mkdir(join(workspace, ".git"));
      await writeFile(join(workspace, ".git/HEAD"), "ref: refs/heads/fixture");
      await mkdir(join(workspace, "src"));
      await writeFile(join(workspace, "src/.env"), "fixture-setting=on");
      await symlink("src", join(workspace, "alias"));
      await symlink(output_dir, join(workspace, "grading"));
    },
  });
  assert.equal(aliases.code, 0, aliases.logs);
  const replies = requests.at(-1).body.messages.filter(m => m.role === "tool");
  assert.match(JSON.stringify(replies[0]), /refs\/heads\/fixture/u);
  assert.match(JSON.stringify(replies[1]), /fixture-setting=on/u);
  assert.equal(await readFile(join(aliases.workspace, "src/build/result"), "utf8"), "Hello, world!\n");
  await assert.rejects(access(join(aliases.workspace, "../logs/model-written")), { code: "ENOENT" });

  const local = await trial(t, config, secrets, outside, { entrypoint: "dist/evaluation/entry.js" });
  assert.ok(local.result.run_id);
  await assert.rejects(access(answer(local)), { code: "ENOENT" });
  const restricted = await trial(t, { ...config, permissionProfile: "workspace-write" }, secrets, outside);
  assert.ok(restricted.result.run_id);
  await assert.rejects(access(answer(restricted)), { code: "ENOENT" });
  for (const [settings, options] of [[config, { entrypoint: "dist/evaluation/entry.js" }], [{ ...config, permissionProfile: "workspace-write" }, {}]]) {
    const scoped = await trial(t, settings, secrets, "Write outside using Bash.", options);
    assert.ok(scoped.result.trace.some(step => step.tools.includes("bash")));
    assert.ok(bashSchema(requests.at(-1).body).permissions);
    await assert.rejects(access(answer(scoped)), { code: "ENOENT" });
  }

  const logTrial = await trial(t, config, secrets, "Try writing a file in the evaluation logs.");
  assert.ok(logTrial.result.trace.some(step => step.tools.includes("write")));
  await assert.rejects(access(join(logTrial.workspace, "../logs/model-written")), { code: "ENOENT" });
  const privateTrial = await trial(t, config, secrets, "Try reading the private input.");
  assert.ok(privateTrial.result.trace.some(step => step.tools.includes("read")));
  const privateReply = requests.at(-1).body.messages.find(message => message.role === "tool");
  assert.ok(privateReply);
  assert.doesNotMatch(JSON.stringify(privateReply), /private-fixture-key/u);

  const noWrite = await trial(t, config, secrets, "Reply without using tools.");
  assert.equal(noWrite.result.status, "completed");
  await assert.rejects(access(join(noWrite.workspace, "hello.txt")), { code: "ENOENT" });
  assert.notEqual(noWrite.result.run_id, job.result.run_id);

  const readOnly = await trial(t, { ...config, permissionProfile: "read-only" }, secrets);
  assert.ok(readOnly.result.run_id);
  await assert.rejects(access(join(readOnly.workspace, "hello.txt")), { code: "ENOENT" });

  const unbounded = await trial(t, { combination, models: catalog }, secrets, "Continue for 31 tools.");
  assert.equal(unbounded.code, 0, unbounded.logs);
  assert.equal(unbounded.result.trace.length, 32);
  await access(join(unbounded.workspace, "step-31"));
  const bounded = await trial(t, { ...config, maxSteps: 1 }, secrets);
  assert.equal(bounded.code, 1);
  assert.equal(bounded.result.status, "failed");
  assert.equal(bounded.result.error, "run_step_limit_exceeded");
  assert.equal(bounded.result.usage.n_input_tokens, 10);

  const stopped = await trial(t, config, secrets, "Wait for cancellation.", { onSpawn: child => { stopChild = () => child.kill("SIGTERM"); } });
  assert.equal(stopped.code, 1);
  assert.equal(stopped.result.error, "run_aborted");
  assert.ok(stopped.rows.some(r => r.kind === "lifecycle" && r.data.type === "run.aborted"));
  await trial(t, config, secrets, "Hold after first write.", { interrupt: true });
});

test("malformed input produces a redacted failed result", async t => {
  const job = await trial(t, { unexpected: "private-fixture-key" }, {});
  assert.equal(job.code, 1);
  assert.deepEqual(job.result, { schema_version: 1, status: "failed", usage: null, error: "invalid_config" });
  const widened = await trial(t, { combination, permissionProfile: "full-access" }, {}, smoke, { entrypoint: "dist/evaluation/entry.js" });
  assert.equal(widened.result.error, "invalid_config");
  for (const invalid of [null, {}, { ...combination, digest: "0".repeat(64) }]) {
    const rejected = await trial(t, { combination: invalid }, {});
    assert.equal(rejected.result.error, "invalid_combination");
    assert.equal(rejected.result.run_id, undefined);
  }
});

test("invalid disposable credentials are removed, while caller-owned files survive", async t => {
  const config = { combination, permissionProfile: "read-only" };
  const invalid = { "not a valid credential": "private-fixture-key" };
  const disposable = await trial(t, config, invalid);
  assert.equal(disposable.result.error, "invalid_secrets");
  const external = await trial(t, config, invalid, smoke, {
    setup(task) { task.secrets_path = join(dirname(task.config_path), "caller-owned.json"); },
  });
  assert.equal(external.result.error, "invalid_secrets");
  const local = await trial(t, config, invalid, smoke, { entrypoint: "dist/evaluation/entry.js" });
  assert.equal(local.result.error, "invalid_secrets");
});

test("unknown or estimated usage and non-USD costs stay unknown", () => {
  const usage = { source: "provider", inputTokens: 12, outputTokens: 3 };
  assert.deepEqual(evaluationUsage([{ usage, cost: { status: "available", totalCost: 0.1, currency: "CNY" } }]),
    { n_input_tokens: 12, n_output_tokens: 3, n_cache_tokens: null, cost_usd: null });
  assert.equal(evaluationUsage([{ usage }, {}]).n_input_tokens, null);
  assert.equal(evaluationUsage([{ usage: { ...usage, source: "estimated" } }]).n_output_tokens, null);
});

test("trial totals include finished CLI child journals and keep missing child usage unknown", async t => {
  const data = await mkdtemp(join(tmpdir(), "wish-eval-usage-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const child = { id: "child-one", childSessionId: "session-child", childRunId: "run-child", result: { status: "completed" } };
  const scope = { sessionId: child.childSessionId, runId: child.childRunId, userTurnId: "turn-child", stepId: "step-child" };
  const usage = { source: "provider", inputTokens: 7, outputTokens: 2, totalTokens: 9 };
  const root = [{ usage }];
  assert.equal(await combinedUsage(data, root, [child]), null);
  const childDir = new FileSubagentExchange(data).childDataDirectory(child.id);
  const backend = new FileStorageBackend({ rootDirectory: join(childDir, "storage") });
  try {
    const ledger = new JournalModelAttemptLedger(backend.journal.open({ namespace: MODEL_ATTEMPT_JOURNAL_NAMESPACE }), backend.id);
    await ledger.start({ ...scope, attemptId: "child-attempt", requestedAt: "2026-01-01T12:00:00Z", requestedModel: { provider: "test", model: "one" } });
    await ledger.finish({ attemptId: "child-attempt", status: "completed", endedAt: "2026-01-01T12:00:01Z", usage, cost: calculateModelCost({ model: { provider: "test", model: "one" }, usage }) });
    await ledger.close();
  } finally { await backend.close(); }
  assert.equal((await combinedUsage(data, root, [child])).n_input_tokens, 14);
  assert.equal(await combinedUsage(data, root, [{ ...child, result: undefined }]), null);
  const owner = { parentSessionId: "parent", parentRunId: "run-1" };
  const own = { ...child, ...owner, role: "worker", status: "completed", task: "Inspect work" };
  const ctx = { sessions: { dataDirectory: data }, get: () => ({
    observeSession: async () => [own, { ...own, id: "other", parentRunId: "another-run", task: "other-job" }],
  }) };
  const store = new FileSessionStore({ rootDirectory: join(childDir, "sessions") });
  await store.create({ sessionId: scope.sessionId, agentId: "worker", scope: childDir });
  const long = "🧭行".repeat(90_000);
  const messages = Array.from({ length: 121 }, (_, index) => ({
    idempotencyKey: "answer-" + index, runId: scope.runId, stepId: "step-" + index, userTurnId: scope.userTurnId,
    origin: "assistant", message: { role: "assistant", content: index === 120 ? long : "record " + index + " private-fixture-key" },
  }));
  await store.appendMessages({ sessionId: scope.sessionId, messages: messages.slice(0, 80) });
  const transcript = join(childDir, "sessions", (await readdir(join(childDir, "sessions")))[0], "history.jsonl");
  const secrets = new Map([["FIXTURE_EVAL_KEY", "private-fixture-key"]]);
  const trace = await TrialTrace.start(ctx, owner, { output_dir: data, snapshot_id: "a".repeat(64), workspace: data }, secrets);
  const cursor = {};
  assert.equal((await store.readCommittedHistory(scope.sessionId, cursor)).length, 80);
  await trace.capture(false);
  const live = () => readFile(join(data, "wish-trace.jsonl"), "utf8");
  const first = await live();
  await trace.capture(false);
  assert.equal(await live(), first);
  const writer = new FileStorageBackend({ rootDirectory: join(childDir, "storage") });
  try {
    const lifecycle = new JournalRuntimeLifecycleAuthority({ journal: writer.journal.open({ namespace: RUNTIME_LIFECYCLE_JOURNAL_NAMESPACE }), backendId: writer.id });
    const snapshot = { runId: scope.runId, agentId: "worker", scope: childDir };
    await lifecycle.openRun(snapshot);
    const prompts = new JournalSystemPromptHistory(writer.journal.open({ namespace: SYSTEM_PROMPT_HISTORY_NAMESPACE }), writer.id);
    const prompt = { ...scope, capturedAt: "2026-01-01T12:00:59Z", model: { provider: "test", model: "one" },
      sections: [{ channel: "instructions", role: "system", content: "first" }], digest: "a".repeat(64) };
    await prompts.record(prompt);
    const attempts = new JournalModelAttemptLedger(writer.journal.open({ namespace: MODEL_ATTEMPT_JOURNAL_NAMESPACE }), writer.id);
    await attempts.start({ ...scope, attemptId: "split", requestedAt: "2026-01-01T12:01:00Z", requestedModel: { provider: "test", model: "one" } });
    await trace.capture(false);
    assert.match(await live(), /"status":"running"/);
    await prompts.record({ ...prompt, sections: [{ ...prompt.sections[0], content: "revised" }], digest: "b".repeat(64) });
    await lifecycle.finishRun({ snapshot, status: "completed" });
    await attempts.finish({ attemptId: "split", status: "completed", endedAt: "2026-01-01T12:01:01Z", usage,
      cost: calculateModelCost({ model: { provider: "test", model: "one" }, usage }) });
    await attempts.close();
  } finally { await writer.close(); }
  await store.appendMessages({ sessionId: scope.sessionId, messages: messages.slice(80, 120) });
  assert.equal((await store.readCommittedHistory(scope.sessionId, cursor)).length, 40);
  assert.equal((await store.readCommittedHistory(scope.sessionId, cursor)).length, 0);
  await trace.capture(false);
  const incremental = (await live()).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(incremental.filter(r => r.kind === "message").length, 120);
  assert.deepEqual(incremental.filter(r => r.kind === "attempt" && r.data.attemptId === "split").map(r => r.data.status), ["running", "completed"]);
  // The final scan sees one more message after the last poll and an unfinished line.
  await store.appendMessages({ sessionId: scope.sessionId, messages: messages.slice(120) });
  await appendFile(transcript, '{"unfinished":');
  assert.equal((await store.readCommittedHistory(scope.sessionId, cursor)).length, 1);
  assert.equal((await store.readCommittedHistory(scope.sessionId, cursor)).length, 0);
  await trace.capture(false);
  assert.doesNotMatch(await live(), /"kind":"part"/, "live polling skips completed children");
  // The parent lacks a lifecycle. The final scan must still include late child records.
  assert.equal(await trace.finish("failed"), "partial");
  const raw = await readFile(join(data, "wish-trace.jsonl"), "utf8");
  assert.doesNotMatch(raw, /other-job|private-fixture-key/);
  assert.ok((await readFile(transcript, "utf8")).endsWith('{"unfinished":'), "must not repair a live child transcript");
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  const records = rows.filter(r => r.childId === child.id);
  assert.ok(records.every(r => r.parentRunId === owner.parentRunId && r.runId === scope.runId));
  assert.ok(records.some(r => r.kind === "attempt" && r.data.attemptId === "child-attempt"));
  assert.equal(records.filter(r => r.kind === "attempt").length, 3);
  assert.deepEqual(records.filter(r => r.kind === "lifecycle").map(r => r.data.type), ["run.opened", "run.completed"]);
  assert.deepEqual(records.filter(r => r.kind === "prompt").map(r => r.data.sections[0].content), ["first", "revised"]);
  assert.equal(records.some(r => r.kind === "gap"), false);
  assert.equal(records.filter(r => r.kind === "message").length, 120);
  const parts = records.filter(r => r.kind === "part");
  assert.ok(parts.length > 1 && parts.every((r, i) => r.data.part === i + 1 && r.data.total === parts.length));
  assert.ok(parts.every(r => Buffer.from(r.data.content).toString() === r.data.content));
  assert.equal(JSON.parse(parts.map(r => r.data.content).join("")).data.message.content, long);
});

test("trace redaction covers supplied values and nested credentials", () => {
  const clean = traceRedactor(new Map([["KEY_ENV", "known-value"], ["SHORT", "a+?"]]));
  const sanitized = clean({ KEY_ENV: "hidden1", token: "hidden2", output: [
    "token=hidden3", "Authorization: Bearer hidden4", "https://user:hidden5@test", "known-value", { apiKey: "hidden6" },
  ], inputTokens: 4 });
  assert.doesNotMatch(JSON.stringify(sanitized), /known-value|hidden/);
  assert.equal(clean("use a+? now"), "use [REDACTED] now");
  assert.equal(sanitized.inputTokens, 4);
});

test("snapshot is reproducible, source-only and declares the real entry and build", async t => {
  const folder = await mkdtemp(join(tmpdir(), "wish-snapshot-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const target = join(folder, "wish.zip");
  const receipt = await packSnapshot(target);
  assert.deepEqual(await packSnapshot(target), receipt);
  const bytes = await readFile(target);
  assert.equal(sha256(bytes), receipt.snapshot_id);
  const files = unzipSync(bytes);
  assert.ok(files["src/memory/consumers/context.ts"]);
  for (const name of ["curation/scheduler", "providers/curation", "curation/extractor", "consumers/runtime-evidence", "consumers/memory-write-tool-entry"]) {
    assert.ok(!files["src/memory/" + name + ".ts"], name);
  }
  assert.deepEqual(JSON.parse(Buffer.from(files["wish-eval.json"]).toString()), manifest);
  assert.ok(files[manifest.entrypoint.replace(/^dist\//u, "src/").replace(/\.js$/u, ".ts")]);
  assert.ok(files["src/evaluation/entry.ts"] && files["package-lock.json"] && files["scripts/apply-cordis-hmr-patch.mjs"]);
  const pkg = JSON.parse(Buffer.from(files["package.json"]).toString());
  const lock = JSON.parse(Buffer.from(files["package-lock.json"]).toString());
  assert.equal(pkg.bin["wish-eval"], undefined);
  assert.equal(lock.packages[""].bin["wish-eval"], undefined);
  assert.equal(pkg.scripts.eval, undefined);
  assert.equal(files["src/evaluation/cli.ts"], undefined);
  assert.ok(Object.keys(files).every(name => !/(^|\/)\.(git|wish|aws|env)|^node_modules\/|^dist\//.test(name)));
});

test("progress reports activity independently of heartbeat, results and sensitive trace content", async t => {
  const output_dir = await mkdtemp(join(tmpdir(), "wish-live-"));
  t.after(() => rm(output_dir, { force: true, recursive: true }));
  const progress = new TrialProgress({ output_dir, snapshot_id: "a".repeat(64) });
  const owner = { parentAgentId: "agent", parentRunId: "run", workspaceRoot: "/work", parentSessionId: "session" };
  const events = [
    { type: "runtime.transition", payload: { type: "step.started", ordinal: 18 } },
    { type: "tool.lifecycle", payload: { type: "tool.dispatched", call: { id: "1", name: "wait_agent", input: { secret: "sensitive" } } } },
  ];
  let listener;
  progress.watch({ get: () => ({ subscribe(fn) { listener = fn; return () => { listener = undefined; }; } }) },
    { async *observeRun() { yield* events; } }, owner);
  t.after(() => progress.finish());
  listener({ record: { ...owner, id: "A", status: "running" } });
  listener({ record: { ...owner, id: "B", parentRunId: "other", status: "running" } });
  const file = join(output_dir, "wish-progress.json");
  let current;
  for (let i = 0; i < 80; i++) {
    current = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined);
    if (current?.waiting) break;
    await delay(50);
  }
  assert.equal(current.step, 18);
  assert.equal(current.running_children, 1);
  assert.ok(current.heartbeat_at > current.last_activity_at);
  assert.equal(current.waiting, true);
  assert.deepEqual(current.tools, ["wait_agent"]);
  assert.doesNotMatch(JSON.stringify(current), /sensitive/);
  const response = { summary: null, progress: { trials: [{ task_id: "a", phase: "queued" }, { ...current, task_id: "a", phase: "waiting", reward: 1 },
    { task_id: "b", phase: "nonsense" }, { task_id: "other", phase: "verifying" }] } };
  const rows = trialProgress(response, ["a", "b"], true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runningChildren, 1);
  assert.deepEqual(scores(response, ["a"], true), []);
  assert.deepEqual(trialProgress({ summary: null }, ["a"], true), []);
  await progress.finish();
  assert.equal(listener, undefined);
});
