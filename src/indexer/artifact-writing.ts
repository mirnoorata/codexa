import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { writeArtifacts } from "../artifacts.js";
import {
  ensureManagedArtifactDirectory,
  requireManagedArtifactDirectory,
  writeManagedArtifactPieces,
  writeManagedArtifactText
} from "../managed-artifacts.js";
import type { CodexaIndex } from "../types.js";
import { INDEX_IDENTITY_ARTIFACT, indexFileFingerprint, type IndexIdentityRecord } from "./identity-record.js";

const CODEBASE_RELATIVE_DIR = path.join(".codex", "codebase");

// The fact arrays of an index, in facts.ndjson order after the snapshot.
const FACT_ARRAY_KEYS = [
  "files",
  "symbols",
  "usageSites",
  "imports",
  "testEdges",
  "graphEdges",
  "workflows",
  "modules",
  "risks",
  "parserErrors"
] as const satisfies ReadonlyArray<keyof CodexaIndex>;

type FactArrayKey = (typeof FACT_ARRAY_KEYS)[number];
type SerializedFacts = { snapshot: string } & Record<FactArrayKey, string[]>;

export async function persistIndex(index: CodexaIndex, outputDir: string): Promise<void> {
  const output = await ensureManagedArtifactDirectory(index.snapshot.repoRoot, outputDir);
  await ensureManagedArtifactDirectory(index.snapshot.repoRoot, path.join(output.directory, "modules"));
  // index.json and facts.ndjson hold the same facts. Serializing each once and
  // writing both files from those strings halves the JSON work of a reindex.
  const facts = serializeFacts(index);
  await writeManagedArtifactPieces(output, "index.json", indexJsonPieces(index, facts));
  await writeManagedArtifactText(output, "freshness.json", `${JSON.stringify(index.freshness, null, 2)}\n`);
  const identity: IndexIdentityRecord = {
    schemaVersion: 1,
    indexSchemaVersion: index.schemaVersion,
    index: indexFileFingerprint(await fs.lstat(path.join(output.directory, "index.json"))),
    snapshot: index.snapshot,
    freshness: index.freshness
  };
  await writeManagedArtifactText(output, INDEX_IDENTITY_ARTIFACT, `${JSON.stringify(identity)}\n`);
  await writeManagedArtifactPieces(output, "facts.ndjson", factsNdjsonPieces(facts));
}

function serializeFacts(index: CodexaIndex): SerializedFacts {
  const serialized = { snapshot: JSON.stringify(index.snapshot) } as SerializedFacts;
  for (const key of FACT_ARRAY_KEYS) {
    // JSON.stringify writes null for an array element it cannot represent.
    serialized[key] = index[key].map((fact) => JSON.stringify(fact) ?? "null");
  }
  return serialized;
}

/** Yields exactly `JSON.stringify(index)` and a newline, reusing serialized facts. */
function* indexJsonPieces(index: CodexaIndex, facts: SerializedFacts): Generator<string> {
  const factKeys = new Set<string>(FACT_ARRAY_KEYS);
  let separator = "{";
  for (const [key, value] of Object.entries(index)) {
    const strings = factKeys.has(key) && Array.isArray(value) ? facts[key as FactArrayKey] : undefined;
    // Like JSON.stringify, leave out members whose value has no JSON form.
    const member = strings ? undefined : key === "snapshot" ? facts.snapshot : (JSON.stringify(value) as string | undefined);
    if (!strings && member === undefined) continue;
    yield `${separator}${JSON.stringify(key)}:`;
    separator = ",";
    if (!strings) {
      yield member!;
      continue;
    }
    yield "[";
    for (let position = 0; position < strings.length; position += 1) {
      yield position === 0 ? strings[position] : `,${strings[position]}`;
    }
    yield "]";
  }
  yield separator === "{" ? "{}\n" : "}\n";
}

function* factsNdjsonPieces(facts: SerializedFacts): Generator<string> {
  yield `${facts.snapshot}\n`;
  for (const key of FACT_ARRAY_KEYS) {
    for (const fact of facts[key]) yield `${fact}\n`;
  }
}

export async function writeIndexBundle(index: CodexaIndex, outputDir: string): Promise<void> {
  const repoRoot = path.resolve(index.snapshot.repoRoot);
  const expectedOutputDir = path.join(repoRoot, CODEBASE_RELATIVE_DIR);
  if (path.resolve(outputDir) !== expectedOutputDir) {
    throw new Error(`Codexa index output must use the managed repository path: ${expectedOutputDir}`);
  }
  const parent = await ensureManagedArtifactDirectory(repoRoot, path.dirname(expectedOutputDir));
  const existingOutput = await fs.lstat(path.join(parent.directory, "codebase")).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (existingOutput) {
    await requireManagedArtifactDirectory(repoRoot, expectedOutputDir);
  }
  const tempDir = await fs.mkdtemp(path.join(parent.directory, ".codebase.tmp-"));
  await requireManagedArtifactDirectory(repoRoot, tempDir);
  const backupDir = path.join(parent.directory, `.codebase.backup-${process.pid}-${randomUUID()}`);
  try {
    await persistIndex(index, tempDir);
    await writeArtifacts(index, tempDir);
    if (await pathExists(expectedOutputDir)) {
      await requireManagedArtifactDirectory(repoRoot, expectedOutputDir);
      await fs.rename(expectedOutputDir, backupDir);
      await requireManagedArtifactDirectory(repoRoot, backupDir);
    }
    await requireManagedArtifactDirectory(repoRoot, tempDir);
    await fs.rename(tempDir, expectedOutputDir);
    await requireManagedArtifactDirectory(repoRoot, expectedOutputDir);
    await fs.rm(backupDir, { recursive: true, force: true });
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    if (!(await pathExists(expectedOutputDir)) && (await pathExists(backupDir))) {
      await requireManagedArtifactDirectory(repoRoot, backupDir)
        .then(() => fs.rename(backupDir, expectedOutputDir))
        .catch(() => undefined);
    }
    throw error;
  }
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.lstat(candidate);
    return true;
  } catch {
    return false;
  }
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}
