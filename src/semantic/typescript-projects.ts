import { compilerLibraries } from "../instacalc.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { CodexaIndex, ParserErrorFact } from "../types.js";
import { stableId } from "../util.js";
import { semanticBaseFact } from "./typescript-ops.js";

export interface TypeScriptSemanticSourceFile {
  path: string;
  absolutePath: string;
  contentHash: string;
}

export interface SemanticProject {
  key: string;
  tsconfigPath?: string;
  contextHash: string;
  /** Contents of every source file and outside input a program can read. */
  inputsHash: string;
  files: TypeScriptSemanticSourceFile[];
}

/** A file the compiler can read whose contents analysis does not track itself. */
export interface TypeScriptOpaqueFile {
  path: string;
  contentHash: string;
}

// Where package managers record what is installed. Type declarations under
// node_modules are not indexed, so these stand in for their contents.
const DEPENDENCY_STATE_FILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "node_modules/.package-lock.json",
  "node_modules/.yarn-state.yml",
  "node_modules/.modules.yaml",
  "node_modules/.yarn-integrity"
];
const COMPILER_READABLE_FILE = /\.(?:[cm]?[jt]sx?|json)$/iu;

/**
 * Inputs the compiler reads that are not analyzed files: indexed files over
 * the source size cap, and the dependency state of every package directory.
 * Dependency files contribute their size and modification time.
 */
export async function externalSemanticInputs(
  repoRoot: string,
  allFiles: readonly TypeScriptSemanticSourceFile[],
  opaqueFiles: readonly TypeScriptOpaqueFile[]
): Promise<string> {
  const packageDirectories = new Set(["."]);
  for (const file of allFiles) {
    if (path.posix.basename(file.path) === "package.json") packageDirectories.add(path.posix.dirname(file.path));
  }
  const candidates = [...packageDirectories].flatMap((directory) => DEPENDENCY_STATE_FILES.map((name) => path.posix.join(directory, name)));
  const dependencyState = await Promise.all(
    candidates.map(async (relativePath) => {
      try {
        const stats = await fs.stat(path.join(repoRoot, relativePath));
        return stats.isFile() ? `dependency:${relativePath}:${stats.size}:${stats.mtimeMs}` : undefined;
      } catch {
        return undefined;
      }
    })
  );
  const opaque = opaqueFiles.filter((file) => COMPILER_READABLE_FILE.test(file.path)).map((file) => `opaque:${file.path}:${file.contentHash}`);
  return hashText([...opaque, ...dependencyState.filter((line): line is string => line !== undefined)].sort().join("\n"));
}

export interface ProjectCompilerConfig {
  options: ts.CompilerOptions;
  /** Hash of the effective options, so `extends` chains are covered too. */
  configHash: string;
  warnings: ParserErrorFact[];
}

export interface CompilerProject {
  program: ts.Program;
  checker: ts.TypeChecker;
  warnings: ParserErrorFact[];
  propertyAccessNames?: ReadonlySet<string>;
}

const MAX_COMPILER_PROJECT_CACHE_ENTRIES = 6;
const compilerProjectCache = new Map<string, CompilerProject>();

export function groupSemanticProjects(
  index: CodexaIndex,
  files: TypeScriptSemanticSourceFile[],
  allFiles: TypeScriptSemanticSourceFile[],
  externalInputsHash: string
): SemanticProject[] {
  const tsconfigs = new Set(index.files.filter((file) => path.posix.basename(file.path) === "tsconfig.json").map((file) => file.path));
  const contextHash = hashText(
    allFiles
      .filter((file) => path.posix.basename(file.path) === "tsconfig.json" || path.posix.basename(file.path) === "package.json")
      .map((file) => `${file.path}:${file.contentHash}`)
      .sort()
      .join("\n")
  );
  const inputsHash = hashText(`${externalInputsHash}\n${allFiles.map((file) => `${file.path}:${file.contentHash}`).sort().join("\n")}`);
  const groups = new Map<string, SemanticProject>();
  for (const file of files) {
    const tsconfigPath = nearestTsconfig(file.path, tsconfigs);
    const key = tsconfigPath ?? "<implicit>";
    const existing = groups.get(key) ?? { key, tsconfigPath, contextHash, inputsHash, files: [] };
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

/**
 * A program rooted at `roots` (a project's files, or the subset an incremental
 * pass reanalyzes). Source files of `oldProgram` whose text is unchanged are
 * reused instead of parsed again. A program also reads files that are not
 * roots, so a remembered program is reused only while every input matches.
 */
export function loadCompilerProject(
  repoRoot: string,
  project: SemanticProject,
  config: ProjectCompilerConfig,
  roots: readonly TypeScriptSemanticSourceFile[],
  oldProgram?: ts.Program
): CompilerProject {
  const rootsHash = hashText(roots.map((file) => file.path).join("\n"));
  const cacheKey = `${repoRoot}:${project.key}:${config.configHash}:${project.contextHash}:${project.inputsHash}:${rootsHash}`;
  const cached = compilerProjectCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const host = ts.createCompilerHost(config.options);
  const libraries = compilerLibraries;
  if (libraries) {
    // TypeScript normally reads lib.*.d.ts beside its own JS module.
    // Only supply embedded files in that virtual directory.
    const libDir = path.dirname(host.getDefaultLibFileName(config.options));
    const library = (file: string) => path.dirname(file) === libDir && Object.hasOwn(libraries, path.basename(file))
      ? libraries[path.basename(file)] : undefined;
    const { readFile, fileExists } = host;
    host.readFile = (file) => library(file) ?? readFile(file);
    host.fileExists = (file) => library(file) !== undefined || fileExists(file);
  }
  if (oldProgram) {
    const parseSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
      const previous = oldProgram.getSourceFile(fileName);
      if (previous && !shouldCreateNewSourceFile && host.readFile(fileName) === previous.text) {
        return previous;
      }
      return parseSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    };
  }
  const program = ts.createProgram({
    rootNames: roots.map((file) => file.absolutePath),
    options: config.options,
    host,
    oldProgram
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

export async function compilerOptionsForProject(
  repoRoot: string,
  project: SemanticProject,
  snapshotId: string,
  indexedAt: string
): Promise<ProjectCompilerConfig> {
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
  const options: ts.CompilerOptions = {
    ...defaults,
    ...parsed.options,
    noEmit: true,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true
  };
  return {
    options,
    configHash: hashText(`${configText}\n${JSON.stringify(options)}`),
    warnings
  };
}

export function semanticWarning(pathValue: string, snapshotId: string, indexedAt: string, message: string): ParserErrorFact {
  return {
    ...semanticBaseFact("ParserError", pathValue, snapshotId, indexedAt, "typescript-compiler", "heuristic"),
    id: stableId("ts-semantic-warning", pathValue, message),
    type: "ParserError",
    path: pathValue,
    message
  };
}

function flattenDiagnostic(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, " ").slice(0, 500);
}

export function hashText(value: string): string {
  return createHash("sha1").update(value).digest("hex");
}
