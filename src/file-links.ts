import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Marked, type Token, type Tokens } from "@earendil-works/pi-tui";

const markdown = new Marked();
const bareFilenames = new Set(["LICENSE", "LICENCE", "README", "Makefile", "Dockerfile", "CHANGELOG", "COPYING"]);
const locationSuffix = /(?::\d+(?::\d+)?(?<range>-\d+(?::\d+)?)?|#L\d+(?:-L\d+)?)$/;

type ToHref = (path: string) => string | undefined;
const nativeHref: ToHref = (path) => pathToFileURL(path).href;

// Pi 1.11 added file resolution after Markdown transforms. The hook exposes no resolver.
function hasNativeFileLinks(version: string): boolean {
  const [major, minor] = version.split(".", 2).map(Number);
  return major > 1 || (major === 1 && minor >= 11 && !version.startsWith("1.11.0-"));
}

// Windows Terminal opens the URL on Windows, not inside the distro. wslpath
// knows the actual drive mounts as well as the distro's local UNC share.
const wslHref: ToHref = (absolute) => {
  if (absolute.includes("\\")) return; // A literal Linux backslash isn't a Windows separator.
  const path = execFileSync("/usr/bin/wslpath", ["-w", absolute], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 500,
  }).replace(/\r?\n$/, "");
  if (!/^(?:[a-z]:\\|\\\\(?:wsl\.localhost|wsl\$)\\)/i.test(path)) return;
  return pathToFileURL(path, { windows: true }).href;
};

// Reuse successful wslpath conversions across redraws. fileHref still checks the file on every render.
export function cacheWslHrefs(convert: ToHref, limit = 512): ToHref {
  const urls = new Map<string, string>();
  return (absolute) => {
    const cached = urls.get(absolute);
    if (cached) return cached;
    const href = convert(absolute);
    if (href) {
      if (urls.size >= limit) urls.delete(urls.keys().next().value!);
      urls.set(absolute, href);
    }
    return href;
  };
}

function fileHref(path: string, cwd: string, toHref: ToHref): string | undefined {
  const drivePath = /^[a-z]:[\\/]/i.test(path);
  if (
    !path ||
    /[\x00-\x1f\x7f]/.test(path) ||
    /^[\\/]{2}/.test(path) ||
    (drivePath && process.platform !== "win32") ||
    (drivePath ? path.slice(2) : path).includes(":")
  )
    return;

  const absolute = /^~[\\/]/.test(path) ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
  if (/^[\\/]{2}/.test(absolute)) return;
  try {
    if (statSync(absolute, { throwIfNoEntry: false })?.isFile()) return toHref(absolute);
  } catch {
    // An inaccessible or invalid path is still ordinary reply text.
  }
}

function fileResolver(cwd: string, toHref: ToHref) {
  const checked = new Map<string, string | undefined>();
  function lookup(path: string) {
    if (!checked.has(path)) checked.set(path, fileHref(path, cwd, toHref));
    return checked.get(path);
  }
  return (candidate: string, preferPi = false) => {
    const suffix = locationSuffix.exec(candidate);
    // Pi strips #L anchors even when the suffix belongs to the filename.
    if (suffix?.[0].startsWith("#")) {
      const exact = lookup(candidate);
      if (exact) return exact;
    }
    // Leave standard Markdown targets intact for Pi, including its Show link URLs setting.
    if (preferPi && !suffix?.groups?.range) return;
    return lookup(suffix ? candidate.slice(0, suffix.index) : candidate);
  };
}

// Only ordinary prose needs the filename heuristic. A code span can name any file.
function prosePath(word: string): string | undefined {
  const label = word.replace(/[.:]+$/, "");
  const path = label.replace(locationSuffix, "");
  if (!/[.\\/]/.test(path) && !bareFilenames.has(path)) return;
  if (/^(?:[a-z]:[\\/])?[\p{L}\p{M}\p{N}_.~+@/\\-]+$/iu.test(path)) return label;
}

// Replace just a simple Markdown destination, keeping the original label and title.
function linkDestination(raw: string, destination: string, target: ToHref): string {
  if (destination.startsWith("#")) return raw;
  const match = /^(\[[\s\S]*\]\(\s*)(<[^>\n]+>|[^()\s]+)([\s\S]*\))$/.exec(raw);
  if (!match) return raw;
  const [, prefix, path, suffix] = match;
  if (path !== destination && path !== `<${destination}>`) return raw;
  const href = target(destination);
  return href ? `${prefix}<${href}>${suffix}` : raw;
}

// Marked removes quote markers and indentation from the bodies of multiline blocks.
// Restore each prefix only if the body matches the original line for line.
function restorePrefixes(raw: string, body: string, linked: string): string {
  if (linked === body) return raw;
  const lines = raw.split("\n");
  const before = body.split("\n");
  const after = linked.split("\n");
  if (before.length !== after.length) return raw;
  for (const [i, line] of before.entries()) {
    if (!lines[i]?.endsWith(line)) return raw;
    lines[i] = lines[i].slice(0, lines[i].length - line.length) + after[i];
  }
  return lines.join("\n");
}

interface LinkOptions {
  piVersion?: string;
  windowsHref?: ToHref;
}

export function linkLocalFiles(
  source: string,
  cwd: string,
  { piVersion = VERSION, windowsHref }: LinkOptions = {},
): string {
  const target = fileResolver(cwd, windowsHref ?? nativeHref);
  const preferPi = !windowsHref && hasNativeFileLinks(piVersion);
  const markdownTarget: ToHref = (path) => target(path, preferPi);
  function link(label: string, path: string): string {
    const href = target(path);
    return href ? `[${label}](<${href}>)` : label;
  }

  // Edit only the original source spans. Never reserialize the reply (lists,
  // indentation, reference definitions, etc. must survive the display hook).
  function rewrite(raw: string, tokens: Token[]): string {
    let output = "";
    let cursor = 0;
    for (const token of tokens) {
      const start = raw.indexOf(token.raw, cursor);
      if (start < 0) return raw;
      output += raw.slice(cursor, start) + render(token);
      cursor = start + token.raw.length;
    }
    return output + raw.slice(cursor);
  }

  function render(token: Token): string {
    const { raw } = token;
    switch (token.type) {
      case "codespan":
        return link(raw, token.text);
      case "text":
        if (token.tokens) return rewrite(raw, token.tokens);
        // Take complete words, not a filename-looking substring of a URL or path.
        return raw.replace(/[^\s,;!?()"'`<>|，。；：！？、（）“”‘’]+/gu, (word) => {
          const path = prosePath(word);
          return path ? link(path, path) + word.slice(path.length) : word;
        });
      case "link":
        return linkDestination(raw, token.href, markdownTarget);
      case "table": {
        const { header, rows } = token as Tokens.Table;
        return rewrite(
          raw,
          [header, ...rows].flat().map(({ text, tokens }) => ({ type: "paragraph", raw: text, tokens })),
        );
      }
      case "list":
        return rewrite(raw, token.items);
      case "blockquote":
      case "list_item": {
        const { text, tokens = [] } = token;
        if (raw.includes(text)) return rewrite(raw, tokens);
        // Child spans include any task checkbox that Marked omitted from text.
        const body = tokens.map((child) => child.raw).join("");
        if (!body.endsWith(text)) return raw;
        return restorePrefixes(raw, body, tokens.map(render).join(""));
      }
      case "paragraph":
      case "heading":
      case "strong":
      case "em":
      case "del":
        return rewrite(raw, token.tokens ?? []);
      default:
        // In particular, leave images, definitions and code blocks alone.
        return raw;
    }
  }

  const normalized = source.replace(/\r\n?/g, "\n"); // Marked uses LF internally.
  const result = rewrite(normalized, markdown.lexer(normalized));
  if (result === normalized) return source;
  if (source === normalized) return result;
  const endings = source.matchAll(/\r\n?|\n/g);
  return result.replace(/\n/g, () => endings.next().value![0]);
}

export default function fileLinks(pi: ExtensionAPI) {
  let windowsHref: ToHref | undefined;
  let cwd: string | undefined;
  pi.on("session_start", (_event, ctx) => {
    cwd = ctx.mode === "tui" ? ctx.cwd : undefined;
    windowsHref =
      cwd && process.platform === "linux" && process.env.WSL_DISTRO_NAME && process.env.WT_SESSION
        ? cacheWslHrefs(wslHref)
        : undefined;
  });
  pi.registerMarkdownTransformer(
    (source, { isStreaming }) =>
      cwd && !isStreaming && getCapabilities().hyperlinks ? linkLocalFiles(source, cwd, { windowsHref }) : source,
    { messageTypes: ["assistant"] },
  );
}
