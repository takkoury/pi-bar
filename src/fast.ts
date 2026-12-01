import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER, FAST_ICON, FAST_STATUS } from "./codex.ts";

const PREFIX = "/fast ";

export default function registerFast(pi: ExtensionAPI): void {
  let enabled = false;
  let fastForPrompt = false;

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
      const action = args.trim();
      if (action === "off") return setEnabled(ctx, false);
      if (!supportsFast(ctx)) return;
      if (action === "on") return setEnabled(ctx, true);
      if (!action) {
        ctx.ui.notify("/fast <prompt> | /fast on | /fast off", "info");
        return;
      }
      // Keep the prefix on the queued user message, not in a pending flag: removing
      // a follow-up or failing auth must never accelerate an unrelated prompt.
      pi.sendUserMessage(PREFIX + args, { deliverAs: "followUp", expandPromptTemplates: false });
    },
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "user") return;
    fastForPrompt = false;
    if (ctx.model?.provider !== CODEX_PROVIDER) return;
    // Pi delivers user messages (including steering/follow-ups) before building
    // their request. Strip the command before persistence and provider serialization.
    const { content } = message;
    const first = typeof content === "string" ? content : content[0];
    const text = typeof first === "string" ? first : first?.type === "text" ? first.text : undefined;
    if (!text?.startsWith(PREFIX)) return;
    fastForPrompt = true;
    const prompt = text.slice(PREFIX.length);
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
