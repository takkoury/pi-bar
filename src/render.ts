import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { CODEX_PROVIDER, FAST_ICON, PERSISTENT_ICON, supportsPersistent } from "./codex.ts";
import type { GitSnapshot } from "./git.ts";
import type { TaskSnapshot, UsageTotals } from "./metrics.ts";

type Tone =
  | "text"
  | "value"
  | "dim"
  | "separator"
  | "blue"
  | "lavender"
  | "persistent"
  | "green"
  | "amber"
  | "red"
  | "track";
interface Segment {
  text: string;
  tone: Tone | "thinking";
  pulse?: boolean;
}
type Parts = Segment[];
interface Pair {
  left: Parts;
  right: Parts;
}
interface Variant {
  parts: Parts;
  width: number;
}
type Variants = [Variant, ...Variant[]];

export interface FooterData {
  git: GitSnapshot;
  usage: UsageTotals;
  context: { tokens: number | null; capacity: number };
  provider: string;
  model: string;
  fast: boolean;
  persistent: boolean;
  thinking: string;
  task: TaskSnapshot;
}

const MIN_PAIR_GAP = 4;
const WORKING_RATE_WIDTH = "100tk/s".length;
const PENDING_RATE = "—".padStart(Math.ceil(WORKING_RATE_WIDTH / 2)).padEnd(WORKING_RATE_WIDTH);
const taskStyles = {
  working: ["●", "blue"],
  done: ["✓", "green"],
  aborted: ["■", "amber"],
  error: ["×", "red"],
  idle: ["○", "dim"],
} as const satisfies Record<TaskSnapshot["state"], readonly [string, Tone]>;

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

// Blue encodes capacity, purple computation; green/amber/red encode status.
// Persistent uses the light and dark ends of Segoe UI Emoji's ♾️ gradient.
// Background stays owned by the terminal/pi theme.
const palettes = {
  dark: {
    text: "#e5e8ee",
    value: "#b4bfce",
    dim: "#9aa6b5",
    separator: "#505b6b",
    blue: "#98bce5",
    lavender: "#c2abe7",
    persistent: "#5cb7ff",
    green: "#9ac9b3",
    amber: "#e3b574",
    red: "#e68f91",
    track: "#444d5a",
  },
  light: {
    text: "#293445",
    value: "#4a596a",
    dim: "#5e6c7c",
    separator: "#94a0ac",
    blue: "#376ba2",
    lavender: "#77549b",
    persistent: "#3863ca",
    green: "#34715c",
    amber: "#996019",
    red: "#b2434e",
    track: "#bbc7d3",
  },
} satisfies Record<"dark" | "light", Record<Tone, string>>;
const colors = Object.fromEntries(
  Object.entries(palettes).map(([appearance, palette]) => [
    appearance,
    Object.fromEntries(Object.entries(palette).map(([key, hex]) => [key, parseColor(hex)])),
  ]),
) as Record<"dark" | "light", Record<Tone, ReturnType<typeof parseColor>>>;

// RGB quantization merges values with lavender on dark terminals and green on light ones.
const indexedColors = {
  dark: { ...colors.dark, value: parseColor(250) },
  light: { ...colors.light, value: parseColor(240) },
};

export function persistentBorder(theme: Theme, text: string): string {
  return theme.style(text, { fg: colors[theme.appearance].persistent });
}

/** Untrusted repo/model/status names must not inject terminal escapes or extra rows. */
const cleanText = (text: string): string =>
  stripVTControlCharacters(text)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
// pi-tui may insert ANSI resets around the ellipsis. Label segments must stay plain
// until paint(), otherwise those resets override our colors.
const clipText = (text: string, columns: number, ellipsis = "…"): string =>
  stripVTControlCharacters(truncateToWidth(text, columns, ellipsis));
const widthOf = (parts: Parts): number => visibleWidth(parts.map((part) => part.text).join(""));
const normalizeColumns = (columns: number): number => (Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 0);
const segment = (text: string, tone: Segment["tone"] = "text"): Segment => ({ text, tone });
const metric = (count: number, label: string, tone: Tone): Parts => [segment(`${count} ${label}`, tone)];

function joinGroups(groups: Parts[], separator = " │ "): Parts {
  return groups
    .filter((group) => group.length)
    .flatMap((group, index) => (index ? [segment(separator, "separator"), ...group] : group));
}

function variant(...groups: Parts[]): Variant {
  const parts = groups.length === 1 ? groups[0] : joinGroups(groups);
  return { parts, width: widthOf(parts) };
}

export function formatNumber(value: number): string {
  const units = Math.round(value);
  if (units < 1000) return String(units);
  const thousands = Number((value / 1000).toFixed(1));
  if (thousands < 1000) return `${thousands}k`;
  return `${Number((value / 1_000_000).toFixed(1))}M`;
}

export function formatDuration(ms: number, style: "clock" | "units" = "clock"): string {
  const seconds = Math.floor(ms / 1000);
  const parts: [number, string][] = [[seconds % 60, "s"]];
  if (style === "clock" || seconds >= 60) parts.unshift([Math.floor(seconds / 60) % 60, "m"]);
  if (seconds >= 3600) parts.unshift([Math.floor(seconds / 3600), "h"]);
  return parts
    .map(([value, unit]) => String(value).padStart(2, "0") + (style === "units" ? unit : ""))
    .join(style === "units" ? "" : ":");
}

const contextTone = (percent: number): Tone => (percent >= 90 ? "red" : percent >= 70 ? "amber" : "blue");

function upstreamDifference({ upstream, ahead, behind }: GitSnapshot): Parts {
  if (!upstream) return [segment("no upstream", "dim")];
  if (ahead === null || behind === null) return [segment("upstream unknown", "amber")];
  if (!ahead && !behind) return [segment("synced", "dim")];
  return joinGroups(
    [ahead ? metric(ahead, "ahead", "blue") : [], behind ? metric(behind, "behind", "amber") : []],
    " · ",
  );
}

function gitVariants(data: GitSnapshot): Variants {
  const repo = cleanText(data.repo);
  const shortRepo = [segment(clipText(repo, 9))];
  if (data.kind !== "repo") {
    const labels = { loading: "checking Git…", "not-repo": "not a Git repo", error: "Git unavailable" };
    const status = [segment(labels[data.kind], data.kind === "error" ? "amber" : "dim")];
    return [variant([segment(repo)], status), variant(data.kind === "error" ? status : shortRepo)];
  }

  const branch = cleanText(data.branch);
  const shortBranch = [segment(clipText(branch, 14))];
  const fullIdentity = joinGroups([[segment(repo)], [segment(branch)]]);
  const shortIdentity = joinGroups([shortRepo, shortBranch]);
  const conflicts = data.conflicts ? metric(data.conflicts, "conflicts", "red") : [];
  const changes = [conflicts];
  if (data.modified) changes.push(metric(data.modified, "modified", "amber"));
  if (data.staged) changes.push(metric(data.staged, "staged", "green"));
  if (data.untracked) changes.push(metric(data.untracked, "untracked", "amber"));
  const details = joinGroups(changes, " · ");
  const clean = [segment("clean", "dim")];
  const dirty = data.dirtyFiles ? metric(data.dirtyFiles, "dirty", "amber") : [];
  const compact = data.conflicts ? conflicts : data.dirtyFiles ? dirty : clean;

  const difference = upstreamDifference(data);
  const remote: Parts = [];
  if (data.upstream && data.remoteState !== "fresh") {
    remote.push(segment(data.remoteState === "stale" ? "remote stale" : "remote cached", "amber"));
  }
  const local: Parts = data.localStale ? [segment("status stale", "amber")] : [];
  // Order matters: at the smallest widths there may be room for just one warning.
  const warnings = [conflicts, local, remote].filter((parts) => parts.length);
  const summary = warnings.length ? joinGroups(warnings, " · ") : dirty;
  const status = (files: Parts) => joinGroups([local, files, remote, difference], " · ");
  const compactStatus = status(compact);
  return [
    variant(fullIdentity, status(details.length ? details : clean)),
    variant(fullIdentity, compactStatus),
    variant(shortIdentity, compactStatus),
    variant(shortIdentity, data.upstream ? summary : joinGroups([summary, difference], " · ")),
    variant(shortBranch, summary),
    variant(shortBranch, warnings[0] ?? []),
    variant(warnings[0] ?? shortBranch),
  ];
}

function modelVariants(data: FooterData) {
  const codex = data.provider === CODEX_PROVIDER;
  const provider = codex ? "codex" : cleanText(data.provider);
  const fast = codex && data.fast;
  const prefix = provider ? `[${provider}]${fast ? "" : " "}` : "";
  const model = cleanText(data.model || "no model");
  const persistent = data.persistent && supportsPersistent(data.provider, data.model);
  const thinking = persistent ? segment("persistent", "persistent") : segment(cleanText(data.thinking), "thinking");
  const level = [segment(" [", "dim"), thinking, segment("]", "dim")];
  const name = segment(model, model === "no model" ? "dim" : "text");
  const label = fast ? [segment(FAST_ICON, "amber"), name] : [name];
  const suffix = persistent ? [segment(PERSISTENT_ICON, "persistent")] : [];
  const details = variant([...label, ...level]);
  const full = variant([segment(prefix, "dim"), ...details.parts]);
  const compact = variant([...label, ...suffix]);
  return {
    wide: persistent ? [full, details] : [full],
    compact: persistent ? [compact] : [details, compact],
    clipName(columns: number) {
      const available = columns - widthOf(suffix);
      return available < 0 ? clip(label, columns) : [...clip(label, available), ...suffix];
    },
  };
}

function usageVariants(data: FooterData) {
  const { tokens, capacity } = data.context;
  const validCapacity = Number.isFinite(capacity) && capacity > 0;
  const known = tokens !== null && Number.isFinite(tokens) && tokens >= 0 && validCapacity;
  const percent = known ? (tokens / capacity) * 100 : 0;
  const tone = known ? contextTone(percent) : "dim";
  const used = known ? formatNumber(tokens) : "?";
  const limit = validCapacity ? formatNumber(capacity) : "?";
  const percentage = known ? `${Math.round(percent)}%` : "?%";
  const context = (cells: number): Parts => {
    const filled = Math.round((Math.min(100, percent) * cells) / 100);
    return [
      segment(`${used} `, "dim"),
      segment("▰".repeat(filled), tone),
      segment("▰".repeat(cells - filled), "track"),
      segment(` ${limit}`, "dim"),
      segment(` ${percentage}`, tone),
    ];
  };
  const io = [
    segment(`↑${formatNumber(data.usage.input)}`, "lavender"),
    segment(" "),
    segment(`↓${formatNumber(data.usage.output)}`, "lavender"),
  ];
  const cache =
    data.usage.cache === null ? [] : [segment("cache ", "dim"), segment(`${Math.round(data.usage.cache)}%`, "value")];
  const cost = [segment(`$${data.usage.cost.toFixed(3)}`, "value")];
  const compact = context(6);
  const small = context(4);
  const full = [context(8), compact, small].map((bar) => variant(bar, io, cache, cost));
  return {
    full,
    compact: [...full, variant(compact, io, cost), variant(compact, io), variant(compact), variant(small)],
    percent: variant([segment(percentage, tone)]),
  };
}

function taskVariants(task: TaskSnapshot) {
  const [icon, tone] = taskStyles[task.state];
  const working = task.state === "working";
  const symbol = [{ ...segment(icon, tone), pulse: working }];
  const status = [...symbol, segment(` ${task.state}`, tone)];
  const iconOnly = variant(symbol);
  if (task.state === "idle") return { full: variant(status), compact: [iconOnly], minimum: [iconOnly], iconOnly };
  const time = [
    task.elapsedMs === null
      ? segment("—", "dim")
      : segment(formatDuration(task.elapsedMs, working ? "clock" : "units"), "value"),
  ];
  const { speed } = task;
  const hasSpeed = speed !== null && Number.isFinite(speed) && (working || task.state === "done");
  let speedText = hasSpeed ? `${Math.round(speed)}tk/s` : "—";
  // Keep the clock anchored while the first response arrives and the rate changes.
  if (working) speedText = hasSpeed ? speedText.padStart(WORKING_RATE_WIDTH) : PENDING_RATE;
  const rate = [segment(speedText, hasSpeed ? "lavender" : "dim")];
  const elapsed = variant(joinGroups([symbol, time], " "));
  const compact = [elapsed];
  if (task.state === "error" || task.state === "aborted") compact.unshift(variant(status, time));
  else if (working || hasSpeed) compact.unshift(variant(joinGroups([symbol, time, rate], " ")));
  return {
    full: variant(status, joinGroups([time, rate], " ")),
    compact,
    minimum: [elapsed, iconOnly],
    iconOnly,
  };
}

function clip(parts: Parts, columns: number): Parts {
  if (widthOf(parts) <= columns) return parts;
  let remaining = Math.max(0, columns - 1);
  const result: Parts = [];
  for (const part of parts) {
    const text = clipText(part.text, remaining, "");
    const width = visibleWidth(text);
    if (text) result.push({ ...part, text });
    remaining -= width;
    if (width < visibleWidth(part.text)) break;
  }
  if (columns > 0) result.push(segment("…", "dim"));
  return result;
}

function fitPair(leftOptions: Variant[], rightOptions: Variant[], columns: number): Pair | undefined {
  for (const right of rightOptions) {
    const left = leftOptions.find((option) => option.width + MIN_PAIR_GAP + right.width <= columns);
    if (left) return { left: left.parts, right: right.parts };
  }
  return undefined;
}

function identityRow(data: FooterData, columns: number): Pair {
  const git = gitVariants(data.git);
  const model = modelVariants(data);
  const essential = git[git.length - 1];
  // Keep the provider and spelled-out Persistent only while the full Git status fits.
  const pair = fitPair([git[0]], model.wide, columns) ?? fitPair(git, model.compact, columns);
  if (pair) return pair;

  const budget = columns - essential.width - MIN_PAIR_GAP;
  if (budget >= 8) return { left: essential.parts, right: model.clipName(budget) };
  if (data.git.conflicts || data.git.kind === "error" || data.git.localStale || data.git.remoteState === "stale") {
    return { left: clip(essential.parts, columns), right: [] };
  }
  return { left: [], right: model.clipName(columns) };
}

function activityRow(data: FooterData, columns: number): Pair {
  const usage = usageVariants(data);
  const task = taskVariants(data.task);
  return (
    fitPair(usage.full, [task.full], columns) ??
    fitPair(usage.compact, task.compact, columns) ??
    fitPair([usage.percent], task.minimum, columns) ?? { left: [], right: task.iconOnly.parts }
  );
}

export function renderFooter(data: FooterData, columns: number, theme: Theme, pulse = false): string[] {
  columns = normalizeColumns(columns);
  const palette = (theme.getColorMode?.() === "256color" ? indexedColors : colors)[theme.appearance];
  const paint = (parts: Parts) =>
    parts
      .map(({ text, tone, pulse: animated }) => {
        if (tone === "thinking") {
          const level = thinkingLevels.find((value) => value === text);
          if (level) return theme.getThinkingBorderColor(level)(text);
          tone = "dim";
        }
        return theme.style(text, { fg: palette[tone], dim: Boolean(animated && pulse) });
      })
      .join("");
  return [identityRow(data, columns), activityRow(data, columns)].map(({ left, right }) => {
    const gap = right.length ? " ".repeat(Math.max(0, columns - widthOf(left) - widthOf(right))) : "";
    return truncateToWidth(paint(left) + gap + paint(right), columns, "");
  });
}
