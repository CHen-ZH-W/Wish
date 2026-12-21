import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Context } from "@deepseek-ai/cordis";

import { ToolExecutor } from "../dist/core/tools/executor.js";
import { ToolRegistry } from "../dist/core/tools/registry.js";
import {
  LocalFilesystem,
  LocalFilesystemBackend,
} from "../dist/filesystem/providers/local.js";
import { basicToolContext } from "./support/basic-tool-context.mjs";

const scope = Object.freeze({ runId: "run", userTurnId: "turn", stepId: "step" });
let callOrdinal = 0;

async function executeFilesystem(input) {
  const registry = new ToolRegistry();
  registry.register({
    name: "filesystem-probe",
    description: "filesystem probe",
    inputSchemaJson: '{"type":"object"}',
    executionMode: "sequential",
    recoveryPolicy: "needs-reconciliation",
    parse(value) {
      return { ok: true, input: value };
    },
    resolveCapabilities() {
      return {
        requirements: [{
          capability: input.capability,
          paths: [input.grantPath ?? input.path],
        }],
      };
    },
    execute(_value, context, grant, signal) {
      return input.operation(context, grant, signal);
    },
  });
  const authorityVersion = input.authorityVersion ?? "authority-1";
  const snapshot = registry.captureSnapshot({ authorityVersion });
  const parsed = registry.parseCall({
    id: `filesystem-${++callOrdinal}`,
    name: "filesystem-probe",
    argumentsJson: "{}",
  });
  assert.equal(parsed.ok, true);
  const context = input.context ?? basicToolContext(input.root, {
    filesystem: input.filesystem,
    authorityVersion,
  });
  return await new ToolExecutor({
    registry,
    authorization: {
      authorize() {
        return { status: "allowed", policyVersion: "policy-1" };
      },
      revalidate() {
        return { status: "valid", policyVersion: "policy-1" };
      },
    },
  }).execute({
    call: parsed.call,
    context,
    scope,
    snapshot,
  });
}

test("Local Filesystem policy is deterministic and deeply immutable", () => {
  const first = new LocalFilesystemBackend();
  const second = new LocalFilesystemBackend();
  const changed = new LocalFilesystemBackend({ maxFileBytes: 1024 });
  assert.equal(first.policy.version, second.policy.version);
  assert.notEqual(first.policy.version, changed.policy.version);
  assert.equal(Object.isFrozen(first.policy), true);
  assert.equal(Object.isFrozen(first.policy.protectedDirectoryNames), true);
  assert.equal(first.policy.scope, "host-read-profile-write");
  assert.equal(first.policy.protectedDirectoryNames.includes(".ssh"), true);
  assert.equal(first.policy.protectedDirectoryNames.includes(".aws"), true);
  assert.equal(Object.isFrozen(first.policy.protectedPaths), true);
  assert.equal(first.policy.protectedNameExceptions.includes(".env.example"), true);
});

test("task files allow repository fixtures and aliases while enforcing canonical locks and directory grants", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wish-filesystem-task-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "work");
  const privateDir = join(directory, "verifier");
  for (const name of [root, privateDir, join(root, ".git"), join(root, ".ssh"), join(root, "sub")]) await mkdir(name);
  await writeFile(join(root, ".env"), "task=fixture");
  await writeFile(join(root, ".git/HEAD"), "ref: refs/heads/main");
  await writeFile(join(privateDir, "secret"), "private");
  await writeFile(join(directory, ".env"), "private");
  await symlink(".env", join(root, "dotenv"));
  await symlink("sub", join(root, "alias"));
  await symlink("..", join(root, "sub/up"));
  await symlink(privateDir, join(root, "grading"));
  await symlink(".ssh", join(root, "keys"));
  await symlink("loop", join(root, "loop"));
  const policy = { protectedPaths: [privateDir] };
  const filesystem = new LocalFilesystemBackend(policy, root);
  const context = basicToolContext(root, { filesystem, profile: "full-access" });
  const read = (path, grantPath = path) => executeFilesystem({
    root, filesystem, context, capability: "filesystem.read", path, grantPath,
    operation: async (context, grant) => Buffer.from(await filesystem.readFile({ path, context, grant })).toString(),
  });
  const write = path => executeFilesystem({
    root, filesystem, context, capability: "filesystem.write", path,
    operation: (context, grant) => filesystem.writeFile({ path, context, grant, createParents: true, data: Buffer.from("ok") }),
  });
  assert.equal((await read("dotenv")).output, "task=fixture");
  assert.equal((await read(".git/HEAD")).output, "ref: refs/heads/main");
  assert.equal((await write("alias/new/result")).ok, true);
  assert.equal(await readFile(join(root, "sub/new/result"), "utf8"), "ok");
  assert.equal((await read("alias/new/result", "alias")).output, "ok");
  assert.equal((await read("sub/up/.env", "sub")).ok, false);
  for (const path of ["grading/secret", "../.env", "keys/key", "loop"]) {
    assert.equal((await read(path)).ok, false, path);
    assert.equal((await write(path)).ok, false, path);
  }
  assert.equal((await write("grading/new/output")).ok, false);
  assert.equal(await readFile(join(privateDir, "secret"), "utf8"), "private");
  const host = new LocalFilesystemBackend(policy);
  for (const path of ["dotenv", ".env", ".git/HEAD", "alias/new/result"]) {
    await assert.rejects(host.preflight({ path, access: "read", context: basicToolContext(root, { filesystem: host, profile: "full-access" }) }));
  }
});

test("authorized reads, writes, parent creation, stat, and durability succeed", async () => {
  const root = await mkdtemp(join(tmpdir(), "wish-filesystem-local-"));
  const filesystem = new LocalFilesystemBackend();
  try {
    const source = join(root, "source.txt");
    await writeFile(source, "hello", "utf8");
    const read = await executeFilesystem({
      root,
      filesystem,
      capability: "filesystem.read",
      path: source,
      operation: async (context, grant, signal) =>
        Buffer.from(await filesystem.readFile({
          path: source,
          context,
          grant,
          signal,
        })).toString("utf8"),
    });
    assert.equal(read.ok, true);
    assert.equal(read.output, "hello");

    const target = join(root, "nested", "result.txt");
    const write = await executeFilesystem({
      root,
      filesystem,
      capability: "filesystem.write",
      path: target,
      operation: async (context, grant, signal) => {
        await filesystem.writeFile({
          path: target,
          data: Buffer.from("durable", "utf8"),
          createParents: true,
          context,
          grant,
          signal,
        });
        return "written";
      },
    });
    assert.equal(write.ok, true);
    assert.equal(await readFile(target, "utf8"), "durable");

    const stat = await executeFilesystem({
      root,
      filesystem,
      capability: "filesystem.read",
      path: join(root, "nested"),
      operation: (context, grant, signal) => filesystem.stat({
        path: "nested",
        access: "read",
        allowWorkspaceRoot: true,
        context,
        grant,
        signal,
      }),
    });
    assert.equal(stat.ok, true);
    assert.equal(stat.output.kind, "directory");
    assert.equal(stat.output.relativePath, "nested");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("protected names and symbolic links fail closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "wish-filesystem-boundary-"));
  const outside = await mkdtemp(join(tmpdir(), "wish-filesystem-outside-"));
  const filesystem = new LocalFilesystemBackend();
  try {
    const outsideFile = join(outside, "secret.txt");
    await writeFile(outsideFile, "secret", "utf8");
    await writeFile(join(root, ".env"), "TOKEN=secret", "utf8");
    await symlink(outsideFile, join(root, "link.txt"));
    await symlink(outside, join(root, "linked-parent"));

    for (const path of [join(root, ".env"), join(root, "link.txt")]) {
      const result = await executeFilesystem({
        root,
        filesystem,
        capability: "filesystem.read",
        path,
        operation: (context, grant, signal) => filesystem.readFile({
          path,
          context,
          grant,
          signal,
        }),
      });
      assert.equal(result.ok, false);
      assert.match(
        result.error.message,
        /outside the Workspace|protected|Symbolic links/u,
      );
    }

    const linkedWrite = join(root, "linked-parent", "new.txt");
    const result = await executeFilesystem({
      root,
      filesystem,
      capability: "filesystem.write",
      path: linkedWrite,
      operation: (context, grant, signal) => filesystem.writeFile({
        path: linkedWrite,
        data: Buffer.from("blocked"),
        createParents: true,
        context,
        grant,
        signal,
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /Symbolic links/u);
    await assert.rejects(readFile(join(outside, "new.txt")), /ENOENT/u);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("exact Grants, ceilings, policy generations, and AbortSignal are enforced", async () => {
  const root = await mkdtemp(join(tmpdir(), "wish-filesystem-authority-"));
  const filesystem = new LocalFilesystemBackend();
  try {
    const target = join(root, "target.txt");
    await writeFile(target, "target", "utf8");
    const wrongGrant = await executeFilesystem({
      root,
      filesystem,
      capability: "filesystem.read",
      path: target,
      grantPath: join(root, "other.txt"),
      operation: (context, grant, signal) => filesystem.readFile({
        path: target,
        context,
        grant,
        signal,
      }),
    });
    assert.equal(wrongGrant.ok, false);
    assert.match(wrongGrant.error.message, /Grant does not include filesystem.read/u);

    const baseContext = basicToolContext(root, { filesystem });
    const staleContext = Object.freeze({
      ...baseContext,
      permissions: Object.freeze({
        ...baseContext.permissions,
        filesystemPolicyVersion: "stale-filesystem-policy",
      }),
    });
    const stale = await executeFilesystem({
      root,
      filesystem,
      context: staleContext,
      capability: "filesystem.read",
      path: target,
      operation: (context, grant, signal) => filesystem.readFile({
        path: target,
        context,
        grant,
        signal,
      }),
    });
    assert.equal(stale.ok, false);
    assert.match(stale.error.message, /another Filesystem policy generation/u);

    const controller = new AbortController();
    const reason = new Error("stop filesystem");
    controller.abort(reason);
    await assert.rejects(
      filesystem.resolve({
        path: target,
        access: "read",
        context: baseContext,
        grant: Object.freeze({}),
        signal: controller.signal,
      }),
      (error) => error === reason,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Cordis installs, replaces, and removes the Filesystem Provider", async () => {
  const root = new Context();
  const states = Object.freeze({ pending: 0, active: 2 });
  const generations = [];
  const consumer = root.plugin({
    inject: ["filesystem"],
    apply(ctx) {
      generations.push(ctx.filesystem);
    },
  });
  assert.equal(consumer.state, states.pending);

  try {
    const provider = root.plugin(LocalFilesystem, { maxFileBytes: 1024 });
    await provider.await();
    await consumer.await();
    assert.equal(consumer.state, states.active);
    assert.equal(root.filesystem.policy.maxFileBytes, 1024);

    const first = root.filesystem;
    await provider.update({ maxFileBytes: 2048 });
    await new Promise((resolve) => setImmediate(resolve));
    await consumer.await();
    assert.notEqual(root.filesystem, first);
    assert.equal(root.filesystem.policy.maxFileBytes, 2048);
    assert.equal(generations.length, 2);

    await provider.dispose();
    assert.equal(root.get("filesystem"), undefined);
    assert.equal(consumer.state, states.pending);
  } finally {
    await root.fiber.dispose();
  }
});

test("all profiles read ordinary outside files, while only full-access writes outside", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wish-filesystem-access-"));
  const root = join(directory, "workspace"), outside = join(directory, "reference.txt");
  const filesystem = new LocalFilesystemBackend();
  try {
    await mkdir(root); await writeFile(outside, "reference");
    for (const profile of ["read-only", "approval-required", "workspace-write", "full-access"]) {
      const context = basicToolContext(root, { filesystem, profile });
      const read = await executeFilesystem({ root, filesystem, context, path: outside, grantPath: directory,
        capability: "filesystem.read", operation: (context, grant) => filesystem.readFile({ path: outside, context, grant }) });
      assert.equal(read.ok, true, `${profile}: ${JSON.stringify(read)}`);
      assert.equal(Buffer.from(read.output).toString(), "reference");
      const target = join(directory, profile, "output.txt");
      const write = await executeFilesystem({ root, filesystem, context, path: target, capability: "filesystem.write",
        operation: (context, grant) => filesystem.writeFile({ path: target, data: Buffer.from("written"), createParents: true, context, grant }) });
      assert.equal(write.ok, profile === "full-access", `${profile}: ${JSON.stringify(write)}`);
    }
    assert.equal(await readFile(join(directory, "full-access/output.txt"), "utf8"), "written");
    const path = join(root, "readonly.txt");
    const denied = await executeFilesystem({ root, filesystem, context: basicToolContext(root, { filesystem, profile: "read-only" }), path,
      capability: "filesystem.write", operation: (context, grant) => filesystem.writeFile({ path, data: Buffer.from("blocked"), context, grant }) });
    assert.equal(denied.ok, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("sensitive names and explicit path locks survive full-access and ancestor grants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wish-filesystem-locks-"));
  const root = join(directory, "workspace"), locked = join(directory, "private-notes.txt");
  const filesystem = new LocalFilesystemBackend({ protectedPaths: [locked] });
  try {
    await mkdir(root); await mkdir(join(directory, ".ssh")); await mkdir(join(directory, ".aws"));
    for (const path of [locked, join(directory, ".env"), join(directory, ".ssh/key"), join(directory, ".aws/credentials")]) {
      await writeFile(path, "fixture-private");
      for (const profile of ["read-only", "approval-required", "workspace-write", "full-access"]) {
        const context = basicToolContext(root, { filesystem, profile });
        const result = await executeFilesystem({ root, filesystem, context, path, grantPath: directory, capability: "filesystem.read",
          operation: (context, grant) => filesystem.readFile({ path, context, grant }) });
        assert.equal(result.ok, false); assert.match(result.error.message, /protected/u);
      }
      await assert.rejects(filesystem.preflight({ path, access: "write", allowWorkspaceRoot: true,
        context: basicToolContext(root, { filesystem, profile: "full-access" }) }), /protected/u);
    }
    const example = join(directory, ".env.example"); await writeFile(example, "TEMPLATE=example");
    const read = await executeFilesystem({ root, filesystem, path: example, capability: "filesystem.read",
      operation: (context, grant) => filesystem.readFile({ path: example, context, grant }) });
    assert.equal(read.ok, true);
    const wrongGrant = await executeFilesystem({ root, filesystem, path: example, grantPath: root, capability: "filesystem.read",
      operation: (context, grant) => filesystem.readFile({ path: example, context, grant }) });
    assert.equal(wrongGrant.ok, false, "a broad readable boundary does not widen an individual grant");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
