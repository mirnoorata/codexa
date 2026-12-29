import { expect, it } from "vitest";
import { parseFile } from "../src/parser.js";
import { isSourcePath } from "../src/language.js";

it("indexes Instacalc declarations, uses and calls without evaluating the source", async () => {
  const sourceText = [
    '@use "lib.ic"',
    '// decoy() -> i32 = { 0 }',
    'runJob(n: i32) -> i32 = { compute(n) }',
    'main() -> i32 = {',
    '  ic_print_s("fake()")',
    '  /* ignore() */ return runJob(i32(1))',
    '}'
  ].join("\n");
  const file = "src/example.ic";
  expect(isSourcePath(file)).toBe(true);
  const facts = await parseFile({
    sourceText, relativePath: file, absolutePath: file, repoRoot: ".",
    sizeBytes: Buffer.byteLength(sourceText), dirty: false, snapshotId: "fixture", indexedAt: "2026-01-01T00:00:00Z"
  });
  expect(facts.file.language).toBe("instacalc");
  expect(facts.parserErrors).toEqual([]);
  expect(facts.symbols.map(s => [s.name, s.range?.startLine])).toEqual([["runJob", 3], ["main", 4]]);
  expect(facts.imports.map(i => i.specifier)).toEqual(["lib.ic"]);
  expect(facts.usageSites.filter(u => u.kind === "call").map(u => u.name)).toEqual(["compute", "ic_print_s", "runJob"]);
});
