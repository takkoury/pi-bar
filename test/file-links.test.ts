import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext, MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme, setCapabilityOverrides } from "@earendil-works/pi-tui";
import register, { cacheWslHrefs, linkLocalFiles } from "../src/file-links.ts";

function project(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-bar-links-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"));
  for (const path of ["README.md", "LICENSE", "src/foo.ts", "src/说明 #1 (50%).md"]) writeFileSync(join(cwd, path), "");
  return { cwd, href: (path: string) => pathToFileURL(join(cwd, path)).href };
}

test("local files resolve against the session cwd; only the displayed label includes line/column", (t) => {
  const { cwd, href } = project(t);
  const absolute = join(cwd, "src", "foo.ts");
  const source = `- **README.md**，LICENSE。\r\n- src/foo.ts:12:3, \`${absolute}\`\n\nfoo.ts src missing.md`;
  assert.equal(
    linkLocalFiles(source, cwd),
    `- **[README.md](<${href("README.md")}>)**，[LICENSE](<${href("LICENSE")}>)。\r\n- [src/foo.ts:12:3](<${href("src/foo.ts")}>)` +
      `, [\`${absolute}\`](<${href("src/foo.ts")}>)\n\nfoo.ts src missing.md`,
  );
});

test("line ranges and GitHub line anchors keep their labels and link to the local file", (t) => {
  const { cwd, href } = project(t);
  const name = "src/foo.ts";
  const source = "见 src/foo.ts:12-17，`src/foo.ts:12:5-17:8`、src/foo.ts#L12、[实现](src/foo.ts#L12-L17)。";
  const link = (label: string) => `[${label}](<${href(name)}>)`;
  const linked = linkLocalFiles(source, cwd);
  assert.equal(
    linked,
    `见 ${link("src/foo.ts:12-17")}，${link("`src/foo.ts:12:5-17:8`")}、${link("src/foo.ts#L12")}、${link("实现")}。`,
  );
  assert.equal(linkLocalFiles(linked, cwd), linked);
  const untouched = "src/foo.ts#intro missing.ts:1-3 [外部](https://example.org/src/foo.ts#L12) [页内](#L12)";
  assert.equal(linkLocalFiles(untouched, cwd), untouched);
});

test("an existing filename ending in #L12 wins over the line anchor", (t) => {
  const { cwd, href } = project(t);
  for (const name of ["src/foo.ts#L12", "#L12"]) {
    writeFileSync(join(cwd, name), "");
    assert.equal(linkLocalFiles(`\`${name}\` [页内](#L12)`, cwd), `[\`${name}\`](<${href(name)}>) [页内](#L12)`);
  }
});

test("bare prose performs no file probes; explicit paths and quoted extensionless names still work", (t) => {
  const { cwd, href } = project(t);
  writeFileSync(join(cwd, "tool"), "");
  const stat = t.mock.method(fs, "statSync");
  syncBuiltinESMExports();
  try {
    const prose = "These are eight distinct ordinary words without paths. 这里没有路径。";
    assert.equal(linkLocalFiles(prose, cwd), prose);
    assert.equal(stat.mock.callCount(), 0);
    assert.equal(
      linkLocalFiles("tool `tool` LICENSE:2 LICENSE:8:4", cwd),
      `tool [\`tool\`](<${href("tool")}>) [LICENSE:2](<${href("LICENSE")}>) [LICENSE:8:4](<${href("LICENSE")}>)`,
    );
    assert.equal(stat.mock.callCount(), 2);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test("WSL redraws retry failed conversions, reuse absolute paths and recheck deleted files", (t) => {
  const { cwd, href } = project(t);
  let calls = 0;
  const convert = cacheWslHrefs((path) => (++calls === 1 ? undefined : pathToFileURL(path).href));
  const render = (label: string) => linkLocalFiles(label, cwd, convert);
  assert.equal(render("README.md"), "README.md");
  assert.equal(render("README.md"), `[README.md](<${href("README.md")}>)`);
  assert.equal(render("./README.md:2"), `[./README.md:2](<${href("README.md")}>)`);
  rmSync(join(cwd, "README.md"));
  assert.equal(render("README.md"), "README.md");
  assert.equal(calls, 2);
});

test("WSL conversion cache evicts the oldest path at capacity", () => {
  let calls = 0;
  const convert = cacheWslHrefs((path) => `file://${path}/${++calls}`, 2);
  assert.equal(convert("/a"), "file:///a/1");
  assert.equal(convert("/b"), "file:///b/2");
  assert.equal(convert("/c"), "file:///c/3");
  assert.equal(convert("/b"), "file:///b/2");
  assert.equal(convert("/a"), "file:///a/4");
});

test("multiline quotes and lists preserve prefixes, line endings and fenced code", (t) => {
  const { cwd, href } = project(t);
  const block = (first: string, second: string) =>
    `> - [x] ${first}\r\n>   ${second}\r>\n>   ~~~\n>   README.md\n>   ~~~`;
  const linked = linkLocalFiles(block("README.md", "src/foo.ts:8"), cwd);
  assert.equal(linked, block(`[README.md](<${href("README.md")}>)`, `[src/foo.ts:8](<${href("src/foo.ts")}>)`));
  assert.equal(linkLocalFiles(linked, cwd), linked);
});

test("protects links, images, definitions, remote paths and code blocks from nested links", (t) => {
  const { cwd } = project(t);
  const source = [
    "[README.md](https://example.org/README.md) ![README.md](README.md)",
    "[README.md][docs] <https://example.org/README.md>",
    "",
    "[docs]: https://example.org/README.md",
    "",
    "~~~ts",
    "README.md",
    "~~~",
    "",
    "    README.md",
    "",
    "`//server/share/file` `https://example.org/README.md` `cat README.md`",
  ].join("\n");
  assert.equal(linkLocalFiles(source, cwd), source);
});

test("Pi renders encoded local OSC 8 links without exposing URLs or changing labels", (t) => {
  const { cwd, href } = project(t);
  const name = "src/说明 #1 (50%).md";
  const theme = new Proxy({} as MarkdownTheme, { get: () => (text: string) => text });
  setCapabilityOverrides({ hyperlinks: true });
  t.after(() => setCapabilityOverrides({}));
  for (const [source, label, path] of [
    ["| File |\n| --- |\n| `" + name + "` |", name, name],
    ['[the source](src/foo.ts "title")', "the source", "src/foo.ts"],
  ]) {
    const transformed = linkLocalFiles(source, cwd);
    assert.equal(linkLocalFiles(transformed, cwd), transformed);
    const lines = new Markdown(transformed, 0, 0, theme).render(140);
    assert.ok(lines.some((line) => line.includes(`\x1b]8;;${href(path)}\x1b\\${label}\x1b]8;;\x1b\\`)));
  }
});

test("entry registers only an assistant display hook and falls back without hyperlinks", (t) => {
  const { cwd, href } = project(t);
  let start!: (event: unknown, ctx: Pick<ExtensionContext, "mode" | "cwd">) => void;
  let transform!: MarkdownTransformer;
  register({
    on(name: string, handler: typeof start) {
      assert.equal(name, "session_start");
      start = handler;
    },
    registerMarkdownTransformer(fn: MarkdownTransformer, options: unknown) {
      assert.deepEqual(options, { messageTypes: ["assistant"] });
      transform = fn;
    },
  } as unknown as ExtensionAPI);
  const apply = (isStreaming: boolean) =>
    transform("README.md", { isStreaming, messageType: "assistant", availableWidth: 80 });
  start({}, { mode: "tui", cwd });
  setCapabilityOverrides({ hyperlinks: false });
  t.after(() => setCapabilityOverrides({}));
  assert.equal(apply(false), "README.md");
  setCapabilityOverrides({ hyperlinks: true });
  assert.equal(apply(true), "README.md");
  if (process.platform === "linux" && process.env.WSL_DISTRO_NAME && process.env.WT_SESSION) {
    const uri = /^\[README\.md\]\(<(file:\/\/[^>]+)>\)$/.exec(apply(false))?.[1];
    assert.ok(uri);
    const windowsPath = fileURLToPath(uri, { windows: true });
    assert.equal(
      execFileSync("/usr/bin/wslpath", ["-u", windowsPath], { encoding: "utf8" }).trimEnd(),
      join(cwd, "README.md"),
    );
  } else {
    assert.equal(apply(false), `[README.md](<${href("README.md")}>)`);
  }
  start({}, { mode: "rpc", cwd });
  assert.equal(apply(false), "README.md");
});
