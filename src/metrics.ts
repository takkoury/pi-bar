import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface UsageTotals {
  input: number;
  output: number;
  cost: number;
  cache: number | null;
}

const isNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const nonNegative = (value: number | undefined): number => (isNonNegative(value) ? value : 0);

function cacheRate(usage: Usage): number | null {
  const read = nonNegative(usage.cacheRead);
  const total = nonNegative(usage.input) + read + nonNegative(usage.cacheWrite);
  return total > 0 ? (read / total) * 100 : null;
}

/** Pi counts all branches and auxiliary calls. Only the latest assistant response sets the cache rate. */
export function sessionUsage(entries: readonly SessionEntry[]): UsageTotals {
  const totals: UsageTotals = { input: 0, output: 0, cost: 0, cache: null };
  const add = (usage?: Usage) => {
    if (!usage) return;
    totals.input += nonNegative(usage.input);
    totals.output += nonNegative(usage.output);
    totals.cost += nonNegative(usage.cost?.total);
  };
  for (const entry of entries) {
    if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
      add(entry.usage);
    }
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role !== "assistant" && message.role !== "toolResult") continue;
    add(message.usage);
    if (message.role === "assistant") totals.cache = cacheRate(message.usage);
  }
  return totals;
}

export type TaskState = "idle" | "working" | "done" | "aborted" | "error";
export interface TaskSnapshot {
  state: TaskState;
  elapsedMs: number | null;
  speed: number | null;
}
export const TASK_ENTRY = "pi-bar:task:v1";
const idle: TaskSnapshot = { state: "idle", elapsedMs: null, speed: null };

function tokensPerSecond(tokens: number, ms: number): number | null {
  return tokens > 0 && ms > 0 ? (tokens * 1000) / ms : null;
}

function parseTaskSnapshot(data: unknown): TaskSnapshot | undefined {
  if (!data || typeof data !== "object") return;
  const { state, elapsedMs, speed } = data as Record<string, unknown>;
  if (state !== "done" && state !== "aborted" && state !== "error") return;
  if (!isNonNegative(elapsedMs)) return;
  return {
    state,
    elapsedMs,
    speed: state === "done" && isNonNegative(speed) && speed > 0 ? speed : null,
  };
}

/** No estimates from text length; speed changes only when a response reports final usage. */
export class TaskTracker {
  private readonly clock: () => number;
  private startedAt: number | null = null;
  private requestStartedAt: number | null = null;
  private tokens = 0;
  private requestMs = 0;
  private latestSpeed: number | null = null;
  private lastStop: AssistantMessage["stopReason"] | null = null;
  private final: TaskSnapshot = idle;

  constructor(clock = () => performance.now()) {
    this.clock = clock;
  }

  get isWorking(): boolean {
    return this.startedAt !== null;
  }

  start(): void {
    // Retries, auto-compaction, steering and follow-ups form one task until settled.
    if (this.startedAt !== null) return;
    this.startedAt = this.clock();
    this.requestStartedAt = null;
    this.tokens = this.requestMs = 0;
    this.latestSpeed = null;
    this.lastStop = null;
  }

  requestStart(): void {
    this.start();
    this.requestStartedAt = this.clock();
  }

  response({ stopReason, durationMs, usage }: AssistantMessage): void {
    if (this.startedAt === null) return;
    this.lastStop = stopReason;
    // Host timing covers the entire request (including network/prefill/reasoning), not tools.
    const ms = durationMs ?? (this.requestStartedAt === null ? null : this.clock() - this.requestStartedAt);
    this.requestStartedAt = null;
    if (!isNonNegative(ms) || ms === 0 || stopReason === "deferred") {
      this.latestSpeed = null;
      return;
    }
    const output = nonNegative(usage.output);
    this.tokens += output;
    this.requestMs += ms;
    this.latestSpeed = tokensPerSecond(output, ms);
  }

  /** Returns a record only for a newly settled task. */
  settle(aborted: boolean): TaskSnapshot | undefined {
    if (this.startedAt === null) return;
    const state = aborted || this.lastStop === "aborted" ? "aborted" : this.lastStop === "error" ? "error" : "done";
    this.final = {
      state,
      elapsedMs: Math.max(0, this.clock() - this.startedAt),
      speed: state === "done" ? tokensPerSecond(this.tokens, this.requestMs) : null,
    };
    this.startedAt = this.requestStartedAt = null;
    return this.snapshot();
  }

  snapshot(): TaskSnapshot {
    return this.startedAt === null
      ? { ...this.final }
      : {
          state: "working",
          elapsedMs: Math.max(0, this.clock() - this.startedAt),
          speed: this.latestSpeed,
        };
  }

  restore(branch: readonly SessionEntry[]): void {
    this.startedAt = this.requestStartedAt = null;
    // A newer user or assistant message invalidates timing from an earlier task.
    const last = branch.findLast(
      (entry) =>
        (entry.type === "custom" && entry.customType === TASK_ENTRY) ||
        (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")),
    );
    this.final = parseTaskSnapshot(last?.type === "custom" ? last.data : undefined) ?? idle;
  }
}
