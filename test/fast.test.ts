import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { FAST_STATUS } from "../src/codex.ts";
import registerFast from "../src/fast.ts";

function harness(mode: "idle" | "streaming" | "compacting" = "idle") {
  type Handler = (event: unknown, ctx: ExtensionCommandContext) => unknown;
  const handlers = new Map<string, Handler>();
  const notices: string[] = [];
  const statuses = new Map<string, string>();
  const queue: string[] = [];
  const input = new Set<() => void>();
  const editor = { text: "", writes: 0 };
  let command: Parameters<ExtensionAPI["registerCommand"]>[1];
  let shortcut: Parameters<ExtensionAPI["registerShortcut"]>[1];
  const model = { provider: "openai-codex", id: "test-model" };
  const ctx = {
    mode: "tui",
    model,
    hasUI: true,
    isIdle: () => mode === "idle",
    hasPendingMessages: () => queue.length > 0,
    sessionManager: { getSessionId: () => "test-session" },
    ui: {
      onTerminalInput(handler: () => void) {
        input.add(handler);
        return () => input.delete(handler);
      },
      getEditorText: () => editor.text,
      setEditorText(text: string) {
        editor.text = text;
        editor.writes++;
      },
      setStatus(key: string, status?: string) {
        if (status === undefined) statuses.delete(key);
        else statuses.set(key, status);
      },
      notify: (notice: string) => notices.push(notice),
    },
  } as unknown as ExtensionCommandContext;
  const pi: Partial<ExtensionAPI> = {
    on(name, handler) {
      handlers.set(name, handler as Handler);
      return () => handlers.delete(name);
    },
    registerCommand(name, options) {
      assert.equal(name, "fast");
      command = options;
    },
    registerShortcut(key, options) {
      assert.equal(key, "f3");
      shortcut = options;
    },
    sendUserMessage(content, options) {
      assert.equal(typeof content, "string");
      assert.equal(options?.deliverAs, "followUp");
      assert.equal(options?.expandPromptTemplates, false);
      // Pi rejects prompts during manual compaction before dispatching input.
      if (mode === "compacting") return;
      emit("input", {
        source: "extension",
        streamingBehavior: mode === "streaming" ? options.deliverAs : undefined,
        text: content,
      });
      queue.push(content as string);
    },
  };
  registerFast(pi as ExtensionAPI);
  const emit = (event: string, data = {}) => handlers.get(event)?.(data, ctx);
  return {
    model,
    queue,
    notices,
    statuses,
    editor,
    input,
    emit,
    send: (args: string) => command.handler(args, ctx),
    press: () => shortcut.handler(ctx),
    user: (content: unknown) => emit("message_end", { message: { role: "user", content } }),
    request: (payload: unknown = { model: model.id }) => emit("before_provider_request", { payload }),
  };
}

test("taking queued prompts back into the editor removes only the Fast stamps and preserves the draft", async () => {
  const h = harness("streaming");
  await h.send("first\n  detail");
  await h.send("second");
  assert.equal(h.input.size, 1);
  h.editor.text = "my draft";
  for (const handle of h.input) handle();
  await Promise.resolve();
  assert.equal(h.editor.writes, 0);

  // Pi restores the entire queue synchronously after notifying terminal input listeners.
  for (const handle of h.input) handle();
  h.editor.text = [...h.queue.splice(0), h.editor.text].join("\n\n");
  await Promise.resolve();
  assert.equal(h.editor.text, "/fast first\n  detail\n\n/fast second\n\nmy draft");
  assert.equal(h.editor.writes, 1);
  h.emit("agent_settled", { aborted: true });
  assert.equal(h.input.size, 0);
});

test("a pending draft cleanup cannot touch an editor after shutdown", async () => {
  const h = harness("streaming");
  await h.send("queued");
  for (const handle of h.input) handle();
  const original = h.queue.shift()!;
  h.editor.text = original;
  h.emit("session_shutdown");
  await Promise.resolve();
  assert.equal(h.input.size, 0);
  assert.equal(h.editor.writes, 0);
  assert.equal(h.editor.text, original);
});

test("asynchronous tree navigation restores the queue after the input handler has run", async () => {
  const h = harness("streaming");
  await h.send("queued");
  for (const handle of h.input) handle();
  await Promise.resolve(); // Pi awaits the summary choice before restoring and aborting.
  h.editor.text = h.queue.shift()! + "\n\nmy draft";
  h.emit("agent_settled", { aborted: true });
  assert.equal(h.editor.text, "/fast queued\n\nmy draft");
  assert.equal(h.editor.writes, 1);
  assert.equal(h.input.size, 0);
});

test("an idle prompt or a submission rejected before the input hook starts no listener", async () => {
  const idle = harness();
  await idle.send("ordinary startup");
  assert.equal(idle.input.size, 0);

  const busy = harness("compacting");
  await busy.send("rejected");
  assert.equal(busy.queue.length, 0);
  busy.emit("input", { source: "interactive", streamingBehavior: "followUp", text: "/fast example" });
  busy.emit("input", { source: "extension", streamingBehavior: "followUp", text: "other extension" });
  assert.equal(busy.input.size, 0);
});

test("one-shot follows delivery, not submission or a single tool turn, and never sets the status", async () => {
  const h = harness();
  const prompt = "on second thought\n  explain these tests";
  h.emit("turn_start");
  await h.send(prompt);
  assert.equal(h.request(), undefined);
  assert.equal(h.statuses.size, 0);
  const image = { type: "image", data: "", mimeType: "image/png" };
  assert.deepEqual(h.user([{ type: "text", text: h.queue.shift() }, image]), {
    message: { role: "user", content: [{ type: "text", text: prompt }, image] },
  });
  const payload = Object.freeze({ model: h.model.id, reasoning: { effort: "high" }, tools: ["read"] });
  const expected = { ...payload, service_tier: "priority" };
  assert.deepEqual(h.request(payload), expected);
  h.emit("message_end", { message: { role: "toolResult" } });
  h.emit("turn_start");
  assert.deepEqual(h.request(payload), expected);
  assert.equal(h.statuses.size, 0);
  // A normal follow-up may be delivered before agent_settled, even with identical text.
  h.emit("turn_start");
  h.user(prompt);
  assert.equal(h.request(payload), undefined);
  await h.send(prompt);
  h.emit("turn_start");
  h.user(h.queue.shift());
  h.emit("agent_settled", { aborted: true });
  assert.equal(h.request(payload), undefined);
});

test("literal command text never claims a queued or cancelled one-shot", async () => {
  const h = harness();
  await h.send("same text");
  h.emit("turn_start");
  assert.equal(h.user("/fast same text"), undefined);
  assert.equal(h.request(), undefined);
  h.queue.shift(); // Removed before delivery.
  h.emit("turn_start");
  assert.equal(h.user("/fast same text"), undefined);
  assert.equal(h.request(), undefined);
});

test("a follow-up restored to the editor can be edited and resubmitted after reload", async () => {
  const first = harness();
  await first.send("explain the first file");
  const draft = first.queue.shift()!;
  assert.ok(draft.startsWith("/fast "));
  first.emit("session_shutdown");
  const next = harness();
  await next.send(draft.slice("/fast ".length).replace("first file", "second file"));
  next.emit("turn_start");
  assert.deepEqual(next.user(next.queue.shift()), { message: { role: "user", content: "explain the second file" } });
  assert.deepEqual(next.request(), { model: next.model.id, service_tier: "priority" });
});

test("removing /fast from a restored follow-up opts out and keeps the queue stamp out of history", async () => {
  const h = harness();
  await h.send("ordinary prompt");
  const edited = h.queue.shift()!.slice("/fast ".length);
  h.emit("turn_start");
  assert.deepEqual(h.user(edited), { message: { role: "user", content: "ordinary prompt" } });
  assert.equal(h.request(), undefined);
});

test("a queued one-shot delivered on another provider is persisted as plain user text", async () => {
  const h = harness();
  await h.send("first line\n  second line");
  h.model.provider = "openai";
  h.emit("turn_start");
  assert.deepEqual(h.user(h.queue.shift()), { message: { role: "user", content: "first line\n  second line" } });
  assert.equal(h.request(), undefined);
});

test("merged follow-ups get priority only when every user prompt opts in, independent of order", async () => {
  const h = harness();
  for (const batch of [
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ]) {
    h.emit("turn_start");
    for (const fast of batch) {
      if (fast) await h.send("same text");
      h.user(fast ? h.queue.shift() : "same text");
    }
    const expected = batch.every(Boolean) ? { model: h.model.id, service_tier: "priority" } : undefined;
    assert.deepEqual(h.request(), expected);
    h.emit("turn_start"); // No new user messages during tool continuation.
    assert.deepEqual(h.request(), expected);
  }
});

test("command and F3 share the session switch; one-shot does not turn it off", async () => {
  const h = harness();
  await h.send("on");
  await h.send("on");
  assert.equal(h.statuses.get(FAST_STATUS), "⚡");
  assert.deepEqual(h.request(), { model: h.model.id, service_tier: "priority" });
  await h.send("explain");
  h.user(h.queue.shift());
  h.emit("agent_settled");
  h.user("ordinary");
  assert.deepEqual(h.request(), { model: h.model.id, service_tier: "priority" });
  await h.press();
  assert.equal(h.request(), undefined);
  assert.equal(h.statuses.size, 0);
  await h.press();
  await h.send("off");
  assert.equal(h.request(), undefined);
  assert.equal(h.statuses.size, 0);
});

test("switching providers suppresses Fast and its status; unsupported submissions are not sent", async () => {
  const h = harness();
  await h.press();
  h.model.provider = "openai";
  h.emit("model_select");
  await h.send("do not send this");
  await h.send("on");
  await h.press();
  assert.equal(h.notices.filter((n) => n.includes("requires")).length, 3);
  assert.equal(h.queue.length, 0);
  assert.equal(h.user("/fast literal text"), undefined);
  assert.equal(h.request(), undefined);
  assert.equal(h.statuses.size, 0);
  h.model.provider = "openai-codex";
  h.emit("model_select");
  assert.equal(h.statuses.get(FAST_STATUS), "⚡");
  assert.equal(h.request({ model: "different-model" }), undefined);
  h.emit("session_shutdown");
  assert.equal(h.request(), undefined);
  assert.equal(h.statuses.size, 0);
  await h.send("");
  assert.match(h.notices.at(-1)!, /\/fast <prompt>/);
  assert.equal(h.queue.length, 0);
});
