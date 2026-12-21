import { CredentialsService } from "../../credentials/service.js";
import { searchProvider } from "../../web/search-providers.js";
import { PluginWorkOwner } from "../../boot/plugin-control/work-owner.js";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "./commands.js";

import {
  createWishCli,
  NodeWishCliTerminal,
  WishCliUsageError,
} from "./index.js";

export const name = "cli-surface";
export const inject = ["launch", "approval", "application"];

/** A managed CLI adapter; only CLI launches own terminal input and completion. */
export function apply(ctx: Context): void {
  if (ctx.launch.surface !== "cli") {
    new PluginWorkOwner(ctx, {
      code: "cli_surface",
      codeReload: true,
      replacement: "generation",
    });
    return;
  }

  const terminal = new NodeWishCliTerminal();
  const cli = createWishCli({
    terminal,
    cwd: () => ctx.launch.cwd,
    openApplication: input => {
      // The one-use child envelope is consumed before the application opens.
      // Expose only the delegated search reference to web tools, never to Bash.
      if (ctx.launch.argv[0] === "child" && input.modelCredential && ctx.get("webSearch") && !ctx.get("credentials")) {
        const ref = searchProvider(ctx.get("webSearchSettings")?.current().provider)?.credentialReference;
        if (ref && input.modelCredential(ref)) {
          new CredentialsService(ctx, {
            read: () => ({ version: 1, revision: "child", values: {} }),
            async save() { throw new Error("child_credentials_read_only"); },
            async close() {},
          }, { get [ref]() { return input.modelCredential?.(ref); } });
        }
      }
      return ctx.application.open(input);
    },
    registerApproval: (approval) => {
      ctx.approval.register(approval, {
        id: "cli-surface",
        replace: true,
      });
    },
    forceExit: (code) => ctx.launch.complete(code),
    environment: ctx.launch.environment,
  });
  let finished = false;
  let running: Promise<void> = Promise.resolve();
  let closeSurface: () => Promise<void> = async () => {};
  const commandController = new AbortController();
  const work = new PluginWorkOwner(ctx, {
    code: "cli_surface",
    codeReload: true,
    replacement: "generation",
    beforeDrain: () => { commandController.abort(); if (!finished) cli.interrupt("SIGTERM"); },
    close: () => closeSurface(),
  });

  ctx.effect(() => {
    const stopSignals = ctx.launch.onSignal((signal) => cli.interrupt(signal));
    const start = () => {
      running = work.run(async () => {
        try {
          const command = ctx.bail("cli/command", ctx.launch.argv, terminal, commandController.signal);
          ctx.launch.complete(await (command ?? cli.run(ctx.launch.argv)));
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          await terminal.writeError(`wish: ${message}\n`);
          if (error instanceof WishCliUsageError) {
            await terminal.writeError("Run \"wish --help\" for usage.\n");
          }
          ctx.launch.complete(1);
        } finally {
          finished = true;
        }
      }).catch((error: unknown) => ctx.launch.fail(error));
    };
    const reload = ctx.root.get("codeReload");
    if (reload) reload.startWhenReady(ctx, start);
    else start();

    let closing: Promise<void> | undefined;
    closeSurface = () => closing ??= (async () => {
      stopSignals();
      commandController.abort();
      if (!finished) cli.interrupt("SIGTERM");
      const retirement = cli.retire({
        reason: "Cordis released the CLI Run generation",
        onDrainTimeout: (error) => ctx.launch.fail(error),
      });
      terminal.close();
      await Promise.all([running, retirement]);
    })();
    return () => closeSurface();
  }, "CLI process surface");
}
