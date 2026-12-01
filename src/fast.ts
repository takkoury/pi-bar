import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER, FAST_ICON, FAST_STATUS } from "./codex.ts";

const PREFIX = "/fast ";
// The editable user queue carries only text. A Markdown definition distinguishes
// our submissions from literal /fast text and survives dequeuing followed by /reload.
const queueStamp = (ctx: ExtensionContext) => `\n\n[pi-bar-fast-${ctx.sessionManager.getSessionId()}]: <>`;

export default function registerFast(pi: ExtensionAPI): void {
  let enabled = false;
  let fastForPrompt = false;
  let firstUserInTurn = true;

  const updateStatus = (ctx: ExtensionContext) => {
    if (ctx.hasUI)
      ctx.ui.setStatus(FAST_STATUS, enabled && ctx.model?.provider === CODEX_PROVIDER ? FAST_ICON : undefined);
  };
  const supportsFast = (ctx: ExtensionContext) => {
    if (ctx.model?.provider === CODEX_PROVIDER) return true;
    ctx.ui.notify("Fast mode requires the openai-codex provider.", "warning");
    return false;
  };
  const setEnabled = (ctx: ExtensionContext, value: boolean) => {
    enabled = value;
    updateStatus(ctx);
    ctx.ui.notify(`Codex Fast ${enabled ? "on" : "off"}.`, "info");
  };

  pi.registerShortcut("f3", {
    description: "Toggle Codex Fast for subsequent requests",
    handler: async (ctx) => {
      if (supportsFast(ctx)) setEnabled(ctx, !enabled);
    },
  });
  pi.registerCommand("fast", {
    description: "Codex Fast: /fast <prompt> once, or /fast on|off (F3) for subsequent requests",
    handler: async (args, ctx) => {
      // A dequeued follow-up may have been restored to the editor and edited.
      const stamp = queueStamp(ctx);
      const prompt = args.replaceAll(stamp, "");
      const action = prompt.trim();
      if (action === "off") return setEnabled(ctx, false);
      if (!supportsFast(ctx)) return;
      if (action === "on") return setEnabled(ctx, true);
      if (!action) {
        ctx.ui.notify("/fast <prompt> | /fast on | /fast off", "info");
        return;
      }
      pi.sendUserMessage(PREFIX + prompt + stamp, { deliverAs: "followUp", expandPromptTemplates: false });
    },
  });

  pi.on("turn_start", () => {
    firstUserInTurn = true;
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "user") return;
    const { content } = message;
    const first = typeof content === "string" ? content : content[0];
    const text = typeof first === "string" ? first : first?.type === "text" ? first.text : "";
    const stamp = queueStamp(ctx);
    const stamped = text.includes(stamp);
    const owned = stamped && text.startsWith(PREFIX);
    // No new user message: tool turns/retries retain the previous tier. With
    // followUpMode=all, one ordinary prompt makes the whole batch ordinary.
    fastForPrompt = (firstUserInTurn || fastForPrompt) && owned && ctx.model?.provider === CODEX_PROVIDER;
    firstUserInTurn = false;
    if (!stamped) return;
    const prompt = (owned ? text.slice(PREFIX.length) : text).replaceAll(stamp, "");
    return {
      message: {
        ...message,
        content: typeof content === "string" ? prompt : [{ type: "text" as const, text: prompt }, ...content.slice(1)],
      },
    };
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if ((!enabled && !fastForPrompt) || ctx.model?.provider !== CODEX_PROVIDER) return;
    if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== ctx.model.id) return;
    return { ...payload, service_tier: "priority" };
  });
  pi.on("agent_settled", () => {
    fastForPrompt = false;
  });
  pi.on("model_select", (_event, ctx) => updateStatus(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    enabled = fastForPrompt = false;
    updateStatus(ctx);
  });
}
