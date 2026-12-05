import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildIndex, persistIndex } from "../src/indexer.js";
import type * as ManagedArtifacts from "../src/managed-artifacts.js";
import { statusQuery } from "../src/queries.js";
import type { CodexaIndex } from "../src/types.js";

const indexReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/managed-artifacts.js", async (importOriginal) => {
  const original = await importOriginal<typeof ManagedArtifacts>();
  return {
    ...original,
    readManagedArtifactText: async (...args: Parameters<typeof original.readManagedArtifactText>) => {
      if (args[1].at(-1) === "index.json") indexReads.count += 1;
      return original.readManagedArtifactText(...args);
    }
  };
});

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
});

describe("index artifact serialization", () => {
  it("writes index.json and facts.ndjson exactly as the JSON serializer would", async () => {
    const repo = await createRepo("codexa-artifact-bytes-");
    const built = await buildIndex({ repoRoot: repo, writeArtifacts: false });
    const symbol = { ...built.symbols[0], name: "naïve ✓ 😀   \ud800", optional: undefined };
    // Members out of the usual order, with values JSON leaves out or cannot write.
    const index = {
      files: built.files,
      ...built,
      symbols: [...built.symbols, symbol],
      parserErrors: [],
      extra: { kept: 1, dropped: undefined },
      dropped: undefined,
      callback: () => undefined
    } as unknown as CodexaIndex;
    const outputDir = path.join(repo, ".codex", "bytes");

    await persistIndex(index, outputDir);

    expect(await readFile(path.join(outputDir, "index.json"), "utf8")).toBe(`${JSON.stringify(index)}\n`);
    const facts = [index.snapshot, ...index.files, ...index.symbols, ...index.usageSites, ...index.imports, ...index.testEdges];
    facts.push(...index.graphEdges, ...index.workflows, ...index.modules, ...index.risks, ...index.parserErrors);
    expect(await readFile(path.join(outputDir, "facts.ndjson"), "utf8")).toBe(facts.map((fact) => `${JSON.stringify(fact)}\n`).join(""));

    const record = JSON.parse(await readFile(path.join(outputDir, "index-identity.json"), "utf8"));
    const indexStat = await stat(path.join(outputDir, "index.json"));
    expect(record).toEqual({
      schemaVersion: 1,
      indexSchemaVersion: 1,
      index: { bytes: indexStat.size, mtimeMs: indexStat.mtimeMs, ino: indexStat.ino },
      snapshot: JSON.parse(JSON.stringify(index.snapshot)),
      freshness: JSON.parse(JSON.stringify(index.freshness))
    });
  });
});

describe("index identity record", () => {
  it("answers status without reading index.json", async () => {
    const repo = await createRepo("codexa-identity-record-");
    await buildIndex({ repoRoot: repo });

    indexReads.count = 0;
    const status = await statusQuery(repo, { recover: false });
    expect(status.freshness).toMatchObject({ stale: false, missing: false });
    expect(indexReads.count).toBe(0);
  });

  it("falls back to index.json after a same-size edit and still detects the identity mismatch", async () => {
    const repo = await createRepo("codexa-identity-record-edit-");
    await buildIndex({ repoRoot: repo });
    const indexPath = path.join(repo, ".codex/codebase/index.json");
    const before = await readFile(indexPath, "utf8");
    const index = JSON.parse(before) as CodexaIndex;
    const snapshotId = index.snapshot.snapshotId;
    index.snapshot.snapshotId = `${snapshotId.slice(0, -1)}${snapshotId.endsWith("0") ? "1" : "0"}`;
    const after = `${JSON.stringify(index)}\n`;
    expect(after.length).toBe(before.length);
    await writeFile(indexPath, after, "utf8");

    indexReads.count = 0;
    const status = await statusQuery(repo, { recover: false });
    expect(indexReads.count).toBe(1);
    expect(status.freshness).toMatchObject({ stale: true, reason: "snapshot-id-mismatch" });
  });

  it("reads index.json when the record is missing or unusable", async () => {
    const repo = await createRepo("codexa-identity-record-fallback-");
    await buildIndex({ repoRoot: repo });
    const recordPath = path.join(repo, ".codex/codebase/index-identity.json");
    const record = JSON.parse(await readFile(recordPath, "utf8"));

    const variants = [
      undefined,
      "{ corrupt",
      JSON.stringify({ ...record, schemaVersion: 2 }),
      JSON.stringify({ ...record, index: { bytes: 0 } }),
      // An index.json this build cannot load must not be reported fresh from the record.
      JSON.stringify({ ...record, indexSchemaVersion: 2 }),
      JSON.stringify({ ...record, indexSchemaVersion: undefined })
    ];
    for (const contents of variants) {
      await rm(recordPath, { force: true });
      if (contents !== undefined) await writeFile(recordPath, contents, "utf8");
      indexReads.count = 0;
      const status = await statusQuery(repo, { recover: false });
      expect(indexReads.count).toBe(1);
      expect(status.freshness).toMatchObject({ stale: false, missing: false });
    }
  });

  it("reports a corrupt index.json as missing even when the record is intact", async () => {
    const repo = await createRepo("codexa-identity-record-corrupt-");
    await buildIndex({ repoRoot: repo });
    await writeFile(path.join(repo, ".codex/codebase/index.json"), "{ corrupt index\n", "utf8");

    const status = await statusQuery(repo, { recover: false });
    expect(status.freshness).toMatchObject({ stale: true, missing: true });
  });
});

async function createRepo(prefix: string): Promise<string> {
  const repo = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(repo);
  execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "src/value.ts"), "export function identityValue(): number {\n  return 1;\n}\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=Codexa", "-c", "user.email=codexa@example.invalid", "commit", "-m", "fixture"], {
    cwd: repo,
    stdio: "ignore"
  });
  return repo;
}
