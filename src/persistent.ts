import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PERSISTENT_ICON, PERSISTENT_STATUS, supportsPersistent } from "./codex.ts";
import { PersistentApi } from "./persistent-api.ts";
import { PersistentCodex } from "./persistent-codex.ts";
import { explainLock, installPersistentEditor } from "./persistent-editor.ts";

function activeModel({ model }: ExtensionContext) {
  return model && supportsPersistent(model.provider, model.id);
}

export default function registerPersistent(pi: ExtensionAPI): void {
  let enabled = false;
  let codex: PersistentCodex | undefined;
  let api: PersistentApi | undefined;
  const levels = new Map<string, ReturnType<ExtensionAPI["getThinkingLevel"]>>();
  let lockedProvider: string | undefined;
  let removeEditorHooks: (() => void) | undefined;

  function updateStatus(ctx: ExtensionContext) {
    const active = enabled && activeModel(ctx);
    lockedProvider = active ? ctx.model?.provider : undefined;
    // Switching models pauses the mode. In-flight outputs and replay state still belong to this session.
    if (!enabled) {
      levels.clear();
      codex = undefined;
      api = undefined;
      removeEditorHooks?.();
      removeEditorHooks = undefined;
    }
    if (lockedProvider) {
      removeEditorHooks ??= installPersistentEditor(ctx, () => lockedProvider !== undefined);
      const level = pi.getThinkingLevel();
      const saved = levels.get(lockedProvider);
      if (saved === undefined) levels.set(lockedProvider, level);
      else if (saved !== level) pi.setThinkingLevel(saved);
    }
    if (ctx.hasUI) ctx.ui.setStatus(PERSISTENT_STATUS, active ? PERSISTENT_ICON : undefined);
  }

  function setMode(ctx: ExtensionContext, value: boolean) {
    if (value && !activeModel(ctx)) {
      ctx.ui.notify("Persistent requires gpt-6.3-astra on openai or openai-codex.", "warning");
      return;
    }
    enabled = value;
    updateStatus(ctx);
    ctx.ui.notify(`Persistent ${enabled ? "on" : "off"}.`, "info");
  }

  pi.registerCommand("persistent", {
    description: "Toggle Persistent (F4) on GPT-6.3 Astra, or set /persistent on|off",
    handler: async (args, ctx) => {
      const action = args.trim();
      if (!action) return setMode(ctx, !enabled);
      if (action === "on" || action === "off") return setMode(ctx, action === "on");
      ctx.ui.notify("/persistent [on|off]", "info");
    },
  });
  pi.registerShortcut("f4", {
    description: "Toggle Persistent on GPT-6.3 Astra",
    handler: (ctx) => setMode(ctx, !enabled),
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!enabled || !activeModel(ctx)) return;
    if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== ctx.model?.id) return;
    if (!("input" in payload) || !Array.isArray(payload.input)) return;
    const input = payload.input;
    const user = input.findLastIndex((item) => item?.role === "user");
    if (user < 0) return;

    if (ctx.model?.provider === "openai") {
      api ??= new PersistentApi();
      return api.request({ ...payload, input });
    }

    codex ??= new PersistentCodex();
    return { ...payload, ...codex.request(input, user, ctx.sessionManager) };
  });
  pi.on("provider_stream_event", ({ provider, model, data }) => {
    if (api && provider === "openai" && supportsPersistent(provider, model)) api.record(data);
  });
  pi.on("agent_settled", () => codex?.settle());
  pi.on("model_select", (_event, ctx) => updateStatus(ctx));
  pi.on("thinking_level_select", (_event, ctx) => {
    // Settings and other extensions bypass the editor. Pi also sets the new model's level
    // before model_select, so never roll that change back against the previous model.
    if (!lockedProvider || !activeModel(ctx) || ctx.model?.provider !== lockedProvider) return;
    const saved = levels.get(lockedProvider);
    if (saved === undefined || pi.getThinkingLevel() === saved) return;
    pi.setThinkingLevel(saved);
    explainLock(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    enabled = false;
    updateStatus(ctx);
  });
}
