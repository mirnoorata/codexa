# Standalone Codexa for Linux x64

## Native IC preview

For Linux x64, download `codexa-ic-linux-x64.tar.gz` and its adjacent
`.sha256` file from the same [GitHub release](https://github.com/mirnoorata/codexa/releases).
From the download directory, verify and unpack the archive before installing.

```sh
sha256sum --check codexa-ic-linux-x64.tar.gz.sha256 &&
  mkdir -p codexa-native &&
  tar -xzf codexa-ic-linux-x64.tar.gz -C codexa-native &&
  install -Dm755 codexa-native/codexa-ic "$HOME/.local/bin/codexa-ic"
"$HOME/.local/bin/codexa-ic" --version
```

Use one Codexa hook per client. Replace an existing hook's executable
when switching builds. Keep the previous executable available for rollback.
The native version uses the release number with an `-alpha` suffix.

Run `make native` or `make standalone` for a single, statically linked executable at
`ic/build/codexa-ic`. Copy it to a directory on PATH. Running it requires
no Node, Bun, npm, Git, ripgrep, index service or IC SDK. The dispatcher,
search, symbol and import graphs, plan comparison, JSON decoder and MCP transports are
written in Instacalc Alpha. The build driver and linker configuration are also IC. The SDK compiles IC through C. A Linux host
layer supplies file operations, atomic cache publication, bounded libc
byte searches, SHA-256, loopback sockets, optional subprocesses and
statically linked Git and HTTPS APIs. The installed SDK stays unchanged.
The local workflows run with an empty PATH. Optional hosted services need network access, CA certificates and credentials.
Selected language servers, local embedding workers, scanners
and project tests require the tools you explicitly select. This build
targets Linux x64. The static glibc linker warns that name and user lookups
can load host libraries depending on system configuration.

### A coding session

```sh
codexa-ic search . --query createRetrievalQueryMatcher --json
codexa-ic search . --query getToken --pattern get_token getAccessToken --exact
codexa-ic brief . --task "dependency graph traversal"
codexa-ic explain . --symbol createRetrievalQueryMatcher
codexa-ic dependency-path . --from-file src/retrieval.ts --to-symbol createRetrievalQueryMatcher
codexa-ic change-plan . --file src/retrieval.ts src/retrieval/query-matcher.ts --save-snapshot --task-id ranking
# Edit the code and run the project's tests separately.
codexa-ic post-edit-review . --task-id ranking
codexa-ic placeholder-report . --include-tests
```

Use `codexa-ic help search` or `codexa-ic search --help` to see the options
for one command. Both `--query TEXT` and `--query=TEXT` work. Use the latter
for a literal option name such as `--query=--help`. Options marked
`VALUE...` accept multiple values. A repeated single-value option or
opposing flags such as `--snippets --no-snippets` fail before a refresh.

Search returns one anchor per file. Each literal is case-sensitive. Up to
seven extra patterns are accepted. Duplicate spellings count once, and
non-overlapping hits are counted independently per spelling. A match in
the filename alone can also rank. Use `--exact` to restrict results to
literal content matches and skip lexical fallback. Use `--no-raw` to omit
snippets. JSON reports one-based line and byte column for literal hits,
total matched files, truncation and skipped files. Lexical fallback uses
ASCII camel-case terms and BM25. Declaration detection is heuristic.
Comments and strings remain searchable as text.

### Native scope

| Command | Behavior |
| --- | --- |
| `status` | Count live source files without reading contents. |
| `index`, `reindex`, `repo-map` | Build an in-memory import graph and rank files by importer count. |
| `search`, `find-context` | Rank source lines, declarations and paths. |
| `brief`, `context-pack` | Rank files, prioritize selected files, symbols or Git changes and suggest tests. |
| `explain` | Inspect a declaration, references, importers and dependencies. |
| `callers`, `callees` | Find file dependencies or inspect symbol usage and call sites. |
| `impact`, `test-plan` | Walk incoming imports with cycle detection. |
| `dependency-path` | Find a shortest import path using file or symbol endpoints. |
| `change-plan` | Select scope, list affected importers and tests, optionally save a baseline. |
| `post-edit-review`, `post-edit` | Compare source paths and contents with a saved native plan. |
| `placeholder-report` | Rank unimplemented code, empty bodies, dummy data and placeholder comments. |
| `serve` | Serve MCP via stdio or loopback HTTP for a fixed repository. |

Run `codexa-ic placeholder-report . --limit 10` to review the strongest
signals first. The scanner reads live files and skips quoted code and JS
regular expressions when identifying executable stubs. It recognizes empty
JS/TS bodies, Python stubs, Rust todo! and unimplemented! macros, dummy assignments, JSON keys, literals and
comment markers. These are review hints. A named empty function can match
both function and method rules. The report keeps up to 12 findings per file,
then filters out tests, documentation and generated files unless requested
with `--include-tests`, `--include-docs` or `--include-generated`.

In `--json` and detailed MCP results, `rankedFindings` contains the displayed
rows with scores and reasons. `totalFindings` includes filtered rows.
Subtract `excludedByFilter` and `hiddenByLimit` to get the displayed count.
Category counts and file scores use all matching rows before the display
limit. The legacy `findings` count and `results` list track a narrower set of
line markers for existing scripts and saved plan comparisons. The default
limit is 40. Use `--budget` on the CLI or `tokenBudget` on the MCP tool to
bound the readable preview to approximately 500–8000 tokens. The default
is 2400. The budget leaves structured results intact.

For graph queries, pass a relative file or a symbol with a unique declaring
file. When a name is ambiguous, search for it and choose a file explicitly.
Both dependency path endpoints accept a file or symbol. Depth defaults
to 1 for CLI impact and explain, 64 for dependency paths and 3 for test plans.
For impact, --change-type api, rename or delete sets the default to two
hops. An explicit depth takes priority.

MCP impact puts the target first, followed by up to six tests (three
for style changes), then consumers in traversal order. When the reading
list is shorter than the request limit, consumers at the same depth with
more incoming imports take priority. The reading list includes up to eight files
for style changes, 24 for API changes, renames and deletions, and 14
otherwise. The response limit can shorten this list. The fanout section
separates lower-priority results from files omitted by the limit. This
ranking uses the live import graph and does not reproduce the indexed
risk model.

The graph follows local JS/TS imports, literal dynamic imports and require
calls, Python imports, IC use directives and quoted C/C++ includes. The file graph remains available alongside symbol evidence. Each file uses its nearest indexed tsconfig.json or
jsconfig.json. The resolver follows relative extends chains and ordered
arrays of local base configs. Later parents override earlier options. A
child paths table replaces the inherited table. An inherited mapping keeps
its defining directory unless baseUrl overrides it. Cycles disable alias
resolution for the affected projects. The resolver handles paths with one
wildcard, comments and trailing commas. Relative imports try their physical
directory before the other rootDirs, using the longest matching directory
prefix. Inherited rootDirs keep the declaring config's directory. The graph
and call resolver try moduleSuffixes in order within each extension. Include
an empty suffix to permit the ordinary filename. Each list accepts up to
32 entries, with 4,096 entries across all lists. Suffixes may contain up to
128 bytes and cannot contain path separators.
The resolver also reads local package.json imports and self-referencing
exports. The nearest package owns each mapping. Exact keys take priority
over patterns. The resolver checks node, types, import, require and default
conditions in declaration order. Literal dynamic imports and CommonJS
require calls select their own branches. Targets must be local files.
The resolver skips unsupported redirects and rejects traversal. It does
not load node_modules, execute package scripts or download dependencies.
The package pass accepts up to 512 boundaries and 4,096 entries. Mappings
share the project configuration byte budget. This covers a subset of
NodeNext resolution. It does not interpret every moduleResolution mode.

It handles up to 512 config files, 1 MiB combined, less than 64 KiB per file
and 4,096 parent links and substitutions each. Package-based extends, project references,
include and exclude filters, computed imports and symbol-level calls can
still be missed. Check ambiguous results against a compiler.

### One installation for a directory of projects

Install the Linux x64 executable once. Each developer can register it with
their own assistant. Choose a directory containing **trusted** Git checkouts.
The client must start each stdio server in the project or a subdirectory.
Replace `$HOME/projects` below with the absolute directory you chose. From
the build checkout, install the executable into your account.

```sh
install -Dm755 ic/build/codexa-ic "$HOME/.local/bin/codexa-ic"
```

From a project directory, check which repository would be selected.

```sh
"$HOME/.local/bin/codexa-ic" auto --under "$HOME/projects" --json
```

Pick the registration for your client. Use a unique server name if you
already have a Codexa connection. Avoid enabling two servers for one repo.

```sh
codex mcp add codexa -- "$HOME/.local/bin/codexa-ic" auto --under "$HOME/projects"
claude mcp add --transport stdio --scope user codexa -- "$HOME/.local/bin/codexa-ic" auto --under "$HOME/projects"
```

Restart the client in a checkout. Inspect its active tools and check
`repoRoot` in a search response. To remove the registration created above,
use `codex mcp remove codexa` or `claude mcp remove --scope user codexa`.
See the [Codex MCP guide](https://developers.openai.com/codex/mcp/) and
[Claude Code MCP guide](https://code.claude.com/docs/en/mcp).

* `auto` resolves the nearest Git checkout at startup, including linked
  worktrees. It skips nested checkouts during source discovery. Outside
  the configured directory or without a checkout, the server offers no
  tools. The filesystem root is rejected as a boundary. This selection
  rule assumes trusted repositories and ordinary Git metadata.
* The server advertises `select_context`, `search`, `change_plan` and
  `capabilities`. Its
  instructions recommend direct reads for known files and targeted
  Codexa calls for ambiguous work or shared changes. The assistant decides
  when to call a tool. Ordinary shell commands are untouched.
* No project setup, HTTP listener, hosted provider, automatic index writes,
  snapshot saves or memory recording are enabled by this registration.
  Existing local records can still be read. Use `serve` for explicit options.
* One process serves one checkout. Restart on project changes. If a client
  launches every server in a fixed directory, configure an explicit
  per-project `serve` command instead.

### Automatic context before the first model request

For [Codex](https://developers.openai.com/codex/hooks/) and
[Claude Code](https://code.claude.com/docs/en/hooks), register one
`UserPromptSubmit` hook per user. This works independently of MCP. Use a
permanent executable location and a directory of trusted Git projects.
Initialize the client first. Preview and then install for your client.

~~~sh
codexa-ic install-hook --client codex --under "$HOME/projects" --dry-run
codexa-ic install-hook --client codex --under "$HOME/projects"
# Or for Claude Code
codexa-ic install-hook --client claude --under "$HOME/projects"
~~~

Restart the client. In Codex, review and trust the exact command in
`/hooks`. Check that the client enables the hook. To undo, repeat the same
install command with `--remove`, then restart. If the binary moved,
include `--cli-path` and its
old absolute path with `--remove`. If the project directory was removed,
use its original canonical path. Removal deletes only the matching hook
group and leaves empty settings files and arrays in place.

The installer updates only the selected user's
`hooks.json` under `CODEX_HOME` (default `~/.codex`) or `settings.json` under
`CLAUDE_CONFIG_DIR` (default `~/.claude`). It merges existing JSON, refuses
malformed, conflicting or oversized settings, and leaves other entries
intact. Avoid simultaneous edits. Check for duplicate registrations in other
scopes. Use absolute paths with letters, digits, spaces or `._-+@/`.

For a single automatic call, keep just the user prompt hook. Check project
and user settings for other Codexa hooks, the Claude Code plugin and
Codexa MCP servers. Disable those integrations in the client if you want
prompt-only operation. This also turns off automatic edit snapshots and
post-edit reviews. Run `codexa-ic change-plan` and `codexa-ic post-edit-review`
manually when needed. Check again after adding a project or running setup.
The installer never changes those other integrations.

On every submission the client sends the entire prompt locally to
`codexa-ic hook-prompt` on stdin. No task text goes on the command line.
The hook checks for a matching working directory and a Git checkout under
the configured directory. It uses the same live selector as MCP, with a
stricter threshold for unsolicited context.

* Try `Where is computePrice defined?` or `Rename computePrice`. For a named
  symbol, the hook requires a likely declaration. Ambiguous names can
  yield two candidates. For a descriptive lookup, only short
  phrases (up to four terms after filtering) trigger a scan. At least two
  terms, two-thirds coverage and a clear lead are required for a hint.
  A formatting constraint such as “keep formatting” after a named symbol
  does not suppress an otherwise useful edit lookup.
* For an ordinary implementation edit, the automatic hook skips a lone
  declaration or a method with only direct callers in its own file.
  For example, `Change Panel.paint in panel.ts` stays quiet until Codexa
  finds a dependency such as a test, an implementation, a saved callback
  call or a caller in another file. For a plain symbol, an import of
  the file alone is insufficient. The related file must mention the symbol.
  An explicit lookup, rename, signature change or impact request can
  still surface local evidence. Silence never guarantees an edit is safe.
  The manual `select-context` command keeps its original behavior.
* For a single qualified JavaScript or TypeScript method such as
  `Where is Channel.send defined?`, the hook looks for one method
  declaration in live source. For edits, the hook also looks for an
  implementation, a source use and a test use. For example, if a test
  saves `const send = channel.send.bind(channel)` and later calls `send()`,
  `Rename Channel.send` points to the binding. `Change the signature of
  Channel.send` points to the indirect call. The hook does not run tests.
* You can also ask about a call as it appears in code, such as
  `Fix stale results from store.readCache()`. The hook looks for a call
  on that variable and follows its receiver type. A standalone function
  named `readCache` cannot establish a match. Use parentheses for
  lowercase method names such as `client.send()`. Mixed-case members
  also work without parentheses.
* When a signature change could affect two or three declarations in
  separate files, the hook can list the choices and any matching caller
  lines in those files. Confirm the intended file before editing.
  Repeat the request with a path, for example
  `Change the signature of client.send() in src/cart.ts`. Codexa checks
  the path against the declaration, an implementation or a resolved use.
  If the list is too large, the hook asks for a caller file for an
  instance such as `client.send()`, or a declaration file for an owner
  such as `Channel.send`. If several declarations of `Channel.send`
  share a file, it asks which signature to change. It never picks
  an overload for you.
* The hook skips generated files and analyzes at most 48 candidate files
  totaling 256 KiB. When a common method name attracts too many matches,
  Codexa prioritizes files that use the named receiver and their imports.
  If the receiver files alone exceed the limit, the hook can list
  candidates from files containing both a call and a potential declaration.
  It marks this scan as limited and never selects a single target from it.
  It can follow small re-export modules. Large forwarding modules, dynamic
  imports and implicit receiver types may still hide dependencies.
* At most three repository-relative paths enter the client's model
  context. A method declaration can include an extra implementation line
  in the same file. For owner-qualified edits, “Calls 12,18” points to
  calls in the declaration file. For signature changes and renames, “Likely caller
  view.ts:12,18” groups calls in one file. An indirect call keeps its own
  label. For renames, “References 4,8,9” identifies additional member
  accesses such as saved callbacks and test overrides in the same file.
  Signature changes point to callback invocations instead.
  Codexa checks the first 16 uses for extra lines. “More uses
  found” means some evidence was omitted.
* When a rename or signature change has related sites, the hook suggests
  one initial search of source and tests for the exact member and,
  for renames, the proposed name. This also checks for name conflicts.
  Reuse those matches and check unresolved callers, aliases and tests.
  For a rename, verify the declaration and its uses share the new name.
  If an earlier token on the line has the same name, the rename hook
  can mark the member access with a one-based UTF-8 byte column.
  This helps distinguish a wrapper key from the method it calls.
  The hook does not intercept searches or suppress later verification.
  File names can be sensitive. No snippets, command suggestions,
  absolute paths or raw prompts are added. Locations are untrusted hints.
  Import links can miss runtime calls and tests. Verify the source.
* The hook makes no network calls, runs no project commands, writes no
  index or prompt history and creates no MCP outcome record. It accepts
  events under 64 KiB and prompts up to 1,024 bytes. Invalid input, multiple
  file targets, unsupported paths and expired scan deadlines silently pass
  through. It checks a 25 ms scan budget between directories and files
  and before delivery. The client command timeout is two seconds.

### Automatic context selection

Auto mode advertises `select_context` alongside the three standard core tools.
The assistant sends the task when it needs orientation or expects a shared
change. The selector runs locally without a provider, index or saved plan.
For a one-shot JSON result from the same engine, run one of these commands.

~~~sh
codexa-ic select-context . --task "Fix a typo in src/prices.ts"
codexa-ic select-context . --task "Where is calculatePrice defined?"
codexa-ic select-context . --task "Rename calculatePrice to computePrice"
codexa-ic select-context . --task "Change the rounding rule" --file src/prices.ts
~~~

Use a repository-relative `file` for an exact target, especially for filenames
containing spaces. Tasks accept up to 1,024 UTF-8 bytes. The rules use English
intent words, recognizable identifiers, lexical ranking and file imports.
The response includes a reason and a suggested next step.

| Route | Evidence | Action |
| --- | --- | --- |
| direct | One discovered path, no source content scan | Read the known file |
| lookup | One likely match or declaration with a line when available | Check the source |
| impact | A target and at most one importer and one related test within two import hops | Inspect the change and run appropriate tests |
| clarify | Zero to two candidates | Supply a more precise file before editing |

Import links are file-level evidence. A test suggestion does not prove coverage
or execution. `relatedFiles` counts reachable files within the two-hop walk.
The selector samples them and can miss dynamic dependencies. Check `skipped`
before drawing conclusions. The caller can use explicit impact, symbol or
test tools when it needs an exhaustive report.

Each selection measures elapsed microseconds through evidence construction,
UTF-8 JSON bytes of the evidence array, and files considered for content
scanning. The direct route still enumerates eligible paths and ignore rules.
Neither byte counts nor latency alone establish time saved.

#### Measuring outcomes in an auto session

Send these argument objects to `select_context` on the same MCP connection.
The example times are illustrative. Substitute actual timings and the
returned selection ID. Omit the timing pair if no comparable baseline exists.

~~~json
{"task":"Rename calculatePrice","file":"src/prices.ts"}
~~~

~~~json
{"action":"outcome","selectionId":"<returned ID>","baselineMs":12000,"assistedMs":9500,"preventedBy":"test"}
~~~

~~~json
{"action":"stats"}
~~~

- Use equally scoped measurements, including selection overhead in
  `assistedMs`. Both values must be whole milliseconds from 0 to 86,400,000.
  Net time saved is baseline minus assisted time, including negative results.
- Report `preventedBy` only when a person or verification process confirms
  the result. Use `target`, `importer` or `test` for a location actually
  returned, `none` for an assessed negative, or omit it for unknown.
  Reports are client assertions. The selector does not establish causality.
- Each outcome needs at least one of those measurements. Exact retries
  count once. Conflicts, invalid roles and expired IDs return an error.
  The last 64 selections accept feedback. Totals last for the connection.
  Stats separate timing pairs and assessed mistakes, with null totals when
  unreported. The counters retain no task text, paths or source snippets,
  and closing the connection discards the measurements.

### Native symbol evidence

Run `codexa-ic explain . --symbol getToken --evidence` for call locations.
Add `--json` to see the declaration, callers, references and import sites.
Both `explain` and MCP `symbol_context` report up to 20 ranked risks from
the declaration's file. They can include other declarations in that file.
The report combines path and source rules, placeholder findings and
heuristics for framework usage such as React hooks and FastAPI routing.
Treat them as review prompts. Computed names, indirect registrations and
external risk reports can be missed. `risksTruncated` marks a full list
with further matches. Detailed native file summaries include the full
score across detected risks. At most 12 points contribute to rank.
`risksUnavailable` indicates incomplete analysis.
For compatibility, placeholder offsets count UTF-8 bytes, while parser
and pattern offsets count UTF-16 units. Lines are one-based.

One call can also be a reference. Use `callers` and `callees` with `--json`
to see typed edges alongside file traversal. File traversal follows imports.
With `--symbol`, both commands report calls within a single file, including
distinct calls on the same line. JSON ranges distinguish those sites. A
result limit gives calls priority over supporting references. The CLI
checks the workspace digest and graph checksum before using saved call
sites. MCP can pin this graph with `--use-graph`. Rebuild it after edits.
With a symbol target, callers can also follow named and star re-exports.
For JavaScript and TypeScript, this includes default exports, multiple
export names, immutable aliases and simple namespace destructuring.
The resolver follows grouped values, non-null assertions, matching
`typeof` annotations and assertions, and exported constants bound directly
to a function. It revisits consumers reached through multiple export
paths and deduplicates matching ranges. Arbitrary casts, computed values
and results of factory calls can require external compiler evidence.
Parameter bindings take precedence inside their own scopes. A star export
excludes the default binding. Search distinguishes imports, calls and
identifier references. One call may contribute two usage sites. Disable
includeRaw to omit their source text.
The parser handles common JS and TS bindings, Python aliases, and IC
module functions. It skips comments and quoted examples, resolves nested
template expressions and distinguishes local bindings from imports.
Direct positional callbacks to local functions are potential call sites.
Computed callback dispatch and callbacks passed between modules can be missed.
Edges are derived from tokens. Public entry point risk is heuristic.

For compatibility with the original JavaScript index, the symbol range
fields startByte and endByte count UTF-16 code units. The end is exclusive.
Line numbers start at one. Search byteColumn still counts UTF-8 bytes.
For call analysis and graph indexing, each IC file can have up to 524,288
tokens and 65,536 bindings. Other languages retain the per-file limits of
65,536 tokens and 8,192 bindings. Queries can visit 128 related files and
keep 512 evidence rows. Check semanticAnalysis.truncated
before relying on a negative result. A complete scan can still miss computed
members, custom loaders, cyclic re-exports and type-dependent calls.
Compiler information takes precedence for indexed SCIP targets.

Detailed MCP search results include rankedAnchors and their evidence.
The decisionKernel summarizes actionability. File ranking alone grants no
edit permission. A suggested change-plan target requires confirmation via
--follow-candidate or an explicit target for editReadiness.editable.
Check requiredDependencyChecks before changing exported contracts.

### Optional language servers

Use `explain . --symbol getToken --lsp` or start `serve . --tools full --lsp`
for symbol context, brief or change-plan assistance. Enable this only in a trusted checkout.
An installed language server can execute project plugins. Set
CODEXA_LSP_TYPESCRIPT_COMMAND to an absolute executable and
CODEXA_LSP_TYPESCRIPT_ARGS_JSON to a JSON array of strings. JAVASCRIPT and
PYTHON have equivalent variables. Otherwise the client looks on absolute PATH
entries for typescript-language-server, basedpyright-langserver or
pyright-langserver. The client opens a document, requests symbols, and for
symbol targets requests definitions and references with UTF-16 positions.
It includes published diagnostics in the response. Frames must fit the
native JSON limits. The default deadline is 5 seconds per file. Use
--lsp-timeout-ms and for briefs and plans --lsp-max-files (default 3, cap 12).
MCP requests can turn off assistance with lsp set to false or lower the
startup limits with lspTimeoutMs and lspMaxFiles. Only the operator can
enable execution. For a local declaration, explain supports --language
and --evidence. Evidence is a bounded source excerpt when available.
Assistance supplements the graph. A missing server leaves local results
available. CODEXA_LSP=1 enables this option for compatible commands.

| Command | Behavior |
| --- | --- |
| `init` | Create project MCP config and a SessionStart hook. Additional client and instruction files are opt-in. |
| `worktree-receipt` | Bind local setup to the canonical root, executable, lane, config and hook bytes. |
| `autonomy` | Store global or per-project preferences under the user's home directory. |
| `hook-pre-edit` | Save a pre-edit baseline when a plan is missing. |
| `hook-post-edit` | Compare live files with the baseline and optionally run targeted tests. |
| `hook-review-state` | Check whether the latest non-blocking hook review still matches the plan and source. |
| `semantic-index` | Build reusable local concept vectors or index with a selected embedding provider. |
| `watch` | Poll the source digest, debounce changes and refresh the native freshness record. |
| `static-analysis` | Import findings, SARIF, symbols and binary or JSON SCIP or run explicitly selected scanners. |
| `github-sync-check` | Compare local and remote branch heads and check authenticated access. |
| `github-release` | Preview notes, tag a clean named checkout, push and publish or update a GitHub release. |
| `doctor` | Inspect configuration, native receipt and current source state. |
| `policy-init` | Create local verification, complexity and security policies. |
| `verification-artifact` | Validate a state-bound summary and save a content-addressed record. |
| `prove` | Summarize scope, plan drift, tests, policies, findings and reported evidence. |
| `diff-impact` | Map staged, unstaged and untracked Git changes to importers and tests. |
| `review` | Compare the head with its merge base and report policy gaps. The checkout must be clean and match the head. |
| `focus-brief` | Classify a coding task, suggest files and tests and recommend a follow-up. |
| `session-context` | Return first reads, related tests, current task and session pointers and a Git change count. |
| `session-memory` | Read, filter, summarize, compact, remember and import v1 checkpoints and events. |
| `workflow-path` | Trace import chains to tests, entry points and dependencies. |
| `eval` | Score seeded project path queries, generated examples, historical retrieval fixtures or an external task pack. |
| `session-start` | Check native setup and report freshness without claiming MCP activation. |

### Local setup

Use a trusted repository. Install the executable at a stable path first.
The generated server disallows snapshot and memory writes by default. The default profile exposes search,
change planning and the capability dispatcher. Use --tools full for all
direct operations. Inspect each command with --help.

    codexa-ic init . --policy-pack
    codexa-ic worktree-receipt issue .
    codexa-ic worktree-receipt validate .
    codexa-ic doctor . --mcp-readiness --json
    codexa-ic session-start . --strict --context --json
    codexa-ic watch . --poll-ms 2000 --debounce-ms 750

Init writes .codex/config.toml and, unless disabled, .codex/hooks.json.
Use --claude, --cursor, --agents-md and --claude-md for new projects.
Conflicting configuration is preserved. Setup writes individual files
atomically and can stop partway through a multi-file setup. Inspect the
conflict before retrying. Policy files are preserved unless --force is
given to policy-init. Exclude private cache and local wiring from commits.

Use --ci to generate .github/workflows/codexa-review.yml. The workflow
requires two repository variables. Set CODEXA_IC_URL to the HTTPS URL
of the raw Linux executable and CODEXA_IC_SHA256 to its lowercase digest.
The workflow checks out the PR head without persisted credentials,
verifies the download and runs review in observe mode. Review this file
before enabling it. No release or remote setup is performed by init.

To select a project within a workspace, pass --workspace-focus-file PATH
and optionally --workspace-session ID. With just a session ID the file
defaults to .codex/WORKING.md. The session must identify an active project.
Without a session ID, the resolver tries explicit focus, active sessions,
then the default repo. It rejects conflicting targets and projects outside
the workspace. A server resolves its project once at startup.

The native receipt is independent of the npm worktree bootstrap receipt.
Issue it again after rebuilding the executable. Strict startup exits 1
for stale or unverified setup. Refresh with session-start --auto-refresh.
Index and reindex update an existing native freshness record. Searches
always inspect live files. The record covers included paths and contents,
so a change outside that inventory can leave the digest unchanged. Watch
is a polling process. Set --max-runs 1 for a single refresh.

### Coding and verification

    codexa-ic semantic-index .
    codexa-ic search . --query authentication --semantic
    codexa-ic brief . --file src/retrieval.ts --symbol createRetrievalQueryMatcher
    codexa-ic context-pack . --diff --change-type api --budget 1800
    codexa-ic focus-brief . --task "Refactor token validation"
    codexa-ic workflow-path . --symbol getToken
    codexa-ic session-memory . --action remember --session-id current --entry-json '{"kind":"decision","summary":"Keep token parsing local"}'
    codexa-ic session-memory . --action read --no-include-stale
    codexa-ic diff-impact . --json
    codexa-ic test-plan . --diff --json
    codexa-ic review . --base HEAD~1 --head HEAD --format json --mode warn
    codexa-ic prove . --task-id ranking --json
    codexa-ic eval . --suite all --seed example

When a task sentence contains four or more distinct indexed terms, briefs
keep lexical candidates even if a test or comment quotes the entire task.
The literal occurrence count stays available. Search retains its original
literal preference.

Briefs and context packs prioritize explicit paths and symbol definitions,
then optionally include dirty files with --diff. Use --task or --query to
add ranked matches. With explicit seeds, related tests come from their
combined import graph. Focused briefs boost direct importers and suppress
unrelated longer identifiers when a whole identifier matches. When the
leading results share a term across languages, a brief may follow both
import graphs. A data file can suggest a highly ranked test sharing a term.
These are heuristic suggestions. The default depth is 3, style changes use 1 and
API changes, deletions and renames use 8. Set --depth to override it.
A supplied token budget limits the number of results approximately.

Local semantic search uses 16 fixed coding concepts with log-scaled term
counts. Cached vectors are checked against current content. It provides
synonym matching within this vocabulary. It has no learned language model.
Workflow paths are shortest import chains. Memory entries are private
plaintext, scoped by session and optional task. Compact removes stale
entries. Each successful write advances a numeric revision under the repository
lock. Existing unversioned journals start at zero. Pass --if-revision N
or MCP ifRevision to reject concurrent changes before a write. Read back the
new revision after each save. A truncated read has more matching results.
Keep secrets out of notes and supplied reports.

For an optional local embedding worker, use the same model and dimensions
when indexing and querying.

    codexa-ic semantic-index . --provider local-command --command /opt/tools/embed --model local --dimensions 384
    codexa-ic search . --query authentication --semantic-provider local-command --semantic-command /opt/tools/embed --semantic-model local --semantic-dimensions 384

The worker receives JSON Lines with id, text, model and optional dimensions.
Return one JSON object per line with the same id and an embedding array.
Provide 1–3,072 finite coordinates with nonzero norm. Defaults are 64 items
per batch, a 60-second timeout and up to 750 files. Text uses the first
16,000 bytes of each file. A cache of up to 32 MiB binds entries to path,
full contents, provider, model, dimensions, worker path and arguments.
Before publishing new provider results, IC rechecks indexed file contents.
A change during provider execution leaves the old cache intact.
Rebuild with --force after changing the worker at the same path. An explicitly configured server sends queries to this
worker. Only use a trusted program and repository.

### Optional hosted retrieval

These options send source text or queries outside the checkout. Use only on
repositories approved for the provider. MCP clients inherit the operator's
options. The server never accepts keys or executable paths from tool calls.

    codexa-ic semantic-index . --provider openai --dimensions 512
    codexa-ic search . --query authentication --semantic-provider openai --semantic-dimensions 512
    codexa-ic search . --query "input validation" --typesafe

OpenAI uses OPENAI_API_KEY, defaults to text-embedding-3-small and accepts
the same model, dimension and batch flags as the local worker. With a provider
selected, CODEXA_SEMANTIC_MODEL, CODEXA_SEMANTIC_DIMENSIONS,
CODEXA_SEMANTIC_TIMEOUT_MS and CODEXA_SEMANTIC_BATCH_SIZE supply defaults.
The hosted request includes file and module names. Batches shrink for long
inputs and wide vectors. Replies must fit 4 MiB with each cached vector below
64 KiB. Invalid responses leave the last cache intact.
TypeSafe uses TYPESAFE_API_KEY and jev-latest. It sends the query, paths
and available anchor excerpts for up to 12 candidates. Tune with
--typesafe-model, --typesafe-timeout-ms and --typesafe-max-candidates.
--no-typesafe overrides CODEXA_TYPESAFE=1. One confident winner can move to
the front. Failed or ambiguous decisions retain local order. Results from
a successful identical request can be reused in-process for five minutes
if candidate contents still match. JSON includes requestAttempted, cacheHit,
orderChanged, reasons for skipping or falling back and available token counts.
Use --exact for literal-only retrieval.

The pre-edit and post-edit helpers accept a bounded JSON object on stdin
with cwd and tool_input.file_path, or no input. By default tests run separately.
To authorize automatic testing in a trusted checkout, set
CODEXA_IC_TEST_RUNNER to an absolute executable path and run
`codexa-ic autonomy . --mode full-access` or set CODEXA_AUTOVERIFY=1.
Only hook-post-edit invokes this runner. It receives up to 64 relative
test paths, runs with a filtered environment and has a 30-second deadline.
A change to the scanned inventory invalidates the result. This is real
code execution without a sandbox. Successful self-reports alone cannot
clear a review. Structured reports accept a command and exitCode.
Waivers are recorded separately. A review with --exit-code exits 2 on
replan, blocking inspection or run_tests. A violated condition or at
least three changes outside the plan requires replanning. Smaller drift,
unknown review IDs and missing reviews require blocking inspection. A
clean comparison still advises inspection because the native checks have
limited coverage. A committed review in fail mode exits 1 on gaps.

Use prove to get headCommit and workspaceStateDigest. Create the external
JSON summary outside the scanned tree, substituting the actual values.

    {
      "schemaVersion": 1,
      "kind": "codexa-verification-summary",
      "binding": {"taskId":"ranking","headCommit":null,"workspaceStateDigest":"<digest>"},
      "run": {"id":"example","category":"integration","outcome":"passed"},
      "checks": [{"kind":"workflow","target":"example","outcome":"passed"}]
    }

    codexa-ic verification-artifact . --file /path/to/summary.json
    codexa-ic prove . --task-id ranking --artifact-id ID

Use null for a project without a commit. Records retain digests and
outcomes. A supplied external summary is an assertion from the producer.
The binary cannot establish that the reported check actually ran. The
same trust boundary applies to policy files and static reports. An import
replaces the current findings. Pass all reports together. Verification
inputs and report documents are limited to 65,535 bytes and 4,095 tokens.

New records use va_ plus SHA-256 of the canonical validated manifest. Key
order and formatting do not affect identity. Native storage retains a
redacted summary and separate checksum. Older native digest IDs still work.
For a native summary, use workspaceStateDigest from prove. In a supported
Git checkout, prove also returns gitWorkspaceStateDigest for exchanging
original CLI summaries. Pass the original manifest to verification-artifact.
IC checks the Git digest and the current HEAD, then binds the imported
record to both the Git changes and the native inventory. Reusing the record
rechecks both. This includes Git-visible changes outside the source scan.

When both native files are absent, prove and post-edit-review can also read
a stored original CLI record by ID. IC checks its canonical identity and Git
binding. A damaged native record blocks fallback. To make a Git-bound import
available to the original CLI, add --portable to verification-artifact.
This also stores the full manifest, including producer-supplied text, in
.codex/cache/codexa-verification-artifacts. Keep it private. The export
must fit the same document limits. Existing records are never overwritten.
A passing external summary alone cannot clear the test reminder after edits.

These are content checks, with the original SHA-1 per-file convention for
interchange. They do not attest execution or file permissions.

Git interchange supports ordinary ASCII paths, at most 20,000 status
entries, 4 MiB per changed file, 256 MiB total and a 1 MiB serialized
overlay. Conflicts, symlinks, unsupported names or larger inputs can
disable interchange. Git configuration, locale ordering and rename
detection can cause mismatches. Use the native digest in those cases.
Native receipts and stored records have their own format. Policy summaries
limit each list to 16 entries and never execute policy text.

Use --session-id with verification-artifact to record a digest and outcome
in session memory. For committed review, --plan-snapshot accepts a portable
JSON plan inside the repository whose baseline matches the merge base.
On a clean checkout, review --base REF --task-id ID can also read an
original plan at .codex/cache/codexa-tasks/ID.json when there is no native
manifest. The ID and baseline must match. A damaged native plan blocks
fallback. This reads planned paths only and leaves both formats intact.

### Code intelligence and evaluation

    codexa-ic static-analysis . --scip-report /path/to/index.scip
    codexa-ic static-analysis . --scip-report /path/to/scip.json
    codexa-ic static-analysis . --run-semgrep --semgrep-config /path/to/rules.yml --run-shellcheck
    codexa-ic static-analysis . --run-codeql --codeql-language python --codeql-suite code-scanning
    codexa-ic eval . --task-pack /path/to/tasks.json --centrality-experiment

### Compiler evidence and session interchange

The IC reader accepts a binary [SCIP Index](https://github.com/sourcegraph/scip/blob/main/scip.proto)
directly or its JSON representation. No conversion utility is needed. Supply
a trusted index for the current sources. The reader ignores project-root
URIs and embedded document text. It checks relative paths against the
local inventory. The digest binds evidence to the sources at import time,
so it cannot detect an already outdated report. Typed ranges take precedence
over legacy [packed or unpacked offsets](https://protobuf.dev/programming-guides/encoding/).
Position encoding is retained when supplied. Local IDs are skipped.
Binary input is limited to 16 MiB and 4,096 global display names per document.
JSON input and the combined saved report each fit within 1 MiB and 65,535
JSON tokens. A failed parse leaves the previous report intact.

Definitions
and references augment graph queries while the workspace digest matches.
Symbol queries expose compilerEvidence with the original zero-based ranges
and roles. Its line field is one-based. References are joined by full
compiler identity. A reference alone does not establish a call. Distinct
identities sharing a name are ambiguous even in one file. The local
analyzer also recognizes optional and nested generic calls in TypeScript.
It can follow a callback returned by a typed factory, destructured in
an importer and passed to a parameter typed by indexed access. This is
bounded inference and does not cover arbitrary data flow.
Supply reports together to retain both symbols
and findings. Optional scanner commands are resolved through absolute PATH
entries. Use local Semgrep rules for offline scans. Its default p/default
can contact the registry and ignored files may be skipped. ShellCheck
examines included shell scripts. CodeQL needs installed query packs for
Python or JavaScript/TypeScript. Use --timeout-ms for each invocation.
These programs run as the current user. MCP clients cannot select them.

To migrate a session explicitly, run the following in the same repository.

~~~sh
codexa-ic session-memory . --action import --session-id example --if-revision 0
codexa-ic session-memory . --action read --session-id example
codexa-ic session-memory . --action export --session-id example
~~~

To inspect one original session without importing it, run

    codexa-ic session-memory . --read-session example --action read --json
    codexa-ic serve . --tools full --read-session example

The CLI and MCP session_memory tool can read or summarize that session.
Each read replays the checkpoint and events in memory. The server rejects
session changes, writes, automatic refresh and view recording. Stop the
original writer for a consistent checkpoint. Keep stale evidence visible
until you can verify it. Use the import and sync commands below to maintain
a separate writable IC journal.

Import reads the named v1 memory.json checkpoint under
.codex/cache/codexa-session-memory/sessions and replays later records from
events.ndjson. Stop the original writer first. Both files stay untouched.
Sequential records merge entries by ID, apply supersession and combine
scope and evidence. A compact event replaces the full state and can
repair an earlier gap. An unresolved gap, malformed record, conflicting
event ID or oversized merge blocks publication. Identical repeated event
lines are ignored. Import requires a new native destination.

If memory.json is unavailable, add `--events-only` to import and subsequent
sync commands. This explicitly ignores any checkpoint. Supply a complete
log starting at revision 1 or containing a full compact event followed
by contiguous records. An empty log cannot initialize a journal. This
mode is restricted to the CLI and never writes to the source log.

To apply later events, stop the original writer and run
`codexa-ic session-memory . --action sync --session-id example --if-revision 2`
with the current native revision in place of 2. Sync reconstructs the
prior journal from the source history and compares its digest under
the native writer lock. An exact retry leaves the file unchanged.
A missing prefix, changed checkpoint or independent local edit blocks
the update. Use a separate checkout to inspect divergent histories.

Export emits v1 JSON on stdout. Keep it private. Imported observations
are historical and active entries export as stale. A direct round trip
preserves revision, timestamps, active task and compaction metadata.
Further native writes start a native checkpoint. Native compaction drops
stale observations. This exchange does not synchronize concurrent writers.
Native byte sorting and evidence order can differ from the original
locale and confidence ordering.

Import, sync and export require an explicit session ID and are CLI-only. The
checkpoint, event log and final journal are each limited to 1 MiB.
Import supports 4,096 entries, 4,096 event IDs, 65,535 tokens per
checkpoint or event, 65,535 bytes per journal row and 8 MiB of replay
storage. Evidence merges beyond 24 items are rejected.

A task pack contains a tasks array with task text and expectedReadFirst
paths. An optional files array supplies focus paths. Each task replays setupPatch followed by dirtyPatch in memory using
path, content, replace and append. The overlay resets after each task and
has a 16 MiB cumulative limit. Top-one and top-five scores use the first
expected path. The evaluator also counts unique expected paths found in
the first ten results, suggested expectedTests and forbiddenFiles hits.
The optional 20-iteration PageRank experiment reports central files
separately from ranking. The evaluator uses brief retrieval for each task
and does not run baseline commands or reproduce all original scoring rules.

### Git and releases

    codexa-ic github-sync-check . --no-network
    codexa-ic github-release . --dry-run --tag v1.0.0

Dry runs list planned actions and warnings for a dirty checkout, branch
mismatch or missing tag without contacting GitHub or changing refs.
Publication requires main unless --allow-non-main is explicit.
Use --notes-file PATH for a new notes file. Only explicit --no-push and
--no-github-release together allow local tag creation. This requires a
clean checkout and a configured Git identity.

**Without --dry-run or --notes-file, release defaults to push and publish.**
Use GH_TOKEN or GITHUB_TOKEN with the required repository permissions.
The configured remote must identify the same github.com owner and repository.
Transport uses verified HTTPS even for an SSH-form GitHub remote. The sync
check compares the advertised branch and reports receive-pack access. It
cannot guarantee that branch protections will allow a later update.
The release checks for divergence and conflicting tags before local tagging,
pushes without force, then creates or updates a release. If a push or API call
fails, check local and remote refs and the release before retrying. These
operations cannot roll back as a unit. Use --no-github-release for push only.
The test suite uses an ephemeral loopback HTTPS replica with isolated token
values and SSL_CERT_FILE. Keep CODEXA_OPENAI_LOOPBACK_PORT,
CODEXA_TYPESAFE_LOOPBACK_PORT and CODEXA_GITHUB_LOOPBACK_PORT unset for
normal use.

### Saving and comparing a plan

Supply up to 64 file or symbol targets. In a Git repository both commands
normally report the working diff. Use `--no-diff` to skip loading it.
For `test-plan`, explicit targets take precedence over unrelated changes.
With no targets the working diff supplies the starting files.

    codexa-ic test-plan . --symbol load --no-diff --json

File-only CLI plans keep data files in the path inventory and skip
reading unrelated documentation and JSON during the import scan.
`unscannedDataFiles` counts these exclusions separately from read
errors. Explicit targets and the root package manifest are still read.
MCP graph tools reread the inventory for freshness. A subsequent query can reuse
its digest after checking the compiler configuration, ordered paths and
every file's bytes. Partial scans cannot produce a new memory receipt.

The planner reuses the import graph from symbol lookup and ranks linked
tests by shortest import distance, then path. It filters support modules
and shows the preceding file on each suggested route. The JSON ledger
previews up to 16 commands for simple root test scripts
(`vitest run`, `jest` or `node --test`). Nested packages, workspaces,
lifecycle hooks and ambiguous filenames receive no command. When all
suggestions have commands and space remains, the full root suite appears
last. Interpret
`would_cover` as a prediction. The planner never runs tests or awards
verification credit. Review commands and runner configuration before use.
The planner can miss tests discovered only by a custom runner or dynamic
imports.

Use --change-type api, rename,
delete, style, behavior or unknown to set traversal defaults. An explicit
--depth overrides those defaults. Use --snippets to see the first line of
planned files. Given a task, change-plan suggests a starting file and lists
candidate IDs. Repeat that task with --follow-candidate ID to select a
listed path. Changing its contents invalidates that selection.

    codexa-ic change-plan . --file src/retrieval.ts --no-diff --invariant "Keep the public API" --save-snapshot --task-id api --json
    codexa-ic post-edit-review . --task-id api --invariant-review '{"invariantId":"ID_FROM_PLAN","status":"satisfied","evidence":["Checked exports"]}' --json

Replace ID_FROM_PLAN with the ID returned by change-plan. Up to 12
conditions are stored in the private snapshot. Earlier snapshots remain
readable. The native reviewer checks the evidence supplied on this call.
A violation takes precedence over a conflicting satisfied report. Missing,
unknown or violated conditions block a clean verdict. Evidence statements
do not establish that a test ran. Native review does not replay earlier
review attempts. Normalization uses ASCII case folding.

A plan without `--save-snapshot` stays in memory. Saving creates a private
manifest under `.codex/cache/codexa-ic/` with relative paths, scope flags,
related test flags, placeholder counts and non-cryptographic content
fingerprints. It stores no source snippets. Keep this directory private
and untracked. Use a unique ID of 1–64 ASCII letters, digits, underscores
or hyphens, or omit it for a timestamp. CLI saves are create-only. The latest pointer is updated separately. Use explicit
IDs when working concurrently. Remove unwanted manifests locally.

With explicit snapshot permission, MCP clients can save another revision
under the same task ID. The server locks the repository cache, checks the
current manifest, preserves its invariants and archives the predecessor
before replacing the current manifest. The limit is 9,999 revisions and
12 distinct invariants. A damaged predecessor or conflicting archive
blocks the save. Retrying a successful save creates another revision.
Review reads the current revision. Older binaries may reject multi-revision
manifests. Keep the private archives alongside the current plan.

When the server has snapshot permission and post_edit_review names a
specific task, IC records the latest 30 distinct attempts in a checksummed
private journal under the same lock as plan changes. Repeating a patch
with the same artifact IDs updates its status. A third consecutive
unresolved patch or a fifth distinct attempt in one revision requires a
new plan. A replan decision stays in effect until the revision changes.
Proof cards show saved attempt IDs, revisions and statuses. Read-only
calls and implicit latest-task reviews can evaluate history without saving.
New MCP snapshots use IC5 to retain the displayed plan, change type and
dependency check count across edits. Earlier manifests remain readable.
Back up private state before upgrading. Older builds may reject IC5.
LOOP3 reads LOOP1 and LOOP2 journals. It keeps the verdict, completion
authority and footprint identifier. New attempts also retain the timestamp,
changed files, failure signals and diff footprint when the record fits in
8 KiB. Larger attempts retain the summary. Proof cards never award test
credit for history. For a successful MCP write, `persisted` covers only
the `attempt-summary` identified by `persistenceScope` and `path`.
`summaryPersisted` reports journal writes, including CLI writes. IC does
not publish a separate legacy outcome JSON file.

For an explicit task ID with no native plan, post-edit-review and prove
can read the original v1 task and its lifecycle under .codex/cache.
They require a clean saved baseline at the current Git HEAD and matching
task, revision and invariants. Files must be smaller than 64 KiB each.
Blocked records, dirty baselines and mismatched lifecycle records cannot
authorize continuation. Legacy reviews are read-only and require a new
native plan before more edits. They do not replay failure signals, restore
verification credit or reconstruct deleted targets. Preserve the original
data for the original application. A damaged native manifest prevents
fallback to a legacy record.

The clean Git footprint uses the original stable ID. Other footprints
use native fingerprints and report unavailable line and symbol counts
as null. The server limits content hashes to 64 paths, 256 KiB per file,
1 MiB total and a bounded response. Unreadable files, missing Git data
and budget limits appear as degraded evidence.

Review compares the live source inventory with the baseline, including
any local edits that already existed when the plan was saved. It reports
added, changed and deleted files, scope drift, and the net change in
placeholder lines per file. Renames appear as deletion and addition.
Ignore rules can also affect the inventory. Tests are suggestions, including
previously linked tests when a planned file disappears. The review command itself runs no tests. Placeholder checks use simple comment markers and selected
Python, JS and Rust stub forms. They can miss unfinished code. The report
excludes tests, documentation and generated source by default. Use
--include-tests, --include-docs and --include-generated independently. Snapshot counts cover all
included source files.

Use trusted local repositories with stable contents during each scan.
Fingerprints detect ordinary edits and accidental damage. They provide no
authentication or point-in-time filesystem guarantee. Saving and review
stop on a known incomplete scan. Excluded paths and extensions are outside
coverage. Native snapshots and results have their own formats, separate
from the npm CLI.

### MCP

Configure the client with absolute executable and repository paths.

```json
{
  "mcpServers": {
    "codexa-ic": {
      "command": "/path/to/codexa-ic",
      "args": ["serve", "/path/to/repository"]
    }
  }
}
```

Stdio is the default. The core profile exposes search, change_plan and
capabilities directly. Pass --tools full for all 23 direct tools.
The server rereads live files and reuses imports only for byte-identical
sources with the same ordered path inventory. It retains up to 32 MiB of
source data in process memory. The full tool list includes `capabilities`, `search`, `find_context`,
`task_brief`, `context_pack`, `repo_map`, `callers`, `callees`, `impact`,
`test_plan`, `symbol_context`, `dependency_path`, `placeholder_report`,
`change_plan` and `post_edit_review`. Additional tools include session_context,
focus_brief, session_memory, workflow_path, diff_impact, change_review,
proof_card and freshness. Only a server started with
`--allow-snapshots` accepts `saveSnapshot: true` on `change_plan`. A
client can review an existing CLI plan without that option. Tool arguments
cannot select another root or request execution of project commands.
Detailed change plans reuse the same edit roles, files, test links, quality
assessment and recipes for the nested context. The saved-plan response
lists planned paths and marks truncated dependency checks. The native
manifest stores fingerprints and scope. Review recomputes graph evidence
from current source.
A change plan recognizes simple instructions such as "edit api.ts using
main.ts and types.ts", "only edit api.ts and main.ts" or "edit api.ts
without changing main.ts or other.ts". Check targetRoles before acting.
An ambiguous restricted basename applies to all matching paths. Unresolved
references and truncated dependency checks require inspection. The detailed
MCP decision includes the same editReadiness as the plan. These cues cannot express arbitrary natural language or
enforce filesystem permissions. A review checks typed importer relations
against the live graph. A covered dependency records observed evidence.
It grants no test credit. The server limits this analysis to 128 importer
scans and the requested number of checks. Inspect truncated results.

Search and brief results include intent categories, sorted direct anchors
and missing evidence. Intent classification recognizes whole words and
direct edit requests. Confidence is a heuristic score. Use change_plan to
confirm edit scope. A lexical hit alone cannot establish a workflow trace.

In change_review, verification lists recommended, covered and missing tests
for the first 40 recommendations. A reported exact path in ranTests counts
as reported coverage only. A command name or a zero exit code grants no test
credit. The response includes submitted command labels and failed exit
codes. Keep secrets out of command labels. The server neither executes
these commands nor treats them as witnessed verification.

Clients exposing only the three core tools can use the capabilities tool
to list, describe and invoke the other twenty operations. Descriptions
include the same input schemas as the full tool list.

### Build a standalone graph

    codexa-ic index . --graph --json
    codexa-ic serve . --tools full --use-graph

IC collects declarations, then resolves references and calls across files.
The graph needs neither Git nor an existing Codexa index. It includes
TypeScript, JavaScript, Python and IC declarations, Markdown headings and
local links, package scripts, TypeScript projects, local imports, type
references and heuristic risk signals. The graph includes the strongest
12 placeholder findings per file and records test script names without
storing or running their commands.

Endpoint references preserve the source location and inferred HTTP method.
The scanner drops query strings and omits surrounding headers and code from
these records. A fixture can contain an example request, so treat a match
as a place to inspect before changing an API. A match alone does not
establish runtime coverage or identify a server handler.

A lookup follows
up to 128 distinct module and name pairs through re-exports. Type-only
imports cannot create runtime calls. Evidence in detailed MCP
responses identifies IC as the producer. The extractor skips ambiguous
symbol matches and runs without a TypeScript checker.

For a method with several possible owners, use its qualified name.
For example, in a checkout containing a class named Client, run

    codexa-ic explain . --symbol Client.send --json
    codexa-ic callers . --symbol Client.send
    codexa-ic callees . --symbol Client.send

The equivalent MCP request uses `symbol_context` with `symbol` set to
`Client.send` and `responseFormat` set to `detailed`. Check `callers` and
`references` before changing a signature. Qualified CLI lookups can
build the graph in memory. For repeated calls, run `index . --graph`
first. On a large checkout, pin the graph with MCP to reuse it between
requests. Rebuild older IC graphs before starting the server. The current
graph format is version 2.

The resolver tracks nested declarations, parameter types, constructor calls,
explicit factory return types, and selected object, collection and callback
types. It follows direct local callbacks, including callbacks in destructured
object arguments. When a typed factory returns a callback, the graph
requires evidence of the importer passing it to the consumer. A parameter
type alone is insufficient. Calls in a returned method belong to that
specific declaration, even when several objects have a method named
`run`. An interface can have both a short declaration and a qualified
candidate when the member is accessed. A candidate alone does not establish
a call. Method edges are derived evidence.

For a method rename, inspect both the original access and any later calls
through a saved function. For example, given `const send = client.send.bind(client)`
and a later `send()`, the first line references the method and the second
invokes it. The second line can need a change when the signature changes.
The graph also follows immutable receiver aliases, simple literal keys,
inherited methods, overrides, `super`, and some factory result chains
through local imports and re-exports. A factory whose entire body returns
one new instance can supply the receiver type without an annotation.

For a local helper such as `function setup() { const view = new View();
return {view} }`, the graph follows calls through `const {view} = setup()`.
This requires a synchronous helper without parameters and a single final
object return. Spreads, computed keys and alternative returns prevent
inference.

In React components, the graph and method edit hints follow named imports
of `useState` and `useRef`, including renamed imports. For example,
`const [mix] = useState(() => new Mixer())` connects `mix.stop()` to
`Mixer.stop`. With `const ref = useRef<Mixer | null>(null)`, both
`ref.current?.stop()` and calls through a local `const` copy of
`ref.current` can point to the same method. These are static dependencies.
Custom hooks, namespace imports, complex initializers and changes made by
other functions can leave calls unresolved or change the runtime target.

A named, exported TypeScript constant can carry a simple interface or
class annotation into a consumer, including through an import alias.
For example, for `export const client: Port | undefined = undefined`,
a call to `client?.send()` can link to `Port.send`. This shows a dependency
on the declared type. It cannot establish which implementation runs.

For explicit TypeScript interfaces, a method on a typed object literal
such as `const port: Channel = { send() {} }` or a class that directly
implements the interface can appear as a `REFERENCES` edge with reason
`implementation of Channel.send`. This identifies another edit site
even when nothing calls the method. Implicit structural matches, inherited
implementations and complex type expressions can be missed. Refresh a
saved graph with `codexa-ic index . --graph` to include these links.

For indirect calls, `viaBinding` in the call evidence records the local
name and declaration range in the caller file. The edge still points to
the implementation. For example, when a test saves a bound method and
then replaces the original, a later call through the saved binding can
still reach the original method. Check both locations before a rename.

The resolver follows a generic function or method that simply returns
one of its arguments, including selected nested and awaited calls. It
also recognizes simple named constraints and reads from a single
readonly constructor parameter. It records the argument at the call
site so that reassigning a variable later does not change a saved result.
An unconditional assignment can establish a new receiver. Replacing or
deleting a method invalidates that method on known aliases of the same
object. Destructured methods and direct `.call` and `.apply` invocations
can also supply evidence.

A union can identify a method when all surviving branches lead to one
declaration. A braced `if` or `else` can narrow a receiver with `instanceof`
or strict equality or inequality against a readonly string tag. A negated
check such as `!(x instanceof Local)` reverses the branches. An immediately
preceding `if (x.kind !== "on-disk") return;` can narrow the next call.
Named unions and inheritance
are bounded to 16 levels and a lookup visits at most 64 type nodes.
Fixed-arity overloads can distinguish primitive arguments and a first
string or boolean literal. Inference is bounded to 12 expression levels
and 16 parameter positions. Conflicting return types, computed keys,
conditional generics, writes through unknown aliases and complex control
flow can leave calls unresolved or produce incomplete evidence.
Run the project's type checks and tests before relying on a refactor.

The graph reader indexes usage records by target and imports by destination
when opening a snapshot. Repeated symbol lookups preserve the original
record order and limits. Rebuild any pinned graph produced by an older
binary to include newly recognized calls.

Test relationships record the reason for each link. In addition to direct
imports, the saved graph recognizes literal local mocks through imported
Vitest and Jest helpers. For a matching `.test` or `.spec` filename it
requires a unique source basename and a path of at most three import hops.
These are suggestions for which tests to run, never proof of coverage.

The index command publishes a checksummed graph under
`.codex/cache/codexa-ic/@graph.ndjson`. Use trusted checkouts. The checksum
detects damage and does not authenticate the author. Startup validates
the root and content digest. A changed workspace falls back to live
analysis. Rebuild and restart to use a new snapshot. Choose one of
`--use-graph` and `--use-facts`. Without either option, detailed requests
can build an in-memory graph for up to 128 files totaling 2 MiB.

Keep graph inputs within the retained source limit of 32 MiB. The writer
accepts up to 65,536 declarations, 262,144 records and 128 MiB of output.
The name and ID pool holds 8 MiB. A rejected scan or parse leaves the
previous graph in place. Check stderr for the source path and the limit
that stopped publication. The ordinary index counts skipped reads separately
from graph analysis limits.

To consult a trusted original Codexa graph in a clean Git checkout, run

    codexa-ic serve . --tools full --use-facts

This reads the local .codex/codebase/facts.ndjson once at startup. The
file is optional and must match the repository root, commit, snapshot,
time and file sizes. It is an input from a trusted producer and has no
signature. The reader accepts up to 128 MiB, 262,144 retained records and
lines below 64 KiB. Exclude generated artifacts from Git. Graph queries
can reuse file, symbol, usage, import and edge records after rechecking
the content digest and clean Git state. For a complete matching inventory,
search and find_context can also reuse usage sites, and repo_map can
reuse module and exported symbol records. Requests that exclude source
excerpts skip usage records containing text. Freshness and proof responses
use the selected facts timestamp only while the matching index is fresh.
A changed checkout falls back to
live IC analysis. Restart to load a different graph. Imported SCIP takes
precedence. The server never writes the original graph.

MCP helper processes and provider requests share a ten-second command
budget per call. In-process scans are outside this limit.

Use `--allow-memory` to permit explicit session writes. On stdio this also
keeps a private, 1 MiB observation journal for the connection. A saved plan
sets its active task. Read it with `session_memory` using the returned
session ID. Unnamed reads stay on this connection unless an unnamed
write selects a durable journal. Supply an explicit session ID to read a
different durable journal. Receipts
with `persistent: false` and a `memory://` path expire at disconnect.
HTTP never creates this transient journal.

With observations enabled, `placeholder_report` records paths from the
ranked findings and top files. It omits source snippets and filtered rows.
`test_plan` prioritizes explicit targets, suggested tests and their import links. It
records a verification preview alongside the view in one revision when
there are suggestions. The receipt identifies the saved entries and
revision. Exact retries reuse them across response formats. Empty reports
without references and incomplete scans produce no receipt. A failed
journal write leaves the report usable and returns a warning.

To persist observations, start a server for one trusted session with
`codexa-ic serve . --allow-memory --record-views example`.
The server records up to 16 indexed paths per eligible result in the
named native journal, together with the tool, task ID when available,
time and source digest. On stdio the active task follows a plan saved in
this connection. Plans, reviews and proof cards record related decisions,
next reads, verification and views together in one revision. A retry
reuses matching observations and refreshes changed summaries or evidence.
Task topics are off by default. With `--allow-view-topics` and
`--allow-memory`, task text up to 500 bytes can appear in topics and
evidence notes. Treat the journal as private. Briefs and session context include
up to six earlier views for the same task and source digest. The preview
shows only paths shared with the current result. Post-edit reviews hash
the selected summaries in entry order. Concise responses omit the preview.
Its revision precedes
the write reported in sessionMemory.writes. Check sessionMemory.autoRecorded
and the writes.persistent flag before relying on persistence. All clients of this
server share the selected journal. Leave this flag off for shared
servers or sessions that need to sync with the original writer.

For tools offering responseFormat, detailed returns the native JSON result
inline. Concise returns a resource link. With auto, large responses over
8 KiB may use the same delivery mechanism. Read the URI with resources/read
before acting. The server keeps the last 32 distinct details in memory,
up to 512 KiB each. No file or permanent record backs these URIs. Eviction
or a restart requires a new call. A read after an edit returns the earlier
result. Do not share URIs or expose a server to untrusted clients.
structuredContent.data.delivery reports the selected format. Default text
results remain available in content. Capability lists stay inline by default.
The first text item has a 64 KiB limit independent of structured data.
For a larger detailed JSON result, the text points to the full inline
data and a resource link provides the original tool JSON. The runtime
reports the UTF-8 size of this text item, the session result cap of 50
and the tool's input limit. A Git status check for runtime metadata
alone does not count as loading changed files into the query.
The same traversal produces the preview and structuredContent. The
response includes the tool phase, write policy and freshness information.
Detailed decision summaries use the current packet's targets, verification
counts and bounded evidence previews. Check the full packet for omitted
rows. On supported Git checkouts, the freshness tool reports the Git
workspace binding in workspaceStateDigest and the IC inventory digest in
nativeInventoryDigest. When the binding is unavailable, workspaceStateDigest
carries the IC inventory digest.
For detailed local queries the server computes the digest while scanning.
A cached detailed result requires identical input options, paths, config
content and source bytes. The server compares that digest with the current
saved index at delivery. Unverified freshness means this call did not
validate an inventory digest. The returnedBytes measurement includes the
UTF-8 JSON encoding of structuredContent.data, including the count itself.
Concise replies require reading the linked detail before acting. Session
memory exposes both filtered journal rows and v1-style memory buckets.

For detailed task_brief and context_pack calls naming one declaration,
IC can combine the file rank with a direct target match, lexical uses,
enclosing calls and one-hop graph evidence. Each sample names the evidence
used to score that file. Ambiguity, unrelated matches and incomplete graph
coverage fall back to the general retrieval path.

Use responseFormat set to detailed on task_brief or context_pack for live
Git status. Automatic briefs skip that diff and mark worktree status
degraded. Source cache hits still require rediscovery and byte comparison.
With `--allow-guidance`, briefs and plans can include up to six matching
lines from the checkout's `.codex/WORKING.md` and `.codex/MEMORY.md`.
The reader limits each file to 64 KiB and excludes parent workspace files.
Enable guidance only for clients trusted to read these notes.

The freshness tool distinguishes the current source digest from the last
indexed observation. An optional checksummed inventory stores indexedAt,
dirty paths, hashes and aggregate analysis report fingerprints. A missing
or damaged inventory leaves those observations unavailable. Dirty hashes
use up to 4 MiB per file, 4,096 paths and a 64 MiB aggregate read budget.
A missing hash is reported as null. parserErrorCount counts incomplete
native token scans for supported source files, including unmatched
delimiters and token overflows. It cannot certify compiler correctness.

Detailed impact, focus, session context and proof responses estimate file
rank from incoming imports, lexical usage and declarations, public surfaces,
test and generated paths, working tree changes and up to eight first-parent
diffs. This differs from full history, linked test proximity and outcome
boosts. File scans cover up to 64 selected files and 2 MiB per request.
Only lexical counts can be reused across requests. Reuse requires a fresh
comparison of the entire source inventory. A new request checks Git again,
even when every file has the same bytes.
Compact summaries omit unavailable counts. Proof cards sort the first 64
candidates by estimated rank. The query match score remains separate.

Task and context packets use stable module playbook names. Read the returned
URI with resources/read on the same server. It retains the latest selection
for each of 32 modules in memory. The path is a compatible label. No file
is created, and a new selection for the same module replaces the live guide.

Detailed MCP retrieval includes per-file evidence, matched terms,
directory groups and intent confidence. For eligible identifier and workflow
file requests, IC combines exact, symbol, BM25 and graph scores over a
verified clean inventory of up to 64 files and 2 MiB. A graph neighbor
can appear in retrieval without becoming a literal hit or an edit target.
Dirty, incomplete, unsupported or larger inventories and repositories with
tests use the simpler retrieval path. On that path, when match details
reach the 48 KiB budget, remaining rows keep path and occurrence
counts and the packet reports the limit. Symbol neighborhoods include
definition, export and call-reference relationships. The radius counts
distinct endpoints and lists up to 60 paths in sorted order.

The MCP compacted flag includes bounded decision projections even for
detailed replies. Use delivery.detailRequired to decide whether to read
a linked result. The returnedBytes count includes the metrics themselves.

Detailed MCP search returns ranked matches and raw literal lines. Each
matching line counts once even if several patterns occur on it. The
occurrences field counts literal matches separately. Raw evidence is
bounded to four times the requested limit with a minimum of 20 lines
and a maximum of 200. includeRaw set to false suppresses source text.
Inspect raw.truncated and skipped before relying on an empty result.

Detailed search and map replies include file records with stable IDs.
Caller, callee and dependency path replies provide a sorted path list in
files. The results array preserves traversal order. fileCount records the
inventory size. Edges follow imports, so calls within a file and dynamic
calls can still be absent. Structured target, impact and freshness objects
cover only the fields available from native analysis.

Session memory accepts typed refs on read and remember. The CLI uses
--ref-json for each reference. Matching uses kind, id, path, edgeKind,
fromId and toId. Use --allow-memory only where clients may persist data.

For a local HTTP client, launch the server with a free port.

    codexa-ic serve . --tools full --transport http --host 127.0.0.1 --port 0 --endpoint /mcp

Read the URL from stderr. The endpoint accepts stateless JSON POST
requests with Content-Length and an Accept header allowing application/json
and text/event-stream. Notifications return 202. The server handles one
connection at a time, closes it after the response and rejects chunked
requests. No GET stream, TLS or authentication is provided. Bindings are
restricted to loopback. Other local users can still reach this service.
Use stdio on shared machines.

### Limits and verification

Repeated local MCP search and brief responses can be reused after comparing
the request, inventory and all current source bytes. The cache is bypassed
for hosted or semantic queries, explicit focus, LSP and incomplete scans.
When a repeated query encounters an edit, it uses the unchanged bytes
already checked during this request and rescans from the first changed
file. It never relies on file length or modification time alone.

The walker skips symlinks, most dot files, generated directories and common
dependency directories. Nested ignore files support literal components,
`*`, `?`, `**` directory segments, negation, anchored paths and directory
suffixes. At a Git checkout root, an exact path in the Git index overrides
these ignore patterns. Inside an ignored directory the walker follows only
tracked paths. The symlink, generated file and dependency exclusions still
apply. The walker supports a subset of Git ignore syntax.
Inspect the inventory before giving a client access.

The 40 original command names and 23 tool names cover local workflows.
Full compatibility is still incomplete. The native build uses distinct
index, receipt, session, evidence and response formats. Project alias resolution, imported SCIP data and LSP do not provide a full
compiler type checker. Provider chunking, excerpts and diagnostics can differ.
Online workflows are tested with local TLS replicas. Live service acceptance
is unverified.
Tool schemas, live workspace switching, diff defaults, enforcement of
project policies, runner selection, output budgets and other options can
differ. Use the compatibility build where these differences matter.

The scan supports 65,536 files, 16 MiB of stored paths, 524,288 import edges
and 4 MiB per source file. Read errors, oversize files and embedded NUL
bytes count as skipped during analysis. Search accepts 1–1,024 bytes per
pattern and scores up to 16 normalized terms. CLI limits are 1–1,000.
MCP supports up to 50 results, 65,534 request bytes plus newline and 32
levels of JSON nesting.

Run the driver directly from the checkout with
~/.instacalc/sdk/bin/ic-sdk run ic/build.ic "$PWD". Make wraps that
command. The IC driver verifies archives, invokes the dependency builds,
links the executable and runs a startup check before publication. The
native target uses no project shell scripts. The SDK itself uses a POSIX
shell, standard Unix tools and a C backend.

Use make package-native to build the Linux x64 archive with documentation
and dependency notices in ic/build. It uses GNU tar and the Debian or Ubuntu
libssl-dev, libc6 and zlib1g-dev copyright files, plus the LGPL-2.1 and
Apache-2.0 texts in /usr/share/common-licenses. On other distributions,
set IC_OPENSSL_NOTICE, IC_GLIBC_NOTICE, IC_ZLIB_NOTICE, IC_LGPL_NOTICE
and IC_APACHE_NOTICE to equivalent local files. The
libgit2 build root must contain AUTHORS, COPYING and the RFC 6234 sha.h
notice. Use a fresh build directory for caches created before packaging
support. The curl build root must contain COPYING.

Build tools include Instacalc
SDK v0.1.4-alpha, CMake and a C compiler with static glibc, libm, zlib and OpenSSL.
The IC driver invokes the SDK syntax and ic2 backends directly and passes
`--bounds-check` to ic2 to match the SDK default. It checks
the generated unit and gives static string array elements independent
storage. This prevents slot reuse on v0.1.1-alpha
([issue 148](https://github.com/Instacalc/ic-alpha/issues/148)) and bounds
memory during repeated assignments on v0.1.2-alpha
([issue 149](https://github.com/Instacalc/ic-alpha/issues/149)).
The driver checks for known compiler output and stops if it changes.
It leaves the installed SDK untouched. The linker removes unused sections.
The build downloads libgit2 v1.9.2 and curl 8.21.0 over HTTPS with curl.
Each archive is checked against a pinned SHA-256 before unpacking.
For an offline build set IC_GIT_ARCHIVE and IC_CURL_ARCHIVE to local
archives or use the source bundle with ic/vendor already present.
The GNU linker defers the pinned libgit2 TLS initializer to the first online
Git operation. The native build disables SSH transport. Git reads normal
host settings by default. In isolated environments set GIT_CONFIG_NOSYSTEM=1
to suppress system config, use an empty private HOME and unset XDG_CONFIG_HOME.
The optional test-isolated target requires Linux x64 with Landlock ABI 3
or newer. It restricts filesystem access in each CLI child to the copied
executable and its private fixture directory. ABI 4 and newer also deny outbound TCP connections. Nine tests involving explicit
external tools or local TLS replicas run in test-native only. IC_GIT_ROOT can
select a prebuilt copy from ic/build/git2-https. IC_HTTP_ROOT can select a static libcurl installation. The SDK
defaults to `~/.instacalc/sdk` and can be selected with `IC_SDK_ROOT`.
Run make test-ic to build and run the end-to-end contract checks in IC.
Run make test-native to include the broader integration suite. Existing fixture suites and benchmarks use Python 3 and Git. The tests run
local operations with an empty executable search path. Optional execution tests use isolated fixtures. Use a frozen Codexa
checkout for timing comparisons. The optional trusted reference index must
match that checkout. The benchmark uses it for function targets and import
edges and checks literal matches against source. The --symbols comparison
covers unique, unqualified TypeScript function identifiers in that index,
including internal functions. It compares calls by file and starting offset.

```sh
make test-native
make test-isolated
python3 ic/benchmark_native.py /path/to/codexa --index /path/to/reference-index.json --symbols 100000
python3 ic/benchmark_native.py /path/to/codexa --before /path/to/previous-binary --index /path/to/reference-index.json --mcp
```

## Compatibility build with embedded Bun

The experimental executable runs the Codexa CLI and MCP server without a
system Node installation. This is a partial Instacalc Alpha port. Instacalc
implements ASCII and camel-case normalization, lexical matching, BM25 scoring,
reciprocal rank contributions and semantic vector similarity. The executable
embeds Bun for the remaining TypeScript application, TypeScript standard
library declarations and Tree-sitter bindings. It uses the same artifact
formats as the npm CLI.

### Build and verify

Use a trusted build checkout with the locked dependencies installed via
`npm ci`. The tested toolchain uses Instacalc SDK v0.1.1-alpha, Bun 1.3.14,
GNU Make, a C11 compiler, N-API headers and Git. The SDK defaults to
`~/.instacalc/sdk`. Set `IC_SDK_ROOT` for a different SDK layout containing
`libexec/syntax` and `libexec/c99`. Set `NAPI_INCLUDE` to the directory
containing `node_api.h` if it is outside the system include path used by
the build script.

```sh
make test-compatibility
ic/build/codexa --version
ic/build/codexa index .
ic/build/codexa search . --query createRetrievalQueryMatcher
```

`make compatibility` builds without running the integration tests. Copy just
`ic/build/codexa` to a trusted directory on PATH, preserving the executable
bit. The adjacent native module is for differential tests. The executable
includes its own copy. The build uses the pinned Tree-sitter package's
loader shape and fails if the expected source changes.

The test compares native results with the reference implementation, then
copies just the executable to a fresh fixture. Its child PATH contains
only Git and Codexa. It checks command help, repeated initialization,
strict startup, indexing, search, callers, dependency paths, task briefs,
diagnostics and an MCP tool call including reading the detailed result.

### Runtime and migration

Git is required. Ripgrep is optional for raw search. Project test runners,
language servers, credentials and external integrations keep their own
requirements. Running a project's Node tests still requires that project
to supply Node. The npm package and its build and release processes remain
unchanged.

Use `codexa init` from the installed executable to generate host-local
wiring for the current checkout. Untracked Codex config and hooks pin the
executable. Tracked config, Claude and Cursor use the portable command
`codexa`. Strict startup only attests a direct binary launch when the
absolute command matches the running executable. Keep host-local wiring
untracked for that check. Re-run initialization after moving the executable.
To return to the npm CLI, run its normal init and reindex commands.

The shallow Instacalc reader recognizes single-line function signatures,
calls and literal `@use` directives. It never invokes the compiler on a
repository being indexed. Macro expansion, literate sources and multiline
signatures are outside its coverage.
