import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIndex } from "../src/indexer.js";
import { dependentFiles, loadTypeScriptSemanticCache, type TypeScriptSemanticCacheEntry } from "../src/semantic/typescript-cache.js";
import type { CodexaIndex } from "../src/types.js";

const CACHE = ".codex/cache/codexa-ts-semantic-cache.json";
const REUSED = "reused-marker";
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const leaves = Object.fromEntries(
  Array.from({ length: 12 }, (_, index) => [`src/leaf-${index}.ts`, `export function leaf${index}(value: number): number {\n  return value + ${index};\n}\n`])
);

const baseFiles: Record<string, string> = {
  ".gitignore": ".codex/\n",
  "package.json": '{ "name": "fixture", "type": "module" }\n',
  "tsconfig.json": '{ "compilerOptions": { "strict": true, "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext" } }\n',
  "src/model.ts": [
    "export interface User {",
    "  id: string;",
    "  name: string;",
    "}",
    "",
    "export function makeUser(id: string): User {",
    '  return { id, name: "user" };',
    "}",
    "",
    "export class Store {",
    "  users: User[] = [];",
    "  add(user: User): void {",
    "    this.users.push(user);",
    "  }",
    "}",
    ""
  ].join("\n"),
  "src/service.ts": [
    'import { makeUser, Store, type User } from "./model.js";',
    "",
    "export function register(store: Store, id: string): User {",
    "  const user = makeUser(id);",
    "  store.add(user);",
    "  return user;",
    "}",
    ""
  ].join("\n"),
  "src/index.ts": 'export { register } from "./service.js";\nexport * from "./model.js";\n',
  "src/app.ts": [
    'import { register, Store } from "./index.js";',
    'import { helper } from "./helpers.js";',
    "",
    "const store = new Store();",
    'export const first = register(store, "a");',
    "export const doubled = helper(2);",
    "export function names(): string[] {",
    "  return store.users.map((user) => user.name);",
    "}",
    ""
  ].join("\n"),
  "src/helpers.js": "export function helper(value) {\n  return value * 2;\n}\n",
  "src/globals.d.ts": "declare global {\n  interface AppConfig {\n    mode: string;\n  }\n}\nexport {};\n",
  "src/config.ts": "export function mode(config: AppConfig): string {\n  return config.mode;\n}\n",
  ...leaves
};

async function createRepo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexa-ts-incremental-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  for (const [relativePath, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, relativePath)), { recursive: true });
    await writeFile(path.join(repo, relativePath), text, "utf8");
  }
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Codexa", "-c", "user.email=codexa@example.invalid", "commit", "-qm", "fixture");
  return repo;
}

function git(repo: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}

async function edit(repo: string, relativePath: string, change: (text: string) => string): Promise<void> {
  const file = path.join(repo, relativePath);
  const text = await readFile(file, "utf8");
  const changed = change(text);
  expect(changed, `edit of ${relativePath} must change it`).not.toBe(text);
  await writeFile(file, changed, "utf8");
}

async function readCache(repo: string): Promise<{ version: string; environment: string; entries: Record<string, TypeScriptSemanticCacheEntry> }> {
  return JSON.parse(await readFile(path.join(repo, CACHE), "utf8"));
}

/** The index without per-run snapshot identity, for comparing two builds. */
function comparable(index: CodexaIndex): string {
  const { snapshot: _snapshot, freshness: _freshness, ...rest } = index;
  return JSON.stringify(rest, (key, value) => (key === "snapshotId" || key === "indexedAt" ? undefined : value));
}

interface Scenario {
  name: string;
  /** Files the edit touches; their cached signatures stay real. */
  touched: string[];
  apply: (repo: string) => Promise<void>;
  /** Files reanalyzed by the incremental run, or "all" when it must fall back. */
  analyzed: string[] | "all";
}

async function replay(repo: string, warmCache: string, scenario: Scenario): Promise<void> {
  git(repo, "checkout", "-q", "--", ".");
  git(repo, "clean", "-fdq", "--", "src");
  // Mark every untouched entry: a mark that survives the run was reused.
  const cache = JSON.parse(warmCache) as Awaited<ReturnType<typeof readCache>>;
  for (const [filePath, entry] of Object.entries(cache.entries)) {
    if (!scenario.touched.includes(filePath)) entry.signature = REUSED;
  }
  await writeFile(path.join(repo, CACHE), JSON.stringify(cache), "utf8");
  await scenario.apply(repo);

  const incremental = await buildIndex({ repoRoot: repo });
  const after = await readCache(repo);
  const analyzed = Object.entries(after.entries)
    .filter(([, entry]) => entry.signature !== REUSED)
    .map(([filePath]) => filePath)
    .sort();
  if (scenario.analyzed === "all") {
    expect(analyzed, scenario.name).toEqual(Object.keys(after.entries).sort());
  } else {
    expect(analyzed, scenario.name).toEqual([...scenario.analyzed].sort());
  }

  await rm(path.join(repo, CACHE));
  const full = await buildIndex({ repoRoot: repo });
  expect(comparable(incremental), scenario.name).toBe(comparable(full));
}

describe("incremental TypeScript semantic analysis", () => {
  let repo: string;
  let warmCache: string;

  beforeAll(async () => {
    repo = await createRepo(baseFiles);
    await buildIndex({ repoRoot: repo });
    warmCache = await readFile(path.join(repo, CACHE), "utf8");
  });

  const scenarios: Scenario[] = [
    {
      name: "a typed body edit that shifts later declarations",
      touched: ["src/model.ts"],
      apply: (repo) => edit(repo, "src/model.ts", (text) => text.replace('  return { id, name: "user" };', '  const name = "user";\n\n\n  return { id, name };')),
      analyzed: ["src/model.ts"]
    },
    {
      name: "a comment-only edit",
      touched: ["src/model.ts"],
      apply: (repo) => edit(repo, "src/model.ts", (text) => `// The user model.\n\n${text}`),
      analyzed: ["src/model.ts"]
    },
    {
      name: "a member rename that changes the signature",
      touched: ["src/model.ts"],
      apply: (repo) => edit(repo, "src/model.ts", (text) => text.replace("  add(user: User): void {", "  insert(user: User): void {")),
      analyzed: ["src/app.ts", "src/index.ts", "src/model.ts", "src/service.ts"]
    },
    {
      name: "a re-export chain change",
      touched: ["src/index.ts"],
      apply: (repo) => edit(repo, "src/index.ts", (text) => text.replace('export * from "./model.js";\n', 'export { Store } from "./model.js";\n')),
      analyzed: ["src/app.ts", "src/index.ts"]
    },
    {
      name: "a JavaScript body edit, which changes its signature",
      touched: ["src/helpers.js"],
      apply: (repo) => edit(repo, "src/helpers.js", (text) => text.replace("value * 2", "value * 3")),
      analyzed: ["src/app.ts", "src/helpers.js"]
    },
    {
      name: "a global declaration change",
      touched: ["src/globals.d.ts"],
      apply: (repo) => edit(repo, "src/globals.d.ts", (text) => text.replace("    mode: string;", "    mode: string;\n    debug: boolean;")),
      analyzed: "all"
    },
    {
      name: "an added file",
      touched: [],
      apply: (repo) => writeFile(path.join(repo, "src/extra.ts"), 'import { makeUser } from "./model.js";\nexport const extra = makeUser("x");\n', "utf8"),
      analyzed: "all"
    },
    {
      name: "a deleted file",
      touched: [],
      apply: (repo) => rm(path.join(repo, "src/config.ts")),
      analyzed: "all"
    },
    {
      name: "a compiler option change",
      touched: [],
      apply: (repo) => edit(repo, "tsconfig.json", (text) => text.replace('"strict": true', '"strict": false')),
      analyzed: "all"
    }
  ];

  for (const scenario of scenarios) {
    it(`matches a full pass after ${scenario.name}`, async () => {
      await replay(repo, warmCache, scenario);
    });
  }

  it("reuses every entry when nothing changed", async () => {
    await replay(repo, warmCache, { name: "no change", touched: [], apply: async () => {}, analyzed: [] });
  });

  it("writes the cache exactly as the JSON serializer would", () => {
    expect(warmCache).toBe(`${JSON.stringify(JSON.parse(warmCache))}\n`);
  });
});

describe("incremental analysis with a module augmentation", () => {
  let repo: string;
  let warmCache: string;

  beforeAll(async () => {
    repo = await createRepo({
      ...baseFiles,
      "src/augment.ts": 'import "./model.js";\n\ndeclare module "./model.js" {\n  interface User {\n    email?: string;\n  }\n}\n'
    });
    await buildIndex({ repoRoot: repo });
    warmCache = await readFile(path.join(repo, CACHE), "utf8");
  });

  it("stays incremental for a body edit in the augmented module", async () => {
    await replay(repo, warmCache, {
      name: "augmented body edit",
      touched: ["src/model.ts"],
      apply: (repo) => edit(repo, "src/model.ts", (text) => text.replace('name: "user"', 'name: "person"')),
      analyzed: ["src/model.ts"]
    });
  });

  it("falls back when a signature change reaches the augmentation", async () => {
    await replay(repo, warmCache, {
      name: "augmented signature edit",
      touched: ["src/model.ts"],
      apply: (repo) => edit(repo, "src/model.ts", (text) => text.replace("  name: string;", "  name: string;\n  age: number;")),
      analyzed: "all"
    });
  });
});

describe("an edit that only moves a line break", () => {
  it("reanalyzes dependents when the line break changes the parse", async () => {
    const repo = await createRepo({
      ...baseFiles,
      "src/factory.ts": [
        "export class Widget {",
        "  run(): string {",
        '    return "run";',
        "  }",
        "}",
        "export function make() {",
        "  return new Widget();",
        "}",
        ""
      ].join("\n"),
      "src/use.ts": 'import { make } from "./factory.js";\n\nexport const result = make().run();\n'
    });
    await buildIndex({ repoRoot: repo });
    const warmCache = await readFile(path.join(repo, CACHE), "utf8");
    await replay(repo, warmCache, {
      name: "a return split from its value",
      touched: ["src/factory.ts"],
      apply: (repo) => edit(repo, "src/factory.ts", (text) => text.replace("  return new Widget();", "  return\n    new Widget();")),
      analyzed: ["src/factory.ts", "src/use.ts"]
    });
  });
});

describe("inputs outside the analyzed files", () => {
  async function warmRepo(files: Record<string, string>): Promise<{ repo: string; warmCache: string }> {
    const repo = await createRepo(files);
    await buildIndex({ repoRoot: repo });
    return { repo, warmCache: await readFile(path.join(repo, CACHE), "utf8") };
  }

  it("reanalyzes every file after dependencies are installed or the lockfile changes", async () => {
    const { repo, warmCache } = await warmRepo(baseFiles);
    await replay(repo, warmCache, {
      name: "an install",
      touched: [],
      apply: async (repo) => {
        await mkdir(path.join(repo, "node_modules"), { recursive: true });
        await writeFile(path.join(repo, "node_modules/.package-lock.json"), '{ "lockfileVersion": 3 }\n', "utf8");
      },
      analyzed: "all"
    });
    const installed = await readFile(path.join(repo, CACHE), "utf8");
    await replay(repo, installed, {
      name: "a lockfile change",
      touched: [],
      apply: (repo) => writeFile(path.join(repo, "package-lock.json"), '{ "lockfileVersion": 3, "packages": {} }\n', "utf8"),
      analyzed: "all"
    });
  });

  it("follows an over-size file that analyzed files import", async () => {
    const padding = `// ${"x".repeat(1020)}\n`.repeat(2100);
    const { repo, warmCache } = await warmRepo({
      ...baseFiles,
      "src/big.ts": `${padding}export class Big {\n  run(): number {\n    return 1;\n  }\n}\n`,
      "src/consumer.ts": 'import { Big } from "./big.js";\n\nexport const ran = new Big().run();\n'
    });
    await replay(repo, warmCache, {
      name: "an over-size file edit",
      touched: [],
      apply: (repo) => edit(repo, "src/big.ts", (text) => `// regenerated\n${text}`),
      analyzed: "all"
    });
  });

  it("follows JSON modules that analyzed files import, and only those", async () => {
    const runner = [
      'import settings from "./settings.json";',
      "",
      "export class A {",
      "  run(): string {",
      '    return "a";',
      "  }",
      "}",
      "export class B {",
      "  run(): string {",
      '    return "b";',
      "  }",
      "}",
      "export function pick(config: { mode: string }): A;",
      "export function pick(config: { count: number }): B;",
      "export function pick(config: object): A | B {",
      '  return "mode" in config ? new A() : new B();',
      "}",
      "export const ran = pick(settings).run();",
      ""
    ].join("\n");
    const { repo, warmCache } = await warmRepo({
      ...baseFiles,
      "tsconfig.json": '{ "compilerOptions": { "strict": true, "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "resolveJsonModule": true } }\n',
      "src/settings.json": '{ "mode": "a" }\n',
      "src/fixture.json": '{ "unused": true }\n',
      "src/runner.ts": runner
    });
    await replay(repo, warmCache, {
      name: "an edit to an imported JSON module",
      touched: [],
      apply: (repo) => writeFile(path.join(repo, "src/settings.json"), '{ "count": 1 }\n', "utf8"),
      analyzed: "all"
    });
    await replay(repo, warmCache, {
      name: "an edit to JSON that nothing imports",
      touched: [],
      apply: (repo) => writeFile(path.join(repo, "src/fixture.json"), '{ "unused": false }\n', "utf8"),
      analyzed: []
    });
  });

  it("does not reuse a compiler program whose imported files changed since", async () => {
    const repo = await createRepo(baseFiles);
    await buildIndex({ repoRoot: repo });
    const original = await readFile(path.join(repo, "src/service.ts"), "utf8");
    const bodyEdit = (blankLines: number) => original.replace("  store.add(user);", `${"\n".repeat(blankLines)}  store.add(user);`);
    await writeFile(path.join(repo, "src/service.ts"), bodyEdit(1), "utf8");
    await buildIndex({ repoRoot: repo });
    await writeFile(path.join(repo, "src/service.ts"), bodyEdit(2), "utf8");
    await buildIndex({ repoRoot: repo });
    await edit(repo, "src/model.ts", (text) => text.replace('  return { id, name: "user" };', '  const name = "user";\n\n\n  return { id, name };'));
    await buildIndex({ repoRoot: repo });
    // Back to a service text whose program was built while model.ts was older.
    await writeFile(path.join(repo, "src/service.ts"), bodyEdit(1), "utf8");
    const incremental = await buildIndex({ repoRoot: repo });

    await rm(path.join(repo, CACHE));
    expect(comparable(incremental)).toBe(comparable(await buildIndex({ repoRoot: repo })));
  });
});

describe("TypeScript semantic cache trust", () => {
  async function poisonedRepo(): Promise<{ repo: string; poison: string }> {
    const repo = await createRepo(baseFiles);
    await buildIndex({ repoRoot: repo });
    const cache = await readCache(repo);
    const target = cache.entries["src/service.ts"].ops.symbols.find((op) => op.op === "symbol");
    expect(target).toBeDefined();
    if (target?.op === "symbol") {
      target.info = { ...target.info, name: "CACHE_POISON", qualifiedName: "CACHE_POISON" };
    }
    return { repo, poison: JSON.stringify(cache) };
  }

  it("neither imports nor overwrites a force-tracked cache", async () => {
    const { repo, poison } = await poisonedRepo();
    await writeFile(path.join(repo, CACHE), poison, "utf8");
    git(repo, "add", "-f", CACHE);
    const index = await buildIndex({ repoRoot: repo });
    expect(index.symbols.some((symbol) => symbol.name === "CACHE_POISON")).toBe(false);
    expect(await readFile(path.join(repo, CACHE), "utf8")).toBe(poison);
    expect(await loadTypeScriptSemanticCache(repo)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("does not import a cache through a redirected cache directory", async () => {
    const { repo, poison } = await poisonedRepo();
    const outside = await mkdtemp(path.join(os.tmpdir(), "codexa-ts-incremental-outside-"));
    roots.push(outside);
    await writeFile(path.join(outside, path.basename(CACHE)), poison, "utf8");
    await rm(path.join(repo, ".codex/cache"), { recursive: true });
    await symlink(outside, path.join(repo, ".codex/cache"), "dir");
    const index = await buildIndex({ repoRoot: repo, writeArtifacts: false });
    expect(index.symbols.some((symbol) => symbol.name === "CACHE_POISON")).toBe(false);
  });

  it("ignores corrupt caches and malformed entries", async () => {
    const repo = await createRepo(baseFiles);
    await mkdir(path.join(repo, ".codex/cache"), { recursive: true });
    await writeFile(path.join(repo, CACHE), "{ not json", "utf8");
    expect(await loadTypeScriptSemanticCache(repo)).toBeUndefined();
    await buildIndex({ repoRoot: repo });
    const cache = await readCache(repo);
    cache.entries["src/app.ts"] = { ...cache.entries["src/app.ts"], ops: { ...cache.entries["src/app.ts"].ops, path: "src/other.ts" } };
    await writeFile(path.join(repo, CACHE), JSON.stringify(cache), "utf8");
    const loaded = await loadTypeScriptSemanticCache(repo);
    expect(Object.keys(loaded?.entries ?? {})).not.toContain("src/app.ts");
    expect(Object.keys(loaded?.entries ?? {})).toContain("src/model.ts");
  });

  it("drops entries with malformed operations instead of failing the index", async () => {
    const repo = await createRepo(baseFiles);
    const full = await buildIndex({ repoRoot: repo });
    const cache = await readCache(repo);
    const malformed: unknown[] = [
      { op: "symbol", path: "src/model.ts" },
      { op: "symbol", path: "src/model.ts", info: { name: "x", qualifiedName: "x", kind: "function", exported: true }, range: { startLine: 1 } },
      { op: "default-export", range: null, symbolKind: "function" },
      { op: "mark-exported", ref: "0" },
      { op: "unknown" }
    ];
    for (const [index, op] of malformed.entries()) {
      const broken = JSON.parse(JSON.stringify(cache)) as typeof cache;
      (broken.entries["src/app.ts"].ops.symbols as unknown[]).unshift(op);
      (broken.entries["src/service.ts"].ops.edges as unknown[]).unshift({ op: "usage", range: { startLine: 1, endLine: 1, startByte: 0, endByte: 1 }, target: index });
      await writeFile(path.join(repo, CACHE), JSON.stringify(broken), "utf8");
      const loaded = await loadTypeScriptSemanticCache(repo);
      expect(Object.keys(loaded?.entries ?? {}), JSON.stringify(op)).not.toContain("src/app.ts");
      expect(Object.keys(loaded?.entries ?? {})).not.toContain("src/service.ts");
      expect(Object.keys(loaded?.entries ?? {})).toContain("src/model.ts");
      expect(comparable(await buildIndex({ repoRoot: repo }))).toBe(comparable(full));
    }
  });
});

describe("dependentFiles", () => {
  const entry = (dependencies: string[]): TypeScriptSemanticCacheEntry => ({
    contentHash: "",
    signature: "",
    global: false,
    dependencies,
    ops: { path: "", symbols: [], edges: [] }
  });

  it("follows dependencies transitively and includes a source only on a cycle", () => {
    const entries = { a: entry([]), b: entry(["a"]), c: entry(["b"]), d: entry([]), e: entry(["f"]), f: entry(["e"]) };
    expect([...dependentFiles(entries, ["a"])].sort()).toEqual(["b", "c"]);
    expect([...dependentFiles(entries, ["e"])].sort()).toEqual(["e", "f"]);
    expect([...dependentFiles(entries, ["d"])]).toEqual([]);
  });
});
