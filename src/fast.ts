import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER, FAST_ICON, FAST_STATUS } from "./codex.ts";

const FAST_PREFIX = "/fast ";
// The editable user queue carries only text. A session-specific Markdown definition
// distinguishes our submissions from literal /fast text sent by another extension.
const queueStamp = (ctx: ExtensionContext) => `\n\n[pi-bar-fast-${ctx.sessionManager.getSessionId()}]: <>`;

function decodeQueuedPrompt(message: UserMessage, stamp: string): { fast: boolean; message: UserMessage } | undefined {
  // Pi puts the prompt in the first text block, followed by any attachments.
  const { content } = message;
  const text = typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : undefined;
  if (!text?.includes(stamp)) return;

  // Removing /fast in the editor opts out. In either case keep the stamp out of history.
  const fast = text.startsWith(FAST_PREFIX);
  const prompt = (fast ? text.slice(FAST_PREFIX.length) : text).replaceAll(stamp, "");
  return {
    fast,
    message: {
      ...message,
      content: typeof content === "string" ? prompt : [{ type: "text", text: prompt }, ...content.slice(1)],
    },
  };
}

function requireCodex(ctx: ExtensionContext): boolean {
  if (ctx.model?.provider === CODEX_PROVIDER) return true;
  ctx.ui.notify("Fast mode requires the openai-codex provider.", "warning");
  return false;
}

export default function registerFast(pi: ExtensionAPI): void {
  let sessionFast = false;
  let oneShotFast = false;
  let firstUserInTurn = true;
  let queueWatch: { cleanDraft(): void; unsubscribe(): void } | undefined;

  // Wait for Pi's input hook. A busy session can also be compacting and reject the prompt.
  pi.on("input", ({ source, streamingBehavior, text }, ctx) => {
    if (queueWatch || ctx.mode !== "tui" || source !== "extension" || streamingBehavior !== "followUp") return;
    const stamp = queueStamp(ctx);
    if (!text.startsWith(FAST_PREFIX) || !text.includes(stamp)) return;

    const cleanDraft = () => {
      if (ctx.hasPendingMessages()) return;
      const draft = ctx.ui.getEditorText();
      if (draft.includes(stamp)) ctx.ui.setEditorText(draft.replaceAll(stamp, ""));
    };
    // Pi handles Esc and the configured dequeue shortcut after terminal listeners.
    const unsubscribe = ctx.ui.onTerminalInput((): undefined => {
      if (!ctx.hasPendingMessages()) return;
      queueMicrotask(() => {
        if (queueWatch?.cleanDraft === cleanDraft) cleanDraft();
      });
    });
    queueWatch = { cleanDraft, unsubscribe };
  });

  function clearOneShot(aborted = false) {
    oneShotFast = false;
    const watch = queueWatch;
    queueWatch = undefined;
    watch?.unsubscribe();
    // Tree navigation can restore queued prompts after an asynchronous dialog.
    if (aborted) watch?.cleanDraft();
  }

  const updateStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const showFast = sessionFast && ctx.model?.provider === CODEX_PROVIDER;
    ctx.ui.setStatus(FAST_STATUS, showFast ? FAST_ICON : undefined);
  };
  const setSessionFast = (ctx: ExtensionContext, enabled: boolean) => {
    sessionFast = enabled;
    updateStatus(ctx);
    ctx.ui.notify(`Codex Fast ${enabled ? "on" : "off"}.`, "info");
  };

  pi.registerShortcut("f3", {
    description: "Toggle Codex Fast for subsequent requests",
    handler: (ctx) => {
      if (requireCodex(ctx)) setSessionFast(ctx, !sessionFast);
    },
  });
  pi.registerCommand("fast", {
    description: "Codex Fast: /fast <prompt> once, or /fast on|off (F3) for subsequent requests",
    handler: async (args, ctx) => {
      // A dequeued follow-up may have been restored to the editor and edited.
      const stamp = queueStamp(ctx);
      const prompt = args.replaceAll(stamp, "");
      const action = prompt.trim();
      if (action === "off") return setSessionFast(ctx, false);
      if (!requireCodex(ctx)) return;
      if (action === "on") return setSessionFast(ctx, true);
      if (!action) {
        ctx.ui.notify("/fast <prompt> | /fast on | /fast off", "info");
        return;
      }
      pi.sendUserMessage(FAST_PREFIX + prompt + stamp, { deliverAs: "followUp", expandPromptTemplates: false });
    },
  });

  pi.on("turn_start", () => {
    // A tool continuation or retry has no new user messages and keeps the previous tier.
    firstUserInTurn = true;
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "user") return;
    const queued = decodeQueuedPrompt(message, queueStamp(ctx));
    const wantsFast = queued?.fast === true && ctx.model?.provider === CODEX_PROVIDER;
    // With followUpMode=all, every user message in the batch must opt in.
    oneShotFast = firstUserInTurn ? wantsFast : oneShotFast && wantsFast;
    firstUserInTurn = false;
    if (queued) return { message: queued.message };
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!sessionFast && !oneShotFast) return;
    if (ctx.model?.provider !== CODEX_PROVIDER) return;
    if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== ctx.model.id) return;
    return { ...payload, service_tier: "priority" };
  });
  pi.on("agent_settled", ({ aborted }) => clearOneShot(aborted));
  pi.on("model_select", (_event, ctx) => updateStatus(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    sessionFast = false;
    clearOneShot();
    updateStatus(ctx);
  });
}
