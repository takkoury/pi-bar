import type { CustomEditor, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { persistentBorder } from "./render.ts";

export function explainLock(ctx: ExtensionContext): void {
  ctx.ui.notify("Thinking level is locked. Turn off Persistent with F4 or /persistent off to change it.", "info");
}

// Pi's bundled CustomEditor and the extension's import may have different constructors.
function isPrompt(editor: Component | null): editor is CustomEditor {
  return (
    !!editor &&
    "actionHandlers" in editor &&
    editor.actionHandlers instanceof Map &&
    editor.actionHandlers.has("app.thinking.cycle") &&
    "onSubmit" in editor &&
    typeof editor.onSubmit === "function" &&
    "getText" in editor &&
    typeof editor.getText === "function"
  );
}

function bind(editor: CustomEditor, ctx: ExtensionContext, active: () => boolean) {
  const cycle = editor.actionHandlers.get("app.thinking.cycle")!;
  const submit = editor.onSubmit!;
  const render = editor.render;
  const guardedCycle = () => (active() ? explainLock(ctx) : cycle());
  const guardedSubmit = (text: string) => {
    if (active() && /^\/thinking(?: |$)/.test(text.trim())) return explainLock(ctx);
    return submit.call(editor, text);
  };
  const renderBorder = (width: number) => {
    if (!active() || editor.getText().trimStart().startsWith("!")) return render.call(editor, width);
    // Pi updates borderColor on theme, model and Bash-mode changes. Only borrow it for this frame.
    const original = editor.borderColor;
    editor.borderColor = (text) => persistentBorder(ctx.ui.theme, text);
    try {
      return render.call(editor, width);
    } finally {
      editor.borderColor = original;
    }
  };
  editor.actionHandlers.set("app.thinking.cycle", guardedCycle);
  editor.onSubmit = guardedSubmit;
  editor.render = renderBorder;
  return () => {
    if (editor.actionHandlers.get("app.thinking.cycle") === guardedCycle)
      editor.actionHandlers.set("app.thinking.cycle", cycle);
    if (editor.onSubmit === guardedSubmit) editor.onSubmit = submit;
    if (editor.render === renderBorder) editor.render = render;
  };
}

// A zero-row widget gives us the focused editor and a disposal hook on /reload.
// Replacing the editor would discard Pi's private history of Bash and extension commands.
export function installPersistentEditor(ctx: ExtensionContext, active: () => boolean) {
  if (ctx.mode !== "tui" || ctx.ui.getEditorComponent()) return;
  const key = "pi-bar:persistent-editor";
  ctx.ui.setWidget(key, (tui) => {
    let restore: (() => void) | undefined;
    function attach() {
      if (restore || ctx.ui.getEditorComponent()) return;
      // Both Pi renderers expose this on TuiBase, but a third-party TUI may not.
      const editor = (tui as { getFocusedComponent?(): Component | null }).getFocusedComponent?.() ?? null;
      if (isPrompt(editor)) restore = bind(editor, ctx, active);
    }
    attach();
    return {
      render() {
        // A selector or dialog can hold focus when the mode is first enabled.
        attach();
        return [];
      },
      invalidate() {},
      dispose: () => restore?.(),
    };
  });
  return () => ctx.ui.setWidget(key, undefined);
}
