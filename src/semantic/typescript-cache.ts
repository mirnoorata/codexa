import { isGitTrackedAsync } from "../init-portability.js";
import { ensureManagedArtifactDirectory, readManagedArtifactText, writeManagedArtifactPieces } from "../managed-artifacts.js";
import path from "node:path";
import type { EdgePhaseOp, FileSemanticOps, SymbolInfo, SymbolPhaseOp } from "./typescript-ops.js";

/**
 * Persisted per-file TypeScript semantic results. Each entry holds the file's
 * recorded analysis operations together with what decides whether they are
 * still valid: the file's content hash, its semantic signature, whether it
 * affects global scope, and the repository files it depends on.
 */
export const TS_SEMANTIC_CACHE_VERSION = "ts-semantic-cache-v2";
const TS_SEMANTIC_CACHE_SEGMENTS = [".codex", "cache", "codexa-ts-semantic-cache.json"];
const MAX_TS_SEMANTIC_CACHE_BYTES = 512 * 1024 * 1024;

/** Above this share of reanalyzed files a full pass costs about the same. */
export const MAX_INCREMENTAL_SHARE = 0.3;

export interface TypeScriptSemanticCacheEntry {
  contentHash: string;
  signature: string;
  global: boolean;
  dependencies: string[];
  ops: FileSemanticOps;
}

export interface TypeScriptSemanticCache {
  version: string;
  /** Compiler version, project configurations and the indexed file set. */
  environment: string;
  entries: Record<string, TypeScriptSemanticCacheEntry>;
}

export async function loadTypeScriptSemanticCache(repoRoot: string): Promise<TypeScriptSemanticCache | undefined> {
  try {
    if (!(await canUseTypeScriptSemanticCache(repoRoot))) return undefined;
    const parsed = JSON.parse(await readManagedArtifactText(repoRoot, TS_SEMANTIC_CACHE_SEGMENTS, MAX_TS_SEMANTIC_CACHE_BYTES)) as Partial<TypeScriptSemanticCache>;
    if (parsed.version !== TS_SEMANTIC_CACHE_VERSION || typeof parsed.environment !== "string" || !parsed.entries || typeof parsed.entries !== "object") {
      return undefined;
    }
    const entries: Record<string, TypeScriptSemanticCacheEntry> = {};
    for (const [filePath, entry] of Object.entries(parsed.entries)) {
      if (isCacheEntry(entry, filePath)) {
        entries[filePath] = entry;
      }
    }
    return { version: parsed.version, environment: parsed.environment, entries };
  } catch {
    // Missing or corrupt caches are safe to ignore; a full pass rebuilds them.
    return undefined;
  }
}

export async function writeTypeScriptSemanticCache(repoRoot: string, cache: TypeScriptSemanticCache | undefined): Promise<void> {
  if (!cache || !(await canUseTypeScriptSemanticCache(repoRoot))) return;
  const cacheDirectory = await ensureManagedArtifactDirectory(repoRoot, path.join(repoRoot, ".codex", "cache"));
  await writeManagedArtifactPieces(cacheDirectory, TS_SEMANTIC_CACHE_SEGMENTS[TS_SEMANTIC_CACHE_SEGMENTS.length - 1], cacheJsonPieces(cache));
}

/**
 * `JSON.stringify(cache)` and a newline, one entry at a time: on a large
 * repository the whole document can exceed the longest string V8 can build.
 */
function* cacheJsonPieces(cache: TypeScriptSemanticCache): Generator<string> {
  yield `{"version":${JSON.stringify(cache.version)},"environment":${JSON.stringify(cache.environment)},"entries":{`;
  let separator = "";
  for (const [filePath, entry] of Object.entries(cache.entries)) {
    yield `${separator}${JSON.stringify(filePath)}:${JSON.stringify(entry)}`;
    separator = ",";
  }
  yield "}}\n";
}

/**
 * Files that transitively depend on any of `sources`, by the cached
 * dependency lists. A source itself is included only when it lies on a
 * dependency cycle.
 */
export function dependentFiles(entries: Readonly<Record<string, TypeScriptSemanticCacheEntry>>, sources: Iterable<string>): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const [filePath, entry] of Object.entries(entries)) {
    for (const dependency of entry.dependencies) {
      const list = dependents.get(dependency) ?? [];
      list.push(filePath);
      dependents.set(dependency, list);
    }
  }
  const reached = new Set<string>();
  const queue = [...sources];
  while (queue.length > 0) {
    for (const dependent of dependents.get(queue.pop()!) ?? []) {
      if (!reached.has(dependent)) {
        reached.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return reached;
}

async function canUseTypeScriptSemanticCache(repoRoot: string): Promise<boolean> {
  try {
    // Same provenance rule as the parse cache: only Codexa's untracked local
    // cache is trusted input; a force-added copy must never feed the index.
    return !(await isGitTrackedAsync(repoRoot, TS_SEMANTIC_CACHE_SEGMENTS.join("/")));
  } catch {
    return false;
  }
}

function isCacheEntry(value: unknown, filePath: string): value is TypeScriptSemanticCacheEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<TypeScriptSemanticCacheEntry>;
  return (
    typeof entry.contentHash === "string" &&
    typeof entry.signature === "string" &&
    typeof entry.global === "boolean" &&
    Array.isArray(entry.dependencies) &&
    entry.dependencies.every((dependency) => typeof dependency === "string") &&
    Boolean(entry.ops) &&
    entry.ops?.path === filePath &&
    Array.isArray(entry.ops.symbols) &&
    Array.isArray(entry.ops.edges) &&
    // Reused operations are applied without further checks, so a malformed
    // one would fail the whole index instead of costing one reanalysis.
    entry.ops.symbols.every(isSymbolPhaseOp) &&
    entry.ops.edges.every(isEdgePhaseOp)
  );
}

function isSymbolPhaseOp(value: unknown): value is SymbolPhaseOp {
  if (!isObject(value)) return false;
  switch (value.op) {
    case "symbol":
      return isString(value.path) && isSymbolInfo(value.info) && isRange(value.range) && (value.locator === undefined || isString(value.locator));
    case "default-export":
      return isRange(value.range) && isString(value.symbolKind);
    case "mark-exported":
      return Number.isInteger(value.ref);
    default:
      return false;
  }
}

function isEdgePhaseOp(value: unknown): value is EdgePhaseOp {
  if (!isObject(value) || !isRange(value.range)) return false;
  if (value.op === "import") {
    return (
      isString(value.specifier) &&
      typeof value.reExport === "boolean" &&
      typeof value.typeOnly === "boolean" &&
      [value.importedName, value.localName, value.resolvedPath].every((field) => field === undefined || isString(field))
    );
  }
  return (
    value.op === "usage" &&
    isString(value.name) &&
    isString(value.kind) &&
    isString(value.text) &&
    Number.isInteger(value.target) &&
    isString(value.confidence) &&
    (value.enclosing === undefined || (isObject(value.enclosing) && isSymbolInfo(value.enclosing.info) && isRange(value.enclosing.range)))
  );
}

function isSymbolInfo(value: unknown): value is SymbolInfo {
  return isObject(value) && isString(value.name) && isString(value.qualifiedName) && isString(value.kind) && typeof value.exported === "boolean";
}

function isRange(value: unknown): boolean {
  return isObject(value) && [value.startLine, value.endLine, value.startByte, value.endByte].every((field) => Number.isFinite(field));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}
