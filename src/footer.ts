import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { FAST_STATUS, PERSISTENT_STATUS } from "./codex.ts";
import { GitMonitor } from "./git.ts";
import { sessionUsage, TASK_ENTRY, TaskTracker, type TaskSnapshot } from "./metrics.ts";
import { renderFooter, type FooterData } from "./render.ts";

interface StatsCache {
  leafId: string | null;
  sessionId: string;
  model: ExtensionContext["model"];
  data: Pick<FooterData, "usage" | "context">;
}

// Redrawing the clock or Git status must not rescan the session history.
function readStats(ctx: ExtensionContext, cached?: StatsCache): StatsCache {
  const { sessionManager, model } = ctx;
  const leafId = sessionManager.getLeafId();
  const sessionId = sessionManager.getSessionId();
  if (cached && cached.leafId === leafId && cached.sessionId === sessionId && cached.model === model) return cached;

  const usage = ctx.getContextUsage();
  return {
    leafId,
    sessionId,
    model,
    data: {
      usage: sessionUsage(sessionManager.getEntries()),
      context: {
        tokens: usage?.tokens ?? null,
        capacity: usage?.contextWindow ?? model?.contextWindow ?? 0,
      },
    },
  };
}

function shouldPulse(task: TaskSnapshot): boolean {
  return (
    process.env.PI_STATUSLINE_NO_ANIMATION !== "1" &&
    task.state === "working" &&
    Math.floor((task.elapsedMs ?? 0) / 1000) % 2 === 1
  );
}

interface ActiveFooter extends Component {
  refreshGit(force?: boolean): void;
  update(): void;
  dispose(): void;
}

export default function registerFooter(pi: ExtensionAPI): void {
  // Task history belongs to the session, including periods with /footer off.
  const task = new TaskTracker();
  let footer: ActiveFooter | undefined;
  let closing: Promise<void> = Promise.resolve();
  let enabled = true;

  function install(ctx: ExtensionContext) {
    ctx.ui.setFooter((tui, _theme, footerData) => {
      let stats: StatsCache | undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      let disposed = false;
      const requestRender = () => {
        if (!disposed) tui.requestRender();
      };
      const git = new GitMonitor(ctx.cwd, requestRender, {
        fetchEnabled: !/^(1|true|yes|on)$/i.test(process.env.PI_OFFLINE ?? ""),
      });
      const refreshGit = (force = false) => void git.refresh(force);
      const unsubscribe = footerData.onBranchChange(() => refreshGit(true));

      const instance: ActiveFooter = {
        refreshGit,
        update() {
          if (disposed) return;
          if (!task.isWorking) {
            clearInterval(timer);
            timer = undefined;
          } else if (!timer) {
            timer = setInterval(requestRender, 1_000);
            timer.unref();
          }
          requestRender();
        },
        invalidate() {
          stats = undefined;
        },
        render(width) {
          if (disposed) return ["", ""];
          const snapshot = task.snapshot();
          const statuses = footerData.getExtensionStatuses();
          stats = readStats(ctx, stats);
          return renderFooter(
            {
              git: git.snapshot,
              ...stats.data,
              provider: ctx.model?.provider ?? "",
              model: ctx.model?.id ?? "no model",
              fast: statuses.has(FAST_STATUS),
              persistent: statuses.has(PERSISTENT_STATUS),
              thinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
              task: snapshot,
            },
            width,
            ctx.ui.theme,
            shouldPulse(snapshot),
          );
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          unsubscribe();
          clearInterval(timer);
          if (footer === instance) footer = undefined;
          closing = Promise.allSettled([closing, git.dispose()]).then(() => {});
        },
      };
      footer = instance;
      git.start();
      instance.update();
      return instance;
    });
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    task.restore(ctx.sessionManager.getBranch());
    if (enabled) install(ctx);
  });
  pi.on("session_shutdown", async () => {
    footer?.dispose();
    await closing;
  });

  const startTask = (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    task.start();
    footer?.update();
  };
  pi.on("before_agent_start", startTask);
  pi.on("agent_start", startTask);
  pi.on("turn_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    task.requestStart();
    footer?.update();
  });

  const refreshStats = () => {
    footer?.invalidate();
    footer?.update();
  };
  pi.on("message_end", ({ message }, ctx) => {
    if (ctx.mode !== "tui") return;
    if (message.role === "assistant") task.response(message);
    // Pi persists the finalized message before the deferred render.
    refreshStats();
  });
  pi.on("tool_execution_end", () => footer?.refreshGit());
  // Retries and queued continuations can still follow agent_end.
  pi.on("agent_settled", ({ aborted }, ctx) => {
    if (ctx.mode !== "tui") return;
    const result = task.settle(aborted);
    // Stop the clock even if Pi cannot persist the task entry.
    refreshStats();
    if (result) pi.appendEntry(TASK_ENTRY, result);
    footer?.refreshGit(true);
  });
  pi.on("session_tree", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    task.restore(ctx.sessionManager.getBranch());
    refreshStats();
  });
  pi.on("session_compact", refreshStats);
  pi.on("session_compact_failed", refreshStats);
  pi.on("model_select", refreshStats);
  pi.on("thinking_level_select", refreshStats);

  pi.registerCommand("footer", {
    description: "Toggle the pi-bar footer, or explicitly turn it on | off",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("The pi-bar footer requires interactive terminal mode.", "info");
        return;
      }
      const action = args.trim() || (enabled ? "off" : "on");
      if (action === "off") {
        enabled = false;
        // Pi disposes our footer on replacement. Leave another extension's footer alone.
        if (footer) ctx.ui.setFooter(undefined);
      } else if (action === "on") {
        enabled = true;
        if (!footer) install(ctx);
      } else {
        ctx.ui.notify("/footer [on|off]", "info");
      }
    },
  });
}
