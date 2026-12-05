import { promises as fs } from "node:fs";
import path from "node:path";
import { isGitTrackedAsync } from "../init-portability.js";
import {
  ensureManagedArtifactDirectory,
  readManagedArtifactText,
  removeManagedArtifactFile,
  type ManagedArtifactDirectory,
  writeManagedArtifactPieces
} from "../managed-artifacts.js";
import type { ParseResult } from "../types.js";

// A header line, then one line per source file, sorted by path. Entries store
// parse results with empty snapshot fields and a clean file, so the line of an
// unchanged file is the same on every run and is copied instead of serialized.
const PARSE_CACHE_HEADER = JSON.stringify({ version: "parse-cache-v2-lines-20261205" });
const PARSE_CACHE_DIR = [".codex", "cache"];
const PARSE_CACHE_NAME = "codexa-parse-cache.ndjson";
const PARSE_CACHE_PATH = [...PARSE_CACHE_DIR, PARSE_CACHE_NAME].join("/");
// Earlier versions wrote the whole cache as one JSON document under this name.
const LEGACY_PARSE_CACHE_NAME = "codexa-parse-cache.json";
// Match the index reader's bounded headroom so large monorepos retain their
// incremental parse benefit without accepting unbounded local cache input.
const MAX_PARSE_CACHE_BYTES = 512 * 1024 * 1024;

export interface CachedParse {
  contentHash: string;
  sizeBytes: number;
  /** The stored result, with empty snapshot fields and a clean file. */
  result: ParseResult;
  line: string;
}

export interface LoadedParseCache {
  entries: Map<string, CachedParse>;
  /** Whether writing back exactly these entries would reproduce the file. */
  canonical: boolean;
}

/** The cache lines for the next run, by path. */
export type NextParseCache = Map<string, string>;

export function emptyParseCache(): LoadedParseCache {
  return { entries: new Map(), canonical: false };
}

/** Serializes a fresh parse result. Call it before later stages can change the result. */
export function parseCacheLine(filePath: string, contentHash: string, sizeBytes: number, result: ParseResult): string {
  const stored = rebaseParseResult(result, { relativePath: filePath, dirty: false, sizeBytes, snapshotId: "", indexedAt: "" });
  return JSON.stringify({ path: filePath, contentHash, sizeBytes, result: stored });
}

export function rebaseParseResult(
  result: ParseResult,
  input: { relativePath: string; dirty: boolean; sizeBytes: number; snapshotId: string; indexedAt: string }
): ParseResult {
  const rebase = <T extends { snapshotId: string; indexedAt: string }>(fact: T): T => ({
    ...fact,
    snapshotId: input.snapshotId,
    indexedAt: input.indexedAt
  });
  return {
    file: {
      ...rebase(result.file),
      path: input.relativePath,
      dirty: input.dirty,
      sizeBytes: input.sizeBytes
    },
    symbols: result.symbols.map(rebase),
    usageSites: result.usageSites.map(rebase),
    imports: result.imports.map(rebase),
    testEdges: result.testEdges.map(rebase),
    risks: result.risks.map(rebase),
    parserErrors: result.parserErrors.map(rebase)
  };
}

export async function loadParseCache(repoRoot: string): Promise<LoadedParseCache> {
  try {
    if (!(await canUseParseCache(repoRoot))) return emptyParseCache();
    const lines = (await readManagedArtifactText(repoRoot, PARSE_CACHE_PATH.split("/"), MAX_PARSE_CACHE_BYTES)).split("\n");
    if (lines[0] !== PARSE_CACHE_HEADER) return emptyParseCache();
    let canonical = lines.at(-1) === "";
    const entries = new Map<string, CachedParse>();
    const duplicates = new Set<string>();
    let previousPath = "";
    for (const line of lines.slice(1, canonical ? -1 : undefined)) {
      const entry = parseCacheEntry(line);
      if (!entry) {
        canonical = false;
        continue;
      }
      // A path listed twice was not written by Codexa; trust neither copy.
      if (duplicates.has(entry.path) || entries.has(entry.path)) {
        duplicates.add(entry.path);
        entries.delete(entry.path);
        canonical = false;
        continue;
      }
      if (entry.path <= previousPath) canonical = false;
      previousPath = entry.path;
      entries.set(entry.path, entry.cached);
    }
    return { entries, canonical };
  } catch {
    // Missing or corrupt caches are safe to ignore; Codexa can always rebuild from source.
    return emptyParseCache();
  }
}

export async function writeParseCache(repoRoot: string, loaded: LoadedParseCache, next: NextParseCache): Promise<void> {
  if (!(await canUseParseCache(repoRoot))) return;
  const cacheDirectory = await ensureManagedArtifactDirectory(repoRoot, path.join(repoRoot, ...PARSE_CACHE_DIR));
  if (!sameEntries(loaded, next)) {
    const paths = [...next.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    await writeManagedArtifactPieces(cacheDirectory, PARSE_CACHE_NAME, cacheFilePieces(paths, next));
  }
  await removeLegacyParseCache(repoRoot, cacheDirectory);
}

function* cacheFilePieces(paths: string[], next: NextParseCache): Generator<string> {
  yield `${PARSE_CACHE_HEADER}\n`;
  for (const filePath of paths) yield `${next.get(filePath)}\n`;
}

function sameEntries(loaded: LoadedParseCache, next: NextParseCache): boolean {
  if (!loaded.canonical || loaded.entries.size !== next.size) return false;
  for (const [filePath, line] of next) {
    if (loaded.entries.get(filePath)?.line !== line) return false;
  }
  return true;
}

async function removeLegacyParseCache(repoRoot: string, cacheDirectory: ManagedArtifactDirectory): Promise<void> {
  const legacyPath = [...PARSE_CACHE_DIR, LEGACY_PARSE_CACHE_NAME].join("/");
  try {
    // Usually long gone: look before spending a git process on it.
    await fs.lstat(path.join(cacheDirectory.directory, LEGACY_PARSE_CACHE_NAME));
    // Never delete a cache file that the repository tracks.
    if (await isGitTrackedAsync(repoRoot, legacyPath)) return;
    await removeManagedArtifactFile(cacheDirectory, LEGACY_PARSE_CACHE_NAME);
  } catch {
    // The legacy file is unused; leaving it in place is harmless.
  }
}

async function canUseParseCache(repoRoot: string): Promise<boolean> {
  try {
    // Parse results are executable-quality derived facts. A repository author
    // can force-add ignored files, so only Codexa's untracked local cache is a
    // trusted optimization; tracked cache data must never become index input.
    return !(await isGitTrackedAsync(repoRoot, PARSE_CACHE_PATH));
  } catch {
    // Cache provenance is optional. If Git cannot prove the path is untracked,
    // fail closed on reuse/write and perform the authoritative source parse.
    return false;
  }
}

function parseCacheEntry(line: string): { path: string; cached: CachedParse } | undefined {
  try {
    const entry = JSON.parse(line) as { path?: unknown; contentHash?: unknown; sizeBytes?: unknown; result?: unknown };
    if (
      typeof entry.path !== "string" ||
      !entry.path ||
      typeof entry.contentHash !== "string" ||
      !entry.contentHash ||
      typeof entry.sizeBytes !== "number" ||
      !isParseResult(entry.result) ||
      !parseResultMatchesPath(entry.result, entry.path)
    ) {
      return undefined;
    }
    return { path: entry.path, cached: { contentHash: entry.contentHash, sizeBytes: entry.sizeBytes, result: entry.result, line } };
  } catch {
    return undefined;
  }
}

function isParseResult(value: unknown): value is ParseResult {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<ParseResult>;
  return (
    Boolean(record.file && typeof record.file === "object" && typeof record.file.path === "string") &&
    Array.isArray(record.symbols) &&
    Array.isArray(record.usageSites) &&
    Array.isArray(record.imports) &&
    Array.isArray(record.testEdges) &&
    Array.isArray(record.risks) &&
    Array.isArray(record.parserErrors)
  );
}

function parseResultMatchesPath(result: ParseResult, filePath: string): boolean {
  return (
    result.file.path === filePath &&
    result.symbols.every((fact) => fact.path === filePath) &&
    result.usageSites.every((fact) => fact.path === filePath) &&
    result.imports.every((fact) => fact.path === filePath) &&
    result.testEdges.every((fact) => fact.path === filePath) &&
    result.risks.every((fact) => fact.path === filePath) &&
    result.parserErrors.every((fact) => fact.path === filePath)
  );
}
