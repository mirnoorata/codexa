import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { affectsGlobalScope, declarationLocators, directDependencies, semanticSignature } from "../src/semantic/typescript-signature.js";

function parse(text: string, fileName = "/repo/src/a.ts"): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
}

const signature = (text: string, fileName?: string) => semanticSignature(parse(text, fileName));

describe("semanticSignature", () => {
  const base = [
    "export function typed(a: number): number { return a + 1; }",
    "export function untyped(a: number) { return a + 1; }",
    "export class Box { constructor(public size = 1) { this.size = size; } get area(): number { return this.size; } set area(value) { this.size = value; } }",
    "export const pattern = /a\\/\\/b/;",
    "export const text = `x${1}//y`;",
    "export const node = <p>see http://example.com</p>;"
  ].join("\n");
  const baseSignature = signature(base, "/repo/src/a.tsx");
  const variant = (edit: (text: string) => string) => signature(edit(base), "/repo/src/a.tsx");

  it("ignores comments, formatting and bodies that cannot change a type", () => {
    expect(variant((text) => `// leading comment\n${text}`)).toBe(baseSignature);
    expect(variant((text) => text.replace("export function typed", "/** Documented. */\nexport function typed"))).toBe(baseSignature);
    expect(variant((text) => text.replace("export const pattern", "export   const\n  pattern"))).toBe(baseSignature);
    expect(variant((text) => text.replace("return a + 1; }\nexport function untyped", "const step = 2;\n  return a + step; }\nexport function untyped"))).toBe(baseSignature);
    expect(variant((text) => text.replace("get area(): number { return this.size; }", "get area(): number { return this.size * 1; }"))).toBe(baseSignature);
    expect(variant((text) => text.replace("set area(value) { this.size = value; }", "set area(value) { this.size = value + 0; }"))).toBe(baseSignature);
  });

  it("changes with declarations, inferred bodies, constructors and literal contents", () => {
    const edits: Array<(text: string) => string> = [
      (text) => text.replace("(a: number): number", "(a: number): string"),
      (text) => text.replace("export function untyped(a: number) { return a + 1; }", "export function untyped(a: number) { return `${a}`; }"),
      (text) => text.replace("this.size = size;", "this.size = size * 2;"),
      (text) => text.replace("/a\\/\\/b/", "/a\\/\\/c/"),
      (text) => text.replace("//y", "//z"),
      (text) => text.replace("http://example.com", "http://example.org"),
      (text) => text.replace("export const pattern", "export const renamedPattern")
    ];
    for (const edit of edits) {
      expect(variant(edit)).not.toBe(baseSignature);
    }
  });

  it("changes when a line break changes the parse, though the tokens stay the same", () => {
    const factory = "export function make(flag: boolean) {\n  if (flag) return new A();\n  return new B();\n}\n";
    expect(signature(factory.replace("return new A();", "return\n    new A();"))).not.toBe(signature(factory));
    expect(signature("export function step() { a\n++b; }")).not.toBe(signature("export function step() { a++\nb; }"));
    expect(signature(factory.replace("return new B();", "return new B(\n  );"))).toBe(signature(factory));
  });

  it("changes with the file's directives and pragmas, which are comments", () => {
    const module = "export const value = 1;\n";
    expect(signature(`/// <reference types="jest" />\n${module}`)).not.toBe(signature(`/// <reference types="node" />\n${module}`));
    const element = "export const node = <p>text</p>;\n";
    expect(signature(`/** @jsxImportSource solid-js */\n${element}`, "/repo/src/a.tsx")).not.toBe(
      signature(`/** @jsxImportSource preact */\n${element}`, "/repo/src/a.tsx")
    );
    expect(signature(`/** The license header. */\n${module}`)).toBe(signature(module));
  });

  it("keeps the full text of JavaScript files, where JSDoc defines types", () => {
    const js = "/** @returns {number} */\nexport function one() { return 1; }\n";
    expect(signature(js.replace("{number}", "{string}"), "/repo/src/a.js")).not.toBe(signature(js, "/repo/src/a.js"));
  });
});

describe("declarationLocators", () => {
  it("keys declarations by name and ordinal, skipping bodies the signature ignores", () => {
    const source = parse(
      [
        "export function run(): void { function hidden() {} }",
        "export function run(value?: number): void {}",
        "export function inferred() { function visible() {} }"
      ].join("\n")
    );
    const { byLocator } = declarationLocators(source, (node) =>
      ts.isFunctionDeclaration(node) && node.name ? `${node.name.text}\0function` : undefined
    );
    expect([...byLocator.keys()].sort()).toEqual(["inferred\0function\u00000", "run\0function\u00000", "run\0function\u00001", "visible\0function\u00000"]);
  });
});

describe("affectsGlobalScope", () => {
  it("flags scripts, augmentations, UMD globals and triple-slash directives", () => {
    expect(affectsGlobalScope(parse("const loose = 1;"))).toBe(true);
    expect(affectsGlobalScope(parse("declare global { interface Window { app: string } }\nexport {};"))).toBe(true);
    expect(affectsGlobalScope(parse('declare module "./model" { interface Store { extra: number } }\nexport {};'))).toBe(true);
    expect(affectsGlobalScope(parse("export as namespace Lib;\nexport const value = 1;", "/repo/src/lib.d.ts"))).toBe(true);
    expect(affectsGlobalScope(parse('/// <reference types="node" />\nexport const value = 1;'))).toBe(true);
    expect(affectsGlobalScope(parse('/// <reference path="./other.ts" />\nexport const value = 1;'))).toBe(true);
  });

  it("treats ES and CommonJS modules without global declarations as local", () => {
    expect(affectsGlobalScope(parse("export const value = 1;"))).toBe(false);
    expect(affectsGlobalScope(parse('import "./side-effect";'))).toBe(false);
    expect(affectsGlobalScope(parse("namespace Local { export const x = 1; }\nexport {};"))).toBe(false);
    // The binder detects CommonJS; createSourceFile alone does not bind.
    const program = ts.createProgram({
      rootNames: ["/repo/src/a.js"],
      options: { allowJs: true, noLib: true, noResolve: true },
      host: {
        ...ts.createCompilerHost({}),
        fileExists: (fileName) => fileName === "/repo/src/a.js",
        readFile: () => "module.exports = { value: 1 };\n",
        getSourceFile: (fileName, languageVersion) =>
          fileName === "/repo/src/a.js" ? ts.createSourceFile(fileName, "module.exports = { value: 1 };\n", languageVersion, true) : undefined
      }
    });
    program.getTypeChecker();
    expect(affectsGlobalScope(program.getSourceFile("/repo/src/a.js")!)).toBe(false);
  });
});

describe("directDependencies", () => {
  it("collects static, dynamic, require, import-type, JSDoc and path-reference dependencies", () => {
    const source = parse(
      [
        '/// <reference path="./types.d.ts" />',
        'import { a } from "./a.js";',
        'export * from "./b.js";',
        'const c = require("./c.js");',
        'const d = await import("./d.js");',
        'type E = import("./e.js").E;',
        '/** @type {import("./f.js").F} */',
        "let f;",
        'import external from "external-package";'
      ].join("\n")
    );
    const resolveModule = (specifier: string) => (specifier.startsWith("./") ? `src/${specifier.slice(2).replace(".js", ".ts")}` : undefined);
    const repoPathFor = (absolutePath: string) => path.posix.relative("/repo", absolutePath);
    expect(directDependencies(source, resolveModule, repoPathFor)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts", "src/types.d.ts"]);
  });
});
