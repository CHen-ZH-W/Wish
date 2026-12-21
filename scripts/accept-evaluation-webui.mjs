import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as http } from "node:http";
import { createServer as https } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { bootstrap } from "../dist/boot/bootstrap.js";
import { managedWebUi } from "../dist/apps/webui/host/composition.js";
import { ProfileRecordStore } from "../dist/agent-profiles/store.js";
import { digest } from "../dist/agent-profiles/validation.js";
import { EvaluationClient } from "../dist/evaluation/client.js";
import { captureCombination, selectCombination } from "../dist/evaluation/composition.js";
import { connectionEnvironment } from "../dist/evaluation/connection.js";
import { InvalidCombinationError } from "../dist/evaluation/protocol.js";
import { sha256 } from "../dist/evaluation/snapshot.js";
import { models } from "./fixtures/candidates.mjs";

const listen = async server => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return server.address().port; };
const body = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks); };
const taskId = "sample-project-1";
const suiteRevision = "0123456789abcdef".repeat(4);
const manifest = JSON.parse(await readFile(new URL("../wish-eval.json", import.meta.url), "utf8"));

async function checkLegacyPlanDraft(host, runId) {
  const ctx = host.surfaceContext, storage = ctx.get("storageBackend");
  const lease = storage.acquire(storage.id, { kv: { list: true } });
  try {
    const bases = new ProfileRecordStore(lease, lease.id, "evaluation/bases/v1", value => value);
    const records = new ProfileRecordStore(lease, lease.id, "evaluation/runs/v1", value => value);
    const currentRun = await records.get(runId), base = await bases.get(currentRun.base);
    const slots = [...base.combination.plugins,
      { id: "tool-plan", name: "cordis:plan-tools", enabled: false, configurable: true, config: {} },
      { id: "plan-storage", name: "cordis:plan-storage", enabled: true, configurable: true, config: { backendId: "file" } }];
    const legacy = { ...base, combination: { plugins: slots, digest: digest(slots) },
      sourcePlugins: base.sourcePlugins.map(p => p.id === "plan-storage" ? { id: p.id, enabled: true, configurable: true } : p) };
    const key = digest(legacy);
    await bases.create(key, legacy);
    const groups = [{ label: "旧对照", changes: { "tool-plan": true, "tool-todo": false } }];
    const draft = { id: randomUUID(), kind: "draft", base: key, created: currentRun.created, model: base.model, revision: 1,
      sessionId: "legacy-plan", suite: "wish-smoke", tasks: ["wish-smoke"], concurrency: 1, groups };
    await records.create(draft.id, draft);
    await ctx.get("evaluationWorkbench").use(async b => {
      const opened = await b.openDraft(draft.id);
      assert.ok(opened.plugins.every(p => p.id !== "tool-plan" && p.id !== "plan-storage"));
      assert.deepEqual(opened.saved.selection.groups[0].changes, { "tool-todo": false });
      assert.equal(opened.filteredPlugins.find(p => p.id === "plan-storage").reason, "plan-mode");
      await assert.rejects(b.saveDraft(draft), /已筛除 Plan/u);
      await assert.rejects(b.submit(draft), /已筛除 Plan/u);
      const submitted = await b.submitSessionDraft(draft.sessionId, draft.id, 1);
      const frozen = await bases.get(submitted.base);
      assert.notEqual(submitted.base, key);
      assert.equal(frozen.snapshot, legacy.snapshot);
      assert.ok(frozen.combination.plugins.filter(p => ["tool-plan", "plan-storage"].includes(p.id)).every(p => !p.enabled && !p.configurable));
      const replay = await b.submit({ ...draft, groups: opened.saved.selection.groups });
      assert.equal(replay.base, submitted.base);
      assert.deepEqual(await bases.get(key), legacy);

      const historical = { ...currentRun, id: randomUUID(), base: key, groups: [{ ...currentRun.groups[0], ...groups[0],
        digest: selectCombination(legacy.combination, groups[0].changes).digest, status: "completed" }] };
      await records.create(historical.id, historical);
      const old = await b.submit({ ...draft, groups, id: historical.id, revision: historical.draftRevision });
      assert.equal(old.base, key);
      assert.equal(old.groups[0].changes["tool-plan"], true);

      const { sourcePlugins, ...withoutSource } = legacy;
      const oldest = { ...draft, id: randomUUID(), base: digest(withoutSource) };
      await bases.create(oldest.base, withoutSource);
      await records.create(oldest.id, oldest);
      const partial = await b.openDraft(oldest.id);
      assert.equal(partial.partialPluginRecord, true);
      assert.deepEqual(partial.filteredPlugins, [{ id: "plan-storage", reason: "plan-mode" }]);
    });
  } finally { lease.release(); }
}

test("WebUI and conversation share evaluation drafts, submissions and scored history", { timeout: 150_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "wish-webui-eval-"));
  let host, browser, service, provider, proofPath;
  let notifyPoll, releasePoll;
  const pollStarted = new Promise(resolve => { notifyPoll = resolve; });
  const pollGate = new Promise(resolve => { releasePoll = resolve; });
  t.after(async () => {
    releasePoll();
    await browser?.close(); await host?.dispose();
    for (const server of [service, provider]) if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const requests = [], payloads = [], keys = [], uploads = [], tools = [];
  const traceRequests = [];
  const chatSubmissions = [], chatJobs = new Map(), chatTools = ["evaluation_catalog", "evaluation_draft", "evaluation_submit", "evaluation_status"];
  let chatCall, chatStarted = false, chatCallNumber = 0, legacySubmit;
  const activeJobId = "run-" + "9".repeat(32);
  const secondJobId = "run-" + "8".repeat(32);
  let cancellations = 0;
  let failOnce = true, runtimeReady = false, serviceAvailable = true;
  let offeredRevision = suiteRevision;
  const networks = ["proxy", "closed-book", "direct"];
  let smokeStatus = "queued", holdSmokePoll = false;
  let finishFirstCheck;
  const firstCheck = new Promise(resolve => { finishFirstCheck = resolve; });
  service = https({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/v1/capabilities") {
      await firstCheck;
      if (!serviceAvailable) return send(503, { error: "service_unavailable" });
      if (req.headers.authorization !== "Bearer test-discovery-token") return send(403, { error: "insufficient_scope" });
      return send(200, { protocol: "wish-eval-v1", schema_version: 1, runtime_ready: runtimeReady,
        agent_networks: networks, network_checks: { proxy: { model: "reachable", search: "reachable" } },
        max_repetitions: 4,
        suites: { "wish-smoke": {} }, benchmarks: { fixture: { task_ids: [taskId, "sample-project-2"], ready: true, task_count: 2, revision: offeredRevision } } });
    }
    if (req.headers.authorization !== "Bearer test-run-token") return send(403, { error: "insufficient_scope" });
    if (req.url.includes("/trace/")) {
      traceRequests.push(req.url);
      const job = requests[0], start = "/v1/runs/" + job.id + "/trace/0?offset=";
      if (!req.url.startsWith(start)) return send(404, { error: "trace_unavailable" });
      const first = req.url === start + "0";
      const row = first
        ? { v: 1, seq: 1, runId: "main", sessionId: "one", kind: "message",
          data: { message: { role: "assistant", content: "fixture trace body" } } }
        : { v: 1, seq: 2, runId: "child", parentRunId: "main", sessionId: "two", childId: "child-1", role: "worker",
          kind: "tool", data: { result: { toolName: "bash", callId: "call-1", ok: false, error: { message: "fixture tool failure" } } } };
      return send(200, { id: job.id, task: taskId, snapshot_id: job.snapshot_id, rows: [row],
        next: first ? 300 : 600, more: first, state: "partial" });
    }
    if (req.url.startsWith("/v1/snapshots/")) {
      const id = req.url.split("/").at(-1);
      return send(uploads.includes(id) ? 200 : 404, { snapshot_id: id });
    }
    if (req.url === "/v1/snapshots") { const id = sha256(await body(req)); uploads.push(id); return send(201, { snapshot_id: id }); }
    if (req.url === "/v1/runs") {
      const input = JSON.parse(await body(req)), i = input.metadata.group;
      if (chatStarted) {
        legacySubmit?.(input);
        chatSubmissions.push(req.headers["idempotency-key"]);
        const id = "run-" + String(i + 4).repeat(32);
        chatJobs.set("/v1/runs/" + id, { id, status: "completed", summary: { trials: [{ task: input.suite, status: i ? "failed" : "passed",
          reward: i ? 0 : 1, n_input_tokens: i ? 29 : 20, n_output_tokens: i ? 5 : 3 }] } });
        return send(201, { id, snapshot_id: input.snapshot_id, status: "queued" });
      }
      if (input.suite === "wish-smoke") return send(201, { id: i ? secondJobId : activeJobId, snapshot_id: input.snapshot_id, status: smokeStatus });
      keys.push(req.headers["idempotency-key"]);
      if (i === 1 && failOnce) { failOnce = false; return send(503, { error: "test_busy" }); }
      payloads[i] = input;
      const job = { id: "run-" + String(i + 1).repeat(32), snapshot_id: input.snapshot_id, status: "queued" };
      requests[i] = job;
      return send(201, job);
    }
    if (chatJobs.has(req.url)) return send(200, chatJobs.get(req.url));
    if (req.url === "/v1/runs/" + secondJobId + "/cancel" && req.method === "POST") {
      cancellations++;
      return send(200, { id: secondJobId, status: "cancelled" });
    }
    if (req.url === "/v1/runs/" + secondJobId) return send(200, { id: secondJobId, status: cancellations ? "cancelled" : smokeStatus });
    if (req.url === "/v1/runs/" + activeJobId) {
      if (!holdSmokePoll) return send(200, { id: activeJobId, status: smokeStatus,
        ...(smokeStatus === "running" && { progress: { trials: [{ task_id: "wish-smoke", phase: "waiting",
          step: 18, tools: ["wait_agent"], seconds: 272, running_children: 3, ended_children: 1,
          last_activity_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() }] } }) });
      notifyPoll(); await pollGate;
      return send(200, { id: activeJobId, status: "completed", summary: { trials: [] } });
    }
    const i = requests.findIndex(job => req.url === "/v1/runs/" + job.id);
    if (i >= 0) return send(200, { ...requests[i], status: i ? "failed" : "completed", ...(i && { error: "evaluation_failed_see_local_log" }), summary: { trials: [{
      task: taskId, status: i ? "failed" : "passed", reward: i ? 0 : 1, seconds: 12, n_input_tokens: 21, n_output_tokens: 3,
      wish: i ? { error: "bootstrap_failed" } : { trace: [{ step: "step-c8c8e3e36fdf", status: "completed", tools: ["read"] }] },
    }] } });
    send(404, {});
  });
  const port = await listen(service);
  provider = http(async (req, res) => {
    const data = JSON.parse(await body(req));
    tools.push((data.tools ?? []).map(tool => tool.function.name));
    assert.equal(req.headers.authorization, "Bearer isolated-model-credential");
    assert.equal(req.headers["x-api-key"], "isolated-header");
    res.writeHead(200, { "content-type": "text/event-stream" });
    let call;
    if (chatCall && tools.at(-1).includes("evaluation_catalog")) {
      chatCall.frames.push(data);
      const result = data.messages.findLast(m => m.role === "tool" && m.tool_call_id === chatCall.id);
      if (result) chatCall.output = result.content;
      else if (chatCall.name && chatCall.frames.length === 1) call = chatCall;
    } else if (!chatStarted && tools.at(-1).includes("write") && !data.messages.some(m => m.role === "tool")) {
      call = { id: "local-write", name: "write", args: { path: proofPath, content: "evaluation fixture" } };
    }
    const delta = call ? { tool_calls: [{ index: 0, id: call.id, type: "function", function: {
      name: call.name, arguments: JSON.stringify(call.args),
    } }] } : { content: "Done." };
    for (const chunk of [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 } }]) res.write("data: " + JSON.stringify(chunk) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const model = models("http://127.0.0.1:" + await listen(provider) + "/v1");
  model.providers[0].auth = { type: "bearer", apiKeyEnv: "FIXTURE_EVAL_KEY" };
  model.providers[0].headers = { "x-api-key": { fromEnv: "FIXTURE_HEADER" } };
  const connection = join(dir, ".config/wish-eval/agent-lab"); await mkdir(connection, { recursive: true });
  await writeFile(join(dir, "token"), "test-run-token", { mode: 0o600 });
  await writeFile(join(dir, "discovery"), "test-discovery-token", { mode: 0o600 });
  await writeFile(join(connection, "connection.env"), "export WISH_EVAL_URL=https://127.0.0.1:" + port + "\nexport WISH_EVAL_CA_FILE=" + cert + "\nexport WISH_EVAL_TOKEN_FILE=" + join(dir, "discovery") + "\n");
  const environment = { CORDIS_HMR: "0", WISH_DATA_DIR: join(dir, "data"), WISH_WEBUI_WORKSPACE_ROOT: dir, WISH_PERMISSION_PROFILE: "read-only",
    WISH_SESSION_TITLE_ENABLED: "0", WISH_MEMORY_AUTO_CURATION: "0",
    WISH_GOAL_ENABLED: "0", WISH_WEB_SEARCH_PROVIDER: "deepseek", WISH_DEEPSEEK_SEARCH_API_KEY: "isolated-search-credential", WISH_WEB_FETCH_ENABLED: "1", WISH_MODELS_JSON: JSON.stringify(model), FIXTURE_EVAL_KEY: "isolated-model-credential", FIXTURE_HEADER: "isolated-header", UNRELATED_KEY: "unrelated-host-credential",
    WISH_EVAL_RUN_TOKEN_FILE: join(dir, "token") };
  const start = () => bootstrap({ surface: "webui", cwd: dir, homeDirectory: dir, environment,
    management: managedWebUi({ directory: join(dir, "management"), port: 0 }) });
  host = await start();
  const sessionTitle = "侧栏验收会话";
  await host.surfaceContext.get("sessions").manager.create({ sessionId: "sidebar-session", agentId: host.surfaceContext.get("agents").agentId,
    scope: dir, title: sessionTitle });
  const before = captureCombination(host.surfaceContext);
  assert.ok(before.plugins.every(p => p.id !== "tool-evaluation" && p.id !== "evaluation-workbench"));
  assert.ok(before.plugins.find(p => p.id === "tool-write" && p.enabled && p.configurable));
  assert.ok(before.plugins.find(p => p.id === "tool-web-search" && p.enabled && p.configurable));
  assert.equal(before.plugins.find(p => p.id === "goal-context")?.enabled, false);
  const reviewPlugins = ["tool-plan", "tool-tasks-update", "tool-workflow-start"];
  assert.deepEqual(before.sourcePlugins.filter(p => p.filteredBy === "human-review" && p.enabled).map(p => p.id).sort(), reviewPlugins);
  const planComponents = ["plan-storage", "plan-mode-adapters", "plan-tool-guidance", "tasks-tool-guidance", "workflow-graph-scheduler",
    "skills-plan-controls", "memory-plan-controls", "tasks-plan-controls", "workflow-plan-controls"];
  const excludedPlan = [...reviewPlugins, ...planComponents];
  assert.ok(before.plugins.every(p => !excludedPlan.includes(p.id)));
  assert.ok(before.sourcePlugins.every(p => !p.filteredBy || !p.configurable));
  assert.equal(before.sourcePlugins.find(p => p.id === "goal-context").filteredBy, undefined);
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1000 } });
  page.setDefaultTimeout(12_000);
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  const rail = page.getByRole("navigation", { name: "主要导航" });
  const evaluationEntry = rail.getByRole("button", { name: "评测", exact: true });
  const conversationEntry = rail.getByRole("button", { name: "会话", exact: true });
  const expandSidebar = rail.getByRole("button", { name: "展开侧栏", exact: true });
  const sidebar = page.locator("#wish-sidebar");
  const evaluationNav = sidebar.getByRole("navigation", { name: "评测导航" });
  const historyLink = evaluationNav.getByRole("button", { name: "评测历史", exact: true });
  const sessionList = sidebar.getByRole("navigation", { name: "会话列表", exact: true });
  const sessionLink = sessionList.getByRole("button", { name: sessionTitle, exact: true });
  const evaluation = page.locator(".eval-page");
  const status = evaluation.locator(".eval-connection");
  const progress = evaluation.locator(".eval-progress");
  const submit = evaluation.getByRole("button", { name: "提交评测" });
  const refocus = () => page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  const expectStatus = async label => {
    await status.filter({ hasText: label }).waitFor();
    assert.equal(await status.innerText(), label);
  };
  async function checkDisplayIdentifiers() {
    const display = await page.locator(".eval-page, .eval-navigation").evaluateAll(nodes => nodes.map(node =>
      [node.innerText, ...Array.from(node.querySelectorAll("[title],[aria-label]"), element => [element.title, element.getAttribute("aria-label")].join(" "))].join("\n")).join("\n"));
    assert.doesNotMatch(display, /\b[a-f0-9]{12,}\b|run-[a-f0-9]{32}|bootstrap_failed|evaluation_failed_see_local_log|test_busy/iu);
  }
  async function enter() {
    await page.goto(host.context.get("webManagementHost").url);
    await evaluationEntry.click();
  }
  async function checkEvaluationWorkspace(open = true) {
    await evaluation.waitFor();
    assert.equal(await sessionList.count(), 0, "evaluation must not show the conversation list");
    assert.equal(await sidebar.isVisible(), open);
    assert.equal(await expandSidebar.isVisible(), !open);
    if (open) await evaluationNav.waitFor();
    const main = page.locator("#workspace-main");
    assert.equal(await main.evaluate(node => node.inert), false);
    const left = await (open ? sidebar : rail).boundingBox(), mainBox = await main.boundingBox();
    assert.ok(Math.abs(mainBox.x - left.x - left.width) <= 1, "evaluation uses the shared workspace columns");
  }
  // Register another feature after Evaluation, as happens when its plugin is enabled later.
  const moduleManifest = "**/assets/ui-modules.json";
  await page.route(moduleManifest, async route => {
    const response = await route.fetch(), manifest = await response.json();
    await route.fulfill({ response, json: { ...manifest, modules: manifest.modules.filter(item => item.id !== "SkillsClientUi") } });
  });
  await enter();
  await expectStatus("正在检查评测端连接…");
  finishFirstCheck();
  await expectStatus("评测端已连接");
  await checkEvaluationWorkspace();
  const skillsEntry = rail.getByRole("button", { name: "Skills", exact: true });
  assert.equal(await skillsEntry.count(), 0);
  await page.unroute(moduleManifest);
  await skillsEntry.waitFor();
  const railLabels = await rail.locator(".rail-button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label")));
  assert.deepEqual(railLabels.slice(-2), ["评测", "设置与插件"]);
  await conversationEntry.click();
  await sessionLink.waitFor();
  await sidebar.getByRole("button", { name: "收起侧栏", exact: true }).click();
  await evaluationEntry.click();
  await checkEvaluationWorkspace(false);
  await conversationEntry.click();
  assert.equal(await sidebar.isVisible(), false, "returning to conversations preserves the collapsed sidebar");
  await expandSidebar.click();
  await sessionLink.waitFor();
  await evaluationEntry.click();
  await evaluationNav.getByRole("button", { name: "新建评测", exact: true }).click();
  const pluginEditor = evaluation.locator("details.eval-choices");
  const webSection = pluginEditor.getByRole("group", { name: "网页搜索与抓取" });
  const filter = pluginEditor.getByRole("searchbox", { name: "筛选插件" });
  const webPlugins = ["tool-web-fetch", "tool-web-search", "web-fetch-http", "web-search"];
  const fixedComponents = evaluation.locator("details").filter({ has: page.getByText("固定运行组件", { exact: true }) });
  async function checkFixedComponentLayout() {
    await fixedComponents.locator("summary").click();
    await fixedComponents.locator("code").first().waitFor();
    const widths = await fixedComponents.locator("summary + *").evaluate(list => {
      const editor = list.closest(".eval-editor");
      const pane = editor.parentElement;
      const style = getComputedStyle(pane);
      return {
        pane: pane.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        editor: editor.clientWidth,
        panel: list.parentElement.clientWidth,
        list: list.clientWidth,
        content: list.scrollWidth,
      };
    });
    t.diagnostic(`Fixed runtime components at ${page.viewportSize().width}px: ${JSON.stringify(widths)}`);
    assert.ok(Math.abs(widths.list - widths.panel) <= 1, "the component list fills the expanded panel");
    assert.ok(Math.abs(widths.editor - widths.pane) <= 1, "the draft fills the available workspace");
    assert.ok(widths.content <= widths.list, "component names wrap within the list");
  }
  await webSection.waitFor();
  assert.equal(await webSection.getByRole("button").count(), 0);
  assert.equal(await pluginEditor.getByText(/网页搜索可能找到公开题解/u).count(), 0);
  const network = evaluation.getByRole("combobox", { name: "联网策略" });
  assert.equal(await network.inputValue(), "proxy");
  assert.deepEqual(await network.locator("option").evaluateAll(options => options.map(o => [o.value, o.label])),
    [["proxy", "联网模式"], ["closed-book", "闭卷模式"]]);
  await evaluation.getByText("通过评测端代理联网。", { exact: true }).waitFor();
  await evaluation.getByText(/评测端连通性检查.*模型 可达.*搜索 可达/u).waitFor();
  networks.splice(1, 1);
  await refocus();
  await network.locator('option[value="closed-book"]:disabled').waitFor({ state: "attached" });
  networks.push("closed-book");
  await refocus();
  await network.locator('option[value="closed-book"]:enabled').waitFor({ state: "attached" });
  await network.selectOption("closed-book");
  await evaluation.getByText("禁止访问公网，仅保留模型调用和题目内部服务。", { exact: true }).waitFor();
  await webSection.getByText("闭卷模式下已停用").waitFor();
  assert.equal(await webSection.locator("input:disabled:not(:checked)").count(), 4);
  assert.equal(await evaluation.getByText(/搜索服务 · deepseek/u).count(), 0);
  assert.equal(await pluginEditor.locator("summary small").innerText(), "4 项变更");
  await network.selectOption("proxy");
  assert.equal(await webSection.locator("input:enabled:checked").count(), 4);
  assert.equal(await pluginEditor.locator("summary small").innerText(), "0 项变更");
  const repetitions = evaluation.getByRole("spinbutton", { name: "每题重复次数" });
  assert.equal(await repetitions.inputValue(), "1");
  assert.equal(await repetitions.getAttribute("max"), "4");
  assert.equal(await evaluation.getByRole("checkbox", { name: "Memory (0)" }).isChecked(), false);
  await checkEvaluationWorkspace();
  await checkFixedComponentLayout();
  await checkDisplayIdentifiers();
  assert.deepEqual((await webSection.locator("code").allTextContents()).sort(), webPlugins);
  assert.equal(await webSection.locator("input:checked").count(), 4);
  const duplicate = evaluation.getByRole("button", { name: "复制组合" });
  const closeGroup = name => evaluation.getByRole("button", { name: `移除组合「${name}」`, exact: true });
  const groupName = evaluation.getByRole("textbox", { name: "组合名" });
  assert.equal(await closeGroup("基线").count(), 0);
  await duplicate.click();
  const closeIconPath = await closeGroup("基线").locator("svg path").getAttribute("d");
  await duplicate.click();
  await groupName.fill("要保留的组合");
  await closeGroup("对照 2").click();
  assert.equal(await groupName.inputValue(), "要保留的组合");
  await closeGroup("要保留的组合").press("Enter");
  assert.equal(await groupName.inputValue(), "基线");
  assert.equal(await closeGroup("基线").count(), 0);
  await duplicate.click();
  assert.equal(await evaluation.getByRole("combobox", { name: "试题工作区权限" }).count(), 0);
  const filtered = evaluation.locator(".eval-editor details.eval-filtered");
  await filtered.locator("summary").click();
  const filterCount = Number(await filtered.locator("summary small").innerText());
  const excluded = await filtered.locator("code").allTextContents();
  assert.equal(excluded.length, filterCount);
  for (const id of [...excludedPlan, "interaction-tools", "evaluation-workbench", "tool-evaluation", "evaluation-webui-control"]) assert.ok(excluded.includes(id), id);
  for (const id of ["goal-context", "tool-web-search", "tool-todo", "evaluation", "timer"]) assert.ok(!excluded.includes(id), id);
  const editable = await pluginEditor.locator("label code").allTextContents();
  assert.ok(excluded.every(id => !editable.includes(id)), "filtered and editable plugin lists must be disjoint");
  assert.ok(["tool-todo", "tool-subagents", "tool-workflow-controls", "workflow-tool-guidance"].every(id => editable.includes(id)));
  await filter.fill("plan");
  assert.equal(await pluginEditor.getByRole("checkbox").count(), 0);
  await filter.fill("goal-round-driver");
  const goalDriver = pluginEditor.getByRole("checkbox", { name: /^goal-round-driver/u });
  assert.equal(await goalDriver.isChecked(), before.plugins.find(p => p.id === "goal-round-driver").enabled);
  await goalDriver.check();
  await goalDriver.uncheck();
  await filter.fill("");
  await filtered.locator("summary").click();
  assert.equal(await webSection.locator("input:checked").count(), 4);
  assert.equal(await pluginEditor.getByRole("group", { name: "Goal 自动续轮" }).count(), 0);
  assert.equal(await pluginEditor.getByText(/激活的 Goal 可以在模型回复后继续调用模型/u).count(), 0);
  await page.getByRole("checkbox", { name: "tool-write", exact: true }).uncheck();
  await filter.fill("网页搜索");
  assert.deepEqual((await webSection.locator("code").allTextContents()).sort(), ["tool-web-search", "web-search"]);
  const searchTool = webSection.getByRole("checkbox", { name: /网页搜索工具/u });
  const searchProvider = webSection.getByRole("checkbox", { name: /网页搜索服务/u });
  await searchProvider.uncheck();
  assert.equal(await searchTool.isChecked(), false);
  await searchTool.check();
  assert.equal(await searchProvider.isChecked(), true);
  await searchTool.uncheck();
  assert.equal(await searchProvider.isChecked(), true);
  await network.selectOption("closed-book");
  assert.equal(await webSection.locator("input:disabled:not(:checked)").count(), 2);
  await page.getByRole("button", { name: "基线", exact: true }).click();
  assert.equal(await network.inputValue(), "proxy");
  assert.equal(await webSection.locator("input:enabled:checked").count(), 2);
  await page.getByRole("button", { name: "对照 2", exact: true }).click();
  assert.equal(await network.inputValue(), "closed-book");
  await network.selectOption("proxy");
  assert.equal(await searchTool.isChecked(), false);
  assert.equal(await searchProvider.isChecked(), true);
  await filter.fill("tool-write");
  assert.equal(await webSection.count(), 0);
  await filter.fill("");
  await searchProvider.uncheck();
  await webSection.getByRole("checkbox", { name: /网页抓取服务/u }).uncheck();
  assert.equal(await webSection.locator("input:checked").count(), 0);
  await page.getByRole("button", { name: "基线", exact: true }).click();
  assert.equal(await webSection.locator("input:checked").count(), 4);
  assert.equal(await pluginEditor.getByRole("checkbox", { name: /Plan 审核工具/u }).count(), 0);
  assert.equal(Number(await filtered.locator("summary small").innerText()), filterCount);
  await page.getByRole("combobox", { name: "题集" }).selectOption("fixture");
  await page.getByRole("checkbox", { name: taskId }).check();
  await repetitions.fill("3");
  await evaluation.getByText(/2 组 × 1 题 × 3 轮 = 6 次解题/u).waitFor();
  await repetitions.fill("1");
  const runtimeHint = evaluation.getByText("评测端的运行环境尚未就绪。", { exact: true });
  await runtimeHint.waitFor();
  assert.equal(await submit.isDisabled(), true);
  await expectStatus("评测端已连接");
  runtimeReady = true;
  await refocus();
  await runtimeHint.waitFor({ state: "hidden" });
  let sendSubmission;
  const delayedSubmit = new Promise(resolve => { sendSubmission = resolve; });
  await page.route("**/api/controls/evaluation/default", async route => { await delayedSubmit; await route.continue(); }, { times: 1 });
  try {
    await submit.click();
    const sending = evaluation.getByRole("button", { name: "正在提交评测…" });
    await sending.waitFor();
    assert.equal(await sending.isDisabled(), true);
  } finally { sendSubmission(); }
  await evaluation.locator(".eval-groups").getByText("提交待重试", { exact: true }).waitFor();
  await evaluation.getByText("评测服务未能处理请求，请稍后重试。", { exact: true }).waitFor();
  await checkDisplayIdentifiers();
  await page.getByRole("button", { name: "继续提交" }).click();
  await page.locator("tbody td").nth(1).getByText("0", { exact: true }).waitFor();
  await progress.getByText("已返回 2 / 2 项结果").waitFor();
  await evaluation.getByRole("heading", { name: "评测结果" }).waitFor();
  assert.equal(await evaluation.locator(".eval-groups").getByText("联网模式", { exact: true }).count(), 2);
  const recentRecord = evaluationNav.getByRole("region", { name: "最近评测" }).getByRole("button", { name: /^fixture.*基线.*对照/u });
  await recentRecord.getByText("部分组合失败", { exact: true }).waitFor();
  assert.equal(uploads.length, 1);
  assert.equal(keys.length, 3); assert.equal(keys[1], keys[2]); assert.notEqual(keys[1], keys[0]);
  assert.equal(payloads[0].snapshot_id, payloads[1].snapshot_id);
  assert.deepEqual(traceRequests, []);
  const traceQuery = page.waitForRequest(req => req.url().endsWith("/api/queries/evaluation/default") &&
    req.method() === "POST" && req.postDataJSON().action === "trace");
  await evaluation.getByRole("button", { name: /^查看轨迹 · 基线/u }).click();
  const traceSelection = (await traceQuery).postDataJSON();
  const dialog = evaluation.getByRole("dialog", { name: /执行轨迹/u });
  await dialog.locator(".eval-trace-row > summary").click();
  await dialog.getByText("fixture trace body", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "下一页" }).click();
  await dialog.getByText(/子 Agent · worker/u).click();
  await dialog.getByText(/fixture tool failure/u).waitFor();
  await dialog.getByText(/部分记录/u).waitFor();
  await dialog.getByRole("button", { name: "上一页" }).click();
  await dialog.getByText(/还有更多记录/u).waitFor();
  await dialog.getByRole("button", { name: "刷新" }).click();
  await dialog.locator('.eval-trace-list[aria-busy="false"]').waitFor();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await evaluation.getByRole("button", { name: /^查看轨迹 · 对照/u }).click();
  await dialog.getByText("暂无轨迹文件。", { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/fixture trace body/u).count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(traceRequests, [0, 300, 0, 0].map(offset => "/v1/runs/" + requests[0].id + "/trace/0?offset=" + offset)
    .concat("/v1/runs/" + requests[1].id + "/trace/0?offset=0"));
  for (const payload of payloads) {
    assert.deepEqual(payload.task_ids, [taskId]);
    assert.equal(payload.agent_network, "proxy");
    assert.equal(payload.config.combination.plugins.find(p => p.id === "goal-round-driver").enabled, false);
    assert.equal(payload.metadata.suite_revision, suiteRevision);
    assert.equal(Object.hasOwn(payload.config, "permissionProfile"), false);
    assert.equal(Object.hasOwn(payload.config.combination.plugins.find(plugin => plugin.id === "agents").config, "permissionProfile"), false);
    const searches = ["web-search", "tool-web-search"].every(id => payload.config.combination.plugins.some(p => p.id === id && p.enabled));
    assert.equal(payload.config.search?.provider, searches ? "deepseek" : undefined);
    assert.deepEqual(payload.secrets, { FIXTURE_EVAL_KEY: "isolated-model-credential", FIXTURE_HEADER: "isolated-header",
      ...(searches && { WISH_DEEPSEEK_SEARCH_API_KEY: "isolated-search-credential" }) });
    assert.equal(payload.config.knowledge, undefined);
    assert.doesNotMatch(JSON.stringify(payload.config), /isolated-model-credential|isolated-header|isolated-search-credential|unrelated-host-credential/);
    assert.deepEqual(Object.keys(payload.config.combination).sort(), ["digest", "plugins"]);
    assert.ok(payload.config.combination.plugins.every(plugin => !excludedPlan.includes(plugin.id)));
  }
  assert.equal(captureCombination(host.surfaceContext).digest, before.digest);
  assert.notEqual(payloads[0].config.combination.digest, payloads[1].config.combination.digest);
  const compare = evaluation.getByRole("button", { name: "用当前 Wish 创建对比草稿" });
  await compare.click();
  const pin = evaluation.getByText("已锁定题集版本 · 0123456789…");
  await pin.waitFor();
  await evaluation.getByText("Wish 源码与首次评测相同").waitFor();
  assert.equal(await evaluation.getByRole("combobox", { name: "题集" }).isDisabled(), true);
  assert.equal(await evaluation.getByRole("checkbox", { name: taskId }).isDisabled(), true);
  assert.equal(await evaluation.getByRole("checkbox", { name: "sample-project-2" }).count(), 0);
  const missingVersion = evaluation.getByText(/评测端未提供原题集版本/u);
  offeredRevision = undefined;
  await refocus();
  await missingVersion.waitFor();
  assert.equal(await submit.isDisabled(), true);
  offeredRevision = "b".repeat(64);
  await refocus();
  await missingVersion.waitFor({ state: "hidden" });
  await pin.waitFor();
  assert.ok(await submit.isEnabled());
  await groupName.fill("版本对比");
  await evaluation.getByRole("button", { name: "保存草稿" }).click();
  await evaluation.getByRole("button", { name: "草稿已保存" }).waitFor();
  await historyLink.click();
  await evaluation.getByRole("button", { name: /^fixture.*版本对比/u }).click();
  await pin.waitFor();
  await checkDisplayIdentifiers();
  assert.equal(keys.length, 3, "creating and editing a comparison must not submit jobs");
  await historyLink.click();
  page.once("dialog", dialog => dialog.accept());
  const removeComparison = evaluation.getByRole("button", { name: /^删除评测记录「fixture.*版本对比/u });
  await removeComparison.click();
  await removeComparison.waitFor({ state: "detached" });
  await evaluationNav.getByRole("button", { name: "新建评测" }).click();
  await evaluation.getByRole("combobox", { name: "题集" }).selectOption("wish-smoke");
  await duplicate.click();
  await groupName.fill("要停止的组合");
  const submitting = page.waitForRequest(req => req.url().endsWith("/api/controls/evaluation/default") &&
    req.method() === "POST" && req.postDataJSON().action === "submit");
  await submit.click();
  const activeSubmission = (await submitting).postDataJSON();
  await evaluation.getByRole("heading", { name: "评测进度" }).waitFor();
  assert.equal(await compare.count(), 0, "an unversioned run cannot seed a comparison");
  await progress.getByText("排队中").waitFor();
  await progress.getByText("已返回 0 / 2 项结果").waitFor();
  const activeSection = evaluationNav.getByRole("region", { name: "进行中" });
  const activeRecord = activeSection.getByRole("button", { name: /^wish-smoke/u });
  await activeRecord.getByText("排队中").waitFor();
  await historyLink.click();
  smokeStatus = "preparing";
  await evaluation.getByRole("button", { name: /^wish-smoke/u }).getByText("准备中").waitFor();
  await activeRecord.getByText("准备中").waitFor();
  await evaluationNav.getByRole("button", { name: "新建评测" }).click();
  await groupName.fill("草稿保留");
  smokeStatus = "running";
  await activeRecord.getByText("运行中").waitFor();
  assert.equal(await groupName.inputValue(), "草稿保留");
  await activeRecord.click();
  await progress.getByText("运行中").waitFor();
  assert.equal(await activeRecord.getAttribute("aria-current"), "page");
  const live = evaluation.locator(".eval-live");
  await live.getByText("等待子 Agent", { exact: true }).waitFor();
  await live.getByText("Step 18").waitFor();
  await live.getByText("wait_agent", { exact: true }).waitFor();
  await live.getByText(/3 运行中.*1 已结束/u).waitFor();
  await live.getByText(/心跳/u).waitFor();
  await progress.getByText("已返回 0 / 2 项结果").waitFor();
  const stopGroup = evaluation.getByRole("button", { name: "停止本组「要停止的组合」" });
  page.once("dialog", dialog => dialog.dismiss());
  await stopGroup.click();
  assert.equal(cancellations, 0);
  page.once("dialog", dialog => dialog.accept());
  await stopGroup.click();
  await evaluation.locator(".eval-groups").getByText("已取消", { exact: true }).waitFor();
  assert.equal(cancellations, 1);
  assert.equal(await stopGroup.count(), 0);
  await evaluation.getByRole("button", { name: "停止本组「基线」" }).waitFor();
  await progress.getByText("运行中").waitFor();
  // Delete the active entry while a response from the evaluation service is still in flight.
  holdSmokePoll = true;
  await pollStarted;
  await historyLink.click();
  const deleteActive = evaluation.getByRole("button", { name: /^删除评测记录「wish-smoke/u });
  assert.equal(await deleteActive.locator("svg path").getAttribute("d"), closeIconPath);
  assert.equal(await deleteActive.innerText(), "");
  page.once("dialog", dialog => dialog.dismiss());
  await deleteActive.click();
  assert.equal(await deleteActive.isVisible(), true);
  page.once("dialog", dialog => dialog.accept());
  await deleteActive.press("Enter");
  await deleteActive.waitFor({ state: "detached" });
  assert.equal(cancellations, 1);
  await activeSection.waitFor({ state: "detached" });
  await evaluation.getByRole("button", { name: /^fixture.*基线.*对照/u }).waitFor();
  releasePoll();
  await page.goto("about:blank");
  await host.dispose(); delete environment.WISH_EVAL_RUN_TOKEN_FILE;
  delete environment.WISH_WEB_SEARCH_PROVIDER; delete environment.WISH_WEB_FETCH_ENABLED;
  host = await start();
  await enter();
  await expectStatus("评测端已连接");
  assert.equal(await evaluation.getByText(/WISH_EVAL_RUN_TOKEN_FILE|运行凭据/u).count(), 0);
  assert.equal(await evaluation.getByRole("button", { name: "重新检查" }).count(), 0);
  const scoredRecord = evaluation.getByRole("button", { name: /^fixture.*基线.*对照/u });
  await scoredRecord.waitFor();
  assert.equal(await deleteActive.count(), 0);
  // Replayed requests from an older tab cannot recreate the deleted record after a restart.
  const baseUrl = host.context.get("webManagementHost").url;
  const { token } = await (await fetch(baseUrl + "/api/management/bootstrap")).json();
  for (const change of [{ job: activeJobId }, { task: "sample-project-2" }, { offset: -1 }]) {
    const response = await fetch(baseUrl + "/api/queries/evaluation/default", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Wish-Management-Token": token },
      body: JSON.stringify({ ...traceSelection, ...change }) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "invalid_evaluation");
  }
  for (const [path, input] of [["queries", { id: activeSubmission.id }], ["queries", { action: "plugins", id: activeSubmission.id }],
    ["queries", { ...traceSelection, id: activeSubmission.id }],
    ["controls", { action: "retry", id: activeSubmission.id }], ["controls", activeSubmission]]) {
    const response = await fetch(`${baseUrl}/api/${path}/evaluation/default`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-Wish-Management-Token": token }, body: JSON.stringify(input) });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "evaluation_missing");
  }
  await scoredRecord.click();
  assert.equal(await evaluation.getByText(/^(只读工作区|可读写工作区)$/u).count(), 0);
  assert.equal(await page.locator("tbody td").first().locator("strong").innerText(), "1");
  assert.equal(await page.locator("tbody td").nth(1).locator("strong").innerText(), "0");
  await evaluation.getByText("评测执行失败，详情见评测端日志。", { exact: true }).waitFor();
  await evaluation.getByText("Wish 在评测环境中启动失败。", { exact: true }).waitFor();
  await evaluation.getByText("轨迹摘要 (1)", { exact: true }).click();
  await evaluation.getByText("已完成 · read", { exact: true }).waitFor();
  await evaluation.getByRole("button", { name: /^查看轨迹 · 基线/u }).click();
  await dialog.getByText("查看轨迹需要可用的运行凭据。", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "关闭" }).click();
  assert.equal(traceRequests.length, 5);
  // Exercise the Wish client against the same isolated HTTPS fixture as the UI.
  const settings = await connectionEnvironment(host.surfaceContext);
  const discovery = await EvaluationClient.connect(true, settings);
  const client = await EvaluationClient.connect(false, { ...settings, WISH_EVAL_RUN_TOKEN_FILE: join(dir, "token") });
  const { id: jobId, snapshot_id: snapshotId } = requests[0];
  await assert.rejects(discovery.run(jobId, "show"), /403.*insufficient_scope/);
  await assert.rejects(discovery.trace(jobId, 0, 0, taskId, snapshotId), /403.*insufficient_scope/);
  await assert.rejects(client.trace(jobId, 0, 0, "another-task", snapshotId), /Invalid trace response/);
  await assert.rejects(client.trace(jobId, 0, 0, taskId, "b".repeat(64)), /Invalid trace response/);
  await assert.rejects(client.submit({ ...payloads[0], config: {} }, "missing-combination"), InvalidCombinationError);
  await checkDisplayIdentifiers();
  await page.getByText("复制时的插件配置", { exact: true }).click();
  await page.locator(".eval-checks span").filter({ hasText: /^tool-write · 启用$/u }).waitFor();
  await page.locator(".eval-checks span").filter({ hasText: /^goal-context · 停用$/u }).waitFor();
  await page.locator(".eval-checks span").filter({ hasText: /^tool-plan · 启用$/u }).waitFor();
  const reports = evaluation.locator(".eval-groups details.eval-filtered");
  assert.deepEqual(await reports.locator("summary small").allTextContents(), [String(filterCount), String(filterCount)]);
  await reports.first().locator("summary").click();
  assert.ok((await reports.first().locator("code").allTextContents()).includes("tool-plan"));
  await reports.nth(1).locator("summary").click();
  assert.ok((await reports.nth(1).locator("code").allTextContents()).includes("tool-plan"));
  await page.setViewportSize({ width: 390, height: 844 });
  await conversationEntry.click();
  await expandSidebar.click();
  await sessionLink.waitFor();
  await evaluationEntry.click();
  await checkEvaluationWorkspace(false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await expandSidebar.click();
  await evaluationNav.waitFor();
  assert.equal(await page.locator("#workspace-main").evaluate(node => node.inert), true);
  await recentRecord.click();
  await sidebar.waitFor({ state: "hidden" });
  await progress.getByText("已返回 2 / 2 项结果").waitFor();
  await expandSidebar.click();
  await historyLink.click();
  await sidebar.waitFor({ state: "hidden" });
  await scoredRecord.waitFor();
  assert.equal(await evaluation.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  page.once("dialog", dialog => dialog.accept());
  await evaluation.getByRole("button", { name: /^删除评测记录「fixture/u }).click();
  await evaluation.getByText(/暂无评测记录/u).waitFor();
  await enter();
  await evaluation.getByText(/暂无评测记录/u).waitFor();
  await page.getByRole("button", { name: "新建评测" }).click();
  await webSection.waitFor();
  await checkFixedComponentLayout();
  assert.equal(await webSection.locator("input:checked").count(), 0);
  await network.selectOption("closed-book");
  assert.equal(await webSection.locator("input:disabled:not(:checked)").count(), 4);
  await network.selectOption("proxy");
  assert.equal(await webSection.locator("input:enabled:not(:checked)").count(), 4);
  assert.equal(await evaluation.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  const credentialHint = evaluation.getByText("提交评测需要可用的运行凭据。", { exact: true });
  assert.equal(await credentialHint.count(), 0);
  await page.getByRole("combobox", { name: "题集" }).selectOption("wish-smoke");
  await credentialHint.waitFor();
  assert.equal(await submit.isDisabled(), true);
  await expectStatus("评测端已连接");
  serviceAvailable = false;
  await refocus();
  await expectStatus("评测端未连接");
  assert.equal(await submit.isDisabled(), true);
  serviceAvailable = true;
  await refocus();
  await expectStatus("评测端已连接");
  await credentialHint.waitFor();
  const abortCatalog = route => route.request().postDataJSON()?.action === "catalog" ? route.abort() : route.continue();
  await page.route("**/api/queries/evaluation/default", abortCatalog);
  await refocus();
  await expectStatus("无法获取评测端连接状态");
  assert.equal(await submit.isDisabled(), true);
  await page.unroute("**/api/queries/evaluation/default", abortCatalog);
  await refocus();
  await expectStatus("评测端已连接");
  assert.equal(await page.getByRole("combobox", { name: "题集" }).inputValue(), "wish-smoke");
  assert.equal(keys.length, 3);
  assert.deepEqual(errors, []);
  // Boot real headless Wish twice with the exact configs captured by the remote fixture.
  for (const [i, payload] of payloads.entries()) {
    const root = join(dir, "trial-" + i), workspace = join(root, "workspace"), output = join(root, "logs");
    await mkdir(workspace, { recursive: true }); await mkdir(output); await mkdir(join(root, "results"));
    proofPath = join(root, "results", "proof.txt");
    const request = { schema_version: 1, protocol: "wish-eval-v1", snapshot_id: payload.snapshot_id, instruction: "Write the result to " + proofPath, workspace,
      config_path: join(root, "config.json"), secrets_path: join(root, "secrets.json"), output_dir: output };
    await Promise.all([[request.config_path, payload.config], [request.secrets_path, payload.secrets], [join(root, "task.json"), request]].map(([p, v]) => writeFile(p, JSON.stringify(v))));
    const file = join(output, "result.json"), child = spawn(process.execPath, [manifest.entrypoint, "--request", join(root, "task.json"), "--result", file], { stdio: ["ignore", "pipe", "pipe"] });
    const log = []; for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => log.push(String(chunk)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try { const [code] = await once(child, "close"); assert.equal(code, 0, log.join("")); } finally { clearTimeout(timer); }
    const result = JSON.parse(await readFile(file));
    assert.equal(result.archive, "complete");
    const trace = await readFile(join(output, "wish-trace.jsonl"), "utf8");
    assert.doesNotMatch(trace, /isolated-model-credential|isolated-header|isolated-search-credential|unrelated-host-credential/);
    assert.equal(result.combination_digest, payload.config.combination.digest); assert.equal(result.trace.length, i ? 1 : 2);
    if (!i) { assert.equal(await readFile(proofPath, "utf8"), "evaluation fixture"); assert.ok(result.trace.some(step => step.tools.includes("write"))); }
    else await assert.rejects(readFile(proofPath), { code: "ENOENT" });
  }
  assert.equal(tools.length, 3); assert.ok(tools[0].includes("write")); assert.ok(!tools.at(-1).includes("write"));
  assert.ok(tools[0].includes("web_search")); assert.ok(!tools.at(-1).includes("web_search"));
  assert.ok(tools[0].includes("web_fetch")); assert.ok(!tools.at(-1).includes("web_fetch"));
  assert.ok(tools.every(names => chatTools.every(name => !names.includes(name))), "trials must not receive evaluation management tools");
  const absentTools = ["enter_plan_mode", "update_plan", "exit_plan_mode", "read_plan", "tasks_update", "workflow_start", "ask_user"];
  assert.ok(tools.every(frame => absentTools.every(name => !frame.includes(name))));
  assert.ok(tools[0].includes("todo_write"));

  chatStarted = true;
  await page.goto("about:blank");
  const openApp = () => host.surfaceContext.get("application").open({ modelCredential: ref => environment[ref], maxRunSteps: 4 });
  let app = await openApp();
  const session = await app.createSession({ workspaceRoot: dir });
  const other = await app.createSession({ workspaceRoot: dir });
  await app.sessionPermissions.select(session.sessionId, "workspace-write");
  async function ask(text, name, args = {}, sessionId = session.sessionId) {
    const call = { id: "eval-call-" + ++chatCallNumber, name, args, frames: [] };
    chatCall = call;
    try {
      const run = await app.startRun({ sessionId, inputSource: "user", payload: { text } });
      assert.equal((await run.completion).status, "completed");
      const visibleTools = call.frames[0]?.tools.map(t => t.function.name) ?? [];
      assert.ok(chatTools.every(tool => visibleTools.includes(tool)), "Expected evaluation tools in the main conversation. Received: " + visibleTools.join(", "));
      if (name) assert.equal(typeof call.output, "string", "the real agent received a tool result for " + name);
      return call;
    } finally { chatCall = undefined; }
  }
  const result = async (...args) => JSON.parse((await ask(...args)).output);
  const available = await result("查看评测端的题集", "evaluation_catalog");
  assert.ok(available.items.some(s => s.id === "wish-smoke"));
  assert.deepEqual(available.networks, ["proxy", "closed-book"]);
  assert.equal(available.canSubmit, false);
  const goal = await result("查询 Goal 自动续轮插件", "evaluation_catalog", { plugins: true, filter: "goal-round-driver" });
  assert.deepEqual(goal.items, [{ id: "goal-round-driver", name: "goal-round-driver", enabled: before.plugins.find(p => p.id === "goal-round-driver").enabled }]);
  const pluginList = await result("找 Plan 相关插件", "evaluation_catalog", { plugins: true, filter: "plan" });
  assert.equal(pluginList.total, 0);
  const blocked = await ask("在对照组重新开启 Plan", "evaluation_draft", { suite: "wish-smoke", groups: [{ label: "对照", changes: { "tool-plan": true } }] });
  assert.match(blocked.output, /已筛除 Plan/u);
  const draft = await result("用当前配置建一份 wish-smoke 对照，第二组闭卷并关闭 Todo，保留联网时的搜索偏好", "evaluation_draft", {
    suite: "wish-smoke", groups: [{ label: "会话基线", network: "proxy", changes: {} }, { label: "关闭 Todo", network: "closed-book",
      changes: { "tool-todo": false, "web-search": true, "tool-web-search": true } }],
  });
  assert.equal(draft.kind, "draft"); assert.equal(draft.revision, 1);
  assert.deepEqual(draft.tasks.items, ["wish-smoke"]); assert.deepEqual(draft.groups[0].changes, {});
  assert.deepEqual(draft.groups[1].effectiveChanges, { "tool-todo": false });
  assert.equal("advice" in draft, false);
  for (const group of draft.groups) {
    assert.deepEqual(group.filteredReviewTools.sort(), reviewPlugins);
    assert.equal("advice" in group, false);
  }
  assert.equal(chatSubmissions.length, 0);
  const quiet = await ask("你好", undefined, {}, other.sessionId);
  assert.doesNotMatch(JSON.stringify(quiet.frames[0].messages), /会话基线|关闭 Todo/);
  assert.equal((await result("查看这个会话的评测", "evaluation_status", { list: true }, other.sessionId)).total, 0);
  assert.match((await ask("查一下记录", "evaluation_status", { id: draft.id }, other.sessionId)).output, /not_found/);

  // Simulate a saved draft from before direct networking was retired.
  const storage = host.surfaceContext.get("storageBackend");
  const lease = storage.acquire(storage.id, { kv: { list: true } });
  try {
    const records = new ProfileRecordStore(lease, lease.id, "evaluation/runs/v1", value => value);
    await records.update(draft.id, record => ({ ...record, groups: record.groups.map((g, i) => i ? g : { ...g, network: "direct" }) }));
  } finally { lease.release(); }
  await app.runGeneration?.retire();
  await host.dispose(); host = await start(); app = await openApp();
  const restored = await result("刚才的草稿是什么", "evaluation_status", { kind: "draft" });
  assert.equal(restored.id, draft.id);
  await page.setViewportSize({ width: 1440, height: 900 });
  await enter();
  await rail.getByRole("button", { name: "设置与插件", exact: true }).click();
  if (!await sidebar.isVisible()) await expandSidebar.click();
  await page.getByRole("button", { name: "插件管理", exact: true }).click();
  const disableWorkbench = page.getByRole("button", { name: "停用 include:evaluation-workbench", exact: true });
  const enableWorkbench = page.getByRole("button", { name: "启用 include:evaluation-workbench", exact: true });
  const oldWorkbench = host.surfaceContext.get("evaluationWorkbench");
  assert.equal(await disableWorkbench.textContent(), "已启用");
  await disableWorkbench.click();
  await enableWorkbench.waitFor();
  assert.equal(host.surfaceContext.get("evaluationWorkbench"), undefined);
  assert.ok(chatTools.every(name => !host.surfaceContext.get("tools").registry.has(name)));
  await assert.rejects(oldWorkbench.use(b => b.history()), /evaluation_workbench_closed/u);
  await enableWorkbench.click();
  await disableWorkbench.waitFor();
  assert.ok(chatTools.every(name => host.surfaceContext.get("tools").registry.has(name)));
  await evaluationEntry.click();
  await evaluation.getByRole("button", { name: /^wish-smoke.*会话基线/u }).click();
  await evaluation.getByText("原组合使用直连，请重新选择。", { exact: true }).waitFor();
  assert.equal(await network.inputValue(), "");
  assert.equal(await network.locator('option[value="direct"]').count(), 0);
  await evaluation.getByRole("button", { name: "关闭 Todo", exact: true }).click();
  assert.equal(await network.inputValue(), "closed-book");
  assert.equal(await webSection.locator("input:disabled:not(:checked)").count(), 4);
  await network.selectOption("proxy");
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await evaluation.getByRole("button", { name: "保存草稿" }).isDisabled(), true);
  await evaluation.getByText("请为组合「会话基线」重新选择联网策略。", { exact: true }).waitFor();
  assert.equal(await webSection.locator("input:enabled:checked").count(), 2);
  assert.ok(await searchTool.isChecked() && await searchProvider.isChecked());
  await evaluation.getByRole("button", { name: "会话基线", exact: true }).click();
  await network.selectOption("proxy");
  assert.equal(await evaluation.getByRole("button", { name: "保存草稿" }).isEnabled(), true);
  await groupName.fill("尚未保存的页面修改");
  const renamed = await result("第二组改名为关闭 Todo 工具", "evaluation_draft", { id: draft.id, revision: 1,
    groups: [{ label: "会话基线", changes: {} }, { label: "关闭 Todo 工具", changes: { "tool-todo": false } }] });
  assert.equal(renamed.revision, 2);
  await evaluation.getByRole("button", { name: "保存草稿" }).click();
  await evaluation.getByRole("button", { name: "重新载入草稿" }).click();
  await evaluation.getByRole("button", { name: "关闭 Todo 工具", exact: true }).waitFor();
  await groupName.fill("页面改名");
  await evaluation.getByRole("button", { name: "保存草稿" }).click();
  await evaluation.getByRole("button", { name: "草稿已保存" }).waitFor();
  const edited = await result("看看编辑后的两组", "evaluation_status", { id: draft.id });
  assert.equal(edited.revision, 3); assert.equal(edited.groups[0].label, "页面改名");
  assert.match((await ask("运行旧版本", "evaluation_submit", { id: draft.id, revision: 1 })).output, /conflict/);
  assert.equal(chatSubmissions.length, 0);
  await appendFile(join(connection, "connection.env"), "export WISH_EVAL_RUN_TOKEN_FILE=" + join(dir, "token") + "\n");
  async function runnerPreference(preference) {
    const state = host.pluginManagement.snapshot();
    const changed = await host.pluginManagement.change({ requestId: "runner-" + preference, preference, revision: state.revision,
      selection: { instanceId: state.inspection.instanceId, entryIds: ["include:evaluation"] } });
    assert.equal(changed.status, "succeeded");
  }
  await runnerPreference("disabled");
  await refocus(); await evaluation.getByText("评测执行插件已停用。", { exact: true }).waitFor();
  assert.equal(await submit.isDisabled(), true);
  assert.match((await ask("用这两组跑一下", "evaluation_submit", { id: edited.id, revision: edited.revision })).output, /评测执行插件已停用/);
  assert.equal(chatSubmissions.length, 0);
  await runnerPreference("inherit"); await refocus();
  const queued = await Promise.all([result("用这两组跑一下", "evaluation_submit", { id: edited.id, revision: edited.revision }), submit.click()]);
  assert.equal(queued[0].id, edited.id);
  await progress.getByText("已返回 2 / 2 项结果").waitFor();
  const summary = await result("刚才哪组通过了？各用了多少 token？", "evaluation_status", { kind: "run" });
  assert.deepEqual(summary.groups.map(g => [g.label, g.passed, g.trial.reward, g.inputTokens, g.outputTokens]), [["页面改名", 1, 1, 20, 3], ["关闭 Todo 工具", 0, 0, 29, 5]]);
  assert.doesNotMatch(JSON.stringify(summary), /trace|snapshot|secret|test-run-token/);
  assert.equal(chatSubmissions.length, 2); assert.equal(new Set(chatSubmissions).size, 2);
  assert.equal((await result("查看已提交的评测", "evaluation_status", { list: true })).total, 1);
  await checkDisplayIdentifiers();
  const legacyPayload = new Promise(resolve => { legacySubmit = resolve; });
  await checkLegacyPlanDraft(host, edited.id);
  const { config } = await legacyPayload;
  for (const id of ["tool-plan", "plan-storage", "tool-todo"]) assert.equal(config.combination.plugins.find(p => p.id === id).enabled, false);
  await app.runGeneration?.retire();
});
