# Codexa V1: Codex-Native Codebase Intelligence

## Summary

Codexa V1 is a Codex-first context compiler plus an MCP context server. It is
not a general knowledge-graph platform and intentionally keeps the runtime
small.

The first milestone used a private application repository as the acceptance project, but Codexa is not project-specialized. It optimizes for generic blast-radius analysis and keeps the implementation intentionally small: TypeScript CLI, Tree-sitter parsing for TypeScript/TSX/Python, shallow deterministic Rust/Go/Java extraction, offline TypeScript/Python static assists, an in-memory graph, JSON/NDJSON persistence, concise Codex-native artifacts, and a focused MCP context surface.

## Key Decisions

- No external graph-intelligence runtime dependency or invasive generated agent
  setup.
- Static artifacts are the primary product; MCP is only for focused dynamic queries.
- Necessary correction after automation work: V1 MCP has no manual mutation or reindex tool, but context tools may auto-refresh the generated `.codex/codebase/` cache when freshness checks prove the stored snapshot is missing or stale. This keeps Codex from silently reasoning over stale project context after edits.
- Dirty working trees are supported from day one because Codex works inside active edits.
- Artifacts are Codex-first: short, ranked, actionable, and provenance-backed.
- Python support is included for simple structure, imports, decorators, tests, and direct usage sites, but dynamic/framework behavior is marked heuristic.
- Rust, Go, and Java support is shallow by design: built-in symbol/import/test/call hints are labeled `derived` and can drive target discovery and impact routing without Codexa claiming full native-parser ownership.
- Generic project support includes TypeScript path alias/project-reference metadata, package manifest symbols, Python package and `__init__.py` resolution, changed-symbol summaries for dirty diffs, framework route/job/test surfaces, and heuristic candidate test commands.
- Research-driven V1.1 additions keep the same small architecture while adding a default `task_brief` path, task-shaped `context_pack` output, bounded impact expansion inside task packets, grouped dirty-diff impact, MCP output schemas/annotations/resources/prompts, content-hash parse caching, generic framework detectors, repo-local SessionStart/edit-loop helpers, provenance-aware test command suggestions, known-gap reporting, and a structured anti-cheat eval harness.
- The current implementation also adds natural-language `focus_brief`/`session_context`, a small BM25/inverted-index retrieval layer, first-class typed graph edges, route/job/manifest workflow traces, generated architecture playbooks, proof-carrying symbol neighborhoods, change-plan packets with planned-test provenance, outcome-informed local ranking, external symbol report ingestion, and cross-process refresh locking. These are still local, deterministic, and dependency-light.
- `session_memory` follows `docs/architecture/session-memory.md`: cache-only structured working memory, bounded auto-recorded `viewed` entries, one MCP tool with actions, no embeddings or learned similarity, and no promotion of agent assertions into the codebase fact graph.
- The first competitive Codex-native differentiator is the generated
  `.codex/codebase/codex-contract.md` plus a compact dynamic SessionStart
  packet. The full contract stays on demand; startup carries only the primary
  cadence, observable readiness facets, and bounded selected-session recovery
  data. Together they tell Codex when to call `change_plan` directly, when
  ambiguity justifies `search` or `task_brief`, and when formal proof or
  advanced graph inspection is actually needed, avoiding a noisy fixed
  lifecycle at startup. They do not prescribe automatic chaining after any
  result.
- The v1 graph is in-memory and serialized to JSON/NDJSON. No graph DB, vector
  DB, always-on LSP daemon, formal solver, web UI, or generated wiki subsystem
  ships in v1. Embeddings and LSP are optional side lanes that are disabled by
  default, fail open, and never mutate source files.
- Every relationship carries an explicit source and confidence label.
- Freshness is a gate. Stale or dirty state must be visible in artifacts and MCP responses.
- Relationship claims returned to agents should carry compact evidence, not just prose. `symbol_context`, `impact`, `callers`, `callees`, and task-shaped packets expose `EdgeEvidenceV1` or evidence ids where they make nontrivial graph claims.
- Transitive centrality/PageRank is allowed as an eval-only experiment. It must not change default ranking until the eval harness shows material wins without precision loss or opaque explanations. The indexer implements a damped power-iteration pass behind `CODEXA_EXPERIMENTAL_TRANSITIVE_RANK=1` (off by default; default ranking is unchanged without the flag).

## Implementation

### CLI

Codexa's intended public npm package name is `@mirnoorata/codexa`; when
published, the installed binary remains `codexa` so existing Codex workflows do
not need to change.
The source tree and eventual npm package also include `plugins/codexa/`, a Codex
plugin bundle with a manifest, skill, and MCP wrapper that launches the same
`codexa serve` entrypoint for the focused git repository or a workspace root
that carries a `.codex/WORKING.md` focused-project marker.

```bash
# Once the package is published:
npm install -g @mirnoorata/codexa
npx -y @mirnoorata/codexa serve <repo> --auto-refresh
```

As of 2026-06-06, the public `@mirnoorata/codexa` npm package is not published.
Until it is, use a checkout:

```bash
git clone https://github.com/mirnoorata/codexa.git
cd codexa
npm install
npm run build
npm link
codexa init <repo>
```

`<repo>` is the target repository root — the absolute path of the
codebase you want Codexa to index.

The `codexa` CLI exposes:

```bash
codexa init [repo]
codexa session-start <repo>
codexa hook-pre-edit <repo>
codexa hook-post-edit <repo>
codexa index <repo>
codexa semantic-index <repo> --provider openai
codexa semantic-index <repo> --provider local-command --command <embed-jsonl-command>
codexa watch <repo>
codexa static-analysis <repo> --symbol-report <path>
codexa doctor <repo>
codexa status <repo>
codexa repo-map <repo>
codexa find-context <repo> --query <query>
codexa explain <repo> --file <path>
codexa explain <repo> --symbol <symbol_id>
codexa search <repo> --query <query>
codexa placeholder-report <repo>
codexa impact <repo> --file <path>
codexa impact <repo> --symbol <symbol_id>
codexa diff-impact <repo>
codexa test-plan <repo> --diff
codexa test-plan <repo> --file <path>
codexa brief <repo> --task <task>
codexa context-pack <repo> --task <task>
codexa focus-brief <repo> --task <task>
codexa session-context <repo>
codexa callers <repo> --file <path>
codexa callees <repo> --symbol <symbol>
codexa dependency-path <repo> --from-file <path> --to-file <path>
codexa workflow-path <repo> --query <task>
codexa change-plan <repo> --task <task> --file <path>
codexa post-edit-review <repo> --task-id <snapshot_id>
codexa eval <repo>
codexa github-sync-check <codexa-checkout>
codexa serve <repo>
codexa serve <repo> --transport http --host 127.0.0.1 --port 8729
```

When an MCP host launches from a workspace root, `codexa serve
<workspace-root>` resolves the active repository from
`<workspace-root>/.codex/WORKING.md` before falling back to the workspace git
root. The preferred compact marker is an `## Active Focus` section with a
`Project: /absolute/path/to/repo` line; the legacy `Focused project:
/absolute/path/to/repo` line is still supported. That resolution is checked for
each tool/resource call, so focus changes do not require an MCP process
restart. Focus-file targets must stay inside the configured workspace root.
`CODEXA_REPO` and `CODEXA_FOCUSED_REPO` remain fallbacks for launch roots that
are not git repositories and explicit escape hatches for out-of-tree repos;
they do not override an explicit git repository argument.

`init` is the user-facing setup command. It writes the repo-local `.codex/config.toml`
MCP entry, writes/updates the SessionStart and edit-loop hooks, and indexes the repo unless
`--no-index` is passed. `--tools core` launches `serve --tools core` and also writes a Codex
`enabled_tools` hint, advertising only `search`, `change_plan`, and
`capabilities`. This reduces the decoded `tools/list` JSON surface; it is not a
measurement of model tokens, price, or provider-specific wire serialization.
The server-side profile remains authoritative if a client ignores the hint.
The `capabilities` dispatcher preserves access to every non-core operation
through the same operation-specific schema and handler. `--agents-md`
(opt-in) writes a managed Codexa workflow block into the repo's `AGENTS.md` for Codex, and
`--claude-md` (opt-in) writes the same managed block into `CLAUDE.md` for Claude Code; both share
one fail-closed managed-doc writer that aborts on unbalanced markers. After `codexa init`,
future Codex sessions should only need `focus on <repo>`; Codexa is discovered from the project
`.codex` config.
`index` writes `.codex/codebase/*` inside the target repo. `watch` keeps those
artifacts live during active edit sessions with debounced filesystem events plus
a fallback git freshness poll. Bare `serve` and fresh managed installs both use
the core stdio surface. Existing clients that require every direct tool name
can opt into `serve --tools full`; all logical operations remain available in
core through `capabilities`. It
must keep stdout protocol-clean; logs go to stderr. With `--transport http`, it
starts an optional Streamable HTTP MCP endpoint, defaulting to
`http://127.0.0.1:8729/mcp`.

Artifact writes are staged in a temporary directory and then swapped into place so a failed write does not leave a partially updated live index.

Context commands (`repo-map`, `find-context`, `search`, `placeholder-report`,
`explain`, `impact`, `diff-impact`, `test-plan`, `brief`, `context-pack`,
`focus-brief`, `session-context`, `callers`, `callees`, `dependency-path`,
`workflow-path`, `change-plan`, `post-edit-review`, and `serve`) auto-refresh
stale or missing artifacts by default. `status` remains a cheap freshness check
and does not refresh. `--no-auto-refresh` disables automatic refresh for
inspection or debugging.

`watch` is intentionally CLI-only. It never runs inside MCP and it does not add
an MCP reindex tool. Each rebuild goes through the same cross-process lock,
freshness recheck, parse cache, and atomic publish path as `codexa index`, so
the live mode cannot create a graph shape that differs from normal indexing.
The watcher has bounded operational knobs: `--debounce-ms`, `--poll-ms`,
`--no-initial`, and `--max-runs` for one-shot hook/smoke usage.

`static-analysis` is also CLI-only. It imports existing Semgrep JSON, CodeQL
SARIF, generic SARIF, Codexa risk JSON reports, and bounded
`CodexaSymbolReportV1` symbol reports into `.codex/static-analysis/` and
reindexes by default so the findings become `RiskSignal`, `Symbol`, usage, and
typed graph facts. It can also import SCIP JSON produced by
`scip print --json`, convert it into a bounded Codexa symbol report, and then
feed that converted report through the same derived-confidence path. Symbol and
SCIP document paths must realpath under the repo and exist as files. Imported
symbol relationships are labeled `source: "static-analysis"` with confidence
capped at `derived`, giving Rust/Go/Java/etc. repositories a lower-trust symbol
lane without Codexa owning native parsers for those languages. It can optionally
run user-installed `semgrep`, `codeql`, or `shellcheck` binaries, but this is
never implicit and is not exposed through MCP. The command writes reports/cache
files under `.codex/` only; it does not edit source code.

`search` is the first-class target-discovery surface. It runs a bounded raw
`rg` lookup, then overlays exact/symbol evidence, semantic retrieval when the
cache/provider are ready, Codexa ranking, likely tests, freshness, and known
gaps. If raw search already returns a narrow exact result, the response says so
instead of pretending Codexa added high value.

`semantic-index` builds the cache for first-class hybrid semantic retrieval under
`.codex/cache/codexa-semantic-v1/`. The cache stores manifest metadata plus JSONL
vectors tied to the current Codexa snapshot id and provider settings. The
manifest names the exact source/provider-addressed vector file to read;
`semantic-index` renames vectors into place before publishing the manifest so
concurrent readers can keep using the previous complete cache. Once the cache
exists, query commands automatically use the lane when the snapshot matches and
the provider can embed the query; `--semantic` only forces the lane for
diagnostics and `--no-semantic` disables it for one call. Stale, missing, or
provider-mismatched caches produce diagnostics only when forced and otherwise
fall back to the normal exact/symbol/BM25/graph retrieval lanes. Providers are
`openai` and `local-command`. OpenAI uses the standard embeddings endpoint and
`OPENAI_API_KEY`; `local-command` receives JSONL `{id,text,model,dimensions}`
records on stdin and returns `{id,embedding}` records as JSON, JSONL, or
`{embeddings:[...]}`. MCP can use an already configured semantic lane without
tool-by-tool prompting, but arbitrary local embedding commands are configured at
server startup or through environment variables rather than accepted from tool
calls.

Optional LSP assist is read-only and bounded. `--lsp` on `explain`, `brief`,
`context-pack`, `change-plan`, or `serve` starts a stdio language server for at
most a few TypeScript, JavaScript, or Python files, sends `initialize` and
`didOpen`, then asks for document symbols, definitions, references, and
diagnostics. Codexa discovers `typescript-language-server --stdio`,
`basedpyright-langserver --stdio`, or `pyright-langserver --stdio`, and also
honors `CODEXA_LSP_*_COMMAND` plus JSON args environment overrides. Failures are
reported as warnings in the packet; source files are never edited.

`impact` and `context-pack` accept a small `change-type` hint: `style`, `api`,
`behavior`, `rename`, `delete`, or `unknown`. Style-shaped changes collapse
repeated consumer fanout aggressively. API, rename, and delete-shaped changes
keep broader importer and test coverage because public contracts can break
without local failures.

Borrowed context-quality rules from stronger code-intelligence systems are kept
deterministic and small:

- strict evidence tiers: `authoritative`, `derived`, `heuristic`, and `fallback`,
  including test recommendations
- context reflection: every search/impact/context-pack response includes a
  quality label, evidence counts, and a recommendation for whether to trust,
  verify, or narrow the packet
- result-budget discipline: repo-map/context-pack outputs fit explicit
  serialized-byte budgets and prefer ranked files plus key symbols over raw
  graph dumps

Fallback context is never presented as evidence-backed context. If Codexa cannot
find a confident file/symbol/diff focus, it says so and recommends raw search or
an explicit target.

Candidate test commands are ranked hints, not authoritative execution contracts. They include command provenance through package/Python metadata and are omitted when Codexa cannot find evidence for a runner.

`brief` is an optional edit-context query once the target is known but direct
source inspection is still insufficient. For ambiguous tasks, `search` is the
discovery call; if its raw hits and subsequent source reads are sufficient, the
caller stops instead of automatically requesting a brief. When separately
justified, `brief` uses the same compact packet format as `context-pack` with a
smaller task budget.

`context-pack` composes existing facts rather than inventing a second wiki layer. It accepts a task, focus files, symbols, query text, current diff inclusion, and a token budget, then returns the highest-utility files, bounded impact expansion, change groups, snippets, tests, freshness, warnings, known gaps, baseline search noise, and next-read order. Explicit files/symbols and small focused diffs seed bounded impact expansion, so likely callers and covering tests appear in the same packet instead of requiring a separate `impact` call for ordinary tasks.

`focus-brief` and `session-context` handle broad natural-language project focus
without requiring file or symbol seeds. They classify intent, run a small BM25
retrieval pass over indexed paths/symbols/imports/usages/risks, group likely
subsystems, explain matched terms, list read-first files, include likely tests,
and provide a next source read or conditional MCP escalation. Decoy/mock/
fixture-looking files are filtered unless the query asks for them.

`symbol_context` is the primary symbol inspection surface. It returns the
definition, containing symbol/file, direct callers, direct callees, importers,
references, implementations/extends where indexed, covering tests, related
risks, impact radius, edge evidence, optional LSP assist, and structured next
tools. Ambiguous names return stable candidates and ask the caller to rerun with
an exact symbol id or qualified name.

`callers`, `callees`, `dependency-path`, and `workflow-path` expose the graph
directly for Codex follow-up queries. `impact` groups relationship-backed and
heuristic fanout and attaches evidence ids to affected files where graph edges
support the claim. `change-plan` builds one context packet and combines it with
indexed graph/workflow signals, risk, tests, and verification recipes into a
short edit packet; it does not run a redundant focus query first.
Explicit files or symbols stay target-led; broad task retrieval is not allowed
to crowd out a requested target.

`change-plan --save-snapshot` records a small task snapshot under
`.codex/cache/codexa-tasks/`. The snapshot stores the planned edit
targets, read-first context, recommended tests, verification recipes, freshness,
and the exact dirty-file path/hash baseline at plan time. `post-edit-review`
then compares the current dirty tree against that baseline after Codex edits
files. It reports files changed since the snapshot, unplanned edits, high-risk
targets, related workflows, recommended tests not accounted for, and whether the
next step should be `continue`, `run_tests`, `inspect`, or `replan`. This is a
cache-only loop: it never edits source files and it does not regenerate indexes
except through the same optional auto-refresh used by other context queries.
Planned tests in the snapshot carry provenance (`explicit_target`,
`authoritative_test_edge`, import/package-derived evidence, impact expansion,
natural retrieval, outcome history, or `snapshot_legacy`). During
`post-edit-review` / `post_edit_review`, stale legacy tests or tests whose
provenance no longer matches a narrowed review scope are marked degraded instead
of silently counted as trusted coverage. CLI and hook outcome records under
`.codex/cache/codexa-outcomes/` can later add bounded, visible boosts to ranking
and test recommendations; they never override freshness, explicit targets, or
authoritative graph evidence.

`eval` runs a structured benchmark using raw `rg`/`git status` as baseline-noise
measurements and Codexa impact/context/test planning as the system under test.
It scores structured `QueryResult.data`, not prose. The default benchmark
disables auto-refresh and can fail any scenario that refreshes during scoring.
Synthetic holdouts use seed-generated names plus decoy files so the benchmark
cannot be satisfied by hardcoded private-project strings. `--centrality-experiment`
runs transitive centrality/PageRank scoring beside the default rank and reports
metric deltas without changing production ranking.

### Indexer

The indexer walks git-visible files while respecting ignore rules and common generated directories. It parses TypeScript, TSX, JavaScript, JSX, and Python with Tree-sitter, then extracts files, symbols, imports, usage sites, decorators, tests, route/job hints, parser errors, and simple module clusters.
Rust, Go, and Java use a separate shallow extractor: it reads declarations,
imports, direct call shapes, and obvious tests without building a full AST. Those
facts use heuristic source and `derived` confidence so downstream tools can use
them for target discovery, import impact, and likely-test routing while still
signaling that deep native-language semantics are outside V1.
C#, C, C++, Ruby, and PHP use file-only lanes. Codexa records authoritative
Git/file metadata and may attach generic path or placeholder risk hints, but it
does not claim first-party symbols, imports, calls, or test relationships for
those languages. Richer relationships require an imported static-analysis or
symbol report.

Unchanged files are reused from a content-hash parse cache at `.codex/cache/codexa-parse-cache.ndjson`. The cache stores one line per file, sorted by path, holding the file's pre-resolution parse result with empty snapshot fields; snapshot metadata and the dirty flag are rebased on reuse. Lines of unchanged files are copied as they are, so a reindex serializes only the files it parsed, and a run that parsed nothing leaves the file untouched. An unreadable line drops only that entry, and a path listed twice is not trusted at all. The single-document cache that earlier versions wrote at `.codex/cache/codexa-parse-cache.json` is removed once the new cache is written, unless the repository tracks it. The resolver still runs over the full current index, so changed files can relink against cached unchanged files. Cache misses, corrupt caches, parser-version changes, missing entries, Git-inspection failures, and repository-tracked cache files fall back to normal parsing. Codexa does not overwrite a tracked parse cache: only its untracked local derived state is eligible for reuse or publication.

TypeScript semantic assist results are cached per file at `.codex/cache/codexa-ts-semantic-cache.json`. Each entry records the file's compiler analysis as replayable operations, with the file's content hash, a semantic signature, a global-scope flag, and the repository files its analysis depends on. The signature hashes the file's syntax tree (node kinds and tokens) without comments, whitespace, and the bodies of functions, methods, arrows, and getters that declare a return type, and of setters; node kinds keep line breaks that change the parse, such as one after `return`, and the file's leading directive and pragma comments (`/// <reference>`, `@jsxImportSource`) are kept. JavaScript files hash their full text because JSDoc defines types there. On the next run only changed files are reanalyzed, plus every file that transitively depends on a file whose signature changed. Cached results that point into a changed file are relocated to the declaration's new position. Programs for this partial analysis are rooted at the reanalyzed files and every global-scope file. A compiler, configuration, or indexed-file-set change; a dependency install or lockfile change (each package directory's lockfile and installed-state file, such as `node_modules/.package-lock.json`, by size and modification time); a change to an indexed TypeScript or JavaScript file over the source size cap, which is read but not analyzed; a change to an indexed file that analyzed files import without it being analyzed, such as a JSON module (a JSON file nothing imports does not count); a change that reaches a global-scope file (scripts, `declare global` or `declare module` augmentations, UMD globals, triple-slash directives); reanalysis of more than 30% of the files; or any analysis error falls back to a full pass. Results are applied in path order, and a symbol merged across files resolves to its primary declaration, then the first in path order, so incremental and full passes produce the same facts. Setting `CODEXA_INCREMENTAL_VERIFY=1` also runs the full pass, keeps it if the two differ, and records a parser warning. An entry whose recorded operations are malformed is dropped on load and its file reanalyzed. The cache follows the parse cache's trust rules: a tracked or redirected copy is never read or overwritten.

The resolver reads TypeScript `tsconfig.json` path aliases and project-reference
metadata from indexed files. Import edges preserve both the exported/imported
name and the local alias. The resolver then binds usage sites through named
imports, aliased imports, default-export aliases, namespace imports, object
literal methods, Python relative imports, Python `__init__.py` re-exports, and
Python module namespace calls before falling back to same-file or unique global
symbol names. It also handles direct non-dotted import candidates plus simple
Rust `crate::`/`self::`/`super::` module paths, Go module imports backed by
root or nested `go.mod` prefixes, direct Go package-directory imports, and Java
package/class paths. Go resolution intentionally avoids suffix-matching
external module paths to local packages, and bare Go imports remain external so
standard-library imports do not bind to local same-name files. Namespace member
binding for local Go package imports checks sibling non-test `.go` files in the
same package directory. Test files that import source files produce direct
`TestEdge` facts, which gives test planning stronger evidence than filename
proximity alone. TypeScript ESM imports that name `.js`, `.mjs`, `.cjs`, or
`.jsx` outputs can resolve back to `.ts`/`.tsx` source files, which keeps
source-first projects like Codexa linked before build output exists.

JSON node package manifests that expose a `nodes[]` array produce `node` symbols
for each `type_id`. Literal node type references across Python, TypeScript,
JSON, and tests are linked back to those manifest symbols with heuristic
confidence unless they come directly from the manifest.

Generic framework detectors stay heuristic unless the relationship is explicit
in source:

- FastAPI-style routes, websockets, event handlers, task/job decorators, pytest fixtures, and pytest tests.
- React hook/component naming hints.
- Pydantic models, SQLAlchemy/SQLModel models, Celery/shared-task registrations, and framework wiring calls.
- Operator-risk files such as service units and service/release/preview control scripts.
- Optional local-rule packs can add project-specific hints, such as adapter
  registries, generator template files, package manifests, and node type string
  references, without making the core graph project-specific.

Codexa also ships a tiny inspectable structural rule pack. It is deliberately not
a replacement for Semgrep, ast-grep, or CodeQL. The rules only add bounded
`RiskSignal` facts for high-leverage review surfaces: shell/process execution,
filesystem writes/removes, MCP tool registration, raw HTML sinks, and SQL
execution boundaries.

Third-party static-analysis integration is report-based, not code-based. Codexa
can ingest Semgrep JSON, CodeQL SARIF, generic SARIF, a small generic risk JSON
shape, SCIP JSON exported by `scip print --json`, or a
`CodexaSymbolReportV1` JSON symbol report from `.codex/static-analysis/` and
`reports/`, but it does not vendor Semgrep, SCIP, or CodeQL engine code,
bundled rules, query packs, CLI binaries, protobuf runtimes, or external
language analyzers. That keeps V1 small and avoids mixing Codexa's MIT package
with third-party runtime/license obligations. Users can still run Semgrep,
CodeQL, ShellCheck, SCIP-capable Rust/Go/Java/etc. analyzers, or explicitly ask
`codexa static-analysis` to invoke installed Semgrep/CodeQL/ShellCheck scanners,
and let Codexa fold the produced findings into ranked risk and symbol context.

The static-analysis bridge deliberately stores imported reports or bounded
Codexa conversions under `.codex/`, not analyzer code or runtime dependencies.
Semgrep configs such as `p/default` and CodeQL query suites such as
`codeql/<language>-queries:codeql-suites/<language>-code-scanning.qls` remain
owned by the user's scanner installation. Scanner execution defaults are
conservative: Semgrep runs with `--metrics=off`, CodeQL output is SARIF, and both
paths are opt-in because they can be slow and may contact external registries
depending on local scanner configuration.

Ranking uses a simple inspectable score that combines dependency centrality, usage count, public-surface hints, git churn, test proximity, and dirty-file risk. Pure PageRank is not treated as authority.
Recent local outcomes can add bounded boosts for files, symbols, workflows, and
tests that were previously missed, risky, unplanned, or repeatedly needed after
edits. Every such boost must be visible in rank reasons or recommendation
reasons. Opaque learning, provider calls, and hidden ranking changes are outside
scope.

### Graph And Workflow Model

Codexa persists first-class graph facts rather than exposing only file tables.
`GraphEdge` facts use typed adjacency:

- `DEFINES`
- `IMPORTS`
- `CALLS`
- `REFERENCES`
- `TESTS`
- `ROUTE`
- `JOB`
- `RISK`
- `ROUTE_HANDLES`
- `ROUTE_CALLS_STORE`
- `STORE_DISPATCHES_ADAPTER`
- `ADAPTER_REFERENCED_BY_MANIFEST`
- `UI_CALLS_ENDPOINT`
- `TEST_COVERS_WORKFLOW`
- `IMPLEMENTS`
- `EXTENDS`
- `EXPORTS`
- `TYPE_EXPORTS`

Graph tools return bounded edge lists and file sets with freshness and evidence
quality labels. They are intended for explicitly requested relationship
precision, not as an automatic follow-up to a task brief or a way to dump the
entire graph into context.

`EdgeEvidenceV1` is the compact public DTO for graph claims. It carries schema
version, edge id/kind, endpoints, paths or symbol ids when available, source,
confidence, reason, optional range, and stale/degraded flags derived from the
current freshness state and graph confidence.

`WorkflowTrace` facts model route, job, and manifest flows. A trace has an
entry, ordered steps, related files, tests, summary, rank, source, and confidence.
Tree-sitter-derived calls/imports are higher confidence; framework registry and
string-reference links remain heuristic. Natural-language workflow queries only
return traces with term or file evidence, so a broad prompt does not receive an
unrelated high-rank workflow just because it is central.

### Simple Python Support

V1 Python support includes:

- `.py` files
- modules, classes, functions, async functions, and methods
- `import x`, `import x as y`, `from x import y`, relative imports, package/module boundaries, and `__init__.py`
- direct calls like `foo()`, attribute calls like `module.foo()`, obvious class instantiations, and references to imported names, including aliased and namespace imports when the target module resolves inside the repo
- decorators for route/job/test evidence, including FastAPI-style routes, Flask-style routes, pytest fixtures, Celery/RQ/task decorators, and visible app-specific registries
- pytest-style files, test functions/classes, fixtures, and likely test-target links by import/reference proximity
- risk signals for public API functions, decorated handlers/jobs, shared utilities, migration/config files, high-churn files, and dirty files

Python confidence rules:

- `authoritative`: syntax facts such as definitions, import statements, decorator text, file paths, and line ranges.
- `derived`: simple import resolution, direct call/reference links, test proximity, and route/job handler hints.
- `heuristic`: dynamic dispatch, dependency injection, monkey patching, framework registry behavior, string-based imports, plugin loading, and cross-language endpoint matching.

V1 does not attempt full Python type checking, runtime tracing, dynamic import
resolution, deep framework plugins, or deep cross-language linking. LSP assist is
an optional query-time supplement, not a required indexing dependency.

### Shallow Rust, Go, And Java Support

V1 also includes shallow first-party extraction for `.rs`, `.go`, and `.java`
files:

- Rust: `use`/`mod` edges, functions, methods under `impl`, types, traits,
  enums, and `#[test]`/`test_` functions.
- Go: import blocks, package-level types/functions, methods, constants,
  variables, and `Test*` functions. Local module imports resolve through
  `go.mod`; external imports stay external unless their full path is present in
  the repository.
- Java: imports, packages, classes, interfaces, enums, records, methods, and
  direct call-like usage sites.

These facts are intentionally `derived`, not authoritative. They let Codexa act
like a codebase tool for common polyglot repos while preserving the V1 boundary:
no external parser zoo, no build-system execution, and no claim to resolve
language-specific overloads, generics, macros, reflection, or dynamic classpath
behavior.

### Data Model

The index is stored as:

```text
.codex/codebase/index.json
.codex/codebase/facts.ndjson
.codex/codebase/freshness.json
.codex/codebase/index-identity.json
```

`index-identity.json` repeats the snapshot and freshness of `index.json` with the
size, modification time and inode `index.json` had when it was written, and the
index's schema version. Status checks (`codexa status`, SessionStart, the MCP
status resource) read it instead of parsing the whole index, and read
`index.json` whenever the fingerprint no longer matches, the index schema is not
one this build loads, or the record is missing or invalid.

Minimum fact types:

- `RepoSnapshot`
- `File`
- `Symbol`
- `UsageSite`
- `ImportEdge`
- `TestEdge`
- `ModuleCluster`
- `RiskSignal`
- `ParserError`
- `GraphEdge`
- `WorkflowTrace`
- `SessionMemoryEntry`

Every fact includes a stable id, path, line/byte range when available, source, confidence, and snapshot metadata.

Freshness stores both dirty-file paths and dirty-file content hashes. Editing an already-dirty file after indexing must mark the index stale even when the dirty path set is unchanged.

### Artifacts

Codexa generates only this minimal artifact set:

```text
.codex/codebase/README.md
.codex/codebase/codex-contract.md
.codex/codebase/repo-map.md
.codex/codebase/risk-map.md
.codex/codebase/test-map.md
.codex/codebase/conventions.md
.codex/codebase/workflows.md
.codex/codebase/freshness.json
.codex/codebase/modules/<module-id>.md
.codex/codebase/playbooks/README.md
.codex/codebase/playbooks/<module-id>.md
```

Artifacts include ranked read-first lists, Python route/job/test hints where detected, provenance paths/line references where possible, and stale/dirty warnings. Codexa does not write to `AGENTS.md` or `CLAUDE.md` unless `codexa init --agents-md` / `--claude-md` is explicitly requested, and then only inside its clearly-marked managed block (init aborts if the markers are unbalanced).

Playbooks are generated from facts, not hand-written wiki content. Each module
playbook stays short and includes invariants, read-first files, risky boundaries,
related workflows, likely tests, and a safe change recipe.

### MCP Server

The full MCP context server exposes:

```text
repo_map
find_context
search
placeholder_report
symbol_context
impact
diff_impact
test_plan
task_brief
context_pack
focus_brief
session_context
callers
callees
dependency_path
workflow_path
change_plan
post_edit_review
proof_card
capabilities
session_memory
freshness
```

The default core profile advertises only `search`, `change_plan`, and
`capabilities`. The dispatcher validates and invokes every non-core operation,
so core reduces advertisement and capability-discovery payload without changing
the operation handlers.

Tool responses are bounded and include freshness, provenance, confidence
labels, relationship evidence where relevant, and a value estimate where the
query can be compared with raw search. MCP tools expose `outputSchema` for
their structured result wrapper. A response may include conditional
`nextTools` or `nextCall` guidance, but it never authorizes automatic chaining:
the caller must stop when source is sufficient and justify another Codexa call
from unresolved ambiguity, material edit risk, or a missing managed review
gate. The prose `systemMessage` is only a compact convenience. Tool
annotations are non-destructive and closed-world unless the server is configured
for OpenAI semantic embeddings. When auto-refresh is disabled, context tools are
strict filesystem reads and advertise `readOnlyHint: true` unless they
auto-record session memory. Auto-recording tools advertise non-destructive
cache-write semantics because they can update
`.codex/cache/codexa-session-memory/`.
With auto-refresh enabled, context tools may also update generated Codexa cache
artifacts under `.codex/codebase/` before answering. `change_plan` advertises
cache-write semantics because `saveSnapshot=true` writes
`.codex/cache/codexa-tasks/` and reads the legacy
`.codex/cache/codexa-task-snapshots/` path only as a migration fallback. They
never mutate source files.

The MCP handshake reports the `package.json` version and server-level
instructions. Those instructions surface the selective Codexa policy: exact or
low-risk work can use zero calls; normal bounded work usually uses no more than
two; and only an ambiguous, materially risky task without a managed post-edit
gate uses the three-call `search -> change_plan -> post_edit_review` exception.
They also state the source
mutation prohibition, semantic-search conditions, per-tool output-cost hints
(each tool description states compact/medium/large), and the expectation that
heuristic-heavy packets are verified against source before editing. Structured
results are budget-compacted with truncation records naming dropped fields.
`CODEXA_MCP_STRUCTURED_BUDGET_BYTES` is a clamped serialized UTF-8 JSON-byte
budget for the `structuredContent.data` subobject, not the complete MCP result;
mandatory envelope metadata remains outside that budget and product telemetry
reserializes the complete decoded result as `totalBytes`. Analysis tools with
expandable evidence accept automatic, concise, or detailed delivery; the
already-bounded `freshness` result does not need a format switch. Automatic and
explicit concise delivery always stays concise. It stores a bounded detailed
packet behind a content-addressed MCP resource when persistence succeeds. If
omitted detail is decision-critical and no resource URI is available, the
receipt fails closed and requests explicit detailed output. Explicit detailed
output is inline but remains subject to the hard total-result budget.

The deterministic transport benchmark uses the same reserialization of decoded
JSON as a provider-agnostic byte proxy. It does not measure model input tokens,
price, or provider-specific wire serialization. Clean-fixture evidence supports
reduced advertisement plus capability-discovery bytes and a hard worst-case
result bound; ordinary first and repeated task-result bytes were unchanged.

Stdio remains the default transport for local Codex CLI use. Codexa also supports
explicit Streamable HTTP with `codexa serve <repo> --transport http`, defaulting
to `127.0.0.1` and `/mcp`. The HTTP mode is loopback-only in V1: non-loopback
bind addresses are rejected, and requests with non-loopback `Origin` headers are
rejected before the MCP SDK sees them. Authenticated remote-server mode is
deferred until Codexa can add explicit auth and origin policy instead of
accidentally exposing an unauthenticated context server. This is why a managed
cloud agent (e.g. a Claude Managed Agents session whose container runs in the
provider's cloud) cannot reach a local Codexa over the public network; the
supported path is a self-hosted sandbox that runs the agent's tool container in
your own infrastructure beside a loopback Codexa server (see the README's
"Managed cloud agents" note).
`doctor --mcp-readiness` compares the declared MCP tool catalog with the server
registrations and reports drift before release. It also checks that the latest
passing eval was recorded against the current repo `HEAD` and MCP catalog tool
set rather than accepting an unversioned or stale pass marker.

When the MCP server starts with semantic retrieval forced, inputs for
`find_context`, `search`, `task_brief`, `context_pack`, `focus_brief`,
`session_context`, `workflow_path`, and `change_plan` include an optional
`semantic` flag plus provider/model/dimension/time-budget fields. Automatic
semantic use does not require these fields. Inputs for
`symbol_context`, `task_brief`, `context_pack`, and `change_plan` always include
optional LSP flags and bounded time/file limits. Both lanes are best-effort
context enrichments: a failed semantic provider or language server is reported
in diagnostics rather than failing the whole context tool.

The server also exposes MCP resources for the generated artifact set:

```text
codexa://repo/codebase/README.md
codexa://repo/codebase/codex-contract.md
codexa://repo/codebase/repo-map.md
codexa://repo/codebase/risk-map.md
codexa://repo/codebase/placeholder-map.md
codexa://repo/codebase/test-map.md
codexa://repo/codebase/conventions.md
codexa://repo/codebase/workflows.md
codexa://repo/codebase/freshness.json
codexa://repo/codebase/modules
codexa://repo/codebase/modules/{name}
codexa://repo/codebase/playbooks/README.md
codexa://repo/codebase/playbooks/{name}
codexa://repo/mcp-results/{opaque-session-route}/{content-addressed-id}
```

Detailed-result routes are fixed-size opaque identifiers scoped to one MCP
server session; they do not expose checkout paths. Before publishing a URI,
the server atomically adds its result ID to a repository-local live-session
lease under the same cross-process retention lock as pruning. The repository
keeps at most 256 result records and 256 lease files. Every result pinned by a
live server process is non-evictable for that session; unpinned records are
LRU-prunable. A 257th unique pin, 257th lease, route-capacity failure, or any
persistence failure leaves the response within the concise budget without
publishing a URI. The receipt stays actionable if its retained evidence is
sufficient; if omitted detail is required for a safe decision, it blocks and
requests bounded explicit detailed output. Graceful shutdown removes that
session's leases. Crash-orphaned leases
are reclaimed only after the stale window and a process-identity check. The
retention lock likewise records an exact owner identity and cannot be stolen
solely because 30 seconds elapsed; stale cleanup claims the old lock directory
before rename so it cannot reap a replacement owner's lock. Optional MCP
overhead telemetry is a bounded, queued, mechanical JSONL stream; writer
failure or dropped events are advisory and benchmark analysis marks the
evidence partial. A content-free completion record is written only at graceful
shutdown, excluded from event totals, and required before the analyzer calls
the stream observed. The server captures its telemetry destination at launch;
relative paths resolve against the configured launch root and do not follow
later active-checkout routing. Each server session uses a unique destination
that is absent at startup. The runner must enforce that freshness precondition;
exclusive creation prevents mutation or mixing but cannot make a later analyzer
distinguish an untouched valid stale stream from current evidence.

MCP prompts are intentionally workflow-shaped and small: `impact_before_edit`,
`dirty_diff_review`, `snapshot_edit_loop`, and `targeted_test_plan`. The
edit/review prompts prefer `change_plan saveSnapshot` before materially risky
source edits. After planned verification, only a completion/Stop gate with a
trusted command and invariant ledger may own final review. Codex's `codexa init`
hooks are edit-scoped, and the Claude plugin's Stop hook cannot recover that
evidence from the transcript, so both retain one final `post_edit_review` route
with the actual verification evidence. Separate `impact`, `diff_impact`, or `test_plan`
calls are reserved for unresolved evidence needs, not automatically chained.

MCP exposes no source mutation or manual reindex tool and never edits source
files, but context tool handlers can rebuild the generated `.codex/codebase/`
cache before answering when the dirty-file path/hash set or head commit differs
from the indexed snapshot. Concurrent refreshes within the same MCP process are
coalesced so parallel tool calls do not stampede artifact writes. Cross-process
refreshes use a lock directory under `.codex/cache/`, debounce by rechecking
freshness after lock acquisition, recover stale lock owners, and publish
artifacts atomically so partial writes are not treated as a live index.

Live indexing uses the same operational guarantees from the CLI side. A running
`codexa watch <repo>` subscribes to git-visible directories with `fs.watch`,
filters Codexa-generated paths, and polls freshness as a portable backstop for
missed platform watcher events. It coalesces bursts into one rebuild and relies
on the parse and TypeScript semantic caches for unchanged files; it does not attempt per-file graph
patching in V1 because partial graph mutation is a larger correctness surface
than a cache-backed full resolver pass.

### SessionStart Hook

`codexa init` wires repos with `.codex/hooks.json` and the Codex hooks feature
flag in `.codex/config.toml`. The hook runs `codexa session-start <repo>` on
startup/resume. The helper prints a cheap versioned receipt with independent
configuration, index, local setup, and current-thread activation states;
`--json` exposes
the same facts structurally. Because the hook cannot observe the host MCP
initialize handshake, activation remains `unverified` rather than being inferred
from config presence. Setting `CODEXA_SESSIONSTART_CONTEXT=1` also prints the
bounded context preview and workspace-row digest. It does not mutate source
files, but context commands can refresh generated Codexa cache artifacts when
auto-refresh is enabled.

SessionStart does not activate a shared workspace's previous `Workspace
Default` or a lone implicit active-session row. Without an explicit selected
session row (via the option or `CODEXA_WORKSPACE_SESSION`), either fallback
produces independent `selection-required` routing and `not-selected` index
facets and skips config inspection and `statusQuery` for that repo. Explicit
query commands retain their fallback routing. The config facet parses and
bounds the managed command, recognizable Codexa launcher, arguments,
enabled-tool exposure, and `serve` repo operand. It rejects unrelated launchers,
excessive config arrays, and targets that resolve to another checkout. Direct
runtime identity and version-pinned npx provenance are checked without
executing configuration-supplied commands. Portable shims that cannot be
statically attested produce the distinct `runtime-unverified` config state.
Init refuses redirected or multi-link managed config/hook files and uses
atomic replacement for changed wiring. Index receipt metadata is validated and
bounded before rendering;
`metadata-invalid` and `parser-degraded` are distinct nonfresh states. If
the repo tracks a worktree bootstrap, SessionStart also consumes its
identity-bound setup receipt. Its startup scope checks durable Git/worktree,
package/lock, setup-procedure, dependency-seal, runtime, config, hook, and lane
facts without rescanning source, `dist/`, or every installed package. The
intermediate adoption scope adds complete `dist/` and dependency-inventory
integrity without binding ordinary source/HEAD evolution. Explicit full
receipt validation additionally owns HEAD and source/build-input drift. If
`--auto-refresh` is enabled, SessionStart rebuilds a missing or stale
index when durable setup is not required or verified; normal source evolution
does not force a bootstrap rerun.

Adoption integrity captures `node_modules` once from its root and performs one
closing revalidation over the retained entries, so nested packages are neither
omitted nor repeatedly hashed by a redundant third traversal. Regular files,
legitimate hardlinks, in-root symlink targets such as `.bin` entries, and
extraneous packages all affect the manifest. The public adoption-validation
wall begins before receipt-requirement and Git-ref reads; those probes, startup
facts, the adoption capture, closing revalidation, and final startup facts share
one budget of at most 20 seconds. The implementation reserves direct-command
termination time inside that wall, leaving the shared 30-second controller
headroom for process startup, serialization, and its own termination. Validation
also fails closed if a symlink escapes the installed tree, a file changes while
it is read, the generated runtime exceeds 10,000 entries or 256 MiB,
dependencies exceed 100,000 entries or 2 GiB, or one file exceeds its bounded
class. `benchmark:ci` separately requires the valid adoption-scope check to
complete within five seconds.
The orchestrator snapshots every setup input declared by the tracked wrapper,
plus both wrappers and the environment contract, before `npm ci`; receipt
issuance rejects any change to that fingerprint. Tool caches are directed to
ignored `.codex/cache` state so normal test execution cannot mutate the
install-owned `node_modules` manifest.

Shared controllers delegate adoption-scope validation to a trusted canonical
Codexa runtime before executing the validated `dist/` entry point. The Git-ref
receipt is not a signature and cannot authorize unvalidated worktree code.

`session-start --strict` is the controller-facing observable-state gate. It
fails unresolved or selection-required routing/status, missing, invalid, or
`runtime-unverified` focused-repo config, legacy/drifted tool profiles, and
every index state other than `fresh`. It does not fail solely because
current-thread activation is unverified. Required setup in any state other than
`verified` is also a strict failure.

The Codex plugin bundle does not ship hooks. `codexa init` can add edit-scoped
Codex hooks, but they run before later shell verification and do not claim
completion ownership. The Claude plugin does ship its own advisory Stop hook,
but its MCP launcher deliberately removes completion ownership because the hook
cannot carry trusted command reports or invariant reviews. `change_plan`
therefore retains one evidence-bearing final review route.

When Codex edit hooks are available, init also writes `hook-pre-edit` and
`hook-post-edit` entries for edit tools. The pre-edit helper is intentionally a
cheap guardrail: it silently saves an implicit baseline when no task snapshot
exists. If blocked/invalid snapshot state, a degraded worktree, or another
active writer prevents a reliable baseline, it emits one bounded warning to
call MCP `change_plan` with `saveSnapshot=true`, or CLI `change-plan
--save-snapshot`, before a non-trivial edit. The post-edit helper runs a bounded
`post-edit-review`, returns the clear `continue` / `run_tests` / `inspect` /
`replan` verdict, respects planned-test provenance and degraded snapshot
evidence, and records compact outcome data in
`.codex/cache/codexa-outcomes/`. Eval runs persist aggregate calibration data
under `.codex/cache/codexa-evals/` so noisy cases, missing tests, heuristic-heavy
packets, and raw-search-better cases become regression material.
With read-only autonomy, the hook performs one review, persists that outcome
once, and skips AutoVerify candidate derivation entirely. Full-access
AutoVerify keeps the two-pass path: a non-persisted preview selects safe
commands, then one final review persists the trusted runner evidence. Thus the
extra review exists only when command execution can add proof.
AutoVerify execution from hooks is disabled unless user-owned autonomy is
`full-access` or the user environment sets `CODEXA_AUTOVERIFY=1` or
`CODEXA_AUTOVERIFY=true`; repo-local config cannot opt the hook into spawning
test commands. `codexa autonomy <repo> --mode full-access` stores that policy
outside the repo for no-prompt trusted operation. When enabled, AutoVerify still
runs only allowlisted targeted test commands and feeds structured command
reports back into `post_edit_review`. The runner uses a minimal environment,
does not inherit
secret env vars, `CODEXA_AUTOVERIFY`, `NODE_OPTIONS`, or Python path overrides,
and runs with isolated home/config/cache paths. It rejects package lifecycle
hooks, package-manager shell execution, unsafe executables, and
code-loading/config flags. Safe package scripts are inspected and then lowered
to direct runner commands, resolving validated Node package runners from the
package-local `node_modules/.bin` entry or from a safe system path, so project
`.npmrc`/package-manager shell configuration is not used for execution. This is
not a sandbox: repo test code still executes locally with the user's filesystem
permissions.
Any source/test/Codexa-provenance mutation detected after execution is marked
non-covering rather than prevented. Trusted runner treatment is internal to the
hook's final review pass: public CLI/MCP `ranCommandReports` are stripped of
runner metadata, and MCP `post_edit_review` never spawns commands even if the
server environment has AutoVerify enabled.

### Benchmark Integrity

The eval benchmark avoids false confidence by design:

- structured scoring uses returned `data`, not text snippets
- randomized synthetic holdouts generate new paths, symbols, and decoys from a seed
- current-repository scenarios remain operational regressions, not the only quality signal
- no-refresh mode is the default for scoring retrieval quality
- refresh events are measured and can fail the run
- metrics include recall, precision at K, selected tests, text size, baseline line count, selected/baseline compression, and failures
- comparison metrics parse baseline `rg`/`git status` output into file/test sets so with-vs-without Codexa is scored against the same oracle
- transitive centrality/PageRank experiments run behind `--centrality-experiment`
  and report deltas before any production ranking change
- new scenarios include exact-search raw-sufficient cases, shared-module fanout,
  post-edit snapshot review, and change-type-sensitive impact so Codexa is
  penalized for adding noise where raw search is enough
- smoke scenarios are reported separately and are not averaged into the quality score unless they carry explicit gold labels

## Drift Controls

After implementation, check for forbidden scope creep:

- no external graph-intelligence runtime dependency
- no graph DB
- no vector DB
- no mandatory embeddings
- no always-on LSP daemon orchestration
- no formal solver
- no web UI
- no generated skill/wiki subsystem
- no MCP mutation/reindex tool

If implementation drift is found, either fix the code or update this document with an explicit correction and reason.

## Test Plan

Unit tests cover TS/TSX/Python parsing, shallow Rust/Go/Java symbol and import
extraction, file-only language classification and indexability,
Python imports/decorators/pytest fixtures/direct calls,
usage-site source/confidence labeling, dirty working-tree
overlays, deterministic ranking, planned-test provenance, stale snapshot
degradation, symbol ambiguity, callers/callees, implements/extends evidence,
outcome boost caps, artifact validity, bounded Markdown output, static-analysis
symbol-report validation, and MCP freshness metadata.

Integration tests index a mixed TS/Python fixture repo, verify file-only
C#/C/C++/Ruby/PHP facts, run status before and after edits, run MCP
`symbol_context` at depth 2 or CLI
`explain --symbol <id> --depth 2`, impact for TS and Python symbols/files,
imported symbol-report relationships, `test-plan --diff`, live watch debouncing,
stdio `serve`, Streamable HTTP `serve`, MCP handshake version/instructions,
selected MCP tools plus catalog parity through a test client,
structured `nextTools`, edge evidence rendering, and stdout JSON-RPC protocol
cleanliness.

Acceptance runs `codexa index <repo>`, inspects `<repo>/.codex/codebase/`,
confirms Python backend and TypeScript frontend hotspots are represented,
confirms route/helper/test relationships carry correct confidence labels, checks
impact/test-plan output on a real dirty or historical diff, and reruns the
structured eval suite with the current MCP catalog. Ranking experiments such as
centrality are accepted only through eval evidence, not by documentation intent.
