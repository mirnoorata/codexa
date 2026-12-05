import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildIndex } from "../src/indexer.js";
import type * as InitPortability from "../src/init-portability.js";
import type { CodexaIndex } from "../src/types.js";
import { formatParseCacheFile, PARSE_CACHE_RELATIVE_PATH, readParseCacheFile } from "./helpers/parse-cache-file.js";

const legacyChecks = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/init-portability.js", async (importOriginal) => {
  const original = await importOriginal<typeof InitPortability>();
  return {
    ...original,
    isGitTrackedAsync: async (...args: Parameters<typeof original.isGitTrackedAsync>) => {
      if (args[1].endsWith("codexa-parse-cache.json")) legacyChecks.count += 1;
      return original.isGitTrackedAsync(...args);
    }
  };
});

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
});

describe("parse cache", () => {
  it("keeps unchanged entries byte for byte and skips the write when nothing changed", async () => {
    const repo = await createRepo("codexa-parse-cache-lines-");
    const cachePath = path.join(repo, PARSE_CACHE_RELATIVE_PATH);
    await buildIndex({ repoRoot: repo });
    const first = await cacheLines(cachePath);
    expect([...first.keys()]).toEqual(["src/a.ts", "src/b.ts", "src/c.py"]);
    expect(first.get("src/a.ts")).not.toContain(path.basename(repo));

    const before = await stat(cachePath);
    await buildIndex({ repoRoot: repo });
    const after = await stat(cachePath);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);

    await writeFile(path.join(repo, "src/a.ts"), "export function alpha(): number {\n  return 2;\n}\n", "utf8");
    await buildIndex({ repoRoot: repo });
    const edited = await cacheLines(cachePath);
    expect(edited.get("src/a.ts")).not.toBe(first.get("src/a.ts"));
    expect(edited.get("src/b.ts")).toBe(first.get("src/b.ts"));
    expect(edited.get("src/c.py")).toBe(first.get("src/c.py"));
  });

  it("builds the same index from cached entries as from source, dirty files included", async () => {
    const repo = await createRepo("codexa-parse-cache-dirty-");
    await buildIndex({ repoRoot: repo });
    await writeFile(path.join(repo, "src/b.ts"), "import { alpha } from \"./a\";\nexport const beta = alpha() + 2;\n", "utf8");
    await buildIndex({ repoRoot: repo });

    const warm = await buildIndex({ repoRoot: repo });
    await rm(path.join(repo, ".codex/cache"), { recursive: true });
    const cold = await buildIndex({ repoRoot: repo });

    expect(warm.files.find((file) => file.path === "src/b.ts")?.dirty).toBe(true);
    expect(comparable(warm)).toEqual(comparable(cold));
  });

  it("drops only unreadable entries and distrusts a path listed twice", async () => {
    const repo = await createRepo("codexa-parse-cache-damaged-");
    const cachePath = path.join(repo, PARSE_CACHE_RELATIVE_PATH);
    await buildIndex({ repoRoot: repo });
    const cache = await readParseCacheFile(cachePath);
    const poisoned = structuredClone(cache.entries["src/a.ts"]);
    poisoned.result.symbols[0].name = "DUPLICATE_POISON";
    poisoned.result.symbols[0].qualifiedName = "DUPLICATE_POISON";
    const lines = formatParseCacheFile(cache).split("\n");
    lines.splice(2, 0, "{ not json", JSON.stringify(poisoned));
    await writeFile(cachePath, lines.join("\n"), "utf8");

    const index = await buildIndex({ repoRoot: repo });

    expect(index.symbols.some((symbol) => symbol.name === "DUPLICATE_POISON")).toBe(false);
    expect(index.symbols.some((symbol) => symbol.name === "alpha")).toBe(true);
    expect(await readFile(cachePath, "utf8")).toBe(formatParseCacheFile(cache));
  });

  it("removes an untracked cache from earlier versions but keeps a tracked one", async () => {
    const untracked = await createRepo("codexa-parse-cache-legacy-");
    legacyChecks.count = 0;
    await buildIndex({ repoRoot: untracked });
    // No legacy file, so no git process is spent asking whether it is tracked.
    expect(legacyChecks.count).toBe(0);
    await writeFile(path.join(untracked, "src/a.ts"), "export function alpha(): number {\n  return 3;\n}\n", "utf8");

    const legacyPath = path.join(untracked, ".codex/cache/codexa-parse-cache.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, "{\"version\":\"parse-cache-v1\",\"entries\":{}}\n", "utf8");
    await buildIndex({ repoRoot: untracked });
    await expect(stat(legacyPath)).rejects.toMatchObject({ code: "ENOENT" });

    const tracked = await createRepo("codexa-parse-cache-legacy-tracked-");
    const trackedLegacyPath = path.join(tracked, ".codex/cache/codexa-parse-cache.json");
    await mkdir(path.dirname(trackedLegacyPath), { recursive: true });
    await writeFile(trackedLegacyPath, "tracked legacy cache\n", "utf8");
    git(tracked, "add", "-f", ".codex/cache/codexa-parse-cache.json");
    await buildIndex({ repoRoot: tracked });
    expect(await readFile(trackedLegacyPath, "utf8")).toBe("tracked legacy cache\n");
  });
});

async function cacheLines(cachePath: string): Promise<Map<string, string>> {
  const lines = (await readFile(cachePath, "utf8")).split("\n").filter(Boolean).slice(1);
  return new Map(lines.map((line) => [(JSON.parse(line) as { path: string }).path, line]));
}

function comparable(index: CodexaIndex): string {
  const { snapshot: _snapshot, freshness: _freshness, ...facts } = index;
  return JSON.stringify(facts, (key, value) => (key === "snapshotId" || key === "indexedAt" ? undefined : value));
}

async function createRepo(prefix: string): Promise<string> {
  const repo = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(repo);
  git(repo, "init");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "src/a.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf8");
  await writeFile(path.join(repo, "src/b.ts"), "import { alpha } from \"./a\";\nexport const beta = alpha() + 1;\n", "utf8");
  await writeFile(path.join(repo, "src/c.py"), "def gamma():\n    return 3\n", "utf8");
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=Codexa", "-c", "user.email=codexa@example.invalid", "commit", "-m", "fixture");
  return repo;
}

function git(repo: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}
