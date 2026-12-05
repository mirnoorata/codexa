import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { buildIndex } from "../src/indexer.js";
import { resolvablePropertyAccessNames } from "../src/semantic/typescript-member-names.js";

function namesFor(files: Record<string, string>): Set<string> {
  const sourceFiles = Object.entries(files).map(([fileName, text]) =>
    ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  );
  return resolvablePropertyAccessNames(sourceFiles, () => true);
}

describe("resolvablePropertyAccessNames", () => {
  it("keeps recorded declaration kinds regardless of export status", () => {
    const names = namesFor({
      "src/a.ts": [
        "function localFn() {}",
        "class Local { method() {} #hidden() {} ['quoted']() {} }",
        "interface Shape { area(): number }",
        "type Alias = { run(): void }",
        "enum Kind { A }",
        "const table = { handler: () => 1, plain: 2, named: function inner() {} }",
        "export {}"
      ].join("\n")
    });
    for (const name of ["localFn", "Local", "method", "#hidden", "quoted", "Shape", "area", "Alias", "run", "Kind", "handler", "named", "inner"]) {
      expect(names.has(name), name).toBe(true);
    }
    expect(names.has("plain")).toBe(false);
  });

  it("limits variables to bindings a property access can reach", () => {
    const names = namesFor({
      "src/module.ts": [
        "export const exportedValue = 1",
        "const moduleLocal = 2",
        "declare const ambientValue: number",
        "namespace Space { export const member = 3; const inner = 4 }",
        "for (const loopValue of []) {}",
        "function scoped() { const nested = 5 }"
      ].join("\n"),
      "src/script.js": [
        "var scriptGlobal = 1",
        "let scriptLet = 2",
        "for (var loopGlobal in {}) {}",
        "function f() { var notGlobal = 3 }",
        "if (typeof window !== 'undefined') { var blockGlobal = {}; let blockLet = 4 }",
        "try { var tryGlobal = 5 } catch {}",
        "const g = () => { { var arrowLocal = 6 } }",
        "class Holder { static { var staticLocal = 7 } }"
      ].join("\n")
    });
    for (const name of ["exportedValue", "ambientValue", "member", "inner", "scriptGlobal", "scriptLet", "loopGlobal", "blockGlobal", "tryGlobal"]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const name of ["moduleLocal", "loopValue", "nested", "notGlobal", "blockLet", "arrowLocal", "staticLocal"]) {
      expect(names.has(name), name).toBe(false);
    }
  });

  it("keeps alias names that rename their target", () => {
    const names = namesFor({
      "src/reexport.ts": ["export { original as renamed } from './source'", "export * as grouped from './source'", "export import imported = Space.thing"].join("\n"),
      "lib/commonjs.js": [
        "exports.publicName = privateImpl",
        "module.exports.otherName = otherImpl",
        "exports['quotedName'] = quotedImpl",
        "this.instanceField = value"
      ].join("\n")
    });
    for (const name of ["renamed", "original", "grouped", "imported", "default", "exports", "publicName", "otherName", "quotedName"]) {
      expect(names.has(name), name).toBe(true);
    }
    expect(names.has("instanceField")).toBe(false);
  });

  it("does not treat TypeScript property assignments as CommonJS aliases", () => {
    const names = namesFor({ "src/plain.ts": "const target = {} as Record<string, unknown>\ntarget.assigned = 1\nexport {}\n" });
    expect(names.has("assigned")).toBe(false);
    expect(names.has("exports")).toBe(false);
  });

  it("skips files the caller excludes", () => {
    const sourceFile = ts.createSourceFile("node_modules/pkg/index.d.ts", "export declare function external(): void", ts.ScriptTarget.Latest, true);
    expect(resolvablePropertyAccessNames([sourceFile], () => false)).toEqual(new Set(["default"]));
  });
});

describe("TypeScript semantic assist with the property-name prefilter", () => {
  it("still resolves member and alias accesses that rename their target", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "codexa-semantic-member-names-"));
    try {
      await mkdir(path.join(repo, "src"), { recursive: true });
      await mkdir(path.join(repo, "lib"), { recursive: true });
      await writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "semantic-member-names" }), "utf8");
      await writeFile(
        path.join(repo, "src/source.ts"),
        "export function original() { return 1 }\nexport class Service { start() { return original() } }\n",
        "utf8"
      );
      await writeFile(path.join(repo, "src/barrel.ts"), "export { original as renamed } from './source'\n", "utf8");
      await writeFile(
        path.join(repo, "src/consumer.ts"),
        [
          "import * as barrel from './barrel'",
          "import { Service } from './source'",
          "export const value = barrel.renamed()",
          "export const started = new Service().start()",
          "export const ignored = [1, 2].map((entry) => entry.toFixed()).join(',')"
        ].join("\n") + "\n",
        "utf8"
      );
      await writeFile(path.join(repo, "lib/impl.js"), "function privateImpl() { return 1 }\nexports.publicName = privateImpl\n", "utf8");
      await writeFile(path.join(repo, "lib/table.js"), "const table = { rows: 1 }\nmodule.exports = table\n", "utf8");
      await writeFile(path.join(repo, "lib/use.js"), "const impl = require('./impl')\nmodule.exports = impl.publicName()\n", "utf8");
      execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["-c", "user.name=Codexa", "-c", "user.email=codexa@example.invalid", "commit", "-m", "fixture"], { cwd: repo, stdio: "ignore" });

      const index = await buildIndex({ repoRoot: repo });
      const symbolId = (filePath: string, name: string) => index.symbols.find((symbol) => symbol.path === filePath && symbol.name === name)?.id;
      const compilerUsage = (filePath: string, name: string) =>
        index.usageSites.find((usage) => usage.path === filePath && usage.name === name && usage.source === "typescript-compiler");

      expect(compilerUsage("src/consumer.ts", "barrel.renamed")?.targetSymbolId).toBe(symbolId("src/source.ts", "original"));
      expect(compilerUsage("src/consumer.ts", "new Service().start")?.targetSymbolId).toBe(symbolId("src/source.ts", "start"));
      expect(compilerUsage("lib/use.js", "impl.publicName")?.targetSymbolId).toBe(symbolId("lib/impl.js", "privateImpl"));
      expect(compilerUsage("lib/table.js", "module.exports")?.targetSymbolId).toBe(symbolId("lib/table.js", "table"));
      expect(index.usageSites.some((usage) => usage.source === "typescript-compiler" && /toFixed|\.join$/u.test(usage.name))).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
