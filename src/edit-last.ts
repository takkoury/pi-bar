import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const command = "edit-last";
const description = "Edit the last prompt";

function isUserPrompt(entry: SessionEntry): entry is SessionMessageEntry & { message: UserMessage } {
  return entry.type === "message" && entry.message.role === "user";
}

export default function registerEditLast(pi: ExtensionAPI): void {
  pi.registerShortcut("f2", {
    description,
    handler: (ctx) => {
      if (ctx.mode !== "tui") return;
      // Only commands get navigateTree. Do not dispatch an unresolved slash command as a model prompt.
      if (!pi.getCommands().some((c) => c.source === "extension" && c.name === command)) {
        ctx.ui.notify(`/${command} is unavailable. Check for conflicting extensions.`, "warning");
        return;
      }
      pi.sendUserMessage(`/${command}`, { expandPromptTemplates: true });
    },
  });

  pi.registerCommand(command, {
    description,
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      if (ctx.ui.getEditorText() !== "") {
        ctx.ui.notify("Save or clear your draft before editing the last prompt.", "info");
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait until Pi is idle and the queue is empty. Press Esc to interrupt a reply.", "info");
        return;
      }
      const target = ctx.sessionManager.getBranch().findLast(isUserPrompt);
      if (!target) {
        ctx.ui.notify("No user prompts on this branch yet.", "info");
        return;
      }
      const { content } = target.message;
      if (typeof content !== "string" && content.some((block) => block.type !== "text")) {
        ctx.ui.notify(
          "The editor can't restore attachments from the last prompt. Session position unchanged.",
          "warning",
        );
        return;
      }
      // Pi 1.7 ignores navigation to the current leaf. Keep its workaround for prompts interrupted before a reply.
      if (ctx.sessionManager.getLeafId() === target.id) pi.appendEntry("pi-bar:edit-last-anchor", null);
      // Selecting the user entry restores its text and moves the leaf to its parent.
      const result = await ctx.navigateTree(target.id, { summarize: false });
      if (result.cancelled) ctx.ui.notify("Editing the last prompt was cancelled.", "info");
    },
  });
}
