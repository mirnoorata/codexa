import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../src");
const STATIC_IMPORT = /^\s*(import|export)\s+(?!type\b)[^"';]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gmu;

/** Packages reached by static imports from `entry`, keyed to the first importing file. */
function staticPackages(entry: string): Map<string, string> {
  const packages = new Map<string, string>();
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      const specifier = match[2] ?? match[3];
      if (specifier.startsWith(".")) {
        const target = path.resolve(path.dirname(file), specifier.replace(/\.js$/u, ".ts"));
        if (existsSync(target)) visit(target);
      } else if (!specifier.startsWith("node:")) {
        const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
        if (!packages.has(name)) packages.set(name, path.relative(SRC, file));
      }
    }
  };
  visit(path.join(SRC, entry));
  return packages;
}

// Hooks and queries run on every agent action. These packages cost hundreds of
// milliseconds to load, so only the commands that need them load them, lazily.
const LAZY_PACKAGES = ["typescript", "tree-sitter", "tree-sitter-python", "tree-sitter-typescript", "@modelcontextprotocol/sdk"];

describe("startup import closure", () => {
  for (const entry of ["cli.ts", "cli/hooks.ts", "session-start.ts"]) {
    it(`keeps compiler, parser and MCP packages out of ${entry}`, () => {
      const packages = staticPackages(entry);
      expect(packages.size).toBeGreaterThan(0);
      const reached = LAZY_PACKAGES.filter((name) => packages.has(name)).map((name) => `${name} (via ${packages.get(name)})`);
      expect(reached).toEqual([]);
    });
  }

  it("still finds the heavy packages where they are used", () => {
    expect(staticPackages("parser.ts").has("tree-sitter")).toBe(true);
    expect(staticPackages("semantic/typescript.ts").has("typescript")).toBe(true);
    expect(staticPackages("mcp.ts").has("@modelcontextprotocol/sdk")).toBe(true);
  });
});
