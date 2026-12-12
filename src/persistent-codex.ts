import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOUR = 3_600_000;
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
const developer = (text: string) => ({ role: "developer", content: [{ type: "input_text", text }] });

// Adapt Codex's long-task guidance to Pi without assuming Codex-only tools or a local Codex installation.
const instructions = `<persistent_mode>
Work persistently toward the user's underlying goal. Track all outstanding requests, follow long-running operations through to completion, investigate failures, and verify results. Treat new requests as additive unless the user changes direction, pauses, or cancels.
Use the available time for meaningful improvements, not unrelated work. Respect the user's scope, permissions, time limits and stopping conditions. For monitoring, wait between checks in this turn rather than creating automations.
Share meaningful progress while working. Before finishing, consider what you would do if asked to keep going. If another step would materially improve, complete or verify the result, take it now. Stop when the goal is met and verified, or explain what blocks further progress.
</persistent_mode>`;

interface Item {
  type?: string;
  role?: string;
  id?: string;
  call_id?: string;
  reasoning?: { effort?: string };
}

function budget(start: number) {
  const deadline = utc(start + 24 * HOUR);
  return developer(
    `<developer_instructions>Use your 24-hour budget to thoroughly complete and verify the task. The deadline refreshes every 12 hours.</developer_instructions>\n\nThe task deadline is ${deadline}.`,
  );
}

const reminder = (start: number) => developer(`<current_time_reminder>It is ${utc(start)}.</current_time_reminder>`);
const hasEffort = (item?: Item) => item?.type === "configuration_update" && item.reasoning?.effort !== undefined;

interface Anchor {
  entryId: string | null;
  index: number;
  key: string;
  start: number;
  previous?: Anchor;
}

// Even on the same branch, compaction can change what Pi sends at a given position.
// Check the wire prefix without retaining messages or hashing large tool outputs.
function pathKeys(input: Item[], positions: Set<number>) {
  const path = createHash("sha256");
  const keys = new Map<number, string>();
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    const id = item.id ?? item.call_id;
    path.update(JSON.stringify(id ? [item.type, id] : item));
    if (positions.has(i)) keys.set(i, path.copy().digest("hex"));
  }
  return keys;
}

// Codex CLI 0.177.3 uses disabled effort plus developer instructions. Pi rebuilds input
// on every call; moving earlier instructions invalidates WebSocket and reasoning replay.
export class PersistentCodex {
  private readonly anchors: Anchor[] = [];
  private start?: number;

  settle() {
    this.start = undefined;
  }

  request(input: Item[], user: number, session: ExtensionContext["sessionManager"]) {
    // /tree can resend an identical prompt from the same parent. The wire bytes
    // then match exactly, but the new budget belongs only to the new entry.
    const branch = new Set(session.getBranch().map((entry) => entry.id));
    const candidates = this.anchors.filter((a) => a.entryId === null || branch.has(a.entryId));
    const positions = new Set(candidates.map((a) => a.index));
    const keys = pathKeys(input, positions.add(user).add(input.length - 1));
    // Only replay the original chain. A later visit to an ancestor may have opened
    // a different budget there, which must not be inserted into an older branch.
    const current: Anchor[] = [];
    for (const anchor of candidates) {
      if (anchor.previous === current.at(-1) && keys.get(anchor.index) === anchor.key) current.push(anchor);
    }
    const now = Date.now();
    if (this.start === undefined || now - this.start >= 12 * HOUR) this.start = now;
    if (current.at(-1)?.start !== this.start) {
      const index = current.length ? input.length - 1 : user;
      const anchor = {
        entryId: session.getLeafId(),
        index,
        key: keys.get(index)!,
        start: this.start,
        previous: current.at(-1),
      };
      this.anchors.push(anchor);
      current.push(anchor);
    }

    const first = current[0];
    const output: Item[] = input.slice(0, first.index);
    output.push(developer(instructions), budget(first.start), input[first.index], reminder(first.start));
    if (!hasEffort(input[first.index + 1]))
      output.push({ type: "configuration_update", reasoning: { effort: "disabled" } });

    // Append each new deadline at the end of the request that first used it, even
    // if that request was a retry with no new input. Never replace a previous one.
    let next = 1;
    for (let i = first.index; i < input.length; i++) {
      const item = input[i];
      if (i > first.index) {
        output.push(hasEffort(item) ? { ...item, reasoning: { ...item.reasoning, effort: "disabled" } } : item);
      }
      while (current[next]?.index === i) {
        const { start } = current[next++];
        output.push(budget(start), reminder(start));
      }
    }
    return { input: output, reasoning: { effort: "disabled", context: "all_turns" } };
  }
}
