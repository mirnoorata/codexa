import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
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
import { isSubpath, normalizePath, stableId } from "../util.js";
import { resolvablePropertyAccessNames } from "./typescript-member-names.js";
import {
  applySemanticOps,
  rebuildSemanticMergeIndexes,
  rebuildSymbolMaps,
  semanticBaseFact,
  SemanticOpRecorder,
  type FileSemanticOps,
  type SemanticContext,
  type SymbolHandle,
  type SymbolInfo
} from "./typescript-ops.js";

export interface TypeScriptSemanticSourceFile {
  path: string;
  absolutePath: string;
  contentHash: string;
}

interface SemanticProject {
  key: string;
  tsconfigPath?: string;
  contextHash: string;
  files: TypeScriptSemanticSourceFile[];
}

interface CompilerProject {
  program: ts.Program;
  checker: ts.TypeChecker;
  warnings: ParserErrorFact[];
  propertyAccessNames?: ReadonlySet<string>;
}

const MAX_COMPILER_PROJECT_CACHE_ENTRIES = 6;
const compilerProjectCache = new Map<string, CompilerProject>();

export async function applyTypeScriptSemanticAssist(
  index: CodexaIndex,
  options: {
    repoRoot: string;
    files: TypeScriptSemanticSourceFile[];
  }
): Promise<CodexaIndex> {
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
    return index;
  }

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

  const projects = groupSemanticProjects(index, semanticFiles, options.files);
  const fileOps: FileSemanticOps[] = [];
  for (const project of projects) {
    try {
      const compilerProject = await loadCompilerProject(repoRoot, project, context.snapshotId, context.indexedAt);
      context.parserErrors.push(...compilerProject.warnings);
      fileOps.push(...analyzeCompilerProject(compilerProject, context, new Set(project.files.map((file) => file.path))));
    } catch (error) {
      context.parserErrors.push(
        semanticWarning(
          project.tsconfigPath ?? project.files[0]?.path ?? "tsconfig.json",
          context.snapshotId,
          context.indexedAt,
          `TypeScript semantic assist skipped: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }
  // Path order, not the compiler's source-file order: results then depend only
  // on file contents, which is what lets per-file results be cached.
  applySemanticOps(context, fileOps.sort((a, b) => a.path.localeCompare(b.path)));

  return {
    ...index,
    symbols: sortSymbols(dedupeSymbols(context.symbols)),
    usageSites: sortUsages(dedupeUsages(context.usageSites)),
    imports: sortImports(dedupeImports(context.imports)),
    parserErrors: sortParserErrors(dedupeParserErrors(context.parserErrors))
  };
}

function groupSemanticProjects(index: CodexaIndex, files: TypeScriptSemanticSourceFile[], allFiles: TypeScriptSemanticSourceFile[]): SemanticProject[] {
  const tsconfigs = new Set(index.files.filter((file) => path.posix.basename(file.path) === "tsconfig.json").map((file) => file.path));
  const contextHash = hashText(
    allFiles
      .filter((file) => path.posix.basename(file.path) === "tsconfig.json" || path.posix.basename(file.path) === "package.json")
      .map((file) => `${file.path}:${file.contentHash}`)
      .sort()
      .join("\n")
  );
  const groups = new Map<string, SemanticProject>();
  for (const file of files) {
    const tsconfigPath = nearestTsconfig(file.path, tsconfigs);
    const key = tsconfigPath ?? "<implicit>";
    const existing = groups.get(key) ?? { key, tsconfigPath, contextHash, files: [] };
    existing.files.push(file);
    groups.set(key, existing);
  }
  return [...groups.values()]
    .map((project) => ({ ...project, files: project.files.sort((a, b) => a.path.localeCompare(b.path)) }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function nearestTsconfig(filePath: string, tsconfigs: Set<string>): string | undefined {
  let dir = path.posix.dirname(filePath);
  while (true) {
    const candidate = dir === "." ? "tsconfig.json" : `${dir}/tsconfig.json`;
    if (tsconfigs.has(candidate)) {
      return candidate;
    }
    if (dir === ".") {
      return undefined;
    }
    dir = path.posix.dirname(dir);
  }
}

async function loadCompilerProject(
  repoRoot: string,
  project: SemanticProject,
  snapshotId: string,
  indexedAt: string
): Promise<CompilerProject> {
  const config = await compilerOptionsForProject(repoRoot, project, snapshotId, indexedAt);
  const rootsHash = hashText(project.files.map((file) => `${file.path}:${file.contentHash}`).join("\n"));
  const cacheKey = `${repoRoot}:${project.key}:${config.configHash}:${project.contextHash}:${rootsHash}`;
  const cached = compilerProjectCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const rootNames = project.files.map((file) => file.absolutePath);
  const program = ts.createProgram({
    rootNames,
    options: config.options
  });
  const compilerProject = {
    program,
    checker: program.getTypeChecker(),
    warnings: config.warnings
  };
  rememberCompilerProject(cacheKey, compilerProject);
  return compilerProject;
}

function rememberCompilerProject(cacheKey: string, project: CompilerProject): void {
  compilerProjectCache.set(cacheKey, project);
  while (compilerProjectCache.size > MAX_COMPILER_PROJECT_CACHE_ENTRIES) {
    const oldestKey = compilerProjectCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    compilerProjectCache.delete(oldestKey);
  }
}

async function compilerOptionsForProject(
  repoRoot: string,
  project: SemanticProject,
  snapshotId: string,
  indexedAt: string
): Promise<{ options: ts.CompilerOptions; configHash: string; warnings: ParserErrorFact[] }> {
  const defaults: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true
  };
  const warnings: ParserErrorFact[] = [];
  if (!project.tsconfigPath) {
    return { options: defaults, configHash: "implicit", warnings };
  }

  const configPath = path.join(repoRoot, project.tsconfigPath);
  let configText = "";
  try {
    configText = await fs.readFile(configPath, "utf8");
  } catch (error) {
    warnings.push(semanticWarning(project.tsconfigPath, snapshotId, indexedAt, `Unable to read tsconfig: ${String(error)}`));
    return { options: defaults, configHash: "missing", warnings };
  }

  const parsedJson = ts.parseConfigFileTextToJson(configPath, configText);
  if (parsedJson.error) {
    warnings.push(semanticWarning(project.tsconfigPath, snapshotId, indexedAt, flattenDiagnostic(parsedJson.error)));
    return { options: defaults, configHash: hashText(configText), warnings };
  }
  const parsed = ts.parseJsonConfigFileContent(parsedJson.config, ts.sys, path.dirname(configPath), defaults, configPath);
  for (const diagnostic of parsed.errors.slice(0, 5)) {
    warnings.push(semanticWarning(project.tsconfigPath, snapshotId, indexedAt, flattenDiagnostic(diagnostic)));
  }
  return {
    options: {
      ...defaults,
      ...parsed.options,
      noEmit: true,
      allowJs: true,
      checkJs: false,
      skipLibCheck: true
    },
    configHash: hashText(configText),
    warnings
  };
}

function analyzeCompilerProject(project: CompilerProject, context: SemanticContext, projectPaths: Set<string>): FileSemanticOps[] {
  // Programs are cached by content, so the derived name set is cached with them.
  project.propertyAccessNames ??= resolvablePropertyAccessNames(
    project.program.getSourceFiles(),
    (sourceFile) => repoRelativePath(context.repoRoot, sourceFile.fileName) !== undefined
  );
  const fileOps: FileSemanticOps[] = [];
  for (const sourceFile of project.program.getSourceFiles()) {
    const relativePath = repoRelativePath(context.repoRoot, sourceFile.fileName);
    if (!relativePath || !projectPaths.has(relativePath)) {
      continue;
    }
    const analysis: FileAnalysis = { sourceFile, relativePath, project, context, recorder: new SemanticOpRecorder(relativePath) };
    analyzeImports(analysis);
    analyzeExports(analysis);
    analyzeReferences(analysis, project.propertyAccessNames);
    fileOps.push(analysis.recorder.ops);
  }
  return fileOps;
}

interface FileAnalysis {
  sourceFile: ts.SourceFile;
  relativePath: string;
  project: CompilerProject;
  context: SemanticContext;
  recorder: SemanticOpRecorder;
}

function analyzeImports({ sourceFile, project, context, recorder }: FileAnalysis): void {
  const record = (node: ts.Node, specifier: string, importedName: string | undefined, localName: string | undefined, reExport: boolean, typeOnly: boolean, resolvedPath: string | undefined) => {
    recorder.importEdge({ range: rangeFromNode(sourceFile, node), specifier, importedName, localName, reExport, typeOnly, resolvedPath });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const resolvedPath = resolveModulePath(specifier, sourceFile.fileName, project.program.getCompilerOptions(), context);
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
      const resolvedPath = resolveModulePath(specifier, sourceFile.fileName, project.program.getCompilerOptions(), context);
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
  for (const declaration of declarations) {
    const sourceFile = declaration.getSourceFile();
    const relativePath = repoRelativePath(context.repoRoot, sourceFile.fileName);
    if (!relativePath || !context.indexedPaths.has(relativePath)) {
      continue;
    }
    const symbolInfo = symbolInfoForDeclaration(declaration, sourceFile, target.name);
    if (!symbolInfo) {
      continue;
    }
    return recorder.resolveSymbol(relativePath, symbolInfo, rangeFromNode(sourceFile, declaration));
  }
  return undefined;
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

function semanticWarning(pathValue: string, snapshotId: string, indexedAt: string, message: string): ParserErrorFact {
  return {
    ...semanticBaseFact("ParserError", pathValue, snapshotId, indexedAt, "typescript-compiler", "heuristic"),
    id: stableId("ts-semantic-warning", pathValue, message),
    type: "ParserError",
    path: pathValue,
    message
  };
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

function flattenDiagnostic(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, " ").slice(0, 500);
}

function hashText(value: string): string {
  return createHash("sha1").update(value).digest("hex");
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
