import path from "node:path";
import type { LanguageId } from "./types.js";

const GENERATED_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".codex",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".vite",
  ".cache",
  ".pytest_cache",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".mypy_cache",
  ".ruff_cache"
]);

const GENERATED_SOURCE_SEGMENTS = new Set(["generated", "__generated__", "gen"]);

export function languageForPath(filePath: string): LanguageId {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".ic") return "instacalc";
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
    return "typescript";
  }
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
    return "javascript";
  }
  if (ext === ".py") {
    return "python";
  }
  if (ext === ".rs") {
    return "rust";
  }
  if (ext === ".go") {
    return "go";
  }
  if (ext === ".java") {
    return "java";
  }
  if (ext === ".cs") {
    return "csharp";
  }
  if ([".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx"].includes(ext)) {
    return "cpp";
  }
  if (ext === ".c" || ext === ".h") {
    return "c";
  }
  if (ext === ".rb") {
    return "ruby";
  }
  if (ext === ".php") {
    return "php";
  }
  if (ext === ".json") {
    return "json";
  }
  if (ext === ".md" || ext === ".mdx" || ext === ".rst" || ext === ".txt") {
    return "markdown";
  }
  return "unknown";
}

export function isSourcePath(filePath: string): boolean {
  const language = languageForPath(filePath);
  return (
    language !== "unknown" ||
    /^scripts\/[^/]+\.sh$/.test(filePath) ||
    filePath.endsWith(".service")
  );
}

export function shouldSkipPath(filePath: string): boolean {
  const parts = filePath.split(/[\\/]/);
  if (parts.some((part) => GENERATED_SEGMENTS.has(part))) {
    return true;
  }
  return (
    filePath.endsWith(".min.js") ||
    filePath.endsWith(".map") ||
    filePath.endsWith(".lock") ||
    filePath.endsWith("package-lock.json") ||
    filePath.endsWith("pnpm-lock.yaml") ||
    filePath.endsWith("yarn.lock")
  );
}

export function isGeneratedPath(filePath: string): boolean {
  const normalized = filePath.toLowerCase();
  const parts = normalized.split(/[\\/]/);
  return (
    parts.some((part) => GENERATED_SOURCE_SEGMENTS.has(part)) ||
    /(^|\/)[^/]+(\.generated|\.gen)\.[cm]?[jt]sx?$/.test(normalized) ||
    /(^|\/)[^/]+(_pb2|_pb2_grpc)\.py$/.test(normalized)
  );
}

export function isTestPath(filePath: string): boolean {
  const normalized = filePath.toLowerCase();
  return (
    /(^|\/)(tests?|__tests__)\//.test(normalized) ||
    /\.(test|spec|cy)\.[cm]?[jt]sx?$/.test(normalized) ||
    /(^|\/)test_[^/]+\.py$/.test(normalized) ||
    /(^|\/)[^/]+_test\.py$/.test(normalized) ||
    /(^|\/)[^/]+_test\.go$/.test(normalized)
  );
}

const TEST_SUPPORT_SEGMENTS = new Set([
  "__fixtures__",
  "__helpers__",
  "__mocks__",
  "__snapshots__",
  "data",
  "fakes",
  "fixture",
  "fixtures",
  "helper",
  "helpers",
  "mocks",
  "snapshots",
  "stubs",
  "support",
  "test-data",
  "testdata",
  "utils"
]);
const TEST_SUPPORT_NAME =
  /(?:^|[-_.])(?:bootstrap|conftest|fakes?|factor(?:y|ies)|fixtures?|helpers?|mocks?|setup|stubs?|support|teardown|utils?)(?:$|[-_.])/u;
// Shared modules that unittest's test*.py pattern also matches, after "test":
// testcase(s).py, testbase.py, testdata.py, testing.py, testlib.py.
const UNITTEST_SUPPORT_MODULE = /^(?:base|cases?|data|ing|lib)(?:$|[-_.])/u;
// Code in test directories of languages without a naming rule below (Ruby
// Minitest, PHPUnit, C#, C/C++ and other runners with their own discovery).
const DIRECTORY_TEST_EXTENSION = /\.(?:rb|php|cs|c|cc|cpp|cxx|swift|scala|groovy|exs?|dart)$/u;

/**
 * True when a test runner would execute the file as a test module, as opposed
 * to test-support material that merely lives in a test directory (helpers,
 * fixtures, setup files, snapshots, data, READMEs). `isTestPath` answers "is
 * this test territory?"; recommendations and verification obligations need
 * this narrower answer, or they ask for checks no runner can perform.
 *
 * Naming conventions follow runner defaults: Vitest/Jest/Mocha/Cypress
 * `*.test|spec|cy.*`, pytest `test_*.py` / `*_test.py`, unittest `test*.py`
 * (except helper names such as `testUtils.py` or `testcase.py`, and modules
 * in support directories), Go `*_test.go`,
 * Maven/Gradle `Test*` / `*Test(s)` / `*TestCase` / `*IT` (and Kotest
 * `*Spec`). Cargo runs each top-level `tests/*.rs` and `tests/<name>/main.rs`
 * as an integration test. Plain JavaScript, TypeScript and shell files in a
 * test directory are runnable for directory-collecting runners (node --test,
 * AVA, Jest `__tests__`, Bats), and so is code in languages whose runners
 * have no rule here (Ruby, PHP, C#, C/C++, ...), except support material:
 * helper/fixture directories, `_`-prefixed files and support names.
 */
export function isRunnableTestPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/gu, "/");
  const lower = normalized.toLowerCase();
  if (!isTestPath(lower)) {
    return false;
  }
  if (
    /\.(test|spec|cy)\.[cm]?[jt]sx?$/u.test(lower) ||
    /(^|\/)test_[^/]+\.py$/u.test(lower) ||
    /(^|\/)[^/]+_test\.(?:py|go)$/u.test(lower) ||
    /(^|\/)tests\/[^/]+\.rs$/u.test(lower) ||
    /(^|\/)tests\/[^/]+\/main\.rs$/u.test(lower)
  ) {
    return true;
  }
  const segments = normalized.split("/");
  const basename = segments[segments.length - 1] ?? "";
  if (/\.(?:java|kt)$/u.test(lower)) {
    return /^(?:Test[A-Z0-9_]\w*|\w+(?:Tests?|TestCase|IT|Spec))\.(?:java|kt)$/u.test(basename);
  }
  if (lower.endsWith(".py")) {
    // unittest discovery imports every test*.py module (case-sensitively),
    // which also matches shared base classes and helpers such as testcase.py.
    const rest = /^test(.*)\.py$/u.exec(basename)?.[1];
    if (rest === undefined || inTestSupportDirectory(segments)) return false;
    const name = kebabCase(rest).replace(/^[-_.]+/u, "");
    return !TEST_SUPPORT_NAME.test(name) && !UNITTEST_SUPPORT_MODULE.test(name);
  }
  if (!(/\.(?:[cm]?[jt]sx?|sh|bats)$/u.test(lower) || DIRECTORY_TEST_EXTENSION.test(lower)) || /\.d\.[cm]?ts$/u.test(lower)) {
    return false;
  }
  if (inTestSupportDirectory(segments)) {
    return false;
  }
  const stem = kebabCase(basename.replace(/\.[^.]+$/u, ""));
  return !basename.startsWith("_") && !TEST_SUPPORT_NAME.test(stem);
}

function inTestSupportDirectory(segments: string[]): boolean {
  const testRoot = segments.findIndex((segment) => /^(?:tests?|__tests__)$/iu.test(segment));
  return testRoot >= 0 && segments.slice(testRoot + 1, -1).some((segment) => TEST_SUPPORT_SEGMENTS.has(segment.toLowerCase()));
}

function kebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase();
}

export function isCypressTestPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/gu, "/").toLowerCase();
  return /(^|\/)[^/]+\.cy\.[cm]?[jt]sx?$/u.test(normalized);
}

export function moduleNameForPath(filePath: string): string {
  const parts = filePath.split("/");
  if (parts.length <= 1) {
    return "root";
  }
  if (parts[0] === "web" && parts.length > 2) {
    return `web/${parts[1]}`;
  }
  if (parts[0].endsWith("_api") && parts.length > 1) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts[0] === "tests") {
    return "tests";
  }
  return parts[0];
}

export function isPublicSurfacePath(filePath: string): boolean {
  return (
    /(^|\/)(app|server|routes|api|router|main|index)\.[cm]?[jt]sx?$/.test(filePath) ||
    /(^|\/)(app|server|routes|api|main|__init__)\.py$/.test(filePath) ||
    filePath.includes("/adapters/") ||
    filePath.includes("/packages/") ||
    /^scripts\/(service|release|preview)-control\.sh$/.test(filePath) ||
    filePath.endsWith(".service")
  );
}
