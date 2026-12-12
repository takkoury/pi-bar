import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const command = "edit-last";
const description = "编辑上一轮请求";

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
        ctx.ui.notify(`/${command} 命令名冲突，请检查已加载的扩展。`, "warning");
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
        ctx.ui.notify("输入框已有草稿，未取回消息。请先保存或清空草稿。", "info");
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("请先按 Esc 中断回答，等 Pi 空闲后再取回消息。", "info");
        return;
      }
      const target = ctx.sessionManager.getBranch().findLast(isUserPrompt);
      if (!target) {
        ctx.ui.notify("当前分支还没有用户请求。", "info");
        return;
      }
      const { content } = target.message;
      if (typeof content !== "string" && content.some((block) => block.type !== "text")) {
        ctx.ui.notify("上一轮请求包含附件，无法完整放回输入框；会话位置未变。", "warning");
        return;
      }
      // Pi 1.7 ignores navigation to the current leaf. Keep its workaround for prompts interrupted before a reply.
      if (ctx.sessionManager.getLeafId() === target.id) pi.appendEntry("pi-bar:edit-last-anchor", null);
      // Selecting the user entry restores its text and moves the leaf to its parent.
      const result = await ctx.navigateTree(target.id, { summarize: false });
      if (result.cancelled) ctx.ui.notify("取回消息已取消。", "info");
    },
  });
}
