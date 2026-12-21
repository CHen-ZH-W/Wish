import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { models } from "./fixtures/candidates.mjs";
import { knowledge } from "./fixtures/evaluation-knowledge.mjs";
import { selectCombination } from "../dist/evaluation/composition.js";
import { effectiveChanges } from "../dist/evaluation/search.js";
import { closedBookModel } from "../dist/evaluation/frozen-model.js";
import { captureTrialCombination, gatewayModels } from "./fixtures/evaluation.mjs";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const [major, minor] = process.versions.node.split(".").map(Number);
const supportsTaskProxy = major > 24 || (major === 24 && minor >= 5);
const probe = [
  "set -e",
  'test -z "$FIXTURE_EVAL_KEY$WISH_DEEPSEEK_SEARCH_API_KEY" || exit 42',
  'readlink /proc/$PPID/exe > "$1.parent"',
  '{ pwd; printf "%s\\n" "$PATH" "$CONDA_PREFIX" "$CONDA_DEFAULT_ENV";',
  "  if command -v node >/dev/null; then command -v node; echo node=$(node --version); else echo node=absent; fi;",
  "  if command -v npm >/dev/null; then command -v npm; npm --version; fi;",
  "  if command -v python >/dev/null; then command -v python; python -c 'import sys; print(sys.executable)'; fi;",
  "  command -v python3; python3 -c 'import sys; print(sys.executable)';",
  '  printf "%s\\n" "$CONDA_SHLVL" "$CONDA_EXE" "$LANG" "$LC_ALL";',
  "  if command -v pip >/dev/null; then command -v pip; pip --version; fi;",
  "  if command -v pytest >/dev/null; then command -v pytest; pytest --version; fi;",
  '} > "$1.env"',
  'touch "$1.ready"',
].join("\n");

async function installTrial(t) {
  const tmux = (await run("/bin/sh", ["-c", "command -v tmux"])).stdout.trim();
  const root = await mkdtemp(join(tmpdir(), "wish-env-"));
  const inputs = join(root, "wish-eval-" + randomUUID().replaceAll("-", ""));
  const install = join(root, "wish"), bin = join(install, ".eval-bin"), node = join(bin, "node");
  const workspace = join(root, "work"), output = join(root, "logs"), socket = join(root, "tmux.sock");
  t.after(async () => {
    await run(tmux, ["-S", socket, "kill-server"]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(workspace), mkdir(output), mkdir(inputs)]);
  await cp(process.env.WISH_TEST_PACKED_DIST || join(repo, "dist"), join(install, "dist"), {
    recursive: true, filter: path => !path.endsWith("/public") && !path.endsWith(".zip"),
  });
  await symlink(join(repo, "node_modules"), join(install, "node_modules"));
  await copyFile(join(repo, "package.json"), join(install, "package.json"));
  await copyFile(process.execPath, node);
  // Keep the real server's socket outside the trial scratch directory for cleanup on failure.
  await symlink(tmux, join(bin, "tmux-real"));
  await writeFile(join(bin, "tmux"), '#!/bin/sh\nset -eu\ntest "$1" = "-S"\nshift 2\nexec "$HOME/wish/.eval-bin/tmux-real" -S "$HOME/tmux.sock" "$@"\n',
    { mode: 0o700 });
  await writeFile(join(root, "tmux"), "#!/bin/sh\necho wrong-tmux >&2\nexit 43\n", { mode: 0o700 });
  return { tmux, root, inputs, install, node, workspace, output, socket };
}

// Run the harness with Wish's Node and the task's toolchain on PATH.
test("packaged Node and tmux preserve the task environment for Bash, tmux and a CLI child", async t => {
  const { tmux, root, inputs, install, node, workspace, output, socket } = await installTrial(t);
  await writeFile(join(workspace, "probe.sh"), probe);
  const env = { HOME: root, PATH: root + ":" + process.env.PATH, TMPDIR: root,
    CONDA_PREFIX: process.env.CONDA_PREFIX, CONDA_DEFAULT_ENV: process.env.CONDA_DEFAULT_ENV,
    CONDA_EXE: process.env.CONDA_EXE, CONDA_SHLVL: process.env.CONDA_SHLVL,
    PYTHONDONTWRITEBYTECODE: "1", TERM: "xterm", LC_ALL: "C" };
  await run("/bin/bash", ["-c", "source ./probe.sh expected"], { cwd: workspace, env });

  const frames = [], searches = [], localRequests = [], proxyRequests = [];
  const taskWeb = "http://fixture.example.invalid/";
  const childCalls = [
    ["web_search", { query: "child" }],
    ["bash", { command: "source ./probe.sh child" }],
  ];
  const calls = [
    ["web_search", { query: "main" }],
    ["bash", { command: "source ./probe.sh main" }],
    ["tmux_start", { id: "environment", command: "source ./probe.sh terminal; read -t 20" }],
    ["spawn_agent", { task: "Inspect the child environment", role: "worker", permissionProfile: "full-access", availableTools: ["bash", "memory_read", "read_skill", "web_search", "web_fetch"] }],
    // The parent now continues while the child is working. Only stop the independent terminal once its probe finished.
    ["bash", { command: "until test -f terminal.ready && test -f child.ready; do sleep 0.05; done", timeout: 15 }],
    ["tmux_stop", { id: "environment" }],
  ];
  let mainTurn = 0, childTurn = 0, secretsAtFirstRequest;
  const server = createServer(async (req, res) => {
    secretsAtFirstRequest ??= existsSync(join(inputs, "secrets.json"));
    let body = "";
    for await (const part of req) body += part;
    if (req.url.startsWith(taskWeb)) {
      proxyRequests.push([req.url, req.headers.authorization]);
      res.writeHead(200, { "content-type": "text/plain" }).end("proxy response");
      return;
    }
    if (req.url === "/web" || req.url === "/command") {
      localRequests.push(req.url);
      res.writeHead(200, { "content-type": "text/plain" }).end("fixture network");
      return;
    }
    if (req.url === "/search") {
      searches.push({ ...JSON.parse(body), correct: req.headers.authorization === "Bearer search-fixture-key" });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: [] }));
      return;
    }
    if (req.headers.authorization !== "Bearer private-fixture-key") { res.writeHead(401).end(); return; }
    const parent = JSON.parse(body).tools.some(tool => tool.function.name === "spawn_agent");
    frames.push({ parent, content: JSON.stringify(JSON.parse(body).messages), tools: JSON.parse(body).tools.map(t => t.function.name) });
    const call = parent ? calls[mainTurn++] : childCalls[childTurn++];
    const delta = call ? { tool_calls: [{ index: 0, id: "probe-" + mainTurn + "-" + childTurn, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "Checked." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [data, finish_reason] of [[delta, null], [{}, call ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: data, finish_reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise(ok => server.close(ok)));
  const origin = "http://127.0.0.1:" + server.address().port;
  if (supportsTaskProxy) {
    Object.assign(env, { HTTP_PROXY: origin, HTTPS_PROXY: origin, NO_PROXY: "localhost,127.0.0.1", NODE_USE_ENV_PROXY: "1" });
    calls.unshift(["web_fetch", { url: taskWeb + "main" }]);
    childCalls.unshift(["web_fetch", { url: taskWeb + "child" }]);
  }
  calls.unshift(["web_fetch", { url: origin + "/web" }], ["bash", { command: "curl -fsS " + origin + "/command" }]);
  // Redirect only the temporary installed adapter. No external search is made.
  const adapter = join(install, "dist/web/providers/deepseek-search.js");
  const local = (await readFile(adapter, "utf8")).replace("https://api.deepseek.com/v1/tools/search", "http://127.0.0.1:" + server.address().port + "/search");
  assert.ok(local.includes("127.0.0.1:" + server.address().port + "/search"));
  await writeFile(adapter, local);
  const catalog = models("http://127.0.0.1:" + server.address().port + "/v1");
  catalog.providers[0].auth = { type: "bearer", apiKeyEnv: "FIXTURE_EVAL_KEY" };
  const task = { schema_version: 1, protocol: "wish-eval-v1", snapshot_id: "a".repeat(64), workspace,
    config_path: join(inputs, "config.json"), secrets_path: join(inputs, "secrets.json"), output_dir: output,
    deadline_at: new Date(Date.now() + 180000).toISOString(), time_limit_sec: 180,
    instruction: "Check the project toolchain." };
  const request = join(inputs, "task.json"), result = join(output, "result.json");
  await writeFile(request, JSON.stringify(task));
  await writeFile(task.config_path, JSON.stringify({
    combination: selectCombination(await captureTrialCombination(), { "web-search": true, "tool-web-search": true, "web-fetch-http": true, "tool-web-fetch": true }),
    knowledge: knowledge(), search: { provider: "deepseek", maxResults: 3, timeoutSeconds: 5, maxResponseBytes: 4096 },
    models: catalog, maxSteps: 12 }));
  await writeFile(task.secrets_path, JSON.stringify({ FIXTURE_EVAL_KEY: "private-fixture-key", WISH_DEEPSEEK_SEARCH_API_KEY: "search-fixture-key" }));
  await run(node, [join(install, "dist/evaluation/container-entry.js"), "--request", request, "--result", result],
    { cwd: workspace, env: { ...env, FIXTURE_EVAL_KEY: "outer-value" }, timeout: 45_000 });
  assert.equal(secretsAtFirstRequest, false, "disposable credentials removed before first model request");
  await assert.rejects(readFile(task.secrets_path), { code: "ENOENT" });
  const trace = await readFile(join(output, "wish-trace.jsonl"), "utf8");
  if (!frames.some(f => !f.parent)) {
    for (const pane of (await run(tmux, ["-S", socket, "list-panes", "-a", "-F", "#{pane_id}"]).catch(() => ({stdout:""}))).stdout.trim().split("\n")) {
      const paneText = await run(tmux, ["-S", socket, "capture-pane", "-p", "-t", pane, "-S", "-150"]).catch(() => ({stdout: ""}));
      t.diagnostic(paneText.stdout.slice(-1400));
    }
  }
  assert.doesNotMatch(trace, /private-fixture-key|search-fixture-key|outer-value/);
  const records = trace.trim().split("\n").map(line => JSON.parse(line));
  const toolResults = records.filter(row => row.kind === "tool").map(row => row.data.result);
  for (const result of toolResults) assert.ok(result.ok, result.toolName + " " + JSON.stringify(result.error));
  assert.ok(frames.some(f => !f.parent), JSON.stringify(records.filter(r => r.kind === "child").map(r => r.data.failure)));
  for (const { parent, content, tools } of frames) {
    const who = parent ? "parent" : "child";
    for (const name of ["web_search", "web_fetch", "memory_read", "read_skill"]) assert.ok(tools.includes(name), who + " missing " + name);
    assert.ok(!tools.includes("memory_write"));
    assert.ok(content.includes(task.deadline_at), who + " missing deadline");
    assert.match(content, /Pinned memory marker/u, who);
    assert.match(content, /Pinned skill marker/u, who);
    assert.match(content, /generated-skill/u, who);
  }
  assert.deepEqual(localRequests, ["/web", "/command"]);
  if (supportsTaskProxy) assert.deepEqual(proxyRequests, [[taskWeb + "main", undefined], [taskWeb + "child", undefined]]);
  assert.equal(searches.length, 2);
  assert.ok(searches.every(s => s.correct && s.count === 3));
  const times = frames.map(f => Number(/solving time remaining: (\d+)/u.exec(f.content)?.[1]));
  assert.ok(times.at(-1) < times[0] && times.at(-1) > 0);
  assert.ok(records.some(row => row.childId && row.kind === "tool" && row.data.result.toolName === "bash"));
  const expected = await readFile(join(workspace, "expected.env"), "utf8");
  for (const actor of ["main", "terminal", "child"]) {
    assert.equal(await readFile(join(workspace, actor + ".env"), "utf8"), expected, actor + " toolchain");
    if (actor !== "terminal") assert.equal((await readFile(join(workspace, actor + ".parent"), "utf8")).trim(), node);
  }
  const receipt = JSON.parse(await readFile(result, "utf8"));
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.archive, "complete");
  assert.equal(receipt.knowledge_digest, knowledge().digest);
  assert.equal(receipt.effective_model, "fixture/a");
  t.diagnostic("Wish " + process.version + ", task " + expected.match(/^node=.+$/m)[0] + ", Conda " + (env.CONDA_DEFAULT_ENV || "inactive"));
});

test("closed-book main, retry and CLI child use the per-task TLS gateway for DeepSeek Responses", async t => {
  if (!supportsTaskProxy) return t.skip("Requires the evaluation image's Node environment proxy support");
  const { root, inputs, install, node, workspace, output } = await installTrial(t);
  const cert = join(root, "ca.pem"), key = join(root, "gateway.key");
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=wish-model-gateway", "-addext", "subjectAltName=DNS:wish-model-gateway"]);
  const requests = [];
  const gateway = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    let body = "";
    for await (const data of req) body += data;
    const { model, tools = [], stream } = JSON.parse(body);
    const names = tools.map(tool => tool.name);
    const parent = names.includes("spawn_agent");
    requests.push({ path: req.url, method: req.method, host: req.headers.host, sni: req.socket.servername,
      authorized: req.headers.authorization === "Bearer local-model-key", model, stream, names, parent });
    if (requests.length === 1) {
      res.writeHead(503, { "content-type": "application/json" }).end('{"error":{"message":"retry"}}');
      return;
    }
    const id = "resp-" + requests.length, output = [];
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = event => res.write("data: " + JSON.stringify(event) + "\n\n");
    send({ type: "response.created", response: { id, model, status: "in_progress" } });
    if (requests.length === 2) {
      const item = { id: "fc-1", type: "function_call", call_id: "spawn-1", name: "spawn_agent",
        arguments: JSON.stringify({ task: "Respond to the gateway check.", role: "worker" }) };
      send({ type: "response.output_item.added", item: { ...item, arguments: "" } });
      send({ type: "response.function_call_arguments.done", item_id: item.id, arguments: item.arguments });
      send({ type: "response.output_item.done", item });
      output.push(item);
    } else {
      send({ type: "response.output_text.delta", item_id: "message-" + id, delta: parent ? "Complete." : "Child ready." });
    }
    send({ type: "response.completed", response: { id, model, status: "completed", output, usage: { input_tokens: 10, output_tokens: 5 } } });
    res.end();
  });
  await new Promise((ok, fail) => { gateway.once("error", fail); gateway.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise(ok => gateway.close(ok)));

  const configuration = gatewayModels(), model = configuration.defaultModel;
  const route = closedBookModel({ configuration, model, credentials: ["DEEPSEEK_API_KEY", "EXTERNAL_KEY", "HEADER_KEY", "OTHER_KEY"] });
  const online = selectCombination(await captureTrialCombination(),
    { "web-search": true, "tool-web-search": true, "web-fetch-http": true, "tool-web-fetch": true });
  const combination = selectCombination(online, effectiveChanges(online.plugins, { label: "closed", network: "closed-book", changes: {} }));
  const request = join(inputs, "task.json"), result = join(output, "result.json");
  const task = { schema_version: 1, protocol: "wish-eval-v1", snapshot_id: "b".repeat(64), workspace,
    config_path: join(inputs, "config.json"), secrets_path: join(inputs, "secrets.json"), output_dir: output,
    instruction: "Check main and child gateway access." };
  await writeFile(request, JSON.stringify(task));
  await writeFile(task.config_path, JSON.stringify({ model, models: route.configuration, combination, maxSteps: 6 }));
  await writeFile(task.secrets_path, JSON.stringify({ DEEPSEEK_API_KEY: "local-model-key" }));
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, TERM: "xterm", LC_ALL: "C",
    NODE_OPTIONS: "--import=" + new URL("fixtures/evaluation-gateway.mjs", import.meta.url).href,
    TEST_GATEWAY_PORT: String(gateway.address().port), NODE_EXTRA_CA_CERTS: cert,
    NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "wish-model-gateway", no_proxy: "wish-model-gateway" };
  await run(node, [join(install, "dist/evaluation/container-entry.js"), "--request", request, "--result", result],
    { cwd: workspace, env, timeout: 45_000 });
  assert.equal(JSON.parse(await readFile(result, "utf8")).status, "completed");
  assert.ok(requests.length >= 4 && requests[0].parent && requests[1].parent);
  assert.ok(requests.some(r => !r.parent && r.names.includes("read")), "the CLI child must contact the gateway");
  for (const r of requests) {
    assert.equal(r.method, "POST"); assert.equal(r.path, "/responses");
    assert.equal(r.host, "wish-model-gateway:8443"); assert.equal(r.sni, "wish-model-gateway");
    assert.ok(r.authorized && r.stream); assert.equal(r.model, "deepseek-flash");
    assert.ok(!r.names.includes("web_search") && !r.names.includes("web_fetch"));
  }
  assert.doesNotMatch(await readFile(join(output, "wish-trace.jsonl"), "utf8"), /local-model-key/);
});

test("Node 24 task HTTP and HTTPS use proxy DNS even when the container cannot resolve public names", async t => {
  if (!supportsTaskProxy) return t.skip("Requires the evaluation image's Node environment proxy support");
  const requests = [];
  const temporary = await mkdtemp(join(tmpdir(), "wish-eval-proxy-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const cert = join(temporary, "tls.crt"), key = join(temporary, "tls.key");
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=fixture.example.org", "-addext", "subjectAltName=DNS:fixture.example.org"]);
  const secure = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    requests.push([req.url, req.headers.host]);
    res.writeHead(200, { "content-type": "text/plain", connection: "close" }).end("ok");
  });
  const server = createServer((request, response) => {
    requests.push([request.url, request.headers.host]);
    response.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  server.on("connect", (req, socket, head) => {
    requests.push([req.method, req.url]);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    secure.emit("connection", socket);
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise(ok => server.close(ok)));
  const proxy = "http://127.0.0.1:" + server.address().port;
  await run(process.execPath, [join(repo, "scripts/fixtures/evaluation-proxy.mjs")],
    { env: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "1", NODE_EXTRA_CA_CERTS: cert,
      NO_PROXY: "localhost,bypass.example.org" }, timeout: 10000 });
  assert.deepEqual(requests, [
    ["http://fixture.example.org/verification", "fixture.example.org"],
    ["CONNECT", "fixture.example.org:443"], ["/verification", "fixture.example.org"],
    ["http://fixture.example.org/restricted", "fixture.example.org"],
  ]);
});
