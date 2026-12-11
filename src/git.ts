import { basename } from "node:path";
import { runGit, type GitRunner } from "./git-process.ts";

interface GitStatus {
  branch: string;
  oid: string;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  modified: number;
  staged: number;
  untracked: number;
  conflicts: number;
  dirtyFiles: number;
}

/** Porcelain v2 -z is safe for whitespace/newlines in filenames and rename source records. */
export function parseStatus(output: string): GitStatus {
  const status: GitStatus = {
    branch: "",
    oid: "",
    upstream: null,
    ahead: null,
    behind: null,
    modified: 0,
    staged: 0,
    untracked: 0,
    conflicts: 0,
    dirtyFiles: 0,
  };
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith("# branch.head ")) status.branch = record.slice(14);
    else if (record.startsWith("# branch.oid ")) status.oid = record.slice(13);
    else if (record.startsWith("# branch.upstream ")) status.upstream = record.slice(18);
    else if (record.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (match) {
        status.ahead = Number(match[1]);
        status.behind = Number(match[2]);
      }
    } else if (record.startsWith("? ")) {
      status.untracked++;
      status.dirtyFiles++;
    } else if (record.startsWith("u ")) {
      status.conflicts++;
      status.dirtyFiles++;
    } else if (record.startsWith("1 ") || record.startsWith("2 ")) {
      const xy = record.slice(2, 4),
        sub = record.slice(5, 9);
      status.dirtyFiles++;
      if (xy[0] !== ".") status.staged++;
      if (xy[1] !== "." || (sub.startsWith("S") && sub.slice(2) !== "..")) status.modified++;
      if (record[0] === "2") i++; // Original filename is a separate NUL record, not a second dirty file.
    }
  }
  if (status.branch === "(detached)") status.branch = `detached@${status.oid.slice(0, 7)}`;
  return status;
}

type Comparison = "cached" | "fresh" | "stale";
type RemoteState = Comparison | "fetching";
export interface GitSnapshot extends GitStatus {
  kind: "loading" | "repo" | "not-repo" | "error";
  repo: string;
  root: string | null;
  remoteState: RemoteState;
  localStale: boolean;
}
export const emptyGit = (cwd: string): GitSnapshot => ({
  ...parseStatus(""),
  kind: "loading",
  repo: basename(cwd) || cwd,
  root: null,
  remoteState: "cached",
  localStale: false,
});

interface Upstream {
  key: string;
  remote: string;
  source: string;
  destination: string;
  root: string;
}

interface FetchTarget extends Upstream {
  state: RemoteState;
  nextFetch: number;
  failures: number;
}

// Only a resolved mapping permits a fetch. A transient lookup failure keeps the existing backoff.
type UpstreamLookup = Upstream | Comparison | "unverified";

const FETCH_INTERVAL_MS = 180_000;
const MAX_FETCH_BACKOFF_MS = 1_800_000;
const FETCH_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 5_000;
const REFRESH_THROTTLE_MS = 300;

const fetchBackoff = (failures: number): number =>
  Math.min(FETCH_INTERVAL_MS * 2 ** Math.max(0, failures - 1), MAX_FETCH_BACKOFF_MS);

function fetchArgs({ remote, source, destination }: Upstream): string[] {
  return [
    "-c",
    "credential.interactive=false",
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-prune",
    "--no-prune-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--no-auto-maintenance",
    "--refmap=",
    "--",
    remote,
    `+${source}:${destination}`,
  ];
}

interface GitMonitorOptions {
  runner?: GitRunner;
  clock?: () => number;
  fetchEnabled?: boolean;
}

/** Local polling and network refresh are independent; neither blocks footer render or model events. */
export class GitMonitor {
  snapshot: GitSnapshot;
  private readonly cwd: string;
  private readonly changed: () => void;
  private readonly runner: GitRunner;
  private readonly clock: () => number;
  private readonly fetchEnabled: boolean;
  private readonly controller = new AbortController();
  private fetchController: AbortController | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshPromise: Promise<void> | null = null;
  private refreshPending = false;
  private fetchPromise: Promise<void> | null = null;
  private target: FetchTarget | null = null;
  private lastCheck = -Infinity;
  private stopped = false;
  private disposePromise: Promise<void> | null = null;

  constructor(cwd: string, changed: () => void, options: GitMonitorOptions = {}) {
    this.cwd = cwd;
    this.changed = changed;
    this.runner = options.runner ?? runGit;
    this.clock = options.clock ?? Date.now;
    this.fetchEnabled = options.fetchEnabled ?? true;
    this.snapshot = emptyGit(cwd);
  }

  start(): void {
    if (this.stopped || this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, POLL_INTERVAL_MS);
    this.timer.unref();
  }

  /** Event bursts are throttled; the five-second poll also catches external edits and user bash. */
  refresh(force = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.refreshPromise) {
      // A branch change or completed fetch can invalidate the in-flight status.
      this.refreshPending ||= force;
      return this.refreshPromise;
    }
    if (!force && this.clock() - this.lastCheck < REFRESH_THROTTLE_MS) return Promise.resolve();
    this.refreshPromise = this.refreshLocal();
    return this.refreshPromise;
  }

  private async refreshLocal(): Promise<void> {
    try {
      do {
        this.refreshPending = false;
        this.lastCheck = this.clock();
        try {
          await this.readLocal();
        } catch {
          if (this.stopped) return;
          this.snapshot = { ...this.snapshot, localStale: true, kind: this.snapshot.root ? "repo" : "error" };
          this.changed();
        }
      } while (this.refreshPending && !this.stopped);
    } finally {
      this.refreshPromise = null;
    }
  }

  private async readLocal(): Promise<void> {
    const signal = this.controller.signal;
    const rootResult = await this.runner(this.cwd, ["rev-parse", "--show-toplevel"], signal);
    if (this.stopped) return;
    if (rootResult.killed || rootResult.code !== 0) {
      // Only a definitive result should discard the last known repository and upstream.
      if (rootResult.killed || !/not a git repository|must be run in a work tree/i.test(rootResult.stderr)) {
        throw new Error("Git work tree unavailable");
      }
      this.setTarget("cached");
      this.snapshot = { ...emptyGit(this.cwd), kind: "not-repo" };
      this.changed();
      return;
    }
    const root = rootResult.stdout.replace(/[\r\n]+$/, "");
    // A fetch finishing during this read only makes the next comparison fresh.
    const freshAtRead = this.target?.state === "fresh";
    const result = await this.runner(
      root,
      ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
      signal,
    );
    if (this.stopped) return;
    if (result.code !== 0 || result.killed) throw new Error("Git status unavailable");
    const status = parseStatus(result.stdout);
    const upstream = await this.resolveUpstream(root, status);
    if (this.stopped) return;
    const remoteState = this.setTarget(upstream, freshAtRead);
    this.snapshot = {
      ...status,
      kind: "repo",
      root,
      repo: basename(root),
      localStale: false,
      remoteState,
    };
    // A pending branch change can make this mapping obsolete. Let the next read decide.
    if (!this.refreshPending && typeof upstream !== "string") this.maybeFetch();
    this.changed();
  }

  private async resolveUpstream(root: string, { branch, upstream }: GitStatus): Promise<UpstreamLookup> {
    if (!upstream) return "cached";
    const ref = await this.runner(
      root,
      ["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", `refs/heads/${branch}`],
      this.controller.signal,
    );
    if (ref.code !== 0 || ref.killed) {
      const previous = this.snapshot;
      const unchanged = previous.root === root && previous.branch === branch && previous.upstream === upstream;
      return unchanged ? "unverified" : "stale";
    }
    const [remote, source, destination] = ref.stdout.replace(/\r?\n$/, "").split("\0");
    if (!remote || !source?.startsWith("refs/") || !destination?.startsWith("refs/")) return "stale";
    if (remote === ".") return "fresh";
    if (!this.fetchEnabled) return "cached";
    if (!destination.startsWith("refs/remotes/")) return "stale";
    return { key: JSON.stringify([root, branch, remote, source, destination]), root, remote, source, destination };
  }

  private setTarget(upstream: UpstreamLookup, freshAtRead = false): RemoteState {
    if (upstream === "unverified") return "stale";
    if (typeof upstream !== "string" && this.target?.key === upstream.key) {
      const { state } = this.target;
      return state === "fresh" && !freshAtRead ? "cached" : state;
    }
    this.fetchController?.abort();
    if (typeof upstream === "string") {
      this.target = null;
      return upstream;
    }
    this.target = { ...upstream, state: "cached", nextFetch: 0, failures: 0 };
    return "cached";
  }

  private maybeFetch(): void {
    const target = this.target;
    if (this.stopped || !target || this.fetchPromise || this.clock() < target.nextFetch) return;
    this.fetchController = new AbortController();
    const signal = this.fetchController.signal;
    target.state = target.failures ? "stale" : "fetching";
    this.snapshot = { ...this.snapshot, remoteState: target.state };
    this.fetchPromise = this.fetchUpstream(target, signal).finally(() => {
      this.fetchPromise = null;
      this.fetchController = null;
      void this.refresh(true);
    });
  }

  private async fetchUpstream(target: FetchTarget, signal: AbortSignal): Promise<void> {
    let ok = false;
    try {
      const result = await this.runner(target.root, fetchArgs(target), signal, FETCH_TIMEOUT_MS);
      ok = result.code === 0 && !result.killed;
    } catch {
      // Preserve cached comparison on failure.
    }
    if (this.stopped || signal.aborted || this.target !== target) return;
    target.failures = ok ? 0 : target.failures + 1;
    target.nextFetch = this.clock() + (ok ? FETCH_INTERVAL_MS : fetchBackoff(target.failures));
    target.state = ok ? "fresh" : "stale";
    this.snapshot = { ...this.snapshot, remoteState: ok ? "cached" : "stale" };
    this.changed();
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.controller.abort();
    this.fetchController?.abort();
    this.disposePromise = Promise.allSettled([this.refreshPromise, this.fetchPromise]).then(() => {});
    return this.disposePromise;
  }
}
