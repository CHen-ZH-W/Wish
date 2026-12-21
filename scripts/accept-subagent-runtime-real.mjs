import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "wish-subagent-runtime-real-"));
const workspace = join(root, "workspace");
const dataDirectory = join(root, "data");
const socketPath = join(root, "tmux.sock");
const modelsPath = join(root, "models.json");
const configurationPath = join(root, "cordis.yml");
let server;
const requests = [];
// No child may finish until two write-capable children AND the parent are making progress.
const children = new Map();
let parentContinued = false;
const writeEvidence = actor => ({
  id: "write-" + actor, name: "write",
  arguments: JSON.stringify({ path: actor + ".txt", content: "evidence from " + actor }),
});
function releaseChildren() {
  if (!parentContinued || children.size !== 2) return;
  for (const [id, response] of children) sendText(response, "child runtime evidence " + id);
}

try {
  await mkdir(workspace, { recursive: true });
  await copyFile(new URL("../dist/config/cordis.yml", import.meta.url), configurationPath);
  server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body);
      requests.push(payload);
      const contents = payload.messages.map((message) =>
        typeof message.content === "string" ? message.content : ""
      );
      const assignment = ["first", "second"].find(id => contents.some(content => content.includes("Audit the transparent runtime bridge " + id)));
      if (assignment) {
        if (!payload.messages.some(message => message.role === "tool")) {
          sendToolCall(response, writeEvidence(assignment));
          return;
        }
        children.set(assignment, response);
        releaseChildren();
        return;
      }
      if (contents.some(content => content.includes("child runtime evidence first")) &&
          contents.some(content => content.includes("child runtime evidence second"))) {
        sendText(response, "parent integrated child evidence");
        return;
      }
      if (payload.messages.some(message => message.role === "tool")) {
        if (parentContinued) { sendText(response, "awaiting remaining result"); return; }
        if (!payload.messages.some(message => message.tool_call_id === "write-parent")) {
          sendToolCall(response, writeEvidence("parent"));
          return;
        }
        parentContinued = true;
        sendToolCall(response, { id: "wait-1", name: "wait_agent", arguments: '{"mode":"all"}' });
        releaseChildren();
        return;
      }
      sendToolCall(response, ...["first", "second"].map(id => ({
        id: "spawn-call-" + id, name: "spawn_agent",
        arguments: JSON.stringify({ task: "Audit the transparent runtime bridge " + id, role: "worker",
          permissionProfile: "workspace-write", availableTools: ["read", "grep", "edit", "write"] }),
      })));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, "object");
  await writeFile(modelsPath, `${JSON.stringify(modelConfiguration(address.port), null, 2)}\n`, {
    mode: 0o600,
  });

  const environment = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (name.startsWith("WISH_")) delete environment[name];
  }
  Object.assign(environment, {
    WISH_DATA_DIR: dataDirectory,
    WISH_TMUX_SOCKET: socketPath,
    WISH_SUBAGENT_TOOLS_ENABLED: "1",
    WISH_PERMISSION_PROFILE: "full-access",
    CORDIS_CONFIG: configurationPath,
    WISH_MODEL_MAX_RETRIES: "0",
  });
  const result = await execFileAsync(
    process.execPath,
    [
      join(process.cwd(), "dist/apps/cli/main.js"),
      "run",
      "--cwd", workspace,
      "--data-dir", dataDirectory,
      "--models-config", modelsPath,
      "Delegate this review and integrate the child result",
    ],
    {
      cwd: process.cwd(),
      env: environment,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  const tmuxDiagnostic = await captureTmux(socketPath);
  // A fast child can finish before the parent emits an intermediate waiting message.
  // The completion below and its model input must still contain the actual child result.
  assert.match(
    result.stdout,
    /parent integrated child evidence/u,
    `${summarizeRequests(requests)}\n${tmuxDiagnostic}`,
  );
  assert.equal(children.size, 2);
  assert.equal(parentContinued, true);
  for (const actor of ["first", "second", "parent"]) {
    assert.equal(await readFile(join(workspace, actor + ".txt"), "utf8"), "evidence from " + actor);
  }
  assert.equal(result.stderr.match(/\[tool\] spawn_agent completed/gu)?.length, 2);
  assert.match(result.stderr, /\[tool\] wait_agent completed/u);
  assert.ok(!JSON.stringify(requests).includes("Workflow wf-"));
  assert.equal(
    requests.some((request) => {
      const messages = JSON.stringify(request.messages);
      return messages.includes("Subagent result received") &&
        messages.includes("child runtime evidence");
    }),
    true,
    summarizeRequests(requests),
  );
  console.log("real parallel child and parent writes, explicit wait and result collection passed");
} finally {
  await execFileAsync("tmux", ["-S", socketPath, "kill-server"]).catch(() => undefined);
  await new Promise((resolve) => server?.close(() => resolve()) ?? resolve());
  await rm(root, { recursive: true, force: true });
}

async function captureTmux(socket) {
  try {
    const listed = await execFileAsync("tmux", [
      "-S", socket, "list-panes", "-a", "-F", "#{session_name}:#{window_name}.#{pane_index}",
    ]);
    const targets = listed.stdout.trim().split("\n").filter(Boolean);
    const captures = await Promise.all(targets.map(async (target) => {
      const captured = await execFileAsync("tmux", [
        "-S", socket, "capture-pane", "-p", "-J", "-S", "-80", "-t", target,
      ]);
      return `${target}\n${captured.stdout}`;
    }));
    return captures.join("\n");
  } catch (error) {
    return `tmux diagnostic unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function sendText(response, text) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join(""));
}

function summarizeRequests(values) {
  return JSON.stringify(values.map((request) => ({
    model: request.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: typeof message.content === "string"
        ? message.content.slice(0, 1_000)
        : message.content,
    })),
  })), null, 2);
}

function sendToolCall(response, ...calls) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({ index, id: call.id, function: { name: call.name, arguments: call.arguments } })) }, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join(""));
}

function modelConfiguration(port) {
  return {
    schemaVersion: 1,
    defaultModel: "fixture/primary",
    maxRetries: 0,
    providers: [{
      id: "fixture",
      protocol: "openai-chat-completions",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      auth: { type: "none" },
      developerRoleMode: "native",
      request: {
        streamUsage: false,
        supportsTemperature: true,
        maxTokensField: "max_tokens",
        extraBody: {},
      },
      models: [{
        id: "primary",
        status: "active",
        contextWindowTokens: 8_192,
        maxOutputTokens: 1_024,
        input: { text: true, image: false },
        reasoning: false,
        toolCalling: true,
        developerRole: true,
      }],
    }],
  };
}
