import assert from "node:assert/strict";
import test from "node:test";
import type { Message, Model } from "@earendil-works/pi-ai";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
  CustomEditor,
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { PERSISTENT_STATUS } from "../src/codex.ts";
import registerPersistent from "../src/persistent.ts";
import { assistant } from "./fixtures.ts";

const modelId = "gpt-6.3-astra";
const user = { role: "user", content: "work" };
const request = { model: modelId, input: [user], reasoning: { effort: "high", summary: "auto" } };

function harness(sessionManager = SessionManager.inMemory()) {
  type Handler = (event: unknown, ctx: ExtensionCommandContext) => unknown;
  const handlers = new Map<string, Handler>();
  const notices: string[] = [];
  let status: string | undefined;
  let level: ReturnType<ExtensionAPI["getThinkingLevel"]> = "high";
  const changes: string[] = [];
  let command: Parameters<ExtensionAPI["registerCommand"]>[1];
  let shortcut: Parameters<ExtensionAPI["registerShortcut"]>[1];
  const model = { provider: "openai-codex", id: modelId };
  const ctx = {
    mode: "tui",
    sessionManager,
    model,
    hasUI: true,
    ui: {
      theme: { appearance: "dark", style: (text: string) => `persistent:${text}` },
      getEditorComponent: () => undefined,
      setWidget() {},
      setEditorComponent: () => assert.fail("never replace Pi's editor"),
      setStatus(key: string, text?: string) {
        assert.equal(key, PERSISTENT_STATUS);
        status = text;
      },
      notify: (text: string) => notices.push(text),
    },
  } as unknown as ExtensionCommandContext;
  const emit = (event: string, data = {}) => handlers.get(event)?.(data, ctx);
  const change = (next: typeof level) => {
    const previousLevel = level;
    level = next;
    if (previousLevel !== level) emit("thinking_level_select", { level, previousLevel });
  };
  const pi: Partial<ExtensionAPI> = {
    getThinkingLevel: () => level,
    setThinkingLevel(next) {
      changes.push(next);
      change(next);
    },
    on(name, handler) {
      handlers.set(name, handler as Handler);
      return () => handlers.delete(name);
    },
    registerCommand(name, options) {
      assert.equal(name, "persistent");
      command = options;
    },
    registerShortcut(key, options) {
      assert.equal(key, "f4");
      shortcut = options;
    },
  };
  registerPersistent(pi as ExtensionAPI);
  return {
    ui: ctx.ui,
    change,
    changes,
    level: () => level,
    model,
    notices,
    emit,
    status: () => status,
    run: (args = "") => command.handler(args, ctx),
    press: () => shortcut.handler(ctx),
    send: (payload: unknown = request) => emit("before_provider_request", { payload }),
  };
}

test("/persistent and F4 share a session switch; explicit settings are idempotent", async () => {
  const h = harness();
  assert.equal(h.send(), undefined);
  await h.run();
  assert.equal(h.status(), "♾️");
  await h.run(" on ");
  await h.run("invalid");
  assert.match(h.notices.at(-1)!, /\/persistent \[on\|off\]/);
  assert.ok(h.send());
  await h.press();
  assert.equal(h.status(), undefined);
  assert.equal(h.send(), undefined);
  await h.press();
  assert.ok(h.send());
  await h.run();
  await h.run("off");
  assert.equal(h.send(), undefined);
  await h.run("on");
  h.emit("session_shutdown");
  assert.equal(h.status(), undefined);
  assert.equal(h.send(), undefined);
});

function prompt(h: ReturnType<typeof harness>) {
  const args = [
    { terminal: { rows: 24 }, requestRender() {} },
    { borderColor: (s: string) => s },
    { matches: () => false },
  ];
  const editor = new CustomEditor(...(args as ConstructorParameters<typeof CustomEditor>));
  const submissions: string[] = [];
  editor.onAction("app.thinking.cycle", () => h.change("max"));
  editor.onSubmit = (text) => submissions.push(text);
  let dispose: (() => void) | undefined;
  h.ui.setWidget = (_key, factory) => {
    dispose?.();
    if (typeof factory !== "function") return;
    const tui = { getFocusedComponent: () => editor } as unknown as Parameters<typeof factory>[0];
    dispose = factory(tui, h.ui.theme).dispose;
  };
  return { editor, submissions };
}

test("the editor blocks cycle and /thinking before Pi changes the session or default", async () => {
  const h = harness();
  const { editor, submissions } = prompt(h);
  const cycle = () => editor.actionHandlers.get("app.thinking.cycle")!();
  editor.setText("draft");
  await h.press();
  assert.match(editor.render(40)[0], /^persistent:─/);
  editor.setText("  !git status");
  editor.borderColor = (text) => `bash:${text}`;
  assert.match(editor.render(40)[0], /^bash:─/);
  editor.setText("draft");
  editor.borderColor = (text) => `high:${text}`;
  assert.match(editor.render(40).at(-1)!, /^persistent:─/);
  cycle();
  editor.onSubmit!("/thinking");
  editor.onSubmit!(" /thinking low ");
  editor.onSubmit!("/thinking-about");
  assert.equal(h.notices.filter((text) => text.includes("locked")).length, 3);
  assert.equal(h.level(), "high");
  assert.deepEqual(h.changes, []);
  await h.press();
  assert.equal(editor.getText(), "draft");
  assert.match(editor.render(40)[0], /^high:─/);
  editor.onSubmit!("/thinking low");
  cycle();
  assert.deepEqual(submissions, ["/thinking-about", "/thinking low"]);
  assert.equal(h.level(), "max");
});

test("resume, mode changes and reload preserve Pi's prompt, Bash and extension history", async () => {
  const h = harness();
  const { editor } = prompt(h);
  const { render, onSubmit } = editor;
  const cycle = editor.actionHandlers.get("app.thinking.cycle");
  editor.addToHistory("hello");
  h.emit("session_start", { reason: "resume" });
  editor.addToHistory("!echo ok");
  await h.press();
  editor.addToHistory("/footer off");
  assert.notEqual(editor.onSubmit, onSubmit);
  h.emit("session_shutdown", { reason: "reload" });
  h.emit("session_start", { reason: "reload" });
  assert.equal(editor.render, render);
  assert.equal(editor.onSubmit, onSubmit);
  assert.equal(editor.actionHandlers.get("app.thinking.cycle"), cycle);
  for (const text of ["/footer off", "!echo ok", "hello"]) {
    editor.handleInput("\x1b[A");
    assert.equal(editor.getText(), text);
  }
});

test("external level changes roll back once, without taking over custom editors or unrelated models", async () => {
  const h = harness();
  h.ui.getEditorComponent = () => () => assert.fail("must not replace the custom editor");
  h.emit("session_start");
  await h.run("on");
  h.change("low");
  assert.deepEqual(h.changes, ["high"]);
  assert.match(h.notices.at(-1)!, /locked/);
  h.model.id = "gpt-6.2-astra";
  h.change("medium"); // Pi applies per-model defaults before model_select.
  h.emit("model_select");
  h.change("low");
  assert.equal(h.level(), "low");
  h.model.id = modelId;
  h.model.provider = "openai";
  h.emit("model_select");
  h.change("high");
  assert.equal(h.level(), "low");
  h.model.provider = "openai-codex";
  h.change("medium");
  h.emit("model_select");
  await h.run("off");
  assert.equal(h.level(), "high");
  assert.deepEqual(h.changes, ["high", "low", "high"]);
  h.change("medium");
  await h.press();
  assert.equal(h.level(), "medium");
});

test("only GPT-6.3 Astra on OpenAI or Codex can enable Persistent; switching away suspends it", async () => {
  const h = harness();
  h.model.id = "gpt-6.2-astra";
  await h.press();
  assert.match(h.notices.at(-1)!, /gpt-6\.3-astra on openai or openai-codex/);
  h.model.id = modelId;
  assert.equal(h.send(), undefined);
  await h.run("on");
  for (const payload of [null, {}, { model: modelId }, { ...request, model: "other" }, { ...request, input: [] }]) {
    assert.equal(h.send(payload), undefined);
  }
  h.model.provider = "openai";
  h.emit("model_select");
  assert.equal(h.status(), "♾️");
  assert.match(JSON.stringify(h.send()), /"deadline":"24h"/);
  h.model.provider = "other";
  h.emit("model_select");
  assert.equal(h.status(), undefined);
  assert.equal(h.send(), undefined);
  h.model.provider = "openai-codex";
  h.emit("model_select");
  assert.equal(h.status(), "♾️");
  assert.ok(h.send());
  h.model.id = "gpt-6.2-astra";
  h.emit("model_select");
  assert.equal(h.send({ ...request, model: h.model.id }), undefined);
  await h.run("off");
  h.model.id = modelId;
  h.emit("model_select");
  assert.equal(h.status(), undefined);
});

test("OpenAI uses native Persistent with one hosted clock and no fixed reasoning effort", async () => {
  const h = harness();
  h.model.provider = "openai";
  await h.press();
  const update = { type: "configuration_update", reasoning: { effort: "high" } };
  const text = { verbosity: "low" };
  const payload = {
    ...request,
    store: false,
    input: [update, user, { ...update, text }],
    tools: [{ type: "function", name: "read" }],
    include: ["other"],
  };
  const original = structuredClone(payload);
  assert.deepEqual(h.send(payload), {
    ...payload,
    input: [user, { type: "configuration_update", text }],
    reasoning: { summary: "auto", experimental: { persistent: { deadline: "24h" } } },
    tools: [...payload.tools, { type: "clock" }],
    include: ["other", "reasoning.encrypted_content"],
  });
  assert.deepEqual(payload, original);
  const result = h.send({ ...request, tools: [{ type: "clock" }], include: ["reasoning.encrypted_content"] });
  assert.deepEqual(h.send(request), result);
  await h.run("off");
  assert.equal(h.send(payload), undefined);
});

test("OpenAI tool continuations replay timing items in order without changing Pi history", async () => {
  const h = harness();
  h.model.provider = "openai";
  await h.run("on");
  h.send();
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque" };
  const call = { type: "function_call", id: "fc_1", call_id: "read" };
  const output = [
    { type: "reasoning_deadline", id: "rd_1", deadline: "2026-12-08T14:00:00Z" },
    reasoning,
    { type: "clock_call", id: "cc_1", call_id: "clock" },
    { type: "clock_call_output", id: "cco_1", call_id: "clock", output: "2026-12-07T14:20:00Z" },
    call,
    { type: "current_time_reminder", id: "ctr_1", current_time: "2026-12-07T14:20:01Z" },
  ];
  h.emit("provider_stream_event", {
    provider: "openai",
    model: modelId,
    data: { type: "response.completed", response: { output } },
  });
  const result = { type: "function_call_output", call_id: "read", output: "ok" };
  const continuation = { ...request, input: [user, reasoning, call, result] };
  const send = () => (h.send(continuation) as typeof continuation).input;
  assert.deepEqual(send(), [user, ...output, result]);
  h.model.id = "other";
  h.emit("model_select");
  assert.equal(h.send(continuation), undefined);
  h.model.id = modelId;
  h.emit("model_select");
  assert.deepEqual(send(), [user, ...output, result]);
  await h.run("off");
  await h.run("on");
  assert.deepEqual(send(), continuation.input);
});

test("OpenAI records late incomplete outputs while paused and replays them before the tool failure", async () => {
  const h = harness();
  h.model.provider = "openai";
  await h.press();
  h.send();
  h.model.provider = "openai-codex";
  h.emit("model_select");
  const deadline = { type: "reasoning_deadline", id: "rd_2" };
  const reasoning = { type: "reasoning", id: "rs_2" };
  const call = { type: "function_call", id: "fc_2", call_id: "read" };
  const output = [deadline, reasoning, call];
  const failure = { type: "function_call_output", call_id: "read", output: "truncated" };
  h.emit("provider_stream_event", {
    provider: "openai",
    model: modelId,
    data: { type: "response.incomplete", response: { output, incomplete_details: { reason: "max_output_tokens" } } },
  });
  h.model.provider = "openai";
  h.emit("model_select");
  const payload = { ...request, input: [user, reasoning, call, failure] };
  assert.deepEqual((h.send(payload) as typeof payload).input, [user, ...output, failure]);
  h.emit("session_shutdown");
  await h.press();
  assert.deepEqual((h.send(payload) as typeof payload).input, payload.input);
});

test("Codex wire format preserves Fast, tool results, and history while overriding the active effort", async () => {
  const h = harness();
  await h.run("on");
  const previous = { type: "configuration_update", reasoning: { effort: "low" } };
  const current = { type: "configuration_update", reasoning: { effort: "high" } };
  const tool = { type: "function_call_output", output: "result" };
  const payload = { ...request, service_tier: "priority", input: [user, previous, user, current, tool] };
  const original = structuredClone(payload);
  const result = h.send(payload) as typeof payload;
  assert.deepEqual(result.reasoning, { effort: "disabled", context: "all_turns" });
  assert.equal(result.service_tier, "priority");
  assert.deepEqual(result.input.slice(0, 2), [user, previous]);
  assert.match(JSON.stringify(result.input[2]), /<persistent_mode>/);
  assert.deepEqual(result.input.slice(-2), [{ ...current, reasoning: { effort: "disabled" } }, tool]);
  assert.deepEqual(payload, original);
});

test("Codex preserves Pi's wire prefix across tool calls, steering, renewal and later tasks", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  const h = harness();
  await h.press();
  const model = {
    ...h.model,
    api: "openai-codex-responses",
    reasoning: true,
    input: ["text"],
  } as Model<"openai-codex-responses">;
  const identity = { provider: model.provider, model: model.id, api: model.api };
  const messages: Message[] = [
    { role: "user", content: "earlier", timestamp: 0 },
    assistant({ ...identity, providerThinkingLevel: "low" }),
    { role: "user", content: "work", timestamp: 1 },
  ];
  const send = () => {
    const { input } = prepareResponsesPrompt(model, normalizeContext({ messages }), new Set([model.provider]), {
      configurationUpdateEffort: "high",
      effortBaseline: "initial",
    });
    return (h.send({ ...request, input }) as { input: unknown[] }).input;
  };
  const first = send();
  messages.push(
    assistant({
      ...identity,
      providerThinkingLevel: "high",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "", thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_1" }) },
        { type: "toolCall", id: "read|fc_1", name: "read", arguments: {} },
      ],
    }),
    {
      role: "toolResult",
      toolCallId: "read|fc_1",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 2,
    },
  );
  const tool = send();
  assert.deepEqual(tool.slice(0, first.length), first);
  assert.match(JSON.stringify(tool), /rs_1.*fc_1.*function_call_output/);
  messages.push({ role: "user", content: "also verify", timestamp: 3 });
  const steering = send();
  assert.deepEqual(steering.slice(0, tool.length), tool);
  now += 12 * 3_600_000;
  const renewed = send();
  assert.deepEqual(renewed.slice(0, steering.length), steering);
  assert.match(JSON.stringify(renewed.slice(steering.length)), /2026-01-02 12:00:00 UTC/);
  assert.deepEqual(send(), renewed);
  h.emit("agent_settled");
  now += 60_000;
  messages.push(assistant({ ...identity, providerThinkingLevel: "high" }), {
    role: "user",
    content: "new task",
    timestamp: 4,
  });
  const next = send();
  assert.deepEqual(next.slice(0, renewed.length), renewed);
  assert.match(JSON.stringify(next.slice(renewed.length)), /2026-01-02 12:01:00 UTC/);
  messages.pop();
  messages.push({ role: "user", content: "different branch", timestamp: 5 });
  const branched = send();
  assert.deepEqual(branched.slice(0, renewed.length), renewed);
  assert.doesNotMatch(JSON.stringify(branched), /new task/);
  messages.splice(0, messages.length, { role: "user", content: "compacted", timestamp: 6 });
  const compacted = JSON.stringify(send());
  assert.doesNotMatch(compacted, /2026-01-02 00:00:00 UTC|also verify/);
  assert.match(compacted, /2026-01-02 12:01:00 UTC/);
});

test("Codex restores the original budget on returning to a branch with an identical follow-up", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  const h = harness();
  await h.press();
  const branch = (choice: string) => [user, { role: "user", content: choice }, { role: "user", content: "continue" }];
  const send = (input: unknown[]) => (h.send({ ...request, input }) as { input: unknown[] }).input;
  const a = send(branch("A"));
  h.emit("agent_settled");
  now += 60_000;
  const b = send(branch("B"));
  assert.doesNotMatch(JSON.stringify(b), /2026-01-02 00:00:00 UTC/);
  h.emit("agent_settled");
  now += 60_000;
  const back = send([...branch("A"), { type: "reasoning", id: "rs_a" }, user]);
  assert.deepEqual(back.slice(0, a.length), a);
  assert.doesNotMatch(JSON.stringify(back), /2026-01-02 00:01:00 UTC/);
  assert.match(JSON.stringify(back), /2026-01-02 00:02:00 UTC/);
  h.emit("agent_settled");
  now += 60_000;
  send([user]); // A new budget at a shared ancestor must not change A's previous requests.
  h.emit("agent_settled");
  now += 60_000;
  const continuation = send([
    ...branch("A"),
    { type: "reasoning", id: "rs_a" },
    user,
    { role: "user", content: "more" },
  ]);
  assert.deepEqual(continuation.slice(0, back.length), back);
  assert.doesNotMatch(JSON.stringify(continuation), /2026-01-02 00:03:00 UTC/);
  assert.match(JSON.stringify(continuation), /2026-01-02 00:04:00 UTC/);
});

test("resending the same prompt from /tree keeps each branch's budget out of its sibling", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  const session = SessionManager.inMemory();
  const h = harness(session);
  await h.press();
  const send = (input: unknown[]) => (h.send({ ...request, input }) as { input: unknown[] }).input;
  session.appendMessage({ role: "user", content: "work", timestamp: now });
  send([user]);
  now += 12 * 3_600_000;
  const shared = send([user]);
  const parent = session.appendMessage(assistant());
  const followUp = { role: "user" as const, content: "continue" };
  const input = [user, { type: "reasoning", id: "rs_common" }, followUp];
  const repeat = () => {
    h.emit("agent_settled");
    now += 60_000;
    session.appendMessage({ ...followUp, timestamp: now });
    return send(input);
  };
  const a = repeat();
  const answerA = session.appendMessage(assistant());
  session.branch(parent);
  const b = repeat();
  assert.deepEqual(b.slice(0, shared.length), shared);
  assert.doesNotMatch(JSON.stringify(b), /2026-01-02 12:01:00 UTC/);
  assert.match(JSON.stringify(b), /2026-01-02 12:02:00 UTC/);
  session.branch(answerA);
  h.emit("agent_settled");
  now += 60_000;
  session.appendMessage({ ...followUp, timestamp: now });
  const reasoning = { type: "reasoning", id: "rs_a" };
  const back = send([...input, reasoning, followUp]);
  assert.deepEqual(back.slice(0, a.length + 1), [...a, reasoning]);
  assert.doesNotMatch(JSON.stringify(back), /2026-01-02 12:02:00 UTC/);
});

test("24-hour budget stays stable through retries, refreshes after 12 hours and resets at settlement", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  const h = harness();
  await h.run("on");
  const first = h.send() as typeof request;
  assert.deepEqual(first.input.at(-1), { type: "configuration_update", reasoning: { effort: "disabled" } });
  assert.match(JSON.stringify(first), /The task deadline is 2026-01-02 00:00:00 UTC/);
  now += 11 * 3_600_000;
  h.emit("agent_end");
  h.model.id = "other";
  h.emit("model_select");
  h.model.id = modelId;
  h.emit("model_select");
  await h.run("on");
  assert.deepEqual(h.send(), first);
  now += 3_600_000;
  const renewed = h.send() as typeof request;
  assert.deepEqual(renewed.input.slice(0, first.input.length), first.input);
  assert.match(JSON.stringify(renewed), /The task deadline is 2026-01-02 12:00:00 UTC/);
  assert.deepEqual(h.send(), renewed);
  h.emit("agent_settled");
  now += 60_000;
  assert.match(JSON.stringify(h.send()), /The task deadline is 2026-01-02 12:01:00 UTC/);
});
