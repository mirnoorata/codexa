import path from "node:path";
import ts from "typescript";
import type {
  CodexaIndex,
  ImportEdgeFact,
  ParserErrorFact,
  Range,
  SymbolFact,
  UsageSiteFact
} from "../types.js";
import { isSubpath, normalizePath } from "../util.js";
import { dependentFiles, MAX_INCREMENTAL_SHARE, TS_SEMANTIC_CACHE_VERSION, type TypeScriptSemanticCache, type TypeScriptSemanticCacheEntry } from "./typescript-cache.js";
import { resolvablePropertyAccessNames } from "./typescript-member-names.js";
import {
  applySemanticOps,
  rebuildSemanticMergeIndexes,
  rebuildSymbolMaps,
  SemanticOpRecorder,
  type FileSemanticOps,
  type ResolveSymbolOp,
  type SemanticContext,
  type SymbolHandle,
  type SymbolInfo,
  type SymbolPhaseOp
} from "./typescript-ops.js";
import {
  compilerOptionsForProject,
  externalSemanticInputs,
  groupSemanticProjects,
  hashText,
  loadCompilerProject,
  semanticWarning,
  type CompilerProject,
  type ProjectCompilerConfig,
  type SemanticProject,
  type TypeScriptOpaqueFile,
  type TypeScriptSemanticSourceFile
} from "./typescript-projects.js";
import { affectsGlobalScope, declarationLocators, directDependencies, semanticSignature, type DeclarationLocators } from "./typescript-signature.js";

export type { TypeScriptSemanticSourceFile } from "./typescript-projects.js";

export interface SemanticAssistStats {
  /** `incremental` reused cached results for at least the unchanged files. */
  mode: "none" | "full" | "incremental";
  analyzedFiles: number;
  reusedFiles: number;
  /** Why a supplied cache could not be used. */
  fallbackReason?: string;
}

export interface TypeScriptSemanticAssistResult {
  index: CodexaIndex;
  /** Cache to persist for the next run; absent when a project failed to analyze. */
  cache?: TypeScriptSemanticCache;
  stats: SemanticAssistStats;
}

interface AnalyzedFile {
  ops: FileSemanticOps;
  signature: string;
  global: boolean;
  dependencies: string[];
}

interface PassOutcome {
  entries: Record<string, TypeScriptSemanticCacheEntry>;
  warnings: ParserErrorFact[];
  cacheable: boolean;
  analyzedFiles: number;
  reusedFiles: number;
}

interface PassInput {
  repoRoot: string;
  context: SemanticContext;
  projects: SemanticProject[];
  /** Per project; an error skips the project, as a failed analysis does. */
  configs: (ProjectCompilerConfig | Error)[];
}

function loadedConfig(config: ProjectCompilerConfig | Error): ProjectCompilerConfig {
  if (config instanceof Error) {
    throw config;
  }
  return config;
}

export async function applyTypeScriptSemanticAssist(
  index: CodexaIndex,
  options: {
    repoRoot: string;
    files: TypeScriptSemanticSourceFile[];
    /** Indexed files that are not analyzed (over the size cap) but can be imported. */
    opaqueFiles?: TypeScriptOpaqueFile[];
    /** Results of an earlier run; unchanged files reuse them. */
    cache?: TypeScriptSemanticCache;
    /** Also run a full pass and fall back to it if the incremental result differs. */
    verify?: boolean;
  }
): Promise<TypeScriptSemanticAssistResult> {
  const repoRoot = path.resolve(options.repoRoot);
  const sourceFilesByPath = new Map(options.files.map((file) => [file.path, file.absolutePath]));
  const contentHashesByPath = new Map(options.files.map((file) => [file.path, file.contentHash]));
  const semanticFiles = index.files
    .filter((file) => (file.language === "typescript" || file.language === "javascript") && sourceFilesByPath.has(file.path))
    .map((file) => ({
      path: file.path,
      absolutePath: sourceFilesByPath.get(file.path)!,
      contentHash: contentHashesByPath.get(file.path) ?? ""
    }));

  if (semanticFiles.length === 0) {
    return { index, stats: { mode: "none", analyzedFiles: 0, reusedFiles: 0 } };
  }

  const context = semanticContext(index, repoRoot);
  const externalInputsHash = await externalSemanticInputs(repoRoot, options.files, options.opaqueFiles ?? []);
  const projects = groupSemanticProjects(index, semanticFiles, options.files, externalInputsHash);
  const configs = await Promise.all(
    projects.map((project) =>
      compilerOptionsForProject(repoRoot, project, context.snapshotId, context.indexedAt).catch((error: unknown) =>
        error instanceof Error ? error : new Error(String(error))
      )
    )
  );
  const input: PassInput = { repoRoot, context, projects, configs };
  const baseEnvironment = semanticEnvironment(projects, configs, context.indexedPaths, externalInputsHash);
  const analyzedPaths = new Set(semanticFiles.map((file) => file.path));
  const environmentFor = (entries: Record<string, TypeScriptSemanticCacheEntry>) =>
    withImportedInputs(baseEnvironment, entries, analyzedPaths, contentHashesByPath);

  let fallbackReason: string | undefined;
  let outcome: PassOutcome | undefined;
  if (options.cache) {
    const incremental = incrementalSemanticPass(input, options.cache, environmentFor(options.cache.entries));
    if ("fallbackReason" in incremental) {
      fallbackReason = incremental.fallbackReason;
    } else {
      outcome = incremental;
    }
  }
  const mode = outcome ? "incremental" : "full";
  if (outcome && options.verify) {
    const full = fullSemanticPass(input);
    if (stableOpsJson(full.entries) !== stableOpsJson(outcome.entries)) {
      fallbackReason = "incremental semantic results differed from a full pass";
      const warningPath = projects[0].tsconfigPath ?? projects[0].files[0].path;
      context.parserErrors.push(semanticWarning(warningPath, context.snapshotId, context.indexedAt, `TypeScript semantic assist: ${fallbackReason}; used the full pass`));
      return finishSemanticAssist(index, context, full, environmentFor(full.entries), { mode: "full", analyzedFiles: full.analyzedFiles, reusedFiles: 0, fallbackReason });
    }
  }
  outcome ??= fullSemanticPass(input);
  return finishSemanticAssist(index, context, outcome, environmentFor(outcome.entries), { mode, analyzedFiles: outcome.analyzedFiles, reusedFiles: outcome.reusedFiles, fallbackReason });
}

function finishSemanticAssist(
  index: CodexaIndex,
  context: SemanticContext,
  outcome: PassOutcome,
  environment: string,
  stats: SemanticAssistStats
): TypeScriptSemanticAssistResult {

  context.parserErrors.push(...outcome.warnings);
  // Path order, not the compiler's source-file order: results then depend only
  // on file contents, which is what lets per-file results be cached.
  applySemanticOps(
    context,
    Object.values(outcome.entries)
      .map((entry) => entry.ops)
      .sort((a, b) => a.path.localeCompare(b.path))
  );

  return {
    index: {
      ...index,
      symbols: sortSymbols(dedupeSymbols(context.symbols)),
      usageSites: sortUsages(dedupeUsages(context.usageSites)),
      imports: sortImports(dedupeImports(context.imports)),
      parserErrors: sortParserErrors(dedupeParserErrors(context.parserErrors))
    },
    cache: outcome.cacheable ? { version: TS_SEMANTIC_CACHE_VERSION, environment, entries: outcome.entries } : undefined,
    stats
  };
}

function semanticContext(index: CodexaIndex, repoRoot: string): SemanticContext {
  const context: SemanticContext = {
    repoRoot,
    snapshotId: index.snapshot.snapshotId,
    indexedAt: index.snapshot.indexedAt,
    indexedPaths: new Set(index.files.map((file) => file.path)),
    symbols: index.symbols.map((symbol) => ({ ...symbol })),
    usageSites: index.usageSites.map((usage) => ({ ...usage })),
    imports: index.imports.map((imp) => ({ ...imp })),
    parserErrors: index.parserErrors.map((error) => ({ ...error })),
    symbolById: new Map(),
    symbolsByPath: new Map(),
    usageSitesByMergeKey: new Map(),
    importsByMergeKey: new Map()
  };
  rebuildSymbolMaps(context);
  rebuildSemanticMergeIndexes(context);
  return context;
}

/** Everything besides file contents that analysis results depend on. */
function semanticEnvironment(
  projects: SemanticProject[],
  configs: (ProjectCompilerConfig | Error)[],
  indexedPaths: ReadonlySet<string>,
  externalInputsHash: string
): string {
  return hashText(
    JSON.stringify({
      compiler: ts.version,
      // Installed dependencies and over-size files are read but not tracked per file.
      external: externalInputsHash,
      projects: projects.map((project, index) => {
        const config = configs[index];
        return [project.key, project.contextHash, config instanceof Error ? "error" : config.configHash, project.files.map((file) => file.path)];
      }),
      // Module resolution only accepts indexed targets, so the indexed file set matters.
      indexedPaths: [...indexedPaths].sort()
    })
  );
}

/**
 * The environment plus the contents of the indexed files that analyzed files
 * import without analyzing them, such as JSON modules: the compiler reads
 * them, but they have no cache entries whose changes could be followed. An
 * edit to one of them changes the environment and forces a full pass; an edit
 * to a file nothing imports does not.
 */
function withImportedInputs(
  environment: string,
  entries: Record<string, TypeScriptSemanticCacheEntry>,
  analyzedPaths: ReadonlySet<string>,
  contentHashes: ReadonlyMap<string, string>
): string {
  const inputs = new Set<string>();
  for (const entry of Object.values(entries)) {
    for (const dependency of entry.dependencies) {
      if (!analyzedPaths.has(dependency)) inputs.add(dependency);
    }
  }
  if (inputs.size === 0) return environment;
  const contents = [...inputs].sort().map((filePath) => `${filePath}:${contentHashes.get(filePath) ?? ""}`);
  return hashText(`${environment}\n${contents.join("\n")}`);
}

function fullSemanticPass({ repoRoot, context, projects, configs }: PassInput): PassOutcome {
  const entries: Record<string, TypeScriptSemanticCacheEntry> = {};
  const warnings: ParserErrorFact[] = [];
  let cacheable = true;
  projects.forEach((project, index) => {
    try {
      const compilerProject = loadCompilerProject(repoRoot, project, loadedConfig(configs[index]), project.files);
      const analyzed = analyzeCompilerProject(compilerProject, context, new Set(project.files.map((file) => file.path)));
      warnings.push(...compilerProject.warnings);
      addEntries(entries, analyzed, project.files);
    } catch (error) {
      cacheable = false;
      warnings.push(skippedProjectWarning(project, context, error));
    }
  });
  return { entries, warnings, cacheable, analyzedFiles: Object.keys(entries).length, reusedFiles: 0 };
}

/**
 * Reuse cached results for unchanged files. A changed file is reanalyzed;
 * so is every file that transitively depends on a file whose signature
 * changed. Reused operations that point into a changed file are relocated by
 * declaration key. Anything that cannot be decided from imports alone falls
 * back to a full pass: a change that reaches a global-scope file, a missing
 * or unhashed entry, or too many invalidated files.
 */
function incrementalSemanticPass(input: PassInput, cache: TypeScriptSemanticCache, environment: string): PassOutcome | { fallbackReason: string } {
  const { repoRoot, context, projects } = input;
  if (cache.version !== TS_SEMANTIC_CACHE_VERSION || cache.environment !== environment) {
    return { fallbackReason: "compiler configuration or file set changed" };
  }
  if (input.configs.some((config) => config instanceof Error)) {
    return { fallbackReason: "a project configuration failed to load" };
  }
  const configs = input.configs.map(loadedConfig);
  const files = projects.flatMap((project) => project.files);
  if (files.some((file) => !cache.entries[file.path] || !file.contentHash)) {
    return { fallbackReason: "semantic cache is incomplete" };
  }
  const isGlobal = (filePath: string) => cache.entries[filePath].global;
  const changed = new Set(files.filter((file) => cache.entries[file.path].contentHash !== file.contentHash).map((file) => file.path));
  const warnings = configs.flatMap((config) => config.warnings);
  if (changed.size === 0) {
    const entries = Object.fromEntries(files.map((file) => [file.path, cache.entries[file.path]]));
    return { entries, warnings, cacheable: true, analyzedFiles: 0, reusedFiles: files.length };
  }

  try {
    // Programs over the changed files, plus every global-scope file, give the
    // changed files' new signatures; the reanalysis program below reuses them.
    const programs = new Map<string, CompilerProject>();
    const changedSources = new Map<string, ts.SourceFile>();
    projects.forEach((project, index) => {
      if (!project.files.some((file) => changed.has(file.path))) return;
      const roots = project.files.filter((file) => changed.has(file.path) || isGlobal(file.path));
      const compilerProject = loadCompilerProject(repoRoot, project, configs[index], roots);
      programs.set(project.key, compilerProject);
      for (const file of roots) {
        const sourceFile = compilerProject.program.getSourceFile(file.absolutePath);
        if (changed.has(file.path) && sourceFile) changedSources.set(file.path, sourceFile);
      }
    });
    const signatureChanged = new Set<string>();
    for (const filePath of changed) {
      const sourceFile = changedSources.get(filePath);
      if (!sourceFile) return { fallbackReason: `changed file ${filePath} is missing from its program` };
      const previous = cache.entries[filePath];
      const global = affectsGlobalScope(sourceFile);
      const signature = semanticSignature(sourceFile);
      if (global !== previous.global) return { fallbackReason: `${filePath} changed whether it affects global scope` };
      if (signature !== previous.signature) signatureChanged.add(filePath);
    }
    // Files can observe a global-scope file without importing it, so a
    // signature change that reaches one cannot be followed through imports.
    const dependents = dependentFiles(cache.entries, signatureChanged);
    const reachedGlobal = [...signatureChanged, ...dependents].find(isGlobal);
    if (reachedGlobal) return { fallbackReason: `global-scope file ${reachedGlobal} is affected by a signature change` };
    const invalid = new Set([...changed, ...dependents]);
    if (invalid.size > files.length * MAX_INCREMENTAL_SHARE) {
      return { fallbackReason: `${invalid.size} of ${files.length} files need reanalysis` };
    }

    const locate = changedDeclarationLocator(changedSources);
    const reused = new Map<string, FileSemanticOps>();
    for (const file of files) {
      if (invalid.has(file.path)) continue;
      const cachedOps = cache.entries[file.path].ops;
      // Only an indexed target can come from analysis; anything else is reanalyzed.
      const relocated = cachedOps.symbols.every((op) => op.op !== "symbol" || context.indexedPaths.has(op.path))
        ? relocateOps(cachedOps, changed, locate)
        : undefined;
      if (relocated) reused.set(file.path, relocated);
      else invalid.add(file.path);
    }

    const entries: Record<string, TypeScriptSemanticCacheEntry> = {};
    for (const [filePath, ops] of reused) entries[filePath] = { ...cache.entries[filePath], ops };
    projects.forEach((project, index) => {
      const targets = project.files.filter((file) => invalid.has(file.path));
      if (targets.length === 0) return;
      const roots = project.files.filter((file) => invalid.has(file.path) || isGlobal(file.path));
      const compilerProject = loadCompilerProject(repoRoot, project, configs[index], roots, programs.get(project.key)?.program);
      addEntries(entries, analyzeCompilerProject(compilerProject, context, new Set(targets.map((file) => file.path))), project.files);
    });
    const missing = files.find((file) => !entries[file.path]);
    if (missing) return { fallbackReason: `reanalysis produced no result for ${missing.path}` };
    return { entries, warnings, cacheable: true, analyzedFiles: invalid.size, reusedFiles: reused.size };
  } catch (error) {
    return { fallbackReason: `incremental analysis failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function addEntries(entries: Record<string, TypeScriptSemanticCacheEntry>, analyzed: AnalyzedFile[], projectFiles: TypeScriptSemanticSourceFile[]): void {
  const contentHashes = new Map(projectFiles.map((file) => [file.path, file.contentHash]));
  for (const file of analyzed) {
    entries[file.ops.path] = {
      contentHash: contentHashes.get(file.ops.path) ?? "",
      signature: file.signature,
      global: file.global,
      dependencies: file.dependencies,
      ops: file.ops
    };
  }
}

function skippedProjectWarning(project: SemanticProject, context: SemanticContext, error: unknown): ParserErrorFact {
  return semanticWarning(
    project.tsconfigPath ?? project.files[0]?.path ?? "tsconfig.json",
    context.snapshotId,
    context.indexedAt,
    `TypeScript semantic assist skipped: ${error instanceof Error ? error.message : String(error)}`
  );
}

type DeclarationLocate = (op: ResolveSymbolOp) => ResolveSymbolOp | undefined;

function changedDeclarationLocator(changedSources: ReadonlyMap<string, ts.SourceFile>): DeclarationLocate {
  const tables = new Map<string, DeclarationLocators>();
  return (op) => {
    const sourceFile = changedSources.get(op.path);
    if (!sourceFile || op.locator === undefined) return undefined;
    let table = tables.get(op.path);
    if (!table) {
      table = locatorsFor(sourceFile);
      tables.set(op.path, table);
    }
    const declaration = table.byLocator.get(op.locator);
    const info = declaration ? symbolInfoForDeclaration(declaration as ts.Declaration, sourceFile, op.info.name) : undefined;
    return declaration && info ? { ...op, info, range: rangeFromNode(sourceFile, declaration) } : undefined;
  };
}

/** Cached operations with targets in changed files moved to their new location, or undefined. */
function relocateOps(ops: FileSemanticOps, changed: ReadonlySet<string>, locate: DeclarationLocate): FileSemanticOps | undefined {
  if (!ops.symbols.some((op) => op.op === "symbol" && changed.has(op.path))) {
    return ops;
  }
  const symbols: SymbolPhaseOp[] = [];
  for (const op of ops.symbols) {
    if (op.op !== "symbol" || !changed.has(op.path)) {
      symbols.push(op);
      continue;
    }
    const relocated = locate(op);
    if (!relocated) return undefined;
    symbols.push(relocated);
  }
  return { ...ops, symbols };
}

const locatorTables = new WeakMap<ts.SourceFile, DeclarationLocators>();

function locatorsFor(sourceFile: ts.SourceFile): DeclarationLocators {
  let table = locatorTables.get(sourceFile);
  if (!table) {
    table = declarationLocators(sourceFile, (node) => {
      const info = symbolInfoForDeclaration(node as ts.Declaration, sourceFile, "");
      return info ? `${info.qualifiedName}\0${info.kind}` : undefined;
    });
    locatorTables.set(sourceFile, table);
  }
  return table;
}

function stableOpsJson(entries: Record<string, TypeScriptSemanticCacheEntry>): string {
  return JSON.stringify(Object.keys(entries).sort().map((filePath) => entries[filePath].ops));
}

function analyzeCompilerProject(project: CompilerProject, context: SemanticContext, projectPaths: Set<string>): AnalyzedFile[] {
  // Programs are cached by content, so the derived name set is cached with them.
  project.propertyAccessNames ??= resolvablePropertyAccessNames(
    project.program.getSourceFiles(),
    (sourceFile) => repoRelativePath(context.repoRoot, sourceFile.fileName) !== undefined
  );
  const options = project.program.getCompilerOptions();
  // Resolution depends only on the specifier and the containing directory.
  const resolutions = new Map<string, string | undefined>();
  const resolveModule = (specifier: string, containingFile: string): string | undefined => {
    const key = `${path.dirname(containingFile)}\0${specifier}`;
    if (!resolutions.has(key)) {
      resolutions.set(key, resolveModulePath(specifier, containingFile, options, context));
    }
    return resolutions.get(key);
  };
  const indexedRepoPath = (absolutePath: string): string | undefined => {
    const relativePath = repoRelativePath(context.repoRoot, absolutePath);
    return relativePath && context.indexedPaths.has(relativePath) ? relativePath : undefined;
  };
  const analyzed: AnalyzedFile[] = [];
  for (const sourceFile of project.program.getSourceFiles()) {
    const relativePath = repoRelativePath(context.repoRoot, sourceFile.fileName);
    if (!relativePath || !projectPaths.has(relativePath)) {
      continue;
    }
    const analysis: FileAnalysis = { sourceFile, relativePath, project, context, recorder: new SemanticOpRecorder(relativePath), resolveModule };
    analyzeImports(analysis);
    analyzeExports(analysis);
    analyzeReferences(analysis, project.propertyAccessNames);
    const ops = analysis.recorder.ops;
    const dependencies = new Set(directDependencies(sourceFile, resolveModule, indexedRepoPath));
    for (const op of ops.symbols) {
      if (op.op === "symbol") dependencies.add(op.path);
    }
    for (const op of ops.edges) {
      if (op.op === "import" && op.resolvedPath) dependencies.add(op.resolvedPath);
    }
    dependencies.delete(relativePath);
    analyzed.push({
      ops,
      signature: semanticSignature(sourceFile),
      global: affectsGlobalScope(sourceFile),
      dependencies: [...dependencies].sort()
    });
  }
  return analyzed;
}

interface FileAnalysis {
  sourceFile: ts.SourceFile;
  relativePath: string;
  project: CompilerProject;
  context: SemanticContext;
  recorder: SemanticOpRecorder;
  resolveModule: (specifier: string, containingFile: string) => string | undefined;
}

function analyzeImports({ sourceFile, recorder, resolveModule }: FileAnalysis): void {
  const record = (node: ts.Node, specifier: string, importedName: string | undefined, localName: string | undefined, reExport: boolean, typeOnly: boolean, resolvedPath: string | undefined) => {
    recorder.importEdge({ range: rangeFromNode(sourceFile, node), specifier, importedName, localName, reExport, typeOnly, resolvedPath });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const resolvedPath = resolveModule(specifier, sourceFile.fileName);
      const clause = node.importClause;
      if (!clause) {
        record(node, specifier, undefined, undefined, false, false, resolvedPath);
      } else {
        if (clause.name) {
          record(node, specifier, "default", clause.name.text, false, Boolean(clause.isTypeOnly), resolvedPath);
        }
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          record(node, specifier, "*", clause.namedBindings.name.text, false, Boolean(clause.isTypeOnly), resolvedPath);
        }
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) {
            record(spec, specifier, (spec.propertyName ?? spec.name).text, spec.name.text, false, Boolean(clause.isTypeOnly || spec.isTypeOnly), resolvedPath);
          }
        }
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const resolvedPath = resolveModule(specifier, sourceFile.fileName);
      const typeOnly = Boolean(node.isTypeOnly);
      if (!node.exportClause) {
        record(node, specifier, "*", "*", true, typeOnly, resolvedPath);
      } else if (ts.isNamespaceExport(node.exportClause)) {
        record(node, specifier, "*", node.exportClause.name.text, true, typeOnly, resolvedPath);
      } else if (ts.isNamedExports(node.exportClause)) {
        for (const spec of node.exportClause.elements) {
          record(spec, specifier, (spec.propertyName ?? spec.name).text, spec.name.text, true, Boolean(typeOnly || spec.isTypeOnly), resolvedPath);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function analyzeExports(analysis: FileAnalysis): void {
  const { sourceFile, project, context, relativePath, recorder } = analysis;
  const moduleSymbol = project.checker.getSymbolAtLocation(sourceFile);
  if (moduleSymbol) {
    for (const exportSymbol of project.checker.getExportsOfModule(moduleSymbol)) {
      const targetSymbol = symbolFromTsSymbol(exportSymbol, analysis);
      if (targetSymbol) {
        if (targetSymbol.path === relativePath) {
          recorder.markExported(targetSymbol);
        }
        const exportDeclaration = exportSymbol.declarations?.find((declaration) => repoRelativePath(context.repoRoot, declaration.getSourceFile().fileName) === relativePath);
        if (exportDeclaration && targetSymbol.path !== relativePath) {
          recordUsage(analysis, exportDeclaration, exportSymbol.name, typeUsageKind(targetSymbol), `re-export ${exportSymbol.name}`, targetSymbol);
        }
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) {
        if (spec.name.text !== "default") {
          continue;
        }
        const target = symbolFromNode(spec.propertyName ?? spec.name, analysis);
        recorder.defaultExport(rangeFromNode(sourceFile, spec.name), target?.kind ?? "unknown");
        if (target) {
          recordUsage(analysis, spec, (spec.propertyName ?? spec.name).text, typeUsageKind(target), "local default export alias", target);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function analyzeReferences(analysis: FileAnalysis, propertyAccessNames: ReadonlySet<string>): void {
  const { sourceFile } = analysis;
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const target = symbolFromNode(node.tagName, analysis);
      const name = node.tagName.getText(sourceFile);
      if (target && /^[A-Z]/.test(name)) {
        recordUsage(analysis, node.tagName, name, "reference", `jsx component ${name}`, target);
      }
    }

    // Resolving a member forces the checker to type its receiver; skip names
    // that cannot resolve to a recorded declaration (see typescript-member-names).
    if (ts.isPropertyAccessExpression(node) && propertyAccessNames.has(node.name.text)) {
      const target = symbolFromNode(node.name, analysis);
      if (target) {
        const name = compactTsName(node.getText(sourceFile));
        const isCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
        recordUsage(analysis, node, name, isCall ? "call" : "reference", isCall ? `method call ${name}` : `property reference ${name}`, target);
      }
    }

    if (ts.isTypeReferenceNode(node)) {
      const target = symbolFromNode(node.typeName, analysis);
      if (target) {
        const name = compactTsName(node.typeName.getText(sourceFile));
        recordUsage(analysis, node.typeName, name, "type_reference", `type reference ${name}`, target);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function recordUsage(
  { sourceFile, recorder }: FileAnalysis,
  node: ts.Node,
  name: string,
  kind: UsageSiteFact["kind"],
  text: string,
  target: SymbolHandle
): void {
  recorder.usage({
    range: rangeFromNode(sourceFile, node),
    name,
    kind,
    text: text.replace(/\s+/g, " ").slice(0, 240),
    target: target.ref,
    confidence: "authoritative",
    enclosing: enclosingDeclaration(sourceFile, node)
  });
}

function symbolFromNode(node: ts.Node, analysis: FileAnalysis): SymbolHandle | undefined {
  const symbol = analysis.project.checker.getSymbolAtLocation(node);
  return symbol ? symbolFromTsSymbol(symbol, analysis) : undefined;
}

function symbolFromTsSymbol(symbol: ts.Symbol, { project, context, recorder }: FileAnalysis): SymbolHandle | undefined {
  const target = safeAliasedSymbol(project.checker, symbol);
  const declarations = target.declarations ?? symbol.declarations ?? [];
  let chosen: { relativePath: string; augmentation: boolean; sourceFile: ts.SourceFile; declaration: ts.Declaration; info: SymbolInfo } | undefined;
  for (const declaration of declarations) {
    const sourceFile = declaration.getSourceFile();
    const relativePath = repoRelativePath(context.repoRoot, sourceFile.fileName);
    if (!relativePath || !context.indexedPaths.has(relativePath)) {
      continue;
    }
    // A symbol merged across files lists its declarations in program file
    // order, which differs between full and partial programs. Prefer the
    // primary declaration over module and global augmentations, then path
    // order, so the choice does not depend on that order.
    const augmentation = isInsideAugmentation(declaration);
    if (chosen && (Number(chosen.augmentation) - Number(augmentation) || chosen.relativePath.localeCompare(relativePath)) <= 0) {
      continue;
    }
    const info = symbolInfoForDeclaration(declaration, sourceFile, target.name);
    if (info) {
      chosen = { relativePath, augmentation, sourceFile, declaration, info };
    }
  }
  if (!chosen) {
    return undefined;
  }
  const { relativePath, sourceFile, declaration, info } = chosen;
  return recorder.resolveSymbol(relativePath, info, rangeFromNode(sourceFile, declaration), locatorsFor(sourceFile).byNode.get(declaration));
}

function isInsideAugmentation(declaration: ts.Node): boolean {
  for (let node = declaration.parent; node; node = node.parent) {
    if (ts.isModuleDeclaration(node) && (ts.isStringLiteral(node.name) || (node.flags & ts.NodeFlags.GlobalAugmentation) !== 0)) {
      return true;
    }
  }
  return false;
}

function safeAliasedSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  if ((symbol.flags & ts.SymbolFlags.Alias) === 0) {
    return symbol;
  }
  try {
    return checker.getAliasedSymbol(symbol);
  } catch {
    return symbol;
  }
}

function symbolInfoForDeclaration(
  declaration: ts.Declaration,
  sourceFile: ts.SourceFile,
  fallbackName: string
): SymbolInfo | undefined {
  if (ts.isFunctionDeclaration(declaration)) {
    const name = declaration.name?.text ?? (hasDefaultExport(declaration) ? "default" : fallbackName);
    return { name, qualifiedName: name === "default" ? "default export" : name, kind: "function", exported: isExportedDeclaration(declaration) };
  }
  if (ts.isClassDeclaration(declaration)) {
    const name = declaration.name?.text ?? (hasDefaultExport(declaration) ? "default" : fallbackName);
    return { name, qualifiedName: name === "default" ? "default export" : name, kind: "class", exported: isExportedDeclaration(declaration) };
  }
  if (ts.isInterfaceDeclaration(declaration)) {
    return { name: declaration.name.text, qualifiedName: declaration.name.text, kind: "interface", exported: isExportedDeclaration(declaration) };
  }
  if (ts.isTypeAliasDeclaration(declaration)) {
    return { name: declaration.name.text, qualifiedName: declaration.name.text, kind: "type", exported: isExportedDeclaration(declaration) };
  }
  if (ts.isEnumDeclaration(declaration)) {
    return { name: declaration.name.text, qualifiedName: declaration.name.text, kind: "enum", exported: isExportedDeclaration(declaration) };
  }
  if (ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration)) {
    const name = propertyNameText(declaration.name, sourceFile);
    if (!name) {
      return undefined;
    }
    const parentName = declaration.parent && (ts.isClassLike(declaration.parent) || ts.isInterfaceDeclaration(declaration.parent)) ? declaration.parent.name?.text : undefined;
    const objectName =
      declaration.parent && ts.isObjectLiteralExpression(declaration.parent) ? objectLiteralOwnerName(declaration.parent) : undefined;
    return {
      name,
      qualifiedName: parentName ? `${parentName}.${name}` : objectName ? `${objectName}.${name}` : name,
      kind: "method",
      exported: Boolean(parentName && isExportedDeclaration(declaration.parent as ts.Declaration))
    };
  }
  if (ts.isPropertyAssignment(declaration)) {
    const name = propertyNameText(declaration.name, sourceFile);
    const objectName = declaration.parent && ts.isObjectLiteralExpression(declaration.parent) ? objectLiteralOwnerName(declaration.parent) : undefined;
    if (name && objectName && declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
      return {
        name,
        qualifiedName: `${objectName}.${name}`,
        kind: "method",
        exported: objectLiteralOwnerExported(declaration.parent)
      };
    }
  }
  if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)) {
    const name = declaration.name.text;
    return { name, qualifiedName: name, kind: variableSymbolKind(declaration), exported: variableDeclarationExported(declaration) };
  }
  if (ts.isFunctionExpression(declaration) && declaration.name) {
    return { name: declaration.name.text, qualifiedName: declaration.name.text, kind: "function", exported: isDefaultExportAssignment(declaration) };
  }
  return undefined;
}

function resolveModulePath(specifier: string, containingFile: string, options: ts.CompilerOptions, context: SemanticContext): string | undefined {
  const resolved = ts.resolveModuleName(specifier, containingFile, options, ts.sys).resolvedModule?.resolvedFileName;
  if (!resolved) {
    return undefined;
  }
  const relativePath = repoRelativePath(context.repoRoot, resolved.replace(/\.d\.ts$/u, ".ts"));
  if (relativePath && context.indexedPaths.has(relativePath)) {
    return relativePath;
  }
  const directRelativePath = repoRelativePath(context.repoRoot, resolved);
  return directRelativePath && context.indexedPaths.has(directRelativePath) ? directRelativePath : undefined;
}

function repoRelativePath(repoRoot: string, fileName: string): string | undefined {
  const absolute = path.resolve(fileName);
  if (!isSubpath(absolute, repoRoot)) {
    return undefined;
  }
  const relative = normalizePath(path.relative(repoRoot, absolute));
  if (!relative || relative.startsWith("node_modules/")) {
    return undefined;
  }
  return relative;
}

/** The nearest ancestor declaration; usages resolve it to a symbol when applied. */
function enclosingDeclaration(sourceFile: ts.SourceFile, node: ts.Node): { info: SymbolInfo; range: Range } | undefined {
  let current = node.parent;
  while (current) {
    const info = symbolInfoForDeclaration(current as ts.Declaration, sourceFile, "");
    if (info) {
      return { info, range: rangeFromNode(sourceFile, current) };
    }
    current = current.parent;
  }
  return undefined;
}

function rangeFromNode(sourceFile: ts.SourceFile, node: ts.Node): Range {
  const start = node.getStart(sourceFile);
  return rangeFromOffsets(sourceFile.text, start, node.end);
}

function rangeFromOffsets(sourceText: string, start: number, end: number): Range {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < start; index += 1) {
    if (sourceText.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }
  let endLine = line;
  for (let index = start; index < end; index += 1) {
    if (sourceText.charCodeAt(index) === 10) {
      endLine += 1;
    }
  }
  return {
    startLine: line,
    endLine,
    startByte: start,
    endByte: end
  };
}

function variableSymbolKind(declaration: ts.VariableDeclaration): SymbolFact["kind"] {
  const initializer = declaration.initializer;
  return initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? "function" : "variable";
}

function variableDeclarationExported(declaration: ts.VariableDeclaration): boolean {
  const statement = declaration.parent?.parent;
  return Boolean(statement && ts.isVariableStatement(statement) && isExportedDeclaration(statement));
}

function objectLiteralOwnerName(node: ts.ObjectLiteralExpression): string | undefined {
  const parent = node.parent;
  return parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : undefined;
}

function objectLiteralOwnerExported(node: ts.ObjectLiteralExpression): boolean {
  const parent = node.parent;
  return parent && ts.isVariableDeclaration(parent) ? variableDeclarationExported(parent) : false;
}

function isExportedDeclaration(declaration: ts.Declaration | ts.VariableStatement): boolean {
  return Boolean(ts.canHaveModifiers(declaration) && ts.getModifiers(declaration)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultExport(node: ts.Node): boolean {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword));
}

function isDefaultExportAssignment(declaration: ts.FunctionExpression): boolean {
  let current: ts.Node | undefined = declaration.parent;
  while (current) {
    if (ts.isExportAssignment(current) && !current.isExportEquals) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function propertyNameText(name: ts.PropertyName | undefined, sourceFile: ts.SourceFile): string | undefined {
  if (!name) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  const text = name.getText(sourceFile).replace(/^["']|["']$/gu, "");
  return /^[A-Za-z_$][\w$]*$/u.test(text) ? text : undefined;
}

function typeUsageKind(symbol: Pick<SymbolFact, "kind">): UsageSiteFact["kind"] {
  return symbol.kind === "interface" || symbol.kind === "type" || symbol.kind === "enum" ? "type_reference" : "reference";
}

function compactTsName(value: string): string {
  const compact = value.replace(/\s+/gu, " ").trim();
  return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
}

function dedupeSymbols(symbols: SymbolFact[]): SymbolFact[] {
  const byKey = new Map<string, SymbolFact>();
  for (const symbol of symbols) {
    const key = `${symbol.path}\0${symbol.qualifiedName}\0${symbol.kind}\0${symbol.range?.startByte ?? -1}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, symbol);
    } else if (factSourcePriority(symbol.source) > factSourcePriority(existing.source)) {
      byKey.set(key, { ...symbol, exported: symbol.exported || existing.exported });
    } else if (symbol.exported && !existing.exported) {
      existing.exported = true;
    }
  }
  return [...byKey.values()];
}

function dedupeUsages(usages: UsageSiteFact[]): UsageSiteFact[] {
  const byKey = new Map<string, UsageSiteFact>();
  for (const usage of usages) {
    const locationKey = usage.range ? String(usage.range.startByte) : `${usage.id}:${usage.text}`;
    const key = `${usage.path}\0${usage.name}\0${usage.kind}\0${locationKey}`;
    const existing = byKey.get(key);
    if (!existing || factSourcePriority(usage.source) > factSourcePriority(existing.source) || (!existing.targetSymbolId && usage.targetSymbolId)) {
      byKey.set(key, usage);
    }
  }
  return [...byKey.values()];
}

function dedupeImports(imports: ImportEdgeFact[]): ImportEdgeFact[] {
  const byKey = new Map<string, ImportEdgeFact>();
  for (const imp of imports) {
    const key = `${imp.path}\0${imp.specifier}\0${imp.importedName ?? ""}\0${imp.localName ?? ""}\0${Boolean(imp.reExport)}\0${Boolean(imp.typeOnly)}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, imp);
    } else if (!existing.resolvedPath && imp.resolvedPath) {
      existing.resolvedPath = imp.resolvedPath;
    }
  }
  return [...byKey.values()];
}

function factSourcePriority(source: string): number {
  if (source === "typescript-compiler") {
    return 3;
  }
  if (source === "typescript-syntax") {
    return 2;
  }
  return 1;
}

function dedupeParserErrors(errors: ParserErrorFact[]): ParserErrorFact[] {
  const seen = new Set<string>();
  const result: ParserErrorFact[] = [];
  for (const error of errors) {
    const key = `${error.path}\0${error.source}\0${error.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(error);
  }
  return result;
}

function sortSymbols(symbols: SymbolFact[]): SymbolFact[] {
  return symbols.sort((a, b) => a.path.localeCompare(b.path) || (a.range?.startByte ?? 0) - (b.range?.startByte ?? 0) || a.qualifiedName.localeCompare(b.qualifiedName));
}

function sortUsages(usages: UsageSiteFact[]): UsageSiteFact[] {
  return usages.sort((a, b) => a.path.localeCompare(b.path) || (a.range?.startByte ?? 0) - (b.range?.startByte ?? 0) || a.name.localeCompare(b.name));
}

function sortImports(imports: ImportEdgeFact[]): ImportEdgeFact[] {
  return imports.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      (a.range?.startByte ?? 0) - (b.range?.startByte ?? 0) ||
      a.specifier.localeCompare(b.specifier) ||
      (a.importedName ?? "").localeCompare(b.importedName ?? "") ||
      (a.localName ?? "").localeCompare(b.localName ?? "")
  );
}

function sortParserErrors(errors: ParserErrorFact[]): ParserErrorFact[] {
  return errors.sort((a, b) => a.path.localeCompare(b.path) || a.message.localeCompare(b.message));
}
