import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bootstrap } from "../dist/boot/bootstrap.js";
import { CredentialsService } from "../dist/credentials/service.js";
import { EvaluationApiError, EvaluationClient } from "../dist/evaluation/client.js";
import { ProfileRecordStore } from "../dist/agent-profiles/store.js";
import { effectiveChanges } from "../dist/evaluation/search.js";
import { digest } from "../dist/agent-profiles/validation.js";
import { closedBookModel } from "../dist/evaluation/frozen-model.js";
import { loadModelsConfiguration, resolveConfiguredModel } from "../dist/models/config.js";
import { remainingTime } from "../dist/evaluation/deadline.js";
import { captureKnowledge, selectedKnowledge } from "../dist/evaluation/knowledge.js";
import { workspaceDocuments } from "../dist/memory/files.js";
import { emptyState, hash } from "../dist/memory/validation.js";
import { parseTask, parseConfig } from "../dist/evaluation/protocol.js";
import { availableKnowledge, withAvailableKnowledge } from "../dist/evaluation/choices.js";
import { scores } from "../dist/evaluation/connection.js";
import { selection } from "../dist/evaluation/drafts.js";
import { groupResults, repeatStatistics, retryTasks } from "../dist/evaluation/statistics.js";
import { EvaluationWorkbench } from "../dist/evaluation/workbench.js";
import { EvaluationWorkspace } from "../dist/evaluation/consumers/webui/model.js";
import { gatewayModels } from "./fixtures/evaluation.mjs";
import { knowledge, skill } from "./fixtures/evaluation-knowledge.mjs";

async function folder(t) {
  const directory = await mkdtemp(join(tmpdir(), "wish-options-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("deadlines use evaluator wall time only, including a late child", () => {
  const task = { schema_version: 1, protocol: "wish-eval-v1", instruction: "test", snapshot_id: "f".repeat(64),
    config_path: "/tmp/c", output_dir: "/tmp/o", secrets_path: "/tmp/s", workspace: "/tmp/w" };
  assert.equal(parseTask({ ...task, time_limit_sec: 3 }).deadline_at, undefined);
  assert.throws(() => parseTask({ ...task, deadline_at: "2026-03-21T01:02:03" }));
  const clock = parseTask({ ...task, deadline_at: "2026-03-21T01:02:03+01:00", time_limit_sec: 100 });
  assert.match(remainingTime(clock, Date.parse(clock.deadline_at) - 17000), /17 seconds \(total 100/u);
  assert.match(remainingTime(clock, Date.parse(clock.deadline_at) + 1000), /remaining: 0 /u);
});

test("empty Memory initialization is not counted or exported, but subsequent notes are", async t => {
  const directory = await folder(t);
  const fingerprint = hash({});
  const initial = { kind: "operator", id: "memory-workspace", revision: fingerprint, digest: fingerprint };
  const files = { "MEMORY.md": "# Memory\nNo task groups recorded yet.", "memory_summary.md": "v1\n尚无历史记录。" };
  const state = emptyState("default");
  const documents = workspaceDocuments(state, files).map(doc => ({ ...doc, evidence: [initial] }));
  const capture = docs => captureKnowledge({ launch: { cwd: directory }, get: id =>
    id === "memory" ? { modelFiles: async () => docs } : undefined }, directory);
  const empty = await capture([]);
  assert.deepEqual(await capture(documents), empty);
  assert.deepEqual(await capture(workspaceDocuments(state, { "MEMORY.md": "", "memory_summary.md": "v1\n" })), empty);
  assert.equal(empty.memory, 0);
  assert.equal(empty.skipped, 0);
  await assert.rejects(readFile(join(directory, "evaluation/knowledge", empty.digest + ".json")), { code: "ENOENT" });

  const edited = workspaceDocuments({ ...state, documents }, { ...files, "MEMORY.md": "Run tests with npm test." });
  const info = await capture(edited);
  assert.equal(info.memory, 1);
  const combination = { plugins: [{ id: "memory-storage", enabled: true }] };
  const selected = await selectedKnowledge(directory, info, { memory: true }, combination);
  assert.deepEqual(selected.memory.snapshot.documents.map(d => [d.path, d.content]), [["MEMORY.md", "Run tests with npm test."]]);
});

test("knowledge selection strips private locations, evidence, inactive resources and secret-bearing packages", async t => {
  const directory = await folder(t);
  const data = knowledge();
  const documents = data.memory.snapshot.documents;
  const ctx = { launch: { cwd: directory }, get: id => id === "skills" ? { snapshot: async () => [
    ...data.skills.packages, skill("private-skill", "user", { "references/credentials.json": "do not export" }),
    skill("with-key", "user", { "references/file.txt": "api_key=secret-key-value" }),
    { skill: { enabled: false }, resources: [] },
  ] } : { modelFiles: async () => [...documents, ...["logs/raw.jsonl", "MEMORY.raw.md", "skills/shared/SKILL.md", "rollout_summaries/unsafe.md"]
    .map(path => ({ path, content: "terminal-bench solutions", status: "accepted" }))] } };
  const info = await captureKnowledge(ctx, directory);
  assert.deepEqual([info.skills, info.memory, info.generated, info.skipped], [2, 3, 1, 3]);
  const combination = { plugins: ["skills-local", "memory-storage", "memory-skills"].map(id => ({ id, enabled: true })) };
  assert.equal(await selectedKnowledge(directory, info, {}, combination), undefined);
  const enabled = await selectedKnowledge(directory, info, { skills: true, memory: true }, combination);
  assert.doesNotMatch(JSON.stringify(enabled), /host\/private|secret-key-value|solutions|do not export/u);
  assert.ok(enabled.skills.packages[0].resources.some(r => r.content === "Pinned resource"));
  assert.equal((await selectedKnowledge(directory, info, { memory: true }, combination)).skills.packages.length, 0);
  assert.equal((await selectedKnowledge(directory, info, { skills: true }, combination)).memory.kind, "empty");
  const plain = { plugins: combination.plugins.slice(0, 1) };
  assert.equal((await selectedKnowledge(directory, info, { skills: true }, plain)).skills.packages.length, 1);
  await assert.rejects(selectedKnowledge(directory, info, { memory: true }, plain));
  const path = join(directory, "evaluation/knowledge", info.digest + ".json");
  await writeFile(path, (await readFile(path, "utf8")).replace("Pinned resource", "tampered"));
  await assert.rejects(selectedKnowledge(directory, info, { skills: true }, combination));
});

test("generated-only Skills follow both Memory switches throughout selection and submission", async t => {
  const dir = await folder(t);
  const info = await captureKnowledge({ launch: { cwd: dir }, get: id => id === "skills"
    ? { snapshot: async () => [skill("generated-only", "memory")] } : undefined }, dir);
  const plugins = ["skills-local", "memory-skills", "memory-storage"].map(id => ({ id, enabled: true, configurable: true }));
  const base = { knowledge: info, combination: { plugins } };
  const group = { label: "generated", changes: {}, skills: true };
  const request = { suite: "s", tasks: ["a"], groups: [group] };
  assert.deepEqual(availableKnowledge(info, plugins), { skills: 1, memory: 0 });
  assert.equal(selection(request, base, "save").groups[0].skills, true);
  for (const id of ["skills-local", "memory-skills", "memory-storage"]) {
    const changed = { ...group, changes: { [id]: false } };
    assert.equal(withAvailableKnowledge(changed, info, plugins).skills, false);
    for (const action of ["save", "submit"]) assert.throws(() => selection({ ...request, groups: [changed] }, base, action), /Skills/u);
    await assert.rejects(selectedKnowledge(dir, info, changed, { plugins: plugins.map(p => ({ ...p, enabled: p.id !== id })) }));
  }
  const legacy = { ...request, groups: [{ ...group, network: "direct" }] };
  for (const action of ["save", "submit"]) assert.throws(() => selection(legacy, base, action), /重新选择/u);
  assert.equal(selection(legacy, base, "replay").groups[0].network, "direct");
});

test("task table, totals, repeats, progress and retry use one row per requested task", () => {
  const tasks = ["B", "A"];
  const row = (task, reward) => ({ task, status: reward === 1 ? "passed" : "failed", reward, input: 10, output: 1 });
  const infra = { ...row("A", null), infrastructure: true, status: "error" };
  const trials = [row("A", 1), infra, row("outside", 1), row("B", 1), row("A", 0)];
  const group = { label: "one", status: "running", trials, progress: [
    { task: "B", phase: "verifying" }, { task: "outside", phase: "solving" }, { task: "A", phase: "queued" },
  ] };
  const run = { tasks, groups: [group] };
  const [result] = groupResults(run);
  assert.deepEqual([...result.trials.keys()], tasks);
  assert.deepEqual([result.passed, result.scored, result.meanScoredReward, result.inputTokens, result.outputTokens], [1, 2, 0.5, 20, 2]);
  assert.deepEqual(result.phases, {});
  assert.equal(repeatStatistics(run)[0].passAt1, 0.5);
  assert.deepEqual(retryTasks(tasks, trials), []);
  assert.deepEqual(retryTasks(tasks, [...trials, infra]), ["A"]);
  assert.deepEqual(scores({ summary: { trials: trials.map(t => ({ ...t, task_id: t.task })) } }, tasks, true)
    .map(t => [t.task, t.reward]), [["B", 1], ["A", 0]]);
  assert.equal(trials.length, 5);
  const [pending] = groupResults({ tasks, groups: [{ ...group, trials: [row("A", 0)] }] });
  assert.deepEqual(pending.phases, { verifying: 1 });
  assert.equal(pending.inputTokens, null);
});

test("fast polls only read active records, preserve history, and skip unchanged writes", async () => {
  const id = randomUUID(), historical = randomUUID();
  let stored = { id, suite: "s", tasks: ["a"], benchmark: true, origin: "mock", created: "2026-01-01",
    groups: [{ label: "one", job: "job", status: "running", trials: [], error: null }] };
  const done = { ...stored, id: historical, groups: [{ ...stored.groups[0], status: "completed" }] };
  let lists = 0, writes = 0, status = "running";
  const bench = Object.assign(Object.create(EvaluationWorkbench.prototype), {
    work: { run: async fn => fn() }, pending: new Map(), runClient: async () => ({ run: async () => ({ status }) }),
    runs: { async list() { lists++; return [stored, done]; },
      async get(key) { assert.equal(key, id); return stored; },
      async update(key, fn) { assert.equal(key, id); writes++; return stored = fn(stored); } },
  });
  const actions = [];
  const workspace = new EvaluationWorkspace({ request: async (_, body) => {
    actions.push(body);
    const value = await bench.activity(historical, body.ids);
    await Promise.all([...bench.pending.values()].map(p => p.promise));
    return { value };
  } });
  await workspace.refresh();
  await Promise.all([workspace.refresh(true), workspace.refresh(true)]);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions[1].ids, [id]);
  assert.equal(writes, 0);
  status = "completed";
  await workspace.refresh(true);
  await workspace.refresh(true);
  await workspace.refresh(true);
  assert.equal(actions.length, 4);
  assert.equal(lists, 1);
  assert.equal(writes, 1);
  assert.equal(workspace.getSnapshot().run.id, historical);
  assert.deepEqual(workspace.getSnapshot().history.map(h => h.status), ["completed", "completed"]);
});

test("repeat statistics exclude missing, infrastructure and unscored data while preserving zero", () => {
  const row = (task, reward, status = "failed") => ({ task, reward, status });
  const [s] = repeatStatistics({ tasks: ["A", "B", "C", "D"], repetitions: 2, groups: [
    { label: "experiment", round: 1, trials: [row("A", 0), row("B", 0), row("C", 1, "passed"), row("D", 0, "error")] },
    { label: "experiment", round: 2, trials: [row("A", 1, "passed"), row("B", 0), { ...row("C", 0), infrastructure: true }] },
  ] });
  assert.deepEqual([s.passAt1, s.passAtK, s.meanReward, s.meanTaskStdDev, s.scored, s.completeTasks, s.variableTasks],
    [0.5, 0.5, 0.4, 0.25, 5, 2, 1]);
});

test("closed-book masks only web plugins without changing online preferences", () => {
  const plugins = ["web-search", "tool-web-search", "web-fetch-http", "tool-web-fetch", "tool-todo"]
    .map(id => ({ id, configurable: true, enabled: !id.includes("search") }));
  const changes = Object.freeze({ "web-search": true, "tool-web-search": true, "tool-web-fetch": false, "tool-todo": false });
  const group = { label: "mixed", changes };
  assert.deepEqual(effectiveChanges(plugins, { ...group, network: "closed-book" }),
    { "web-fetch-http": false, "tool-web-fetch": false, "tool-todo": false });
  for (const network of [undefined, "proxy", "direct"]) {
    assert.deepEqual(effectiveChanges(plugins, { ...group, network }), changes);
  }
});

test("closed-book routing allows only the agreed model, protocol and dedicated Bearer reference", () => {
  const configuration = gatewayModels();
  const base = { configuration, model: configuration.defaultModel, credentials: ["DEEPSEEK_API_KEY", "WISH_DEEPSEEK_SEARCH_API_KEY"] };
  const route = closedBookModel(base);
  const frozen = loadModelsConfiguration({ json: route.configuration });
  assert.equal(resolveConfiguredModel(frozen, frozen.defaultModel).baseUrl, "https://wish-model-gateway:8443");
  assert.throws(() => resolveConfiguredModel(frozen, "deepseek/other"), /Unknown model/);
  assert.throws(() => resolveConfiguredModel(frozen, "external/deepseek-flash"), /Unknown Model Provider/);
  assert.deepEqual(configuration, gatewayModels());
  assert.equal(closedBookModel({ ...base, model: "external/deepseek-flash" }), undefined);
  assert.equal(closedBookModel({ ...base, credentials: [] }), undefined);
  const provider = configuration.providers[0];
  provider.models[0].auth = { type: "bearer", apiKeyEnv: "WISH_DEEPSEEK_SEARCH_API_KEY" };
  assert.equal(closedBookModel(base), undefined);
  provider.models[0].auth = { type: "none" };
  assert.equal(closedBookModel(base), undefined);
  delete provider.models[0].auth;
  provider.protocol = "openai-responses";
  assert.equal(closedBookModel(base), undefined);
});

test("Host freezes local assets and settings, validates every group, interleaves repeats and resumes idempotently", async t => {
  const dir = await folder(t), calls = [], keys = [], uploads = [];
  const skillDir = join(dir, "skills", "trial-skill"), memory = join(dir, "library");
  await mkdir(skillDir, { recursive: true }); await mkdir(memory);
  for (const r of skill().resources) {
    if (r.path.includes("/")) await mkdir(join(skillDir, "references"));
    await writeFile(join(skillDir, r.path), r.content);
  }
  await writeFile(join(memory, "MEMORY.md"), "initial version");
  const environment = { CORDIS_HMR: "0", WISH_DATA_DIR: join(dir, "data"), WISH_WEB_SEARCH_PROVIDER: "deepseek", WISH_WEB_FETCH_ENABLED: "1",
    WISH_SKILLS_USER_ROOT: join(dir, "skills"), WISH_MEMORY_DIRECTORY: memory, WISH_MEMORY_AUTO_CURATION: "0",
    WISH_MODELS_JSON: JSON.stringify(gatewayModels()), WISH_EVAL_URL: "https://eval.invalid", WISH_EVAL_RUN_TOKEN_FILE: "unused" };
  const host = await bootstrap({ surface: "cli", argv: ["--version"], cwd: dir, homeDirectory: dir, environment });
  t.after(() => host.dispose());
  const firstRevision = "0123456789abcdef".repeat(4);
  let credential, revision = firstRevision, supported = ["proxy"], failOnce = true, rejectPin = false;
  new CredentialsService(host.context, {
    read: () => ({ version: 1, revision: "test", values: {} }), async save() { throw new Error(); }, async close() {},
  }, { DEEPSEEK_API_KEY: "primary-fixture", HEADER_KEY: "header-fixture", OTHER_KEY: "other-fixture", EXTERNAL_KEY: "external-fixture",
    get WISH_DEEPSEEK_SEARCH_API_KEY() { return credential; } });
  const fake = {
    async capabilities() { return { runtime_ready: true, agent_networks: supported,
      network_checks: { proxy: { model: "reachable", search: "reachable", internals: "private-value" },
        "closed-book": { bash: "blocked", web_fetch: "blocked" } }, max_repetitions: 6, benchmarks: {
      frozen: { task_ids: ["alpha", "beta"], task_count: 2, ready: true, max_concurrency: 8, available_concurrency: 0, revision },
    } }; },
    async upload(_file, id) { uploads.push(id); },
    async submit(body, key) {
      parseConfig(body.config);
      keys.push(key); calls.push(body);
      if (calls.length === 2) credential = "rotated-fixture";
      if (rejectPin) throw new EvaluationApiError(409, "suite_revision_unavailable");
      if (body.metadata.group === 2 && failOnce) { failOnce = false; throw new Error("lost receipt"); }
      return { id: "mock-" + body.metadata.group, status: "completed", summary: { trials: [
        { task_id: "alpha", status: "error", failure_type: "infrastructure", reward: null },
        { task_id: "beta", status: "failed", reward: 0, task_digest: "td", image_digest: "image", effective_model: "fixture/a" },
      ] } };
    },
  };
  t.mock.method(EvaluationClient, "connect", async () => fake);
  await host.surfaceContext.get("evaluationWorkbench").use(async bench => {
    const catalog = await bench.catalog();
    assert.deepEqual(catalog.networkChecks, { proxy: { model: "reachable", search: "reachable" } });
    assert.equal(catalog.suites[0].available, 0);
    const draft = await bench.capture();
    assert.equal(draft.knowledge.skills, 1); assert.equal(draft.knowledge.memory, 1);
    assert.doesNotMatch(JSON.stringify(draft), /Pinned resource|initial version/u);
    await writeFile(join(memory, "MEMORY.md"), "changed version");
    const req = { id: randomUUID(), base: draft.id, suite: "frozen", tasks: ["alpha", "beta"], concurrency: 2, repetitions: 2,
      groups: [{ label: "closed", network: "closed-book", changes: {} },
        { label: "open", skills: true, memory: true, changes: {} }] };
    await assert.rejects(bench.submit(req), /联网/u);
    supported = ["proxy", "closed-book"];
    const web = ["web-search", "tool-web-search", "web-fetch-http", "tool-web-fetch"];
    const allOff = Object.fromEntries(web.map(id => [id, false]));
    assert.equal(draft.plugins.filter(p => web.includes(p.id) && p.enabled).length, 4);
    await assert.rejects(bench.saveDraft({ ...req, revision: 0, groups: [{ ...req.groups[0], changes: { "tool-web-search": "yes" } }] }), /不可切换/u);
    await assert.rejects(bench.submit(req), /WISH_DEEPSEEK_SEARCH_API_KEY/u);
    assert.equal(uploads.length + calls.length, 0);
    credential = "secret-fixture";
    await assert.rejects(bench.submit({ ...req, repetitions: 7 }), /上限/u);
    await assert.rejects(bench.submit({ ...req, groups: [{ ...req.groups[1], changes: { "memory-curation": true } }] }), /不可切换/u);
    const saved = await bench.saveDraft({ ...req, revision: 0 });
    req.revision = saved.saved.revision;
    assert.equal(saved.saved.selection.repetitions, 2);
    assert.equal((await bench.submit(req)).groups.length, 4);
    await bench.submit(req);
    await assert.rejects(bench.submit({ ...req, repetitions: 3 }), /另一份配置/u);
    async function settle(id = req.id) {
      for (let i = 0; i < 200; i++) {
        const run = await bench.inspect(id, "read");
        if (run.groups.every(g => g.status !== "pending")) return run;
        await delay(20);
      }
      throw new Error("Mock receipt did not settle");
    }
    const first = await settle();
    assert.deepEqual(first.groups[0].changes, allOff);
    assert.deepEqual(first.groups[1].changes, {});
    assert.equal(first.groups[2].status, "submission_error");
    assert.deepEqual(calls.map(c => [c.metadata.choice, c.metadata.round]), [[0,1],[1,1],[0,2],[1,2]]);
    assert.equal(calls[0].config, calls[2].config);
    assert.equal(calls[1].config, calls[3].config);
    assert.ok(Object.isFrozen(calls[1].config.knowledge));
    assert.equal(calls[1].secrets.WISH_DEEPSEEK_SEARCH_API_KEY, "secret-fixture");
    assert.equal(calls[3].secrets.WISH_DEEPSEEK_SEARCH_API_KEY, "rotated-fixture");
    await bench.inspect(req.id, "retry"); const run = await settle();
    assert.equal(calls.length, 5); assert.equal(keys[2], keys[4]);
    assert.equal(new Set(keys).size, 4); assert.equal(run.suiteRevision, firstRevision);
    assert.equal(run.groups[0].trials[1].imageDigest, "image");
    assert.equal(run.groups[0].networkChecks.bash, "blocked");
    for (const c of calls) {
      assert.equal(c.attempts, 1); assert.equal(c.metadata.suite_revision, firstRevision);
      assert.equal(c.metadata.config_digest, digest(c.config));
      assert.equal(c.config.combination.digest, digest(c.config.combination.plugins));
      assert.equal(c.config.combination.plugins.filter(p => web.includes(p.id) && p.enabled === !!c.metadata.choice).length, 4);
      const selected = loadModelsConfiguration({ json: c.config.models });
      const resolved = resolveConfiguredModel(selected, c.config.model);
      if (c.metadata.choice) {
        assert.equal(c.agent_network, "proxy");
        assert.equal(selected.providers[0].baseUrl, "https://api.deepseek.com");
        assert.equal(resolved.baseUrl, "https://model-override.invalid");
        assert.deepEqual(c.config.models.fallbackModels, gatewayModels().fallbackModels);
        assert.deepEqual(Object.keys(c.secrets).sort(), ["DEEPSEEK_API_KEY", "EXTERNAL_KEY", "HEADER_KEY", "OTHER_KEY", "WISH_DEEPSEEK_SEARCH_API_KEY"]);
        assert.equal(c.secrets.WISH_DEEPSEEK_SEARCH_API_KEY, c.metadata.round === 1 ? "secret-fixture" : "rotated-fixture");
        assert.match(JSON.stringify(c.config.knowledge), /initial version/u);
        assert.doesNotMatch(JSON.stringify(c.config), /changed version|secret-fixture/u);
      } else {
        assert.equal(c.agent_network, "closed-book"); assert.equal(c.config.knowledge, undefined);
        assert.deepEqual(c.secrets, { DEEPSEEK_API_KEY: "primary-fixture" }); assert.equal(c.config.search, undefined);
        assert.equal(resolved.baseUrl, "https://wish-model-gateway:8443");
        assert.equal(resolved.protocol, "deepseek-responses");
        assert.equal(selected.maxRetries, 1);
        assert.deepEqual(selected.fallbackModels, []);
        assert.deepEqual(resolved.headers, {});
        assert.equal(selected.providers.length, 1);
        assert.deepEqual(selected.providers[0].models.map(m => m.id), ["deepseek-flash"]);
      }
    }
    assert.notEqual(calls[2].config, calls[4].config);
    assert.deepEqual(calls[2].config, calls[4].config);
    assert.equal(calls[2].metadata.config_digest, calls[4].metadata.config_digest);
    assert.equal(calls[1].metadata.knowledge_digest, calls[3].metadata.knowledge_digest);
    assert.doesNotMatch(JSON.stringify(run), /initial version|secret-fixture/u);
    const retry = await bench.reproduce(run.id, "mock-1");
    assert.deepEqual(retry.saved.selection.tasks, ["alpha"]); assert.equal(retry.saved.selection.repetitions, 1);
    const clone = await bench.reproduce(run.id);
    assert.equal(clone.id, draft.id); assert.equal(clone.saved.selection.repetitions, 2);
    assert.deepEqual(clone.saved.selection.groups, req.groups, "replaying a run restores editable preferences, not forced switches");
    revision = "r2";
    await assert.rejects(bench.submit({ ...clone.saved.selection, id: clone.saved.id, base: clone.id, revision: 1 }), /版本/u);
    assert.equal(calls.length, 5);

    await t.test("switching Wish releases keeps the first suite revision, including retries after rejection", async () => {
      // Stand in for a historical release with a different source archive and the same plugin identities.
      const storage = host.surfaceContext.get("storageBackend");
      const lease = storage.acquire(storage.id, { kv: { list: true } });
      const oldId = randomUUID(), unpinnedId = randomUUID(), oldSnapshot = "e".repeat(64);
      try {
        const bases = new ProfileRecordStore(lease, lease.id, "evaluation/bases/v1", value => value);
        const records = new ProfileRecordStore(lease, lease.id, "evaluation/runs/v1", value => value);
        const historical = { ...await bases.get(run.base), snapshot: oldSnapshot };
        const prior = { ...await records.get(run.id), id: oldId, base: digest(historical), snapshot: oldSnapshot };
        await bases.create(prior.base, historical);
        await records.create(oldId, prior);
        const { suiteRevision: _pin, ...legacy } = prior;
        await records.create(unpinnedId, { ...legacy, id: unpinnedId });
      } finally { lease.release(); }
      await assert.rejects(bench.compare(unpinnedId), /未记录题集版本/u);
      assert.equal((await bench.reproduce(oldId)).snapshot, oldSnapshot);
      const comparison = await bench.compare(oldId);
      assert.equal(comparison.snapshot, draft.snapshot);
      assert.equal(comparison.saved.baselineSnapshot, oldSnapshot);
      assert.equal(comparison.saved.suiteRevision, firstRevision);
      assert.deepEqual(comparison.saved.selection, saved.saved.selection);
      assert.equal(calls.length, 5);
      const request = d => ({ ...d.saved.selection, base: d.id, id: d.saved.id, revision: d.saved.revision });
      await assert.rejects(bench.saveDraft({ ...request(comparison), suite: "different" }), /首次评测/u);
      await assert.rejects(bench.submit({ ...request(comparison), tasks: ["beta", "alpha"] }), /首次评测/u);
      await bench.saveDraft({ ...request(comparison), repetitions: 1, suiteRevision: "forged" });
      const reopened = await bench.openDraft(comparison.saved.id);
      assert.equal(reopened.saved.suiteRevision, firstRevision);
      assert.equal(reopened.saved.baselineSnapshot, oldSnapshot);
      revision = undefined;
      await assert.rejects(bench.submit(request(reopened)), /版本/u);
      assert.equal(calls.length, 5);
      revision = "b".repeat(64);
      rejectPin = true;
      const submitted = await bench.submit(request(reopened));
      const failed = await settle(submitted.id);
      assert.ok(failed.groups.every(g => g.status === "submission_error" && g.error.includes("suite_revision_unavailable")));
      assert.equal(calls.length, 7);
      rejectPin = false;
      await bench.inspect(submitted.id, "retry");
      const completed = await settle(submitted.id);
      assert.ok(completed.groups.every(g => g.status === "completed"));
      assert.equal(calls.length, 9);
      for (const entry of calls.slice(5)) {
        assert.equal(entry.snapshot_id, draft.snapshot);
        assert.equal(entry.metadata.suite_revision, firstRevision);
        assert.deepEqual(entry.task_ids, req.tasks);
        assert.deepEqual(entry.config, calls[entry.metadata.choice].config);
      }
      assert.deepEqual(keys.slice(5, 7), keys.slice(7));
      const next = await bench.compare(completed.id);
      assert.equal(next.saved.suiteRevision, firstRevision);
      assert.equal(next.saved.baselineSnapshot, oldSnapshot);
      assert.equal((await bench.inspect(oldId, "read")).snapshot, oldSnapshot);
    });
  });
});
