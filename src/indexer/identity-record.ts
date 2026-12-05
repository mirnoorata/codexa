import type { Stats } from "node:fs";
import type { CodexaIndexIdentity, RepoSnapshotFact } from "../types.js";

/**
 * `index-identity.json` holds the snapshot and freshness of `index.json` with a
 * fingerprint of that file as written. Status checks read it instead of the
 * whole index while the fingerprint still matches.
 */
export const INDEX_IDENTITY_ARTIFACT = "index-identity.json";

export interface IndexFileFingerprint {
  bytes: number;
  mtimeMs: number;
  ino: number;
}

export interface IndexIdentityRecord extends CodexaIndexIdentity {
  schemaVersion: 1;
  /** `schemaVersion` of the index.json it describes; readers trust only one they can load. */
  indexSchemaVersion: number;
  index: IndexFileFingerprint;
}

export function indexFileFingerprint(stats: Stats): IndexFileFingerprint {
  return { bytes: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino };
}

export function sameIndexFileFingerprint(left: IndexFileFingerprint, right: IndexFileFingerprint): boolean {
  return left.bytes === right.bytes && left.mtimeMs === right.mtimeMs && left.ino === right.ino;
}

export function isIndexFileFingerprint(value: unknown): value is IndexFileFingerprint {
  if (!value || typeof value !== "object") return false;
  const { bytes, mtimeMs, ino } = value as Partial<IndexFileFingerprint>;
  return Number.isSafeInteger(bytes) && bytes! > 0 && Number.isFinite(mtimeMs) && Number.isFinite(ino);
}

export function isRepoSnapshotFact(value: unknown): value is RepoSnapshotFact {
  return Boolean(value && typeof value === "object" && (value as Partial<RepoSnapshotFact>).type === "RepoSnapshot");
}
