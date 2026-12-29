import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { version } from "../package.json";

const sdk = process.env.IC_SDK_ROOT || join(homedir(), ".instacalc/sdk");
const platform = process.platform + "-" + process.arch;
const target = resolve("ic/build");
mkdirSync(target, { recursive: true });
const tmp = mkdtempSync(join(target, "compile-"));

function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(cmd[0] + " failed");
}

try {
  run(join(sdk, "libexec/syntax"), "ic/retrieval.ic", join(tmp, "expanded.ic"));
  run(join(sdk, "libexec/c99"), join(tmp, "expanded.ic"), join(tmp, "retrieval.c"));
  run(process.env.CC || "cc", "-std=c11", "-O3", "-ffp-contract=off", "-fPIC", "-shared",
      "-I", process.env.NAPI_INCLUDE || "/usr/include/node", "-I", tmp, "ic/bridge.c",
      "-lm", "-o", join(tmp, "retrieval.node"));

  const lib = "node_modules/typescript/lib";
  const libraries = Object.fromEntries(readdirSync(lib).filter(name => /^lib[.].*d[.]ts$/.test(name))
    .map(name => [name, readFileSync(join(lib, name), "utf8")]));
  if (!libraries["lib.es2022.d.ts"]) throw new Error("Missing TypeScript standard library");
  const result = await Bun.build({
    entrypoints: ["src/cli.ts"],
    compile: { outfile: join(tmp, "codexa") },
    target: "bun",
    // CJS bytecode otherwise bakes the builder's absolute paths into
    // TypeScript's library lookup and import.meta.url fallbacks.
    define: {
      "import.meta.url": JSON.stringify("file:///$bunfs/root/cli.js"),
      __dirname: JSON.stringify("/$bunfs/root"),
      __filename: JSON.stringify("/$bunfs/root/cli.js")
    },
    bytecode: true,
    format: "cjs",
    minify: { whitespace: true, syntax: true, identifiers: false },
    plugins: [{
      name: "codexa-standalone",
      setup(build) {
        build.onLoad({ filter: /\/src\/instacalc\.ts$/ }, () => ({
          contents: `export const instacalc = require(${JSON.stringify(join(tmp, "retrieval.node"))});
                     export const standalonePath = process.execPath;
                     export const compilerLibraries = ${JSON.stringify(libraries)};`,
          loader: "js"
        }));
        build.onLoad({ filter: /\/src\/version\.ts$/ }, () => ({
          contents: `export const CODEXA_VERSION = ${JSON.stringify(version)};`, loader: "js"
        }));
        // The parser uses runtime discovery. Resolve its locked prebuild
        // statically so Bun embeds it alongside both grammar prebuilds.
        build.onLoad({ filter: /\/tree-sitter\/index\.js$/ }, async ({ path }) => {
          const source = await Bun.file(path).text();
          const loader = "require('node-gyp-build')(__dirname)";
          // In sloppy CommonJS the assignment to the inherited read-only
          // type getter is ignored. Strict bundles must omit it explicitly.
          const ignored = "nodeSubclass.prototype.type = typeName;";
          if (!source.includes(loader) || !source.includes(ignored)) throw new Error("Check Tree-sitter binding discovery");
          return {
            contents: source.replace(ignored, "").replace(loader, `require("./prebuilds/${platform}/tree-sitter.node")`),
            loader: "js"
          };
        });
      }
    }]
  });
  if (!result.success) throw new AggregateError(result.logs);
  run(join(tmp, "codexa"), "--version");
  renameSync(join(tmp, "retrieval.node"), join(target, "retrieval.node"));
  renameSync(join(tmp, "codexa"), join(target, "codexa"));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
