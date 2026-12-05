import { readFile } from "node:fs/promises";

export const PARSE_CACHE_RELATIVE_PATH = ".codex/cache/codexa-parse-cache.ndjson";

export interface ParseCacheFileEntry {
  path: string;
  contentHash: string;
  sizeBytes: number;
  result: {
    file: { path: string };
    symbols: Array<{ path?: string; name: string; qualifiedName: string }>;
    [key: string]: unknown;
  };
}

export interface ParseCacheFile {
  header: string;
  entries: Record<string, ParseCacheFileEntry>;
}

/** Reads the line-per-file parse cache into a header and entries by path. */
export async function readParseCacheFile(cachePath: string): Promise<ParseCacheFile> {
  const [header, ...lines] = (await readFile(cachePath, "utf8")).split("\n").filter(Boolean);
  const entries: Record<string, ParseCacheFileEntry> = {};
  for (const line of lines) {
    const entry = JSON.parse(line) as ParseCacheFileEntry;
    entries[entry.path] = entry;
  }
  return { header, entries };
}

export function formatParseCacheFile(cache: ParseCacheFile): string {
  return [cache.header, ...Object.values(cache.entries).map((entry) => JSON.stringify(entry))].map((line) => `${line}\n`).join("");
}
