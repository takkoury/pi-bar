import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getMarkdownTheme,
  initTheme,
  type MarkdownTransformer,
} from "@earendil-works/pi-coding-agent";
import {
  getOsc8LinkAtColumn,
  Markdown,
  setCapabilityOverrides,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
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
  const source = "见 src/foo.ts:12-17，`src/foo.ts:12:5-17:8`、src/foo.ts#L12、[实现](src/foo.ts:12-17)。";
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

test("Pi 1.11+ receives ordinary Markdown destinations verbatim, without extra file checks", (t) => {
  const { cwd } = project(t);
  const source = '[说明](README.md) [位置](src/foo.ts:12:3 "title") [空格](<src/说明 #1 (50%).md>) [缺失](missing.ts)';
  const stat = t.mock.method(fs, "statSync");
  syncBuiltinESMExports();
  try {
    for (const piVersion of ["1.11.0", "1.12.0", "2.0.0"]) {
      assert.equal(linkLocalFiles(source, cwd, { piVersion }), source);
    }
    assert.equal(stat.mock.callCount(), 0);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test("native links and pi-bar enhancements coexist in one reply", (t) => {
  const { cwd, href } = project(t);
  const url = href("src/foo.ts");
  const native = "[实现](src/foo.ts#L12-L17) [入口](src/foo.ts:12)";
  const source = `${native} [范围](src/foo.ts:12:5-17:8 "title") src/foo.ts \`src/foo.ts\``;
  const result = linkLocalFiles(source, cwd, { piVersion: "1.11.0" });
  assert.equal(result, `${native} [范围](<${url}> "title") [src/foo.ts](<${url}>) [\`src/foo.ts\`](<${url}>)`);
  assert.equal(linkLocalFiles(result, cwd, { piVersion: "1.11.0" }), result);
});

test("older Pi and Windows Terminal under WSL still need explicit file URLs", (t) => {
  const { cwd, href } = project(t);
  const source = '[说明](src/foo.ts "title") [实现](src/foo.ts#L12-L17) [位置](src/foo.ts:12:3)';
  const expected = (url: string) => `[说明](<${url}> "title") [实现](<${url}>) [位置](<${url}>)`;
  for (const piVersion of ["1.9.1", "1.10.0", "1.11.0-rc.1", "0.0.0"]) {
    assert.equal(linkLocalFiles(source, cwd, { piVersion }), expected(href("src/foo.ts")));
  }
  const windowsHref = () => "file:///D:/project/src/foo.ts";
  assert.equal(linkLocalFiles(source, cwd, { piVersion: "1.12.0", windowsHref }), expected(windowsHref()));
});

test("an existing filename ending in #L12 wins over the line anchor", (t) => {
  const { cwd, href } = project(t);
  for (const name of ["src/foo.ts#L12", "#L12"]) {
    writeFileSync(join(cwd, name), "");
    assert.equal(linkLocalFiles(`\`${name}\` [页内](#L12)`, cwd), `[\`${name}\`](<${href(name)}>) [页内](#L12)`);
  }
  assert.equal(
    linkLocalFiles("[文件](src/foo.ts#L12)", cwd, { piVersion: "1.11.0" }),
    `[文件](<${href("src/foo.ts#L12")}>)`,
  );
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
  const render = (label: string) => linkLocalFiles(label, cwd, { windowsHref: convert });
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
  initTheme("dark");
  const theme = getMarkdownTheme();
  setCapabilityOverrides({ hyperlinks: true });
  t.after(() => setCapabilityOverrides({}));
  for (const [source, label, path] of [
    ["| File |\n| --- |\n| `" + name + "` |", name, name],
    ['[the source](src/foo.ts:12-17 "title")', "the source", "src/foo.ts"],
  ]) {
    const transformed = linkLocalFiles(source, cwd);
    assert.equal(linkLocalFiles(transformed, cwd), transformed);
    const lines = new Markdown(transformed, 0, 0, theme).render(140);
    const text = lines.map(stripTerminalSequences);
    assert.doesNotMatch(text.join("\n"), /file:\/\//);
    const row = text.findIndex((line) => line.includes(label));
    assert.ok(row >= 0);
    const column = visibleWidth(text[row].split(label)[0]);
    assert.equal(getOsc8LinkAtColumn(lines[row], column), href(path));
    assert.equal(getOsc8LinkAtColumn(lines[row], column + visibleWidth(label)), undefined);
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
  const apply = (isStreaming: boolean, source = "README.md") =>
    transform(source, { isStreaming, messageType: "assistant", availableWidth: 80 });
  start({}, { mode: "tui", cwd });
  setCapabilityOverrides({ hyperlinks: false });
  t.after(() => setCapabilityOverrides({}));
  assert.equal(apply(false), "README.md");
  setCapabilityOverrides({ hyperlinks: true });
  assert.equal(apply(true), "README.md");
  if (process.platform === "linux" && process.env.WSL_DISTRO_NAME && process.env.WT_SESSION) {
    const uri = /^\[README\.md\]\(<(file:\/\/[^>]+)>\)$/.exec(apply(false))?.[1];
    assert.ok(uri);
    assert.equal(apply(false, "[说明](README.md:5)"), `[说明](<${uri}>)`);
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
