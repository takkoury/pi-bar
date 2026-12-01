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
  assert.deepEqual(h.request(payload), expected);
  assert.equal(h.statuses.size, 0);
  // A normal follow-up may be delivered before agent_settled, even with identical text.
  h.user(prompt);
  assert.equal(h.request(payload), undefined);
  await h.send(prompt);
  h.user(h.queue.shift());
  h.emit("agent_settled", { aborted: true });
  assert.equal(h.request(payload), undefined);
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
