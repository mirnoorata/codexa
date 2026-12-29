// Exercise the shipped file outside the checkout, with no JS interpreter,
// project dependencies, IC compiler, or ripgrep on the child PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expandedQueryTerms } from "../src/retrieval";
import { createRetrievalQueryMatcher } from "../src/retrieval/query-matcher";
import { foldForIc } from "../src/retrieval/helpers";
import { version } from "../package.json";

const native = require("./build/retrieval.node");
const normalize = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const values = ["", "aA", "APIClient", "src/dependency-path.ts", "getToken", "tokenizer", "http2Server",
  "testToken", "a\0B", "Kelvin", "İstanbul", "🚀Graph", "old-test", "aB".repeat(65536)];
let seed = 17;
const alphabet = "abcXYZ_. -/098éK";
for (let i = 0; i < 1200; i++) {
  let value = "";
  for (let j = 0; j < i % 64; j++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    value += alphabet[(seed >>> 16) % alphabet.length];
  }
  values.push(value);
}
for (const value of values) assert.equal(native.normalize(foldForIc(value)), normalize(value));
for (const query of ["", "APIClient", "getToken", "src/dependency path", "token status", "Kelvin", "XYZ", "graph adapter workflow test"]) {
  const terms = expandedQueryTerms(query);
  const matcher = createRetrievalQueryMatcher(query, terms);
  for (const value of values) {
    assert.equal(native.score(foldForIc(value), normalize(query), terms.join(" ")), matcher.score(value));
  }
}
for (let i = 1; i <= 100; i++) {
  const expected = Math.log(1 + (100 - i + 0.5) / (i + 0.5)) * ((i * 2.2) / (i + 1.2 * (1 - 0.72 + 0.72 * (i / 30))));
  assert.ok(Math.abs(native.bm25(i, i, 100, i, 30) - expected) < 1e-12);
  assert.equal(native.reciprocal(2.8, i), (2.8 * 100) / (60 + i + 1));
}
const unit = new Float64Array([1, 0]);
assert.equal(native.similarity(unit, new Float64Array([3, 4])), 0.6);
assert.equal(native.similarity(unit, new Float64Array([0, 0])), 0);
assert.throws(() => native.similarity(unit, new Float32Array(2)));
assert.throws(() => native.similarity(unit, new Float64Array(1)));
assert.throws(() => native.normalize(null));
assert.throws(() => native.score("no terms"));
console.log("Instacalc normalization, matching and scoring passed");

const root = mkdtempSync(join(tmpdir(), "codexa ic-"));
const bin = join(root, "bin");
const exe = join(bin, "codexa");
const repo = join(root, "fixture");
const env = { HOME: root, PATH: bin, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1" };
const run = (...args: string[]) => execFileSync(exe, args, { env, cwd: repo, stdio: "pipe", encoding: "utf8", timeout: 30000 });
const read = (path: string) => readFileSync(join(repo, path), "utf8");
try {
  mkdirSync(bin);
  mkdirSync(repo);
  symlinkSync(Bun.which("git")!, join(bin, "git"));
  copyFileSync(join(import.meta.dir, "build/codexa"), exe);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env });
  git("init", "-q");
  for (const [file, text] of Object.entries({
    "tokens.ts": "export function getToken() { return 'fixture'; }",
    "main.ts": 'import { getToken } from "./tokens"; console.log(getToken());',
    "view.tsx": "export const view = () => <div>Hello</div>;",
    "example.py": "def get_token():\n    return 1\n",
    "lib.ic": "double_it(n: i32) -> i32 = { n + n }",
    "app.ic": '@use "lib.ic"\n// pretend() -> i32 = { 0 }\nmain() -> i32 = { double_it(2) }'
  })) writeFileSync(join(repo, file), text + "\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  assert.equal(run("--version").trim(), version);
  const commands = [...run("--help").matchAll(/^  ([a-z][a-z-]*)/gm)].map(match => match[1]);
  assert.ok(commands.length >= 40);
  for (const command of commands) assert.match(run(command, "--help"), /Usage:/);
  run("init", ".", "--cursor", "--claude");
  const hooks = read(".codex/hooks.json");
  run("init", ".", "--cursor", "--claude");
  assert.equal(read(".codex/hooks.json"), hooks);
  assert.ok(hooks.includes(exe));
  for (const file of [".mcp.json", ".cursor/mcp.json"]) {
    assert.match(read(file), /"command": "codexa"/);
  }
  const start = JSON.parse(run("session-start", ".", "--strict", "--json"));
  assert.equal(start.config.command, exe);
  assert.equal(start.index.parserErrorCount, 0);
  const index = JSON.parse(read(".codex/codebase/index.json"));
  for (const name of ["getToken", "view", "get_token", "main", "double_it"]) {
    assert.ok(index.symbols.some(s => s.name === name), name);
  }
  assert.ok(!index.symbols.some(s => s.name === "pretend"));
  assert.ok(index.imports.some(e => e.path === "app.ic" && e.resolvedPath === "lib.ic"));
  assert.match(run("search", ".", "--query", "getToken"), /tokens\.ts/);
  assert.match(run("callers", ".", "--file", "tokens.ts"), /main\.ts/);
  assert.match(run("dependency-path", ".", "--from-file", "main.ts", "--to-file", "tokens.ts"), /CALLS: main.*call getToken/);
  assert.match(run("brief", ".", "--task", "change getToken"), /tokens\.ts/);
  assert.match(run("doctor", ".", "--json"), /Instacalc/);
  assert.throws(() => run("search", "."), /required option/);
  const client = new Client({ name: "standalone-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: exe, args: ["serve", repo], env, cwd: repo }));
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(t => t.name).sort(), ["capabilities", "change_plan", "search"]);
    const result = await client.callTool({ name: "search", arguments: { query: "getToken" } });
    assert.ok(!result.isError);
    const detail = result.content.find(item => item.type === "resource_link");
    assert.ok(detail);
    const resource = await client.readResource({ uri: detail.uri });
    assert.match(JSON.stringify(resource.contents), /tokens\.ts/);
  } finally {
    await client.close();
  }
  console.log(`Standalone verified with Git-only PATH, ${commands.length} command help screens, index, hooks, graph, retrieval and MCP`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
