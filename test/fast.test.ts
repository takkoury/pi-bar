import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { FAST_STATUS } from "../src/codex.ts";
import registerFast from "../src/fast.ts";

function harness() {
  type Handler = (event: unknown, ctx: ExtensionCommandContext) => unknown;
  const handlers = new Map<string, Handler>();
  const notices: string[] = [];
  const statuses = new Map<string, string>();
  const queue: string[] = [];
  let command: Parameters<ExtensionAPI["registerCommand"]>[1];
  let shortcut: Parameters<ExtensionAPI["registerShortcut"]>[1];
  const model = { provider: "openai-codex", id: "test-model" };
  const ctx = {
    model,
    hasUI: true,
    sessionManager: { getSessionId: () => "test-session" },
    ui: {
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
    emit,
    send: (args: string) => command.handler(args, ctx),
    press: () => shortcut.handler(ctx),
    user: (content: unknown) => emit("message_end", { message: { role: "user", content } }),
    request: (payload: unknown = { model: model.id }) => emit("before_provider_request", { payload }),
  };
}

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
