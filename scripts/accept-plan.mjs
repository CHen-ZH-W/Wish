import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Context } from "@deepseek-ai/cordis";

import ApprovalHub from "../dist/approval/service.js";
import { ToolExecutor, ToolRegistry } from "../dist/core/tools/scheduler.js";
import LocalFilesystem from "../dist/filesystem/providers/local.js";
import {
  DomainPlanStateStore,
  MemoryPlanStateStore,
  PlanContextProvider,
  PlanRuntime,
  createPlanPermissionPolicy,
} from "../dist/plan/index.js";
import { createBashTool } from "../dist/shell/consumers/model-tool.js";
import { createSubagentTools } from "../dist/subagents/consumers/model-tools/tools.js";
import { createPlanTools } from "../dist/plan/consumers/model-tools/tools.js";
import DefaultPermissions from "../dist/permissions/providers/default.js";
import MemoryApprovalRules from
  "../dist/permissions/rules/providers/memory.js";
import DefaultSandboxPolicy from "../dist/sandbox/providers/default.js";
import LinuxNativeShell from "../dist/shell/providers/linux-native.js";
import { FileKvStorageBackend } from "../dist/storage/providers/file/kv.js";

const workspace = Object.freeze({
  requestedRoot: process.cwd(),
  root: process.cwd(),
  fingerprint: "plan-acceptance-workspace",
  revision: "plan-acceptance-workspace-v1",
  instructions: Object.freeze([]),
});

function subject(stepId) {
  return Object.freeze({
    agentId: "wish",
    sessionId: "session-plan",
    runId: "run-plan",
    userTurnId: "turn-plan",
    stepId,
  });
}

test("Plan state is Session-scoped, exact-version approved, and durably reloadable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wish-plan-store-"));
  let revision = 0;
  const kv = new FileKvStorageBackend({
    backendId: "fixture",
    rootDirectory: directory,
    revision: () => `revision-${++revision}`,
  });
  const storage = {
    backend(id) {
      assert.equal(id, "fixture");
      return {
        id,
        capabilities: { writerConcurrency: "process-local", kv: { list: true } },
        kv,
      };
    },
  };
  try {
    const first = new PlanRuntime({
      store: new DomainPlanStateStore({ storage, backendId: "fixture" }),
      now: () => new Date("2026-09-12T12:00:00.000Z"),
    });
    const entered = await first.enter({ sessionId: "session-1", goal: "Ship safely" });
    assert.equal(entered.active, true);
    assert.equal(entered.version, 1);
    const saved = await first.update({ sessionId: "session-1", markdown: "# Plan\n\n1. Verify" });
    assert.equal(saved.document.version, 1);
    assert.match(saved.document.digest, /^[a-f0-9]{64}$/u);
    await assert.rejects(
      first.approve({
        sessionId: "session-1",
        markdown: "# stale",
        expectedPlanVersion: 1,
      }),
      (error) => error.code === "plan_conflict",
    );
    await first.close();

    const second = new PlanRuntime({
      store: new DomainPlanStateStore({ storage, backendId: "fixture" }),
      now: () => new Date("2026-09-12T12:00:01.000Z"),
    });
    const recovered = await second.get({ sessionId: "session-1" });
    assert.equal(recovered.document.markdown, "# Plan\n\n1. Verify");
    const approved = await second.approve({
      sessionId: "session-1",
      markdown: recovered.document.markdown,
      expectedPlanVersion: recovered.document.version,
      summary: "Reviewed",
    });
    assert.equal(approved.active, false);
    assert.equal(approved.document.approvalSummary, "Reviewed");
    assert.equal(approved.exitedAt, "2026-09-12T12:00:01.000Z");
    await second.clear({ sessionId: "session-1" });
    assert.equal(await second.get({ sessionId: "session-1" }), undefined);
    assert.equal((await second.enter({ sessionId: "session-1" })).version, 1);
    await second.close();
  } finally {
    await kv.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Plan Context appears only while the durable mode is active", async () => {
  const plan = new PlanRuntime({ store: new MemoryPlanStateStore() });
  const provider = new PlanContextProvider(plan);
  const input = {
    runId: "run-plan",
    userTurnId: "turn-plan",
    stepId: "step-plan",
    sessionId: "session-plan",
    model: { provider: "fixture", model: "model" },
    workspace: {
      cwd: process.cwd(),
      fingerprint: "workspace",
      revision: "workspace-v1",
      instructions: [],
    },
    runtime: {
      capturedAt: "2026-09-12T12:00:00.000Z",
      stateVersion: 1,
      userTurnOrdinal: 1,
      stepOrdinal: 1,
    },
  };
  assert.deepEqual(await provider.provide(input), []);
  await plan.enter({ sessionId: "session-plan", goal: "Plan first" });
  const active = await provider.provide(input);
  assert.equal(active.length, 1);
  assert.match(active[0].message.content, /does not start a Workflow/u);
  assert.match(active[0].message.content, /Deliver completed read-only analysis and evidence directly/u);
  assert.match(active[0].message.content, /Only use request_plan_review for explicit human review/u);
  assert.doesNotMatch(active[0].message.content, /awaiting human review/u);
  const saved = await plan.update({ sessionId: "session-plan", markdown: "# Plan" });
  const submitted = await plan.review({
    sessionId: "session-plan",
    markdown: "# Plan",
    expectedPlanVersion: saved.document.version,
  });
  const waiting = await provider.provide(input);
  assert.match(waiting[0].message.content, /awaiting human review/u);
  await plan.decide({ sessionId: "session-plan", reviewId: submitted.review.id,
    expectedPlanVersion: saved.document.version, digest: saved.document.digest,
    decision: "approve", actor: "test-user" });
  assert.deepEqual(await provider.provide(input), []);
  await plan.close();
});

test("Plan Tools enforce immediate tightening and next-Step-only loosening", async () => {
  const root = new Context();
  const plan = new PlanRuntime({ store: new MemoryPlanStateStore() });
  await root.plugin(ApprovalHub);
  await root.plugin(MemoryApprovalRules);
  await root.plugin(LocalFilesystem);
  await root.plugin(LinuxNativeShell);
  await root.plugin(DefaultSandboxPolicy);
  root.approval.register({
    requestApproval() { return { status: "approved" }; },
  });
  await root.plugin(DefaultPermissions);
  root.permissions.registerPolicy(createPlanPermissionPolicy(plan));

  const registry = new ToolRegistry();
  for (const definition of createPlanTools(plan)) registry.register(definition);
  registry.register(createBashTool({ shell: root.shell }));
  const launches = [];
  registry.register(createSubagentTools({ subagents: { async spawn(input) {
    launches.push(input);
    return { id: "readonly", role: "reader", task: input.task, status: "running" };
  } } }).find(tool => tool.name === "spawn_agent"));
  registry.register({
    name: "write",
    description: "fixture write",
    inputSchemaJson: '{"type":"object"}',
    executionMode: "sequential",
    recoveryPolicy: "retry-safe",
    parse(input) { return { ok: true, input }; },
    resolveCapabilities() {
      return { requirements: [{ capability: "filesystem.write", paths: ["plan-test.txt"] }] };
    },
    execute() { return { wrote: true }; },
  });
  const executor = new ToolExecutor({ registry, authorization: root.permissions });

  async function permissionsFor(stepId) {
    return root.permissions.resolve({
      subject: subject(stepId),
      workspace,
      registeredTools: registry.list().map((tool) => tool.name),
    });
  }

  async function call(name, input, permissions, snapshot, callId, stepId) {
    const parsed = registry.parseCall({
      id: callId,
      name,
      argumentsJson: JSON.stringify(input),
    });
    assert.equal(parsed.ok, true);
    return executor.execute({
      call: parsed.call,
      context: Object.freeze({ cwd: workspace.root, workspace, permissions }),
      scope: Object.freeze({
        runId: "run-plan",
        userTurnId: "turn-plan",
        stepId,
      }),
      snapshot,
    });
  }

  try {
    const step1 = await permissionsFor("step-1");
    const snapshot1 = registry.captureSnapshot({
      authorityVersion: step1.authorityVersion,
      availableTools: step1.availableTools,
    });
    const entered = await call(
      "enter_plan_mode",
      { goal: "Make a safe change" },
      step1,
      snapshot1,
      "enter-1",
      "step-1",
    );
    assert.equal(entered.ok, true);

    const blockedWhileActive = await call(
      "write", {}, step1, snapshot1, "write-1", "step-1",
    );
    assert.equal(blockedWhileActive.ok, false);
    assert.equal(blockedWhileActive.error.code, "permission_denied");

    const during = await permissionsFor("investigate");
    const inspection = registry.captureSnapshot({ authorityVersion: during.authorityVersion, availableTools: during.availableTools });
    const inspect = (name, input, id) => call(name, input, during, inspection, id, "investigate");
    const readonly = { filesystem: "read", network: false, externalSideEffect: false, destructive: false };
    const read = await inspect("bash", { command: "printf plan-inspection", permissions: readonly }, "shell-read");
    assert.equal(read.ok, true, JSON.stringify(read.error));
    for (const [id, permissions] of [["write", { ...readonly, filesystem: "write" }],
      ["network", { ...readonly, network: true }], ["destructive", { ...readonly, destructive: true }]]) {
      const denied = await inspect("bash", { command: "true", permissions }, "shell-" + id);
      assert.equal(denied.error.code, "permission_denied");
    }
    for (const [id, extra] of [["implicit", {}], ["writable", { permissionProfile: "workspace-write" }],
      ["durable", { dispatch: "workflow", permissionProfile: "read-only" }]]) {
      const denied = await inspect("spawn_agent", { task: "Review", ...extra }, "child-" + id);
      assert.equal(denied.error.code, "permission_denied");
    }
    const child = await inspect("spawn_agent", { task: "Review", permissionProfile: "read-only" }, "child-read");
    assert.equal(child.ok, true, JSON.stringify(child.error));
    assert.equal(launches.length, 1);

    const updated = await call(
      "update_plan",
      { plan: "# Plan\n\n1. Inspect\n2. Change\n3. Verify" },
      step1,
      snapshot1,
      "update-1",
      "step-1",
    );
    assert.equal(updated.ok, true);
    assert.equal(updated.output.plan.document.version, 1);

    const approved = await call(
      "request_plan_review",
      {
        expectedPlanVersion: updated.output.plan.document.version,
        summary: "Ready",
      },
      step1,
      snapshot1,
      "exit-1",
      "step-1",
    );
    assert.equal(approved.ok, true);
    assert.equal(approved.output.plan.active, true);
    assert.equal(approved.output.plan.review.status, "pending");
    await plan.decide({ sessionId: "session-plan", reviewId: approved.output.plan.review.id,
      expectedPlanVersion: 1, digest: approved.output.plan.document.digest,
      decision: "approve", actor: "test-user" });

    const blockedAfterExitSameStep = await call(
      "write", {}, step1, snapshot1, "write-2", "step-1",
    );
    assert.equal(blockedAfterExitSameStep.ok, false);
    assert.match(blockedAfterExitSameStep.error.message, /Plan mode/u);

    const step2 = await permissionsFor("step-2");
    const snapshot2 = registry.captureSnapshot({
      authorityVersion: step2.authorityVersion,
      availableTools: step2.availableTools,
    });
    const allowedNextStep = await call(
      "write", {}, step2, snapshot2, "write-3", "step-2",
    );
    assert.equal(allowedNextStep.ok, true);
    const fresh = await call("enter_plan_mode", {}, step2, snapshot2, "enter-2", "step-2");
    assert.equal(fresh.ok, true);
    assert.equal(fresh.output.plan.document.markdown, updated.output.plan.document.markdown);
    assert.equal(fresh.output.plan.review.status, "approved");
    const exit = await call("exit_plan_mode", {}, step2, snapshot2, "exit-2", "step-2");
    assert.equal(exit.ok, true);
    assert.equal(exit.output.plan.active, false);
    assert.equal(exit.output.plan.review.status, "approved");

    const step3 = await permissionsFor("step-3");
    const snapshot3 = registry.captureSnapshot({
      authorityVersion: step3.authorityVersion, availableTools: step3.availableTools,
    });
    const saved = await call("update_plan", { plan: "# Working notes" }, step3, snapshot3, "draft-3", "step-3");
    assert.equal(saved.ok, true);
    assert.equal(saved.output.plan.active, false);
    assert.equal(saved.output.plan.review, undefined);
    assert.equal(saved.output.plan.document.version, 2);
    const afterDraft = await call("write", {}, step3, snapshot3, "write-4", "step-3");
    assert.equal(afterDraft.ok, true, JSON.stringify(afterDraft.error));
    await plan.clear({ sessionId: "session-plan" });
    const blankStep = await permissionsFor("blank");
    const blank = registry.captureSnapshot({
      authorityVersion: blankStep.authorityVersion, availableTools: blankStep.availableTools,
    });
    const enteredBlank = await call("enter_plan_mode", {}, blankStep, blank, "enter-blank", "blank");
    assert.equal(enteredBlank.output.plan.document, undefined);
    const exitBlank = await call("exit_plan_mode", {}, blankStep, blank, "exit-blank", "blank");
    assert.equal(exitBlank.output.plan.active, false);
    assert.equal(exitBlank.output.plan.review, undefined);
  } finally {
    await plan.close();
    await root.fiber.dispose();
  }
});
