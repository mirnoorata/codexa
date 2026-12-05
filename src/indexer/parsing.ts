import { promises as fs } from "node:fs";
import path from "node:path";
import { isGeneratedPath, isTestPath, languageForPath } from "../language.js";
import { MAX_INDEXED_SOURCE_BYTES, type RepoSkippedFile, type RepoSourceFile } from "../repo-files.js";
import type { ParseResult } from "../types.js";
import { mapLimit, stableId } from "../util.js";
import { loadParseCache, type LoadedParseCache, type NextParseCache, parseCacheLine, rebaseParseResult } from "./parse-cache.js";

export { writeParseCache } from "./parse-cache.js";

const PYTHON_SEMANTIC_SOURCE_TOTAL_BYTES = 16 * 1024 * 1024;

// The parsers load tree-sitter grammars and the TypeScript compiler. Loading
// them on the first cache miss keeps commands that never parse (hooks, queries,
// a fully cached index) from paying for them at startup.
let parserModule: Promise<typeof import("../parser.js")> | undefined;
const loadParser = () => (parserModule ??= import("../parser.js"));

export interface ParsedRepoSources {
  parsed: ParseResult[];
  loadedCache: LoadedParseCache;
  nextCache: NextParseCache;
  parseCacheHits: number;
}

export async function parseRepoSources(input: {
  repoRoot: string;
  files: RepoSourceFile[];
  skippedFiles: RepoSkippedFile[];
  snapshotId: string;
  indexedAt: string;
}): Promise<ParsedRepoSources> {
  const loadedCache = await loadParseCache(input.repoRoot);
  const nextCache: NextParseCache = new Map();
  let parseCacheHits = 0;
  const parsedSourceFiles = await mapLimit(input.files, 12, async (file) => {
    const parseInput = {
      repoRoot: input.repoRoot,
      relativePath: file.path,
      absolutePath: file.absolutePath,
      dirty: file.dirty,
      sizeBytes: file.sizeBytes,
      snapshotId: input.snapshotId,
      indexedAt: input.indexedAt
    };
    const cached = loadedCache.entries.get(file.path);
    if (cached?.contentHash === file.contentHash && cached.sizeBytes === file.sizeBytes) {
      parseCacheHits += 1;
      nextCache.set(file.path, cached.line);
      return rebaseParseResult(cached.result, parseInput);
    }
    const { parseFile } = await loadParser();
    const result = await parseFile(parseInput);
    // Serialized now, before later stages can change the result's facts.
    nextCache.set(file.path, parseCacheLine(file.path, file.contentHash, file.sizeBytes, result));
    return result;
  });
  const parsed = [...parsedSourceFiles, ...input.skippedFiles.map((file) => skippedFileParseResult(file, input.snapshotId, input.indexedAt))].sort((a, b) => a.file.path.localeCompare(b.file.path));
  return { parsed, loadedCache, nextCache, parseCacheHits };
}

export async function loadPythonSemanticSourceFiles(files: RepoSourceFile[]): Promise<Array<{ path: string; sourceText: string; contentHash: string }>> {
  const selected: Array<{ path: string; sourceText: string; contentHash: string }> = [];
  let totalBytes = 0;
  for (const file of files.filter((entry) => entry.path.endsWith(".py"))) {
    if (totalBytes + file.sizeBytes > PYTHON_SEMANTIC_SOURCE_TOTAL_BYTES) {
      continue;
    }
    try {
      selected.push({
        path: file.path,
        sourceText: await fs.readFile(file.absolutePath, "utf8"),
        contentHash: file.contentHash
      });
      totalBytes += file.sizeBytes;
    } catch {
      // The file may have been removed between git discovery and semantic assist.
    }
  }
  return selected;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} bytes`;
}

function skippedFileParseResult(file: RepoSkippedFile, snapshotId: string, indexedAt: string): ParseResult {
  const language = languageForPath(file.path);
  return {
    file: {
      id: stableId("file", file.path),
      type: "File",
      path: file.path,
      source: "git",
      confidence: "authoritative",
      snapshotId,
      indexedAt,
      language,
      sizeBytes: file.sizeBytes,
      dirty: file.dirty,
      generated: isGeneratedPath(file.path),
      test: isTestPath(file.path)
    },
    symbols: [],
    usageSites: [],
    imports: [],
    testEdges: [],
    risks: [],
    parserErrors: [
      {
        id: stableId("parser-error", file.path, file.reason, file.sizeBytes),
        type: "ParserError",
        path: file.path,
        source: "git",
        confidence: "heuristic",
        snapshotId,
        indexedAt,
        message: `Skipped source parsing for ${file.path}: ${formatBytes(file.sizeBytes)} exceeds Codexa's ${formatBytes(MAX_INDEXED_SOURCE_BYTES)} per-file index cap`
      }
    ]
  };
}
