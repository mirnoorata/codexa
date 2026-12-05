import type { Confidence, FactSource, ImportEdgeFact, ParserErrorFact, Range, SymbolFact, UsageSiteFact } from "../types.js";
import { stableId } from "../util.js";

/**
 * TypeScript semantic analysis is recorded per file as a list of operations
 * and applied afterwards in two deterministic phases: every file's symbol
 * operations in path order, then every file's import and usage operations.
 * Recording keeps analysis free of cross-file side effects, so the result no
 * longer depends on the compiler's source-file order, and a file's recorded
 * operations are a self-contained, serializable unit.
 */

export interface SymbolInfo {
  name: string;
  qualifiedName: string;
  kind: SymbolFact["kind"];
  exported: boolean;
}

/** A declaration the analyzed file resolved to, located in its declaring file. */
export interface ResolveSymbolOp {
  op: "symbol";
  path: string;
  info: SymbolInfo;
  range: Range;
  /**
   * Position-independent key of the declaration in `path` (see
   * `declarationLocators`), used to relocate the operation when that file
   * changes without changing its signature. Absent when the declaration sits
   * inside a body the signature ignores.
   */
  locator?: string;
}

/** A synthetic `default export` symbol in the analyzed file. */
export interface DefaultExportOp {
  op: "default-export";
  range: Range;
  symbolKind: SymbolFact["kind"];
}

/** Marks the symbol produced by an earlier operation of the same file as exported. */
export interface MarkExportedOp {
  op: "mark-exported";
  ref: number;
}

export type SymbolPhaseOp = ResolveSymbolOp | DefaultExportOp | MarkExportedOp;

export interface ImportOp {
  op: "import";
  range: Range;
  specifier: string;
  importedName?: string;
  localName?: string;
  reExport: boolean;
  typeOnly: boolean;
  resolvedPath?: string;
}

export interface UsageOp {
  op: "usage";
  range: Range;
  name: string;
  kind: UsageSiteFact["kind"];
  text: string;
  /** Index of the symbol-phase operation, in the same file, that produced the target. */
  target: number;
  confidence: Confidence;
  /** The nearest enclosing declaration in the analyzed file, resolved when applied. */
  enclosing?: { info: SymbolInfo; range: Range };
}

export type EdgePhaseOp = ImportOp | UsageOp;

export interface FileSemanticOps {
  path: string;
  symbols: SymbolPhaseOp[];
  edges: EdgePhaseOp[];
}

export interface SemanticContext {
  repoRoot: string;
  snapshotId: string;
  indexedAt: string;
  indexedPaths: Set<string>;
  symbols: SymbolFact[];
  usageSites: UsageSiteFact[];
  imports: ImportEdgeFact[];
  parserErrors: ParserErrorFact[];
  symbolById: Map<string, SymbolFact>;
  symbolsByPath: Map<string, SymbolFact[]>;
  usageSitesByMergeKey: Map<string, UsageSiteFact[]>;
  importsByMergeKey: Map<string, ImportEdgeFact>;
}

/** Handle returned while recording; `kind` and `path` match the eventual symbol. */
export interface SymbolHandle {
  ref: number;
  path: string;
  kind: SymbolFact["kind"];
}

export class SemanticOpRecorder {
  readonly ops: FileSemanticOps;

  constructor(path: string) {
    this.ops = { path, symbols: [], edges: [] };
  }

  resolveSymbol(path: string, info: SymbolInfo, range: Range, locator: string | undefined): SymbolHandle {
    this.ops.symbols.push(locator === undefined ? { op: "symbol", path, info, range } : { op: "symbol", path, info, range, locator });
    return { ref: this.ops.symbols.length - 1, path, kind: info.kind };
  }

  defaultExport(range: Range, symbolKind: SymbolFact["kind"]): SymbolHandle {
    this.ops.symbols.push({ op: "default-export", range, symbolKind });
    return { ref: this.ops.symbols.length - 1, path: this.ops.path, kind: symbolKind };
  }

  markExported(handle: SymbolHandle): void {
    this.ops.symbols.push({ op: "mark-exported", ref: handle.ref });
  }

  importEdge(edge: Omit<ImportOp, "op">): void {
    this.ops.edges.push({ op: "import", ...edge });
  }

  usage(usage: Omit<UsageOp, "op">): void {
    this.ops.edges.push({ op: "usage", ...usage });
  }
}

/** Apply recorded operations in the given file order (callers sort by path). */
export function applySemanticOps(context: SemanticContext, files: readonly FileSemanticOps[]): void {
  const produced = files.map((file) => {
    const results: Array<SymbolFact | undefined> = [];
    for (const op of file.symbols) {
      if (op.op === "symbol") {
        results.push(ensureSymbol(context, op.path, op.info, op.range));
      } else if (op.op === "default-export") {
        results.push(ensureSyntheticDefaultExport(context, file.path, op.range, op.symbolKind));
      } else {
        const symbol = results[op.ref];
        if (symbol) {
          symbol.exported = true;
        }
        results.push(undefined);
      }
    }
    return results;
  });
  files.forEach((file, fileIndex) => {
    for (const op of file.edges) {
      if (op.op === "import") {
        mergeImport(context, importFact(context, file.path, op));
        continue;
      }
      const target = produced[fileIndex][op.target];
      if (target) {
        mergeUsage(context, usageFact(context, file.path, op, target.id));
      }
    }
  });
}

export function rebuildSymbolMaps(context: SemanticContext): void {
  context.symbolById = new Map();
  context.symbolsByPath = new Map();
  for (const symbol of context.symbols) {
    addSymbolToMaps(context, symbol);
  }
}

export function rebuildSemanticMergeIndexes(context: SemanticContext): void {
  for (const usage of context.usageSites) {
    const key = usageMergeKey(usage);
    const bucket = context.usageSitesByMergeKey.get(key) ?? [];
    bucket.push(usage);
    context.usageSitesByMergeKey.set(key, bucket);
  }
  for (const imp of context.imports) {
    const key = importMergeKey(imp);
    if (!context.importsByMergeKey.has(key)) {
      context.importsByMergeKey.set(key, imp);
    }
  }
}

export function semanticBaseFact(
  type: "Symbol" | "UsageSite" | "ImportEdge" | "ParserError",
  filePath: string,
  snapshotId: string,
  indexedAt: string,
  source: FactSource,
  confidence: Confidence,
  range?: Range
) {
  return {
    type,
    path: filePath,
    source,
    confidence,
    snapshotId,
    indexedAt,
    range
  };
}

function ensureSymbol(context: SemanticContext, relativePath: string, symbolInfo: SymbolInfo, range: Range): SymbolFact {
  const existing = findExistingSymbol(context, relativePath, symbolInfo, range);
  if (existing) {
    if (symbolInfo.exported && !existing.exported) {
      existing.exported = true;
    }
    return existing;
  }
  const symbol: SymbolFact = {
    ...semanticBaseFact("Symbol", relativePath, context.snapshotId, context.indexedAt, "typescript-compiler", "authoritative", range),
    id: stableId("ts-semantic-symbol", relativePath, symbolInfo.qualifiedName, symbolInfo.kind, range.startByte),
    type: "Symbol",
    path: relativePath,
    name: symbolInfo.name,
    qualifiedName: symbolInfo.qualifiedName,
    kind: symbolInfo.kind,
    language: symbolLanguage(relativePath),
    exported: symbolInfo.exported,
    decorators: []
  };
  context.symbols.push(symbol);
  addSymbolToMaps(context, symbol);
  return symbol;
}

function ensureSyntheticDefaultExport(context: SemanticContext, relativePath: string, range: Range, kind: SymbolFact["kind"]): SymbolFact {
  const existing = findExistingSymbol(context, relativePath, { name: "default", qualifiedName: "default export", kind }, range);
  if (existing) {
    existing.exported = true;
    return existing;
  }
  const symbol: SymbolFact = {
    ...semanticBaseFact("Symbol", relativePath, context.snapshotId, context.indexedAt, "typescript-compiler", "authoritative", range),
    id: stableId("ts-semantic-default", relativePath, range.startByte),
    type: "Symbol",
    path: relativePath,
    name: "default",
    qualifiedName: "default export",
    kind,
    language: symbolLanguage(relativePath),
    exported: true,
    decorators: []
  };
  context.symbols.push(symbol);
  addSymbolToMaps(context, symbol);
  return symbol;
}

function symbolLanguage(relativePath: string): SymbolFact["language"] {
  return relativePath.endsWith(".js") || relativePath.endsWith(".jsx") ? "javascript" : "typescript";
}

function findExistingSymbol(
  context: SemanticContext,
  relativePath: string,
  symbolInfo: { name: string; qualifiedName: string; kind: SymbolFact["kind"] },
  range: Range
): SymbolFact | undefined {
  const candidates = context.symbolsByPath.get(relativePath) ?? [];
  const requiresQualifiedMatch = symbolInfo.qualifiedName.includes(".");
  return (
    candidates.find(
      (symbol) =>
        symbol.kind === symbolInfo.kind &&
        (requiresQualifiedMatch ? symbol.qualifiedName === symbolInfo.qualifiedName : symbol.name === symbolInfo.name || symbol.qualifiedName === symbolInfo.qualifiedName) &&
        Math.abs((symbol.range?.startByte ?? -1) - range.startByte) <= 4
    ) ??
    candidates.find(
      (symbol) =>
        symbol.kind === symbolInfo.kind &&
        (requiresQualifiedMatch ? symbol.qualifiedName === symbolInfo.qualifiedName : symbol.name === symbolInfo.name || symbol.qualifiedName === symbolInfo.qualifiedName) &&
        !symbol.parentSymbolId
    )
  );
}

function mergeUsage(context: SemanticContext, usage: UsageSiteFact): void {
  const key = usageMergeKey(usage);
  const bucket = context.usageSitesByMergeKey.get(key) ?? [];
  const existing = bucket.find(
    (candidate) =>
      Math.abs((candidate.range?.startByte ?? -1) - (usage.range?.startByte ?? -2)) <= 4
  );
  if (existing) {
    if (!existing.targetSymbolId && usage.targetSymbolId) {
      existing.targetSymbolId = usage.targetSymbolId;
      existing.source = usage.source;
      existing.confidence = usage.confidence;
      existing.text = usage.text;
    }
    return;
  }
  context.usageSites.push(usage);
  bucket.push(usage);
  context.usageSitesByMergeKey.set(key, bucket);
}

function mergeImport(context: SemanticContext, imp: ImportEdgeFact): void {
  const key = importMergeKey(imp);
  const existing = context.importsByMergeKey.get(key);
  if (existing) {
    if (!existing.resolvedPath && imp.resolvedPath) {
      existing.resolvedPath = imp.resolvedPath;
    }
    return;
  }
  context.imports.push(imp);
  context.importsByMergeKey.set(key, imp);
}

function usageMergeKey(usage: UsageSiteFact): string {
  return JSON.stringify([usage.path, usage.name, usage.kind]);
}

function importMergeKey(imp: ImportEdgeFact): string {
  return JSON.stringify([
    imp.path,
    imp.specifier,
    optionalImportFieldKey(imp.importedName),
    optionalImportFieldKey(imp.localName),
    Boolean(imp.reExport),
    Boolean(imp.typeOnly)
  ]);
}

function optionalImportFieldKey(value: unknown): [present: boolean, value: unknown] {
  return [value !== undefined, value ?? null];
}

function importFact(context: SemanticContext, relativePath: string, op: ImportOp): ImportEdgeFact {
  return {
    ...semanticBaseFact("ImportEdge", relativePath, context.snapshotId, context.indexedAt, "typescript-compiler", "authoritative", op.range),
    id: stableId(
      "ts-semantic-import",
      relativePath,
      op.specifier,
      op.importedName,
      op.localName,
      op.reExport ? "re-export" : "import",
      op.typeOnly ? "type" : "value",
      op.range.startByte
    ),
    type: "ImportEdge",
    path: relativePath,
    specifier: op.specifier,
    importedName: op.importedName,
    localName: op.localName,
    reExport: op.reExport,
    typeOnly: op.typeOnly,
    resolvedPath: op.resolvedPath
  };
}

function usageFact(context: SemanticContext, relativePath: string, op: UsageOp, targetSymbolId: string): UsageSiteFact {
  return {
    ...semanticBaseFact("UsageSite", relativePath, context.snapshotId, context.indexedAt, "typescript-compiler", op.confidence, op.range),
    id: stableId("ts-semantic-usage", relativePath, op.name, op.kind, op.range.startByte, targetSymbolId),
    type: "UsageSite",
    path: relativePath,
    name: op.name,
    kind: op.kind,
    targetSymbolId,
    usedBySymbolId: op.enclosing ? findExistingSymbol(context, relativePath, op.enclosing.info, op.enclosing.range)?.id : undefined,
    text: op.text
  };
}

function addSymbolToMaps(context: SemanticContext, symbol: SymbolFact): void {
  context.symbolById.set(symbol.id, symbol);
  const inPath = context.symbolsByPath.get(symbol.path) ?? [];
  inPath.push(symbol);
  context.symbolsByPath.set(symbol.path, inPath);
}
