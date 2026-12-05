import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: ".codex/cache/vite",
  test: {
    // Vitest's module cache defaults to node_modules/.vitest-cache. Keep it
    // beside the Vite cache: the worktree receipt seals node_modules, and a
    // test run must not change the installed dependency tree.
    fsModuleCachePath: ".codex/cache/vitest-modules",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup-env.ts"],
    // Several integration suites launch Git, Node, and MCP subprocess trees.
    // Bound file-level fan-out so host CPU discovery cannot multiply those
    // children into scheduler starvation and false deadline failures in CI.
    maxWorkers: 2,
    testTimeout: 30000
  }
});
