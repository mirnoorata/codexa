import { describe, expect, it } from "vitest";
import { isRunnableTestPath, isSourcePath, languageForPath } from "../src/language.js";
import type { LanguageId } from "../src/types.js";

const FILE_ONLY_LANGUAGE_PATHS: Array<[string, LanguageId]> = [
  ["src/App.cs", "csharp"],
  ["src/main.c", "c"],
  ["include/main.h", "c"],
  ["src/main.cc", "cpp"],
  ["src/main.cpp", "cpp"],
  ["src/main.cxx", "cpp"],
  ["include/main.hpp", "cpp"],
  ["include/main.hh", "cpp"],
  ["include/main.hxx", "cpp"],
  ["lib/app.rb", "ruby"],
  ["src/app.php", "php"]
];

describe("language source classification", () => {
  it.each(FILE_ONLY_LANGUAGE_PATHS)("indexes recognized file-only path %s as %s", (filePath, language) => {
    expect(languageForPath(filePath)).toBe(language);
    expect(isSourcePath(filePath)).toBe(true);
  });

  it("does not turn an unrecognized extension into a source path", () => {
    expect(languageForPath("src/App.kt")).toBe("unknown");
    expect(isSourcePath("src/App.kt")).toBe(false);
  });
});

const RUNNABLE_TEST_PATHS = [
  "src/auth.test.ts",
  "web/Button.spec.tsx",
  "e2e/login.cy.js",
  "tests/setup.test.ts",
  "tests/test_api.py",
  "tests/testService.py",
  "tests/test.py",
  "mypy/test/testcheck.py",
  "tests/testdatabase.py",
  "pkg/api_test.py",
  "internal/server/server_test.go",
  "test/routes.js",
  "src/__tests__/button.jsx",
  "tests/integration.rs",
  "integrations/plugin/tests/cmd-smoke.sh",
  "src/test/java/com/example/OrderServiceTest.java",
  "src/test/java/com/example/TestOrders.java",
  "src/test/kotlin/com/example/CheckoutIT.kt",
  "src/test/kotlin/com/example/CheckoutSpec.kt",
  "tests/cli/main.rs",
  "test/models/user_test.rb",
  "tests/Unit/UserTest.php",
  "tests/Api/OrderTests.cs",
  "tests/parser_test.cc",
  "test/core/queue.c"
];

const TEST_SUPPORT_PATHS = [
  "tests/README.md",
  "tests/fixtures.json",
  "tests/indexer-fixtures.ts",
  "tests/setup-env.ts",
  "tests/testHelpers.ts",
  "tests/_shared.js",
  "tests/helpers/worktree-receipt-fixture.ts",
  "test/fixtures/app/index.js",
  "src/__tests__/__mocks__/fs.js",
  "tests/types.d.ts",
  "tests/conftest.py",
  "tests/testUtils.py",
  "tests/testhelpers.py",
  "test/support/testcase.py",
  "tests/fixtures/testapp.py",
  "tests/integration/testcase.py",
  "django/test/testcases.py",
  "tests/testing.py",
  "tests/testbase.py",
  "tests/__init__.py",
  "tests/baseline/src/targets.py",
  "tests/common/mod.rs",
  "tests/data/sample.sh",
  "src/test/java/com/example/OrderBuilder.java",
  "test/test_helper.rb",
  "tests/bootstrap.php",
  "tests/Fixtures/OrderFactory.php",
  "tests/support/factories.rb",
  "test/include/queue.h",
  "tests/CMakeLists.txt",
  "tests/config.yaml",
  "src/auth.ts"
];

describe("runnable test classification", () => {
  it.each(RUNNABLE_TEST_PATHS)("treats %s as a runnable test", (filePath) => {
    expect(isRunnableTestPath(filePath)).toBe(true);
  });

  it.each(TEST_SUPPORT_PATHS)("does not treat %s as a runnable test", (filePath) => {
    expect(isRunnableTestPath(filePath)).toBe(false);
  });
});
