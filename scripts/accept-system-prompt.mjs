import assert from "node:assert/strict";
import test from "node:test";

import { Context } from "@deepseek-ai/cordis";

import SystemPrompt from "../dist/system-prompt/service.js";
import BaseSystemPrompt from "../dist/system-prompt/consumers/base.js";
import { SystemPromptContextProvider } from
  "../dist/system-prompt/consumers/context.js";
import FilesystemToolGuidance from
  "../dist/filesystem/consumers/model-tools/guidance.js";
import BashToolGuidance from "../dist/shell/consumers/guidance.js";
import WebToolGuidance from "../dist/web/guidance.js";
import SubagentToolGuidance from
  "../dist/subagents/consumers/model-tools/guidance.js";
import PlanToolGuidance from "../dist/plan/consumers/tool-guidance.js";
import TodoToolGuidance from "../dist/todo/consumers/tool-guidance.js";
import GoalToolGuidance from "../dist/goal/consumers/tool-guidance.js";
import CoordinatorToolGuidance from "../dist/coordinator/consumers/tool-guidance.js";
import TasksToolGuidance from "../dist/tasks/consumers/tool-guidance.js";
import WorkflowToolGuidance from "../dist/workflow/consumers/tool-guidance.js";
import MemoryToolGuidance from "../dist/memory/consumers/tool-guidance.js";

test("base sections stay independently owned and assemble into one stable system instruction", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  await root.plugin(BaseSystemPrompt);

  const instructions = root.systemPrompt.assembleInstructions({
    availableTools: [],
  });
  assert.deepEqual(
    root.systemPrompt.assemble({ availableTools: [] }).map(({ id }) => id),
    [
      "wish.identity",
      "wish.authority",
      "wish.behavior",
      "wish.tool-use",
      "wish.output",
    ],
  );
  assert.deepEqual(instructions.map(({ role }) => role), ["system"]);
  assert.match(instructions[0].content, /You are Wish/u);
  assert.match(instructions[0].content, /Tool visibility, permissions/u);
  assert.match(instructions[0].content, /Coding Agent behavior/u);
  assert.match(instructions[0].content, /General Tool use/u);
  assert.match(instructions[0].content, /Output style/u);

  await root.fiber.dispose();
});

test("capability owners contribute guidance only for final visible Tools", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  await root.plugin(FilesystemToolGuidance);
  root.provide("shell", { policy: { backend: "linux-native" } });
  await root.plugin(BashToolGuidance);
  await root.plugin(WebToolGuidance);
  await root.plugin(SubagentToolGuidance);

  const ids = (availableTools) => root.systemPrompt
    .assemble({ availableTools })
    .map(({ id }) => id);
  assert.deepEqual(ids([]), []);
  assert.deepEqual(ids(["read"]), []);
  assert.deepEqual(ids(["read", "edit", "bash", "web_search"]), [
    "filesystem.edit",
    "shell.bash",
    "web.search",
  ]);
  assert.deepEqual(
    ids([
      "read",
      "write",
      "edit",
      "grep",
      "web_search",
      "web_fetch",
      "spawn_agent",
      "list_agents",
      "collect_agent",
    ]),
    [
      "filesystem.inspect",
      "filesystem.edit",
      "filesystem.write",
      "filesystem.prefer-edit",
      "web.search",
      "web.fetch",
      "web.search-fetch",
      "subagents.delegation",
      "subagents.lifecycle",
    ],
  );

  await root.fiber.dispose();
});

test("entry guidance follows visible control Tools and its owner lifecycle", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  const planFiber = root.plugin(PlanToolGuidance);
  await planFiber;
  for (const plugin of [TodoToolGuidance, GoalToolGuidance, CoordinatorToolGuidance,
    TasksToolGuidance, WorkflowToolGuidance, MemoryToolGuidance]) await root.plugin(plugin);

  const sections = availableTools => root.systemPrompt.assemble({ availableTools });
  assert.deepEqual(sections([]), []);
  const visible = sections([
    "enter_plan_mode", "todo_write", "create_goal", "enter_coordinator_mode",
    "update_plan", "tasks_update", "workflow_read", "workflow_start", "workflow_retry",
    "memory_search", "memory_read", "memory_write",
  ]);
  assert.deepEqual(visible.map(section => section.id), [
    "plan.entry", "todo.progress", "goal.entry", "coordinator.entry",
    "tasks.plan-graph", "workflow.status", "workflow.start", "workflow.retry",
    "memory.retrieval", "memory.note",
  ]);
  assert.ok(visible.every(section => section.authority === "developer" && section.placement === "dynamic_tail"));
  assert.match(visible.find(section => section.id === "plan.entry").content, /deliver the findings directly in your response/u);
  assert.deepEqual(sections(["update_plan", "tasks_update", "memory_search"])
    .map(section => section.id), ["tasks.plan-graph"]);
  assert.deepEqual(sections(["read_plan", "update_plan", "exit_plan_mode", "tasks_update"])
    .map(section => section.id), ["tasks.plan-graph"]);
  assert.match(visible.find(section => section.id === "workflow.start").content, /explicit human approval/u);
  assert.match(visible.find(section => section.id === "goal.entry").content, /direct human request/u);

  await planFiber.dispose();
  assert.equal(sections(["enter_plan_mode"]).length, 0);
  await root.fiber.dispose();
});

test("System Prompt assembles sections deterministically from final Tool names", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  const owner = root.plugin({
    inject: ["systemPrompt"],
    apply(ctx) {
      ctx.systemPrompt.register({
        id: "tools.read",
        content: "Use read for text files.",
        order: 20,
        requiredTools: ["read"],
      });
      ctx.systemPrompt.register({
        id: "identity",
        content: "You are Wish.",
        authority: "system",
        order: -100,
      });
      ctx.systemPrompt.register({
        id: "tools.edit",
        content: "Edit only after reading.",
        order: 10,
        requiredTools: ["read", "edit"],
      });
    },
  });
  await owner.await();

  assert.deepEqual(
    root.systemPrompt.assemble({ availableTools: ["edit", "read"] }),
    [
      {
        id: "identity",
        content: "You are Wish.",
        authority: "system",
        order: -100,
        requiredTools: [],
        placement: "stable_prefix",
      },
      {
        id: "tools.edit",
        content: "Edit only after reading.",
        authority: "developer",
        order: 10,
        requiredTools: ["read", "edit"],
        placement: "dynamic_tail",
      },
      {
        id: "tools.read",
        content: "Use read for text files.",
        authority: "developer",
        order: 20,
        requiredTools: ["read"],
        placement: "dynamic_tail",
      },
    ],
  );
  assert.deepEqual(
    root.systemPrompt.assembleInstructions({ availableTools: ["edit", "read"] }),
    [{ role: "system", content: "You are Wish." }],
  );
  assert.deepEqual(
    root.systemPrompt.assemble({ availableTools: ["read"] }).map(({ id }) => id),
    ["identity", "tools.read"],
  );

  await owner.dispose();
  assert.deepEqual(root.systemPrompt.assemble({ availableTools: ["read"] }), []);
  await root.fiber.dispose();
});

test("stable assembly coalesces only adjacent sections with the same authority", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  for (const section of [
    { id: "system-a", content: "System A", authority: "system", order: 10 },
    { id: "system-b", content: "System B", authority: "system", order: 20 },
    { id: "developer", content: "Developer", authority: "developer", order: 30 },
    { id: "system-c", content: "System C", authority: "system", order: 40 },
  ]) root.systemPrompt.register(section);

  assert.deepEqual(root.systemPrompt.assembleInstructions({ availableTools: [] }), [
    { role: "system", content: "System A\n\nSystem B" },
    { role: "developer", content: "Developer" },
    { role: "system", content: "System C" },
  ]);
  await root.fiber.dispose();
});

test("Tool-dependent sections cannot enter the stable prefix", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  assert.throws(
    () => root.systemPrompt.register({
      id: "stale-tool-guidance",
      content: "Use bash.",
      requiredTools: ["bash"],
      placement: "stable_prefix",
    }),
    /must use dynamic_tail/u,
  );
  await root.fiber.dispose();
});

test("Context consumer projects the assembled authority and placement", async () => {
  const root = new Context();
  await root.plugin(SystemPrompt);
  root.systemPrompt.register({
    id: "identity",
    content: "You are Wish.",
    authority: "system",
  });
  root.systemPrompt.register({
    id: "tools.read",
    content: "Use read.",
    requiredTools: ["read"],
  });
  const provider = new SystemPromptContextProvider(root.systemPrompt);
  const base = {
    runId: "run",
    userTurnId: "turn",
    stepId: "step",
    sessionId: "session",
    model: { provider: "mock", model: "mock" },
    workspace: {
      cwd: "/workspace",
      fingerprint: "workspace",
      revision: "revision",
      instructions: [],
    },
    runtime: {
      capturedAt: "2026-09-19T00:00:00.000Z",
      stateVersion: 1,
      userTurnOrdinal: 1,
      stepOrdinal: 1,
    },
  };
  assert.deepEqual(provider.provide(base), []);
  assert.deepEqual(
    provider.provide({
      ...base,
      request: {
        currentMessage: { role: "user", content: "inspect" },
        source: "user",
        availableTools: ["read"],
      },
    }),
    [{
      id: "system-prompt:tools.read",
      kind: "instruction",
      placement: "dynamic_tail",
      message: { role: "developer", content: "Use read." },
    }],
  );
  await root.fiber.dispose();
});
