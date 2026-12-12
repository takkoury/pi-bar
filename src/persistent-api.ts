// https://developers.openai.com/api/docs/guides/persistent-reasoning
interface Item {
  type?: string;
  id?: string;
  reasoning?: { effort?: string };
  text?: unknown;
}

interface Request {
  input: Item[];
  tools?: Item[];
  include?: string[];
  reasoning?: { effort?: string; experimental?: object };
}

const timingTypes = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);

// Pi uses store:false and replays messages, reasoning and tool calls, but not the
// hosted clock. Keep only the missing items, anchored to adjacent output IDs.
export class PersistentApi {
  private readonly before = new Map<string, Item[]>();
  private readonly after = new Map<string, Item[]>();

  record(data: unknown) {
    const event = data as { type?: string; response?: { output?: Item[] } } | undefined;
    // Pi also replays truncated outputs, including tool calls followed by an error result.
    if (event?.type !== "response.completed" && event?.type !== "response.incomplete") return;
    if (!Array.isArray(event.response?.output)) return;
    let pending: Item[] = [];
    let lastId: string | undefined;
    for (const item of event.response.output) {
      if (item.type && timingTypes.has(item.type)) {
        pending.push(item);
      } else if (item.id) {
        if (pending.length) this.before.set(item.id, pending);
        pending = [];
        lastId = item.id;
      }
    }
    if (pending.length && lastId) this.after.set(lastId, pending);
  }

  request(payload: Request) {
    const { effort: _, ...reasoning } = payload.reasoning ?? {};
    const tools = payload.tools ?? [];
    const include = payload.include ?? [];
    const encrypted = "reasoning.encrypted_content";
    const input: Item[] = [];
    for (const item of payload.input) {
      // Fixed effort is incompatible with Persistent, including Pi's per-turn updates.
      if (item.type === "configuration_update" && item.reasoning?.effort !== undefined) {
        const { reasoning: _, ...rest } = item;
        if (rest.text) input.push(rest);
        continue;
      }
      if (item.id) input.push(...(this.before.get(item.id) ?? []));
      input.push(item);
      if (item.id) input.push(...(this.after.get(item.id) ?? []));
    }
    return {
      ...payload,
      input,
      include: include.includes(encrypted) ? include : [...include, encrypted],
      tools: tools.some((tool) => tool.type === "clock") ? tools : [...tools, { type: "clock" }],
      reasoning: { ...reasoning, experimental: { ...reasoning.experimental, persistent: { deadline: "24h" } } },
    };
  }
}
