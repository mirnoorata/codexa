"""Black-box checks for a lone IC executable with an empty runtime PATH."""
import contextlib
import json
import os
import random
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


class Native(unittest.TestCase):
    @contextlib.contextmanager
    def rpc_session(self, *options):
        with subprocess.Popen([self.binary, "serve", ".", "--tools", "full", *options],
                              cwd=self.root, env=self.env, text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as server:
            def rpc(method, **params):
                request_id = 'req "id" α'
                server.stdin.write(json.dumps(dict(jsonrpc="2.0", id=request_id,
                                                   method=method, params=params)) + "\n")
                server.stdin.flush()
                reply = json.loads(server.stdout.readline())
                self.assertEqual(reply["id"], request_id)
                return reply
            try:
                yield rpc
            finally:
                server.stdin.close()
                self.assertEqual(server.wait(timeout=5), 0)

    def test_binary_retains_ic_bounds_checks(self):
        # Guard the direct backend invocation as well as the SDK launcher.
        self.assertIn(b"ic bounds trap (line ", self.binary.read_bytes())

    def test_release_version(self):
        package = Path(__file__).resolve().parents[1] / "package.json"
        expected = json.loads(package.read_text())["version"] + "-alpha"
        cli = subprocess.check_output([self.binary, "--version"], cwd=self.root, env=self.env, text=True)
        self.assertEqual(cli.strip(), "Codexa IC " + expected)
        with self.rpc_session() as rpc:
            self.assertEqual(rpc("initialize")["result"]["serverInfo"]["version"], expected)

    def test_mcp_resources_and_format_isolation(self):
        with self.rpc_session() as rpc:
            def search(**args):
                return rpc("tools/call", name="search", arguments=dict(query="getToken", **args))
            self.assertEqual(rpc("resources/list")["result"]["resources"], [])
            self.assertIn("error", search(responseFormat="unsupported"))
            text = search()["result"]["content"][0]["text"]
            data = search(responseFormat="detailed")["result"]["structuredContent"]["data"]
            self.assertIn("results", data)
            self.assertEqual(search()["result"]["content"][0]["text"], text)
            self.assertTrue(all("text" not in r for r in search(
                responseFormat="detailed", includeRaw=False)["result"]["structuredContent"]["data"]["results"]))
            compact = search(responseFormat="concise")["result"]
            uri = compact["structuredContent"]["data"]["delivery"]["resultUri"]
            self.assertEqual(compact["content"][1]["uri"], uri)
            self.assertIn("error", rpc("resources/read", uri=uri + "/../x"))
            result = rpc("resources/read", uri=uri)["result"]["contents"][0]
            self.assertEqual(json.loads(result["text"])["results"], data["results"])
            for i in range(33):
                self.add_file("src/token.ts", f"export function getToken() {{ return {i:02}; }}")
                link = search(responseFormat="concise")["result"]["content"][1]["uri"]
                self.assertNotEqual(link, uri)
            self.assertIn("error", rpc("resources/read", uri=uri))
            self.assertIn("return 32", rpc("resources/read", uri=link)["result"]["contents"][0]["text"])
        with self.rpc_session() as rpc:
            self.assertIn("error", rpc("resources/read", uri=link))

    def test_multi_target_and_follow_candidate(self):
        plan = self.query("test-plan", "--file", "src/token.ts", "worker.py", "--no-diff")
        self.assertEqual(plan["tests"], [{"path": "tests/main.test.ts"}])
        self.assertEqual(len(plan["scope"]), 2)
        change = self.query("change-plan", "--symbol", "getToken", "double_it", "--snippets")
        self.assertEqual([x["path"] for x in change["scope"]], ["lib.ic", "src/token.ts"])
        self.assertIn("getToken", change["scope"][1]["text"])
        task = ("--task", "getToken", "--no-diff")
        candidate = self.query("change-plan", *task)["targetCandidates"][1]
        selection = (*task, "--follow-candidate", candidate["id"])
        self.assertEqual(self.query("change-plan", *selection)["scope"], [{"path": candidate["path"]}])
        self.run_cli("change-plan", ".", *selection, "--limit", "1", ok=False)
        self.add_file(candidate["path"], "getToken(); // modified")
        self.run_cli("change-plan", ".", *selection, ok=False)

    def test_lifecycle_invariant_reviews(self):
        import hashlib
        plan = self.query("change-plan", "--file", "src/token.ts", "--task-id", "inv",
                          "--save-snapshot", "--invariant", " Keep   API ", "keep api")
        name = "inv-" + hashlib.sha1(b"task-invariant-v1\x00keep api").hexdigest()[:16]
        self.assertEqual(plan["invariants"], [dict(id=name, statement="Keep API")])
        review = ("post-edit-review", "--task-id", "inv")
        self.assertEqual(self.query(*review)["invariantReview"]["missing"], plan["invariants"])
        entry = dict(invariantId=name, status="satisfied", evidence=["inspected exports"])
        report = ("--invariant-review", json.dumps(entry))
        self.assertEqual(self.query(*review, *report)["completionAuthority"], "advisory_inspect")
        bad = json.dumps(dict(entry, status="violated"))
        conflict = self.query(*review, "--invariant-review", bad, *report)
        self.assertEqual(conflict["completionAuthority"], "replan_required")
        self.assertEqual(conflict["invariantReview"]["violated"], plan["invariants"])
        unknown = self.query(*review, *report, json.dumps(dict(entry, invariantId="unexpected")))
        self.assertEqual(unknown["completionAuthority"], "blocking_inspect")
        self.run_cli(*review, "--invariant-review", json.dumps(dict(entry, extra=True)), ok=False)
        self.run_cli(*review, "--invariant-review", json.dumps(dict(entry, evidence=["  "])), ok=False)
        self.run_cli("change-plan", "--file", "src/token.ts", "--invariant", "x"*281, ok=False)

    def test_mcp_planning_and_language_permissions(self):
        self.add_file("generated/code.ts", "// TODO ignored")
        self.add_file("api.gen.ts", "// TODO ignored")
        self.add_file("schema_pb2.py", "# FIXME regenerate")
        self.assertEqual(self.query("placeholder-report")["findings"], 0)
        self.assertEqual(self.query("placeholder-report", "--include-generated")["findings"], 3)
        self.add_file("other.py", "def getToken(): pass")
        with self.rpc_session("--allow-snapshots", "--auto-refresh") as rpc:
            def call(name, **args):
                return rpc("tools/call", name=name, arguments=dict(responseFormat="detailed", **args))
            def data(name, **args):
                return call(name, **args)["result"]["structuredContent"]["data"]
            self.assertIn("error", call("symbol_context", symbol="getToken", lsp=True))
            self.assertIn("error", call("task_brief", task="getToken", lspTimeoutMs=60001))
            self.assertIn("error", call("test_plan", files=["lib.ic"], tokenBudget=5))
            self.assertEqual(data("placeholder_report", includeGenerated=True)["findings"], 3)
            self.assertEqual(data("placeholder_report")["findings"], 0)
            self.assertEqual(data("symbol_context", symbol="getToken", language="python",
                                  includeEvidence=True)["evidence"], "def getToken(): pass")
            self.assertNotIn("evidence", data("symbol_context", symbol="getToken", language="typescript"))
            files = ["lib.ic", "src/token.ts"]
            self.assertEqual(len(data("test_plan", files=files)["scope"]), 2)
            change = data("change_plan", files=files, saveSnapshot=True, taskId="a",
                          includeSnippets=True, invariants=["Keep API"], lsp=False)
            name = change["invariants"][0]["id"]
            post = data("post_edit_review", taskId="a", invariantReviews=[
                dict(invariantId=name, status="violated", evidence=["export removed"])])
            self.assertEqual(post["verdict"], "replan")
        with self.rpc_session("--lsp") as rpc:
            def explain(**args):
                reply = rpc("tools/call", name="symbol_context", arguments=dict(
                    symbol="getToken", language="typescript", responseFormat="detailed", **args))
                return reply["result"]["structuredContent"]["data"]
            self.assertNotIn("lsp", explain(lsp=False))
            self.assertIn("lsp", explain(lspTimeoutMs=10, lspMaxFiles=1))
            self.assertIn("lsp", explain())

    def test_memory_reference_identity(self):
        ref = dict(kind="file", id="token", path="src/token.ts",
                   evidenceTier="authoritative", confidence="derived")
        entry = dict(kind="claim", summary="observed export", scope=dict(refs=[ref]))
        with self.rpc_session("--allow-memory") as rpc:
            def memory(**args):
                return rpc("tools/call", name="session_memory", arguments=args)["result"]
            self.assertNotIn("isError", memory(action="remember", entries=[entry]))
            def entries(**fields):
                result = memory(action="read", refs=[dict(ref, **fields)])
                return result["structuredContent"]["data"]["entries"]
            self.assertEqual(entries(path="src/main.ts"), [])
            self.assertEqual(entries(confidence="authoritative")[0]["refs"], [ref])
            self.assertTrue(memory(action="remember", entries=[entry], refs=[{}])["isError"])
            self.assertEqual(len(entries()), 1)

    def test_memory_revision_precondition(self):
        original = self.query("session-memory")["revision"]
        row = json.dumps(dict(kind="decision", summary="Keep the public name"))
        remember = ("--action", "remember", "--entry-json", row, "--if-revision")
        a = self.query("session-memory", *remember, str(original))
        self.assertEqual(a["revision"], original + 1)
        self.run_cli("session-memory", ".", *remember, str(original), ok=False)
        self.run_cli("session-memory", ".", "--action", "compact", "--if-revision", str(original), ok=False)
        self.assertEqual(self.query("session-memory")["revision"], a["revision"])
        with self.rpc_session("--allow-memory") as rpc:
            def write(rev):
                return rpc("tools/call", name="session_memory", arguments=dict(
                    action="remember", entries=[json.loads(row)], ifRevision=rev))["result"]
            self.assertTrue(write(original)["isError"])
            self.assertNotIn("isError", write(a["revision"]))
        limited = self.query("session-memory", "--limit", "1")
        self.assertTrue(limited["truncated"])
        self.assertEqual(limited["total"], 2)

    def test_concurrent_journal(self):
        jobs = [subprocess.Popen([self.binary, "session-memory", ".", "--action", "remember",
                                  "--if-revision", "0", "--entry-json",
                                  json.dumps(dict(kind="decision", summary=str(i)))],
                                 env=self.env, cwd=self.root, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True) for i in range(4)]
        for job in jobs:
            job.communicate(timeout=5)
        self.assertEqual(sorted(job.returncode for job in jobs), [0, 2, 2, 2])
        self.assertEqual(self.query("session-memory")["revision"], 1)
        self.assertEqual(self.query("session-memory", "--action", "compact")["revision"], 2)

    def test_semantic_callback_and_require(self):
        self.add_file("src/main.ts", """const api = require('./token');
const { getToken: read } = require('./token');
list.map((read) => read());
list.map(api => api.getToken());
read();
api.getToken();
""")
        ctx = self.query("explain", "--symbol", "getToken")
        self.assertEqual([c["range"]["startLine"] for c in ctx["callers"]], [5, 6])
        self.assertEqual(len(ctx["importers"]), 2)
        self.add_file("src/main.ts", "import {getToken} from './token';\n" + "getToken();\n" * 600)
        ctx = self.query("explain", "--symbol", "getToken", "--limit", "3")
        self.assertEqual(len(ctx["callers"]), 3)
        self.assertTrue(ctx["semanticAnalysis"]["truncated"])

    def test_decision_evidence(self):
        explicit = self.query("change-plan", "--file", "src/token.ts", "--no-diff")
        self.assertTrue(explicit["editReadiness"]["editable"])
        self.assertEqual(explicit["requiredDependencyChecks"][0]["target"], "src/main.ts")
        self.assertFalse(self.query("change-plan", "--task", "fix getToken", "--no-diff")
                         ["editReadiness"]["editable"])
        with self.rpc_session() as rpc:
            def search(**args):
                return rpc("tools/call", name="search", arguments=dict(
                    **args, responseFormat="detailed"))["result"]["structuredContent"]["data"]
            data = search(query="getToken")
            self.assertEqual(data["rankedAnchors"][0]["path"], "src/token.ts")
            self.assertEqual(data["intentConfidence"]["recommendedNextTool"], "symbol_context")
            self.assertEqual(data["decisionKernel"]["authority"]["actionability"], "raw_search_sufficient")
            limited = search(query="getToken", limit=1)
            self.assertEqual(limited["quality"]["level"], "low")
            self.assertFalse(limited["intentConfidence"]["editReady"])
            self.assertEqual(search(query="missing912345", exact=True)["rankedAnchors"], [])

    def test_reexports_utf16_and_inline_type(self):
        source = """// α 🧩
export function sample<T>(a: T): Promise<{ value: T }> {
  return Promise.resolve({ value: a });
}
"""
        self.add_file("src/item.ts",source)
        self.add_file("src/barrel.ts","export {sample as exposed} from './item';")
        self.add_file("src/public.ts","export * from './barrel';")
        self.add_file("src/consumer.ts", """import {exposed as get} from './public';
function test() { return /get\\(\\)/.test(''); }
get(23);
""")
        ctx = self.query("explain", "--symbol", "sample")
        self.assertEqual(ctx["symbol"]["range"], dict(startLine=2,endLine=4,
            startByte=len("// α 🧩\nexport ".encode("utf-16-le"))//2,
            endByte=len(source.strip().encode("utf-16-le"))//2))
        self.assertEqual([(c["fromPath"],c["range"]["startLine"]) for c in ctx["callers"]],
                         [("src/consumer.ts",3)])
        self.assertEqual(self.paths("callers", "--symbol", "sample"), ["src/consumer.ts"])
        self.add_file("src/barrel.ts","export {sample as hidden} from './item';")
        self.assertEqual(self.paths("callers", "--symbol", "sample"), [])

    def test_semantic_dynamic_import_and_templates(self):
        source = """type Helpers = typeof import('./token');
const helpers = await load() as Helpers;
const plain = await import('./token');
const { getToken: read } = await import('./token');
const literal = `plain.getToken()`;
const nested = `helpers.getToken() ${`inner ${helpers.getToken()}`}`;
plain.getToken();
read?.();
const arr = [...read()];
function unrelated() { const getToken = 1; return getToken; }
"""
        self.add_file("src/main.ts", source)
        ctx = self.query("explain", "--symbol", "getToken")
        self.assertEqual([e["range"]["startLine"] for e in ctx["callers"]], [6, 7, 8, 9])
        self.assertIn("src/main.ts:6", self.run_cli("explain", ".", "--symbol", "getToken", "--evidence"))

    def test_nested_functions_and_arrow_ranges(self):
        source = """function dispatch() {
  const collect = async <T>(value: T): Promise<T> => {
    return value;
  };
  function apply(input: string) { return collect(input); }
  return apply('hello');
}
"""
        self.add_file("src/nested.ts",source)
        self.add_file("src/constants.ts", "const collect = 0;\nconst apply = null;")
        ctx = self.query("explain", "--symbol", "collect")
        sym = ctx["symbol"]
        self.assertEqual(sym["kind"], "function")
        self.assertFalse(sym["exported"])
        self.assertEqual(source[sym["range"]["startByte"]:sym["range"]["endByte"]],
                         source[source.index("collect"):source.index("};")+1])
        self.assertEqual([c["fromSymbol"] for c in ctx["callers"]], ["apply"])
        inner = self.query("explain", "--symbol", "apply")
        self.assertEqual([c["fromSymbol"] for c in inner["callers"]], ["dispatch"])
        self.add_file("src/second.ts", "export const collect = x => x;")
        self.run_cli("explain", ".", "--symbol", "collect", ok=False)

    def test_positional_callback_binding(self):
        self.add_file("src/dispatch.ts", """function forward(first: Map<string, Array<number>>, callback: (a: number) => number) {return callback(first.size);}
function other(callback){callback(0)}
function dispatch(){const inc = (n) => n+1; return forward(new Map(),inc)}
function skip(){const inc2 = (n) => n+2; return forward(...values,inc2)}
""")
        ctx = self.query("explain", "--symbol", "inc")
        self.assertEqual([c["fromSymbol"] for c in ctx["callers"]], ["forward"])
        self.assertEqual(self.query("explain", "--symbol", "inc2")["callers"], [])

    def test_symbol_calls_in_one_file(self):
        self.add_file("m.ts", "export function helperTs(a: number) { return a + 1; }\n"
                              "export function callerTs(a: number) { return helperTs(a); }\n")
        self.add_file("one.ic", "helper(a: i32) -> i32 = a+1\n"
                                "caller(a: i32) -> i32 = helper(a)+helper(2)\n"
                                "entry() -> i32 = caller(1)\n")
        self.query("index", "--graph")
        graph = self.root / ".codex/cache/codexa-ic/@graph.ndjson"
        records = [json.loads(line) for line in graph.read_text().splitlines()]
        caller = next(r["id"] for r in records if r.get("type") == "Symbol" and r["name"] == "caller")
        self.assertEqual(sum(r.get("edgeKind") == "CALLS" and r.get("fromSymbolId") == caller
                             for r in records), 2)
        for command, symbol, path, count in [
            ("callers", "helperTs", "m.ts", 1), ("callees", "callerTs", "m.ts", 1),
            ("callers", "helper", "one.ic", 2), ("callees", "caller", "one.ic", 2),
        ]:
            text = self.run_cli(command, ".", "--symbol", symbol)
            self.assertNotIn("No matches", text)
            calls = [line for line in text.splitlines() if line.startswith("CALLS")]
            self.assertEqual(len(calls), count)
            self.assertTrue(all(path + ":2" in line for line in calls))
            edges = self.query(command, "--symbol", symbol)["edges"]
            self.assertEqual(sum(e["edgeKind"] == "CALLS" for e in edges), count)
        self.assertEqual(self.run_cli("callers", ".", "--symbol", "helper", "--limit", "1").count("CALLS"), 1)
        with self.rpc_session("--use-graph") as rpc:
            for cmd, name in [("callers", "helper"), ("callees", "caller")]:
                reply = rpc("tools/call", name=cmd, arguments=dict(symbol=name))["result"]
                text = reply["content"][0]["text"]
                self.assertNotIn("No matches", text)
                self.assertEqual(text.count("CALLS"), 2)
                calls = [e for e in reply["structuredContent"]["data"]["edges"] if e["edgeKind"] == "CALLS"]
                self.assertEqual([e["range"]["startLine"] for e in calls], [2, 2])
                self.assertEqual([e["fromSymbol"] for e in calls], ["caller", "caller"])

    def test_saved_symbol_calls_require_a_current_graph(self):
        self.add_file("method.ts", "class Local { read() { return 42; } }\n"
                                   "export function outer() { const x = new Local(); return x.read(); }\n")
        self.query("index", "--graph")
        args = ("callees", ".", "--symbol", "outer")
        self.assertIn("Local.read", self.run_cli(*args))
        with self.rpc_session("--use-graph") as rpc:
            def targets():
                response = rpc("tools/call", name="callees", arguments=dict(symbol="outer"))["result"]
                return [e.get("toSymbol") for e in response["structuredContent"]["data"]["edges"]
                        if e["edgeKind"] == "CALLS"]
            self.assertIn("Local.read", targets())
            self.add_file("method.ts", "export function outer() { return 0; }\n")
            self.assertEqual(targets(), [])
            self.assertNotIn("Local.read", self.run_cli(*args))

    def test_live_calls_without_graph(self):
        self.add_file("inline.ts", "function inc(a: number) { return a + 1; }\n"
                                   "export const add = () => 1 + inc(1);\n")
        self.assertIn("add -> inc", self.run_cli("callees", ".", "--symbol", "add"))
        self.assertIn("add -> inc", self.run_cli("callers", ".", "--symbol", "inc"))
        self.assertIn("No resolved call sites", self.run_cli("callers", ".", "--symbol", "add"))

    def test_graph_token_limit_preserves_snapshot(self):
        self.query("index", "--graph")
        graph = self.root / ".codex/cache/codexa-ic/@graph.ndjson"
        original = graph.read_bytes()
        for name, content, reason in [
            ("big.ic", ";" * 524288 + " /* trailing comment */ ;", "524288 tokens"),
            ("big.ts", ";" * 65537, "65536 tokens"),
            ("big.ic", " " * 4194305, "4 MiB"),
            ("big.ic", "foo\0bar", "NUL"),
        ]:
            with self.subTest(name=name, reason=reason):
                self.add_file(name, content)
                proc = subprocess.run([self.binary, "index", ".", "--graph"], cwd=self.root,
                                      env=self.env, text=True, capture_output=True, timeout=5)
                self.assertEqual(proc.returncode, 2)
                self.assertIn(name, proc.stderr)
                self.assertIn(reason, proc.stderr)
                self.assertEqual(graph.read_bytes(), original)
                (self.root / name).unlink()

    def test_semantic_graph(self):
        self.add_file("src/main.ts", '''import { getToken as read } from "./token";
import * as tokens from "./token";
function run() {
  const keep = read;
  read(); tokens.getToken();
  // read(); tokens.getToken();
  const example = "read()";
  const re = /read\\(\\)/;
  other.read(); other.getToken();
}
function local(read) { read(); }
function hidden() { const read = () => 2; read(); }
''')
        self.add_file("src/else.ts", 'import { other } from "./token";\nother();')
        self.add_file("src/type.ts", 'import type { getToken } from "./token";')
        ctx = self.query("explain", "--symbol", "getToken")
        self.assertEqual(ctx["symbol"]["range"]["startByte"], 7)
        self.assertEqual(ctx["symbol"]["range"]["endByte"], 46)
        self.assertEqual(ctx["symbol"]["name"], "getToken")
        self.assertTrue(ctx["symbol"]["exported"])
        self.assertEqual([c["range"]["startLine"] for c in ctx["callers"]], [5, 5])
        self.assertEqual([r["range"]["startLine"] for r in ctx["references"]], [4, 5, 5])
        self.assertTrue(all(c["fromSymbol"] == "run" for c in ctx["callers"]))
        self.assertEqual(self.paths("callers", "--symbol", "getToken"), ["src/main.ts"])
        edges = self.query("callees", "--file", "src/main.ts")["edges"]
        self.assertEqual(len([e for e in edges if e["edgeKind"] == "CALLS" and e["toPath"] == "src/token.ts"]), 2)
        risk = [e for e in edges if e["edgeKind"] == "RISK"]
        self.assertEqual(risk[0]["toPath"], "src/main.ts")
        with self.rpc_session() as rpc:
            def context():
                return rpc("tools/call", name="symbol_context",
                           arguments=dict(symbol="getToken", responseFormat="detailed"))["result"]["structuredContent"]["data"]
            self.assertEqual(context()["callers"], ctx["callers"])
            self.add_file("src/main.ts", 'import { getToken as read } from "./token";\nread();')
            self.assertEqual(len(context()["callers"]), 1)
            self.add_file("src/main.ts", 'import { getToken as read } from "./token";\nread  ;')
            self.assertEqual(context()["callers"], [])

    def test_semantic_languages_and_overloads(self):
        self.add_file("other.py", "from worker import task as work\n# work()\nwork()\n")
        py = self.query("explain", "--symbol", "task")
        self.assertEqual([(x["fromPath"], x["range"]["startLine"]) for x in py["callers"]], [("other.py", 3)])
        ic = self.query("explain", "--symbol", "double_it")
        self.assertEqual(ic["callers"][0]["fromPath"], "app.ic")
        calls = self.query("callees", "--symbol", "main")["edges"]
        self.assertEqual([(e["toPath"],e["toSymbol"]) for e in calls
                          if e["edgeKind"] == "CALLS"], [("lib.ic","double_it")])
        self.add_file("src/base.ts", """export class Base {}
export interface Contract {}
export function pick(n: number): number;
export function pick(n: string): string;
export function pick(n: any) { return n; }
""")
        self.add_file("src/use.ts", """import { Base, Contract, pick } from "./base";
class Child extends Base implements Contract {}
pick(1);
""")
        ctx = self.query("explain", "--symbol", "pick")
        self.assertEqual(ctx["symbol"]["range"]["startLine"], 5)
        self.assertEqual(ctx["symbol"]["overloadCount"], 2)
        edges = self.query("callees", "--file", "src/use.ts")["edges"]
        self.assertTrue({"CALLS", "EXTENDS", "IMPLEMENTS"} <= {e["edgeKind"] for e in edges})

    def test_structured_search_and_impact(self):
        self.add_file("multi.ts", "alpha alpha beta\nbeta\nalpha\n")
        with self.rpc_session() as rpc:
            def data(name, **args):
                result = rpc("tools/call", name=name, arguments=dict(responseFormat="detailed", **args))
                return result["result"]["structuredContent"]["data"]
            match = data("search", query="alpha", patterns=["beta", "alpha"])
            self.assertEqual(match["files"][0]["path"], "multi.ts")
            self.assertEqual(match["fileCount"], 9)
            self.assertEqual(match["patterns"], ["alpha", "beta"])
            self.assertEqual(match["occurrences"], 5)
            self.assertEqual(match["rawExactHitCount"], 3)
            self.assertEqual(match["rawExactFileCount"], 1)
            self.assertEqual([hit["line"] for hit in match["raw"]["hits"]], [1, 2, 3])
            self.assertTrue(match["raw"]["sufficient"])
            self.assertNotIn("text", data("search", query="alpha", includeRaw=False)["raw"]["hits"][0])
            self.add_file("multi.ts", "alpha\n" * 201)
            limited = data("search", query="alpha", limit=50)
            self.assertEqual(limited["rawExactHitCount"], 200)
            self.assertTrue(limited["raw"]["truncated"])
            self.assertFalse(limited["raw"]["sufficient"])
            self.assertEqual(limited["occurrences"], 201)
            dep = data("impact", file="src/token.ts")
            self.assertEqual(data("callers", file="src/token.ts")["files"], ["src/main.ts"])
            self.assertEqual(data("callees", file="src/main.ts")["files"], ["src/main.ts", "src/token.ts"])
            self.assertEqual(dep["target"]["file"]["path"], "src/token.ts")
            self.assertEqual(data("dependency_path", fromFile="src/main.ts", toFile="src/token.ts")["files"],
                             ["src/main.ts", "src/token.ts"])
            self.assertTrue(data("proof_card", files=["src/token.ts"])["freshness"]["stale"])
            self.assertEqual(dep["depth"], 1)
            self.assertEqual(dep["selectedFiles"], ["src/token.ts", "src/main.ts"])
            api = data("impact", file="src/token.ts", changeType="api")
            self.assertEqual(api["depth"], 2)
            self.assertIn("tests/main.test.ts", api["readFirstFiles"])
            self.assertEqual(data("test_plan", files=["src/token.ts"])["targetFiles"], ["src/token.ts"])
        self.assertIn("tests/main.test.ts", self.paths("impact", "--file", "src/token.ts", "--change-type", "api"))

    def test_scope_drift_threshold(self):
        self.query("change-plan", "--file", "src/token.ts", "--save-snapshot")
        for count in range(1, 4):
            self.add_file(f"new{count}.ts", "export const a = 0")
            review = self.query("post-edit-review")
            self.assertEqual(review["outsidePlan"], count)
            self.assertEqual(review["completionAuthority"],
                             "blocking_inspect" if count < 3 else "replan_required")

    def test_policy_summary(self):
        self.query("policy-init")
        self.add_file(".codex/policies/verification.json", json.dumps(dict(
            kind="verification", schemaVersion=1, purpose="  test \n policy ",
            rules=[123, "a\n b", {}, "x"*500] + ["more"]*20,
            requiredCommands=["echo ignored", None], advisoryCommands=["  run   ci  "],
            limits={"max": 42, "invalid": [], "other": True})))
        policy = self.query("prove")["policies"]["verification"]
        self.assertEqual(policy["purpose"], "test policy")
        self.assertEqual(policy["rules"][0], "a b")
        self.assertEqual(len(policy["rules"]), 16)
        self.assertEqual(len(policy["rules"][1]), 240)
        self.assertEqual(policy["requiredCommands"], ["echo ignored"])
        self.assertEqual(policy["advisoryCommands"], ["run ci"])
        self.assertEqual(policy["limits"], {"max": 42, "other": True})
        self.add_file(".codex/policies/verification.json",
                      '{"schemaVersion":1,"kind":"verification","rules":[]}')
        self.assertEqual(self.query("prove")["policies"]["verification"], "invalid")

    def test_portable_verification(self):
        import hashlib
        self.history()
        task = ("--task-id", "demo")
        self.query("change-plan", "--file", "src/token.ts", "--save-snapshot", *task)
        self.add_file("src/token.ts", "function getToken(){return 1;}")
        current = self.query("prove", *task)
        binding = dict(taskId="demo", headCommit=current["headCommit"],
                       workspaceStateDigest=current["gitWorkspaceStateDigest"])
        manifest = dict(schemaVersion=1, kind="codexa-verification-summary", binding=binding,
                        run=dict(id="demo", category="ci", outcome="passed"),
                        checks=[dict(kind="workflow", target="verify", outcome="passed")])
        file = self.root.parent/"portable.json"
        file.write_text(json.dumps(manifest))
        args = ("verification-artifact", "--file", str(file), "--portable")
        exported = self.query(*args)
        self.assertTrue(exported["portable"])
        self.assertEqual(self.query(*args), exported)
        key = exported["artifactId"]
        cache = self.root/".codex/cache"
        record = cache/"codexa-verification-artifacts"/(key+".json")
        original = record.read_text()
        data = json.loads(original)
        self.assertEqual(data["manifest"], manifest)
        self.assertEqual(data["sourceSha256"], hashlib.sha256(file.read_bytes()).hexdigest())
        proof = ("prove", *task, "--artifact-id", key)
        (cache/"codexa-ic"/("@seal."+key)).unlink()
        self.run_cli(*proof, ok=False)
        (cache/"codexa-ic"/("@artifact."+key)).unlink()
        self.assertEqual(self.query(*proof)["artifacts"], [key])
        review = self.query("post-edit-review", *task, "--artifact-id", key)
        self.assertEqual(review["verdict"], "run_tests")
        data["manifest"]["run"]["id"] = "modified"
        record.write_text(json.dumps(data))
        self.run_cli(*proof, ok=False)
        record.write_text(original)
        self.add_file("data.bin", "different")
        self.run_cli(*proof, ok=False)
        binding["workspaceStateDigest"] = self.query("prove", *task)["workspaceStateDigest"]
        file.write_text(json.dumps(manifest))
        self.run_cli(*args, ok=False)

    def test_original_git_manifest_binding(self):
        import hashlib
        self.history()
        head = self.git("rev-parse", "HEAD")

        def expected(files):
            hashes = {path: "missing" if content is None else hashlib.sha1(content.encode()).hexdigest()
                      for path, content in files.items()}
            raw = json.dumps(dict(dirtyFileHashes=hashes, headCommit=head), separators=(",", ":"))
            return hashlib.sha256(raw.encode()).hexdigest()

        task = ("--task-id", "check")
        self.assertEqual(self.query("prove", *task)["gitWorkspaceStateDigest"], expected({}))
        self.add_file(".codex/cache/temporary", "ignored")
        self.add_file("data.bin", "stage")
        self.git("add", "data.bin")
        self.add_file("data.bin", "worktree")
        self.add_file("new.txt", "more")
        (self.root/"worker.py").unlink()
        binding = expected({"data.bin":"worktree", "new.txt":"more", "worker.py":None})
        state = self.query("prove", *task)
        self.assertEqual(state["gitWorkspaceStateDigest"], binding)
        manifest = dict(schemaVersion=1, kind="codexa-verification-summary",
                        binding=dict(taskId="check",headCommit=head,workspaceStateDigest=binding),
                        run=dict(id="demo",category="ci",outcome="passed"),
                        checks=[dict(kind="workflow",target="verify",outcome="passed")])
        path = self.root.parent/"external.json"
        path.write_text(json.dumps(manifest))
        args = ("verification-artifact", "--file", str(path))
        key = self.query(*args)["artifactId"]
        self.assertEqual(self.query("prove",*task,"--artifact-id",key)["artifacts"], [key])
        self.add_file("data.bin", "different")
        self.assertEqual(self.query("prove",*task)["workspaceStateDigest"],state["workspaceStateDigest"])
        self.run_cli("prove",*task,"--artifact-id",key,ok=False)
        self.run_cli(*args,ok=False)
        self.add_file("data.bin","worktree")
        self.assertEqual(self.query("prove",*task,"--artifact-id",key)["artifacts"],[key])
        (self.root/"link").symlink_to(path)
        self.assertNotIn("gitWorkspaceStateDigest", self.query("prove", *task))
        self.run_cli("prove",*task,"--artifact-id",key,ok=False)

    def test_canonical_artifact(self):
        import hashlib
        state = self.query("prove", "--task-id", "sample")
        data = dict(schemaVersion=1, kind="codexa-verification-summary",
                    binding={k: state[k] for k in ("taskId","headCommit","workspaceStateDigest")},
                    run=dict(id="ci/42", category="ci", outcome="passed", durationMs=200,
                             startedAt="2025-01-01T00:00:00Z"),
                    checks=[dict(kind="workflow",target="test:unit",outcome="passed")],
                    producer=dict(name="sample"), attachments=[dict(name="log",sizeBytes=50)])
        expected = "va_" + hashlib.sha256(json.dumps(data,sort_keys=True,separators=(",",":")).encode()).hexdigest()
        external = self.root.parent/"manifest.json"
        args = ("verification-artifact", "--file", str(external))
        for sort in (True, False):
            external.write_text(json.dumps(data, sort_keys=sort, indent=4 if sort else None))
            self.assertEqual(self.query(*args)["artifactId"], expected)
        self.run_cli(*args, "--task-id", "wrong", ok=False)
        for patch in [dict(extra=True), dict(attachments=[dict(name="file",sha256="bad")]),
                      dict(producer=dict(name="test", extra=True)),
                      dict(run=dict(data["run"],durationMs=-1)),
                      dict(run=dict(data["run"],startedAt="2025-02-30T00:00:00Z")),
                      dict(checks=data["checks"]*101),
                      dict(checks=[dict(data["checks"][0],target="not valid")])]:
            external.write_text(json.dumps({**data, **patch}))
            self.run_cli(*args, ok=False)
        record = self.root/".codex/cache/codexa-ic"/("@artifact."+expected)
        record.write_text(record.read_text()+" ")
        self.run_cli("prove","--task-id","sample","--artifact-id",expected,ok=False)

    def test_github_wrong_certificate(self):
        self.history()
        calls = []
        def reply(req, data):
            calls.append(req.path)
            return 403, {}, "application/json"
        port = self.https_fixture(reply, "invalid.example")
        self.env.update(GH_TOKEN="fictional", CODEXA_GITHUB_LOOPBACK_PORT=port)
        self.run_cli("github-sync-check", "--no-gh-check", ok=False)
        self.run_cli("github-release", "--no-github-release", "--tag", "v2", ok=False)
        self.assertEqual(calls, [])
        self.assertFalse(self.git("tag"))

    def test_github_https(self):
        import base64
        self.history()
        upstream = self.root.parent/"example/demo.git"
        self.git("clone", "--bare", "-q", ".", str(upstream))
        self.git("--git-dir", str(upstream), "config", "http.receivepack", "true")
        self.add_file("new.ts", "// changed\n")
        self.git("add", "new.ts")
        self.git("commit", "-qm", "next")
        release = {}
        changes = []
        def reply(req, data):
            path, _, query = req.path.partition("?")
            auth = req.headers.get("Authorization")
            if path.startswith("/example/demo.git/"):
                if not auth:
                    return 401, b"Authentication required", "text/plain"
                if auth != "Basic "+base64.b64encode(b"x-access-token:sample").decode():
                    return 403, b"", "text/plain"
                env = dict(GIT_PROJECT_ROOT=str(self.root.parent), GIT_HTTP_EXPORT_ALL="1",
                           REQUEST_METHOD=req.command, PATH_INFO=path, QUERY_STRING=query,
                           REMOTE_USER="example", CONTENT_TYPE=req.headers.get("Content-Type", ""),
                           CONTENT_LENGTH=str(len(data)), PATH="/usr/bin:/bin")
                response = subprocess.check_output(["/usr/bin/git", "http-backend"], input=data, env=env)
                headers, payload = response.split(b"\r\n\r\n", 1)
                mime = headers.split(b"Content-Type: ")[1].split(b"\r\n")[0].decode()
                return 200, payload, mime
            if auth != "Bearer sample":
                return 403, {}, "application/json"
            if path == "/repos/example/demo":
                return 200, dict(full_name="example/demo", permissions=dict(push=True)), "application/json"
            if req.command == "GET":
                return (200 if release else 404), release, "application/json"
            changes.append((req.command, req.path))
            release.update(id=123, **json.loads(data))
            return 200, release, "application/json"
        port = self.https_fixture(reply)
        self.env.update(GITHUB_TOKEN="sample", CODEXA_GITHUB_LOOPBACK_PORT=port)
        self.assertFalse(self.query("github-sync-check")["inSync"])
        args = ("github-release", "--tag", "v1", "--push", "--github-release")
        self.run_cli(*args, "--repo", "other/repo", ok=False)
        self.assertFalse(self.git("tag"))
        self.assertTrue(self.query(*args)["published"])
        self.assertTrue(self.query("github-sync-check")["inSync"])
        self.assertEqual(self.git("--git-dir", str(upstream), "rev-parse", "v1^{}"),
                         self.git("rev-parse", "HEAD"))
        self.assertTrue(self.query(*args, "--title", "Revised")["published"])
        self.assertEqual(release["name"], "Revised")
        self.assertEqual(changes, [("POST", "/repos/example/demo/releases"),
                                   ("PATCH", "/repos/example/demo/releases/123")])
        self.env["GITHUB_TOKEN"] = "wrong"
        self.run_cli("github-release", "--tag", "v2", ok=False)
        self.assertEqual(self.git("tag"), "v1")

    def https_fixture(self, handle, hostname="localhost"):
        import http.server, ssl, threading
        cert = self.root.parent/"cert.pem"
        key = self.root.parent/"key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-subj", f"/CN={hostname}", "-addext", f"subjectAltName=IP:127.0.0.1,DNS:{hostname}",
                        "-keyout", key, "-out", cert, "-days", "1"],
                       check=True, capture_output=True)
        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            def log_message(self, *args):
                pass

            def respond(self):
                data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.headers.get("Transfer-Encoding") == "chunked":
                    while True:
                        size = int(self.rfile.readline(), 16)
                        data += self.rfile.read(size)
                        self.rfile.read(2)
                        if not size:
                            break
                status, data, content = handle(self, data)
                if isinstance(data, dict):
                    data = json.dumps(data).encode()
                self.send_response(status)
                if status == 401:
                    self.send_header("WWW-Authenticate", "Basic realm=fixture")
                self.send_header("Content-Type", content)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            do_GET = do_POST = do_PATCH = respond

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.env.update(SSL_CERT_FILE=str(cert))
        return str(server.server_port)

    def test_hosted_batch(self):
        calls = []
        def reply(req, data):
            body = json.loads(data)
            calls.append(body)
            values = [0.125] * body["dimensions"]
            rows = [dict(index=i, embedding=values) for i in reversed(range(len(body["input"])))]
            if body["model"] == "invalid":
                rows[-1]["embedding"] = [True] * body["dimensions"]
            if body["model"] == "moving":
                self.add_file("src/main.ts", "export const now = 42;")
            if body["model"] == "oversize":
                return 200, dict(data=rows, metadata="x"*70000), "application/json"
            return 200, dict(data=rows), "application/json"
        port = self.https_fixture(reply)
        self.env.update(CODEXA_OPENAI_LOOPBACK_PORT=port, OPENAI_API_KEY="fixture",
                        CODEXA_SEMANTIC_MODEL="wide",CODEXA_SEMANTIC_DIMENSIONS="3072")
        args = ("semantic-index","--provider","openai")
        self.assertEqual(self.query(*args)["dimensions"],3072)
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0]["encoding_format"],"float")
        self.assertEqual(len(calls[0]["input"]),8)
        self.assertTrue(any("file: src/token.ts" in chunk for chunk in calls[0]["input"]))
        self.assertEqual(self.query(*args)["reused"],8)
        result = self.query("search","--query","getToken","--semantic-provider","openai")
        self.assertEqual(result["embeddingCacheHits"],8)
        self.assertEqual(calls[-1]["input"],["getToken"])
        for invalid in ["invalid","oversize"]:
            self.run_cli(*args,"--model",invalid,ok=False)
            self.assertEqual(self.query(*args)["reused"],8)
        self.run_cli(*args,"--dimensions","3073",ok=False)
        self.run_cli(*args, "--model", "moving", ok=False)
        self.assertEqual(self.query(*args)["reused"], 7)

    def test_hosted(self):
        seen = []
        def reply(req, data):
            body = json.loads(data)
            seen.append((req.path, req.headers.get("Authorization"), body))
            if req.path == "/v1/embeddings":
                result = {"data": [{"index": i, "embedding": [1, 2]}
                                    for i in reversed(range(len(body["input"])))]}
                if body["model"] == "bad":
                    result["data"][0]["index"] = 999
                if body["model"] == "redirect":
                    return 302, {}, "application/json"
            else:
                result = {"answers": {name: {"type": "score", "score": 3 if i == 1 else 0,
                           "confidence": 0.2 if body["model"] == "weak" else 0.92}
                           for i, name in enumerate(body["questions"])},
                          "usage": {"input_tokens": 42, "output_tokens": 7}}
            return 200, result, "application/json"

        port = self.https_fixture(reply)
        self.env.update(CODEXA_OPENAI_LOOPBACK_PORT=port, OPENAI_API_KEY="embedding",
                        CODEXA_TYPESAFE_LOOPBACK_PORT=port, TYPESAFE_API_KEY="rerank")
        args = ("semantic-index", "--provider", "openai", "--dimensions", "2")
        result = self.query(*args)
        self.assertEqual(result["provider"], "openai")
        self.assertEqual(seen[0][:2], ("/v1/embeddings", "Bearer embedding"))
        self.assertEqual(self.query(*args)["reused"], result["indexed"])
        q = self.query("search", "--query", "getToken", "--semantic-provider", "openai",
                       "--semantic-dimensions", "2")
        self.assertEqual(q["embeddingCacheHits"], result["indexed"])
        for bad in ["bad", "redirect"]:
            self.run_cli(*args, "--model", bad, ok=False)
        self.assertEqual(self.query(*args)["reused"], result["indexed"])
        self.add_file("src/a.ts", "// special term\n")
        self.add_file("src/b.ts", "// special term\n")
        search = ("search", "--query", "special term")
        before = self.paths(*search)
        self.assertEqual(len(seen), 4)
        self.assertEqual(self.paths(*search, "--typesafe"), before[::-1])
        self.assertEqual(seen[-1][:2], ("/v1/systemone", "Bearer rerank"))
        weak = self.query(*search, "--typesafe", "--typesafe-model", "weak")
        self.assertEqual([row["path"] for row in weak["results"]], before)
        self.assertEqual(weak["typesafe"]["reason"], "uncertain-or-no-match")
        self.assertTrue(weak["typesafe"]["requestAttempted"])
        self.assertEqual(weak["typesafe"]["inputTokens"], 42)
        self.assertEqual(weak["typesafe"]["outputTokens"], 7)
        self.assertEqual(weak["typesafe"]["candidates"], 2)
        self.env.pop("TYPESAFE_API_KEY")
        missing = self.query(*search, "--typesafe")["typesafe"]
        self.assertFalse(missing["requestAttempted"])
        self.assertEqual(missing["reason"], "missing-key")
        self.assertEqual(self.query("search", "--query", "getToken", "--typesafe")["typesafe"]["status"], "skipped")
        self.assertEqual(len(seen), 6)
        self.env["SSL_CERT_FILE"] = "/missing-ca"
        self.run_cli(*args, "--force", ok=False)

    def test_nested_compiler_projects(self):
        self.add_file("tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}')
        self.add_file("packages/config/base.json", '''{
          // Path substitutions are relative to their declaring config.
          "compilerOptions":{"paths":{"@/*":["../shared/*"],"@/token":["../shared/real.mjs"]}},
        }''')
        self.add_file("packages/client/tsconfig.json", '{"extends":"../config/base"}')
        self.add_file("packages/client/views/load.ts", 'import {t} from "@/token"; import "@/model";')
        self.add_file("packages/shared/real.mts", "export const t = 1")
        self.add_file("packages/shared/model.ts", "export const model = 2")
        self.add_file("packages/shared/token.ts", "throw 0")
        self.add_file("src/load.ts", 'import "@/token";')
        self.add_file("other/jsconfig.json", '{"compilerOptions":{"baseUrl":"./source"}}')
        self.add_file("other/view.js", 'require("widget");')
        self.add_file("other/source/widget/index.jsx", "export default 1")
        client = ("callees", "--file", "packages/client/views/load.ts")
        self.assertEqual(set(self.paths(*client)), {"packages/shared/real.mts", "packages/shared/model.ts"})
        self.assertEqual(self.paths("callees","--file","src/load.ts"),["src/token.ts"])
        self.assertEqual(self.paths("callees","--file","other/view.js"),["other/source/widget/index.jsx"])
        self.add_file("packages/client/tsconfig.json", '{"extends":"../config/base","compilerOptions":{"baseUrl":"../../.."}}')
        self.assertEqual(self.paths(*client), [])
        self.add_file("packages/client/tsconfig.json", '{"extends":"../config/base","compilerOptions":{"paths":{"@/*":["../../src/*"]}}}')
        self.assertEqual(self.paths(*client), ["src/token.ts"])
        self.add_file("packages/client/tsconfig.json", '{"extends":"../config/cycle"}')
        self.add_file("packages/config/cycle.json", '{"extends":"../client/tsconfig"}')
        self.assertEqual(self.paths(*client), [])
        self.add_file("packages/client/tsconfig.json", '{"extends":"../../../config"}')
        self.assertEqual(self.paths(*client), [])

    def test_compiler_alias(self):
        self.add_file("src/alias.ts", 'import {getToken} from "@/token";')
        self.add_file("tsconfig.json", json.dumps({"compilerOptions": {
            "baseUrl": ".", "paths": {"@/*": ["missing/*", "src/*"]}}}))
        self.assertIn("src/alias.ts", self.paths("callers", "--file", "src/token.ts"))
        self.add_file("tsconfig.json", "// workspace\n{\"compilerOptions\":{\"paths\":{\"@/*\":[\"./src/*\",],},},}")
        self.assertIn("src/alias.ts", self.paths("callers", "--file", "src/token.ts"))
        self.add_file("tsconfig.json", "{}")
        self.assertNotIn("src/alias.ts", self.paths("callers", "--file", "src/token.ts"))

    def test_lsp(self):
        worker = self.root.parent/"server.py"
        worker.write_text(r'''
import json,sys,os
assert "SECRET" not in os.environ
def send(**kwargs):
    data=json.dumps(dict(jsonrpc="2.0",**kwargs)).encode()
    sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n"%len(data)+data)
    sys.stdout.flush()
while True:
    n=int(sys.stdin.buffer.readline().split()[1])
    sys.stdin.buffer.readline()
    req=json.loads(sys.stdin.buffer.read(n))
    method=req["method"]
    if method=="textDocument/didOpen":
        doc=req["params"]["textDocument"]
        assert doc["text"].startswith("export function") and "%20" in doc["uri"]
        send(method="textDocument/publishDiagnostics",params=dict(uri=doc["uri"],diagnostics=[dict(message="check")]))
    if "id" not in req: continue
    i=req["id"]
    if i in (3,4): assert req["params"]["position"]==dict(line=0,character=16)
    send(id=i,result={1:dict(capabilities={}),2:[dict(name="getToken")],3:[dict(uri="file:///ref")],4:[],5:None}[i])
''')
        self.env.update(CODEXA_LSP_TYPESCRIPT_COMMAND="/usr/bin/python3",
                        CODEXA_LSP_TYPESCRIPT_ARGS_JSON=json.dumps([str(worker)]), SECRET="hidden")
        args = ("explain", "--symbol", "getToken")
        self.assertNotIn("lsp", self.query(*args))
        info = self.query(*args, "--lsp")["lsp"][0]
        self.assertEqual(info["status"], "ok", info)
        self.assertEqual(info["definitions"][0]["uri"], "file:///ref")
        self.assertEqual(info["diagnostics"][0]["message"], "check")
        worker.write_text("import time;time.sleep(10)")
        self.assertEqual(self.query(*args, "--lsp", "--lsp-timeout-ms", "100")["lsp"][0]["status"], "unavailable")

    def test_eval_replays_patches_without_editing_checkout(self):
        pack = self.root.parent / "pack.json"
        before = (self.root/"src/token.ts").read_bytes()
        pack.write_text(json.dumps({"tasks": [
            {"task": "readKeyAlpha",
             "setupPatch": [{"path": "src/token.ts", "replace": [{"from": "getToken", "to": "readKeyAlpha"}]},
                            {"path": "src/ref.ts", "content": "// temporary"}],
             "dirtyPatch": [{"path": "src/ref.ts", "append": " readKeyAlpha"}],
             "expectedReadFirst": ["src/token.ts", "src/ref.ts", "src/ref.ts", "missing.py"],
             "expectedTests": ["tests/main.test.ts", "tests/missing.test.ts"],
             "forbiddenFiles": ["src/ref.ts"]},
            {"task": "getToken", "expectedReadFirst": ["src/token.ts", "src/main.ts"],
             "forbiddenFiles": ["src/ref.ts"]}]}))
        result = self.query("eval", "--task-pack", str(pack))
        self.assertEqual(result["top1"], 2)
        self.assertEqual((result["expectedFiles"], result["foundFilesAt10"]), (5, 4))
        self.assertEqual((result["expectedTests"], result["foundTests"]), (2, 1))
        self.assertEqual(result["forbiddenHitsAt10"], 1)
        self.assertEqual((self.root/"src/token.ts").read_bytes(), before)
        self.assertFalse((self.root/"src/ref.ts").exists())

    def test_invalid_eval_patches(self):
        pack = self.root.parent / "pack.json"
        for patch in [{"path": "../test.ts", "content": "bad"},
                      {"path": "/a.ts", "content": "bad"},
                      {"path": "src/token.ts", "replace": [{"from": "notFound", "to": ""}]},
                      {"path": "src/token.ts", "append": 1}]:
            pack.write_text(json.dumps({"tasks": [{"task": "getToken", "dirtyPatch": [patch],
                                                   "expectedReadFirst": ["src/token.ts"]}]}))
            self.run_cli("eval", "--task-pack", str(pack), ok=False)

    def test_codeql_adapter(self):
        tool = self.root.parent/"codeql"
        tool.write_text("""#!/usr/bin/python3
from pathlib import Path
import json,sys
db = Path(sys.argv[3])
if sys.argv[2]=='create':
    assert '--language=python' in sys.argv
    (db/'python').mkdir(parents=True)
    Path('../tempname').write_text(str(db.parent))
else:
    assert sys.argv[2]=='analyze' and db.name=='python'
    assert 'python-security-extended.qls' in sys.argv[4]
    dest = Path(next(a[9:] for a in sys.argv if a.startswith('--output=')))
    loc={"physicalLocation":{"artifactLocation":{"uri":"worker.py"},"region":{"startLine":2}}}
    dest.write_text(json.dumps({"runs":[{"results":[{"ruleId":"sample","locations":[loc]}]}]}))
""")
        tool.chmod(0o700)
        self.env["PATH"]=str(self.root.parent)
        res = self.query("static-analysis","--run-codeql","--codeql-language","py","--codeql-suite","security-extended")
        self.assertEqual(res["findings"],[{"path":"worker.py","line":2,"rule":"sample"}])
        self.assertFalse(Path((self.root.parent/"tempname").read_text()).exists())
        self.run_cli("static-analysis","--run-codeql","--codeql-language","unexpected",ok=False)

    def test_portable_plan_merge_base(self):
        self.history()
        start = self.git("rev-parse","HEAD")
        self.git("switch","-q","-c","side")
        self.add_file("src/other.ts","const x = 1")
        self.git("add","src/other.ts")
        self.git("commit","-qm","side")
        self.git("switch","-q","main")
        self.add_file("src/token.ts","const x = 1")
        self.git("commit","-qam","main")
        plan = dict(schemaVersion=1,taskId="example",createdAt="test",changeType="api",
                    plannedFiles=["src/token.ts"],plannedTests=[],plannedEditTargets=[],
                    requiredWorkflowChecks=[],requiredDependencyChecks=[],snapshotFreshness={},
                    input={},focusFiles=[],recipes=[],gaps=[],warnings=[],dirtyBaseline=dict(
                        headCommit=start,dirtyFiles=[],dirtyFileHashes={},changedEntries=[],indexedAt="test"))
        path = ".git/plan.json"
        self.add_file(path,json.dumps(plan))
        opts = ["--base","side","--plan-snapshot",path]
        review = self.query("review",*opts)
        self.assertEqual(review["outsidePlan"],0)
        self.assertEqual(review["mergeBaseCommit"],start)
        self.assertEqual(review["changed"],1)
        plan["dirtyBaseline"]["headCommit"]=self.git("rev-parse","HEAD")
        self.add_file(path,json.dumps(plan))
        self.run_cli("review",*opts,ok=False)
        self.run_cli("review","--base","side","--plan-snapshot","../outside",ok=False)

    def test_rank_experiment(self):
        result = self.query("eval","--suite","project","--limit","3","--centrality-experiment")
        self.assertEqual(result["centrality"]["iterations"],20)
        self.assertIn(result["centrality"]["top"][0],{"src/token.ts","worker.py","lib.ic"})
        self.assertFalse(result["refreshed"])
        self.assertTrue(self.query("eval","--suite","project","--auto-refresh","--no-fail-on-refresh")["refreshed"])
        self.assertFalse(self.query("eval","--suite","project","--auto-refresh")["refreshed"])
        self.add_file("worker.py","pass")
        self.run_cli("eval","--suite","project","--auto-refresh","--fail-on-refresh",ok=False)

    def test_ci_and_refresh(self):
        self.query("init","--ci","--auto-refresh","--tools","full","--claude")
        self.assertTrue(self.query("doctor")["configured"])
        args = json.loads((self.root/".mcp.json").read_text())["mcpServers"]["codexa"]["args"]
        self.assertEqual(args[-3:],["--tools","full","--auto-refresh"])
        file = self.root/".github/workflows/codexa-review.yml"
        text = file.read_text()
        self.assertIn("contents: read",text)
        self.assertIn("sha256sum",text)
        self.assertIn("persist-credentials: false",text)
        self.assertIn("review . --base",text)
        file.write_text("# user's workflow")
        self.run_cli("init","--ci","--auto-refresh","--tools","full",ok=False)
        self.assertEqual(file.read_text(),"# user's workflow")
        self.add_file("worker.py","print(4)")
        self.query("search","--query","getToken","--auto-refresh")
        self.assertEqual(self.query("doctor")["index"],"fresh")

    def test_scanner_commands(self):
        self.add_file("scripts/task.sh","#!/bin/sh\necho hello\n")
        semgrep = self.root.parent/"semgrep"
        semgrep.write_text("""#!/usr/bin/python3
import sys
assert sys.argv[1:] == ['scan','--config','rules','--json','--metrics=off','--disable-version-check','--no-rewrite-rule-ids','.']
print('{"results":[{"path":"worker.py","check_id":"example","start":{"line":1}}]}')
""")
        check = self.root.parent/"shellcheck"
        check.write_text("""#!/usr/bin/python3
import sys
assert sys.argv[1:] == ['--format=json','./scripts/task.sh']
print('[{"file":"./scripts/task.sh","line":2,"code":2086}]')
raise SystemExit(1)
""")
        self.env["PATH"]=str(self.root.parent)
        for tool in (semgrep,check):
            tool.chmod(0o700)
        report = self.query("static-analysis","--run-semgrep","--semgrep-config","rules","--run-shellcheck")
        self.assertEqual([r["rule"] for r in report["findings"]],["example","SC2086"])
        check.write_text("#!/usr/bin/python3\nraise SystemExit(2)\n")
        self.run_cli("static-analysis","--run-shellcheck",ok=False)
        self.assertEqual(self.query("prove")["analysisFindings"],report["findings"])

    def test_scanner_stdout_budget_is_independent_of_artifacts(self):
        scanner = self.root.parent/"semgrep"
        self.env["PATH"] = str(scanner.parent)
        args = ("static-analysis","--run-semgrep","--timeout-ms","2000")
        for size in (65535, 65536, 131072):
            scanner.write_text("""#!/usr/bin/python3
from pathlib import Path
Path("../cache.bin").write_bytes(b"x" * 131072)
print('{"results":[]}'.ljust(%d), end="")
""" % size)
            scanner.chmod(0o700)
            self.run_cli(*args, ok=size < 65536)
            self.assertEqual((scanner.parent/"cache.bin").stat().st_size, 131072)

    def test_targeted_verification(self):
        worker = self.root.parent/"verify"
        marker = self.root.parent/"ran"
        worker.write_text("""#!/usr/bin/python3
import sys,os
from pathlib import Path
assert sys.argv[1:]==["./tests/main.test.ts"]
assert "SECRET" not in os.environ
assert Path("src/token.ts").is_file()
Path("../ran").write_bytes(b"x" * (5 * 1024 * 1024))
print("x" * 262144)
""")
        worker.chmod(0o700)
        self.query("change-plan","--file","src/token.ts","--save-snapshot")
        self.add_file("src/token.ts","export function changed(){}")
        self.env.update(CODEXA_IC_TEST_RUNNER=str(worker),SECRET="private")
        self.assertFalse(self.query("hook-post-edit")["testsRun"])
        self.assertFalse(marker.exists())
        self.query("autonomy","--mode","full-access")
        self.assertFalse(self.query("post-edit-review")["testsRun"])
        self.assertFalse(marker.exists())
        review = self.query("hook-post-edit")
        self.assertTrue(review["testsRun"])
        self.assertEqual(review["autoVerifyStatus"],"covered")
        self.assertEqual(marker.stat().st_size, 5 * 1024 * 1024)
        self.assertEqual(self.run_cli("hook-review-state",".").strip(),"current")
        worker.write_text("#!/usr/bin/python3\nraise SystemExit(1)\n")
        self.assertEqual(self.query("hook-post-edit")["autoVerifyStatus"],"failed")
        self.assertEqual(self.run_cli("hook-review-state",".").strip(),"review")
        worker.write_text('#!/usr/bin/python3\nopen("src/token.ts","w").write("changed")\n')
        self.run_cli("hook-post-edit",ok=False)
        self.assertEqual(self.run_cli("hook-review-state",".").strip(),"review")

    def test_memory_preserves_unreadable_journal(self):
        here = self.root/".codex/cache/codexa-ic"
        here.mkdir(parents=True)
        link = here/"@memory.default"
        link.symlink_to(self.root/"worker.py")
        self.run_cli("session-memory","--action","compact",ok=False)
        self.assertTrue(link.is_symlink())

    def test_local_embeddings(self):
        worker = self.root.parent/"provider.py"
        worker.write_text('''import json, os, sys
assert "TEST_SECRET" not in os.environ
assert sys.argv[1:] == ["two words"]
batch = [json.loads(s) for s in sys.stdin]
assert 1 <= len(batch) <= 3
for row in reversed(batch):
    assert row["model"] == "example" and row["dimensions"] == 2
    v = [0.25,0] if ("hello" in row["text"] or row["id"]=="query") else [0,1]
    print(json.dumps({"id":row["id"],"embedding":v}))
''')
        self.env["TEST_SECRET"]="do not forward"
        index = ["--provider","local-command","--command","/usr/bin/python3","--arg",str(worker),"two words",
                 "--dimensions","2","--model","example","--batch-size","3","--timeout-ms","1500"]
        query = [s.replace("--","--semantic-") for s in index]
        self.assertEqual(self.query("semantic-index",*index)["indexed"],8)
        self.assertEqual(self.query("semantic-index",*index)["reused"],8)
        self.assertEqual(self.paths("search","--query","magicPhrase",*query),["src/token.ts"])
        self.assertEqual(self.query("focus-brief","--task","magicPhrase",*query)["next"]["file"],"src/token.ts")
        lines = [json.dumps({"jsonrpc":"2.0","id":"rpc"+str(i),"method":"tools/call",
                            "params":{"name":"search","arguments":{"query":"magicPhrase"}}}) for i in range(2)]
        rpc = subprocess.run([self.binary,"serve",".",*query],cwd=self.root,env=self.env,input="\n".join(lines)+"\n",
                             timeout=5,text=True,capture_output=True,check=True)
        replies = [json.loads(line) for line in rpc.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies],["rpc0","rpc1"])
        self.assertIn("src/token.ts",replies[1]["result"]["content"][0]["text"])
        self.add_file("src/token.ts","// removed")
        self.assertEqual(self.paths("search","--query","magicPhrase",*query),[])
        self.assertEqual(self.query("semantic-index",*index)["reused"],7)
        # Arguments can change the embedding space without changing the model name.
        alternate = list(index)
        alternate[alternate.index("two words")] = "wrong argument"
        self.run_cli("semantic-index",*alternate,ok=False)
        worker.write_text('print("bad record")')
        self.run_cli("semantic-index",*index,"--force",ok=False)
        self.assertEqual(self.query("semantic-index",*index)["reused"],8)
        worker.write_text("import time; time.sleep(10)")
        self.run_cli("semantic-index",*index[:-1],"50","--force",ok=False)
        self.run_cli("semantic-index","--provider","local-command","--command","./provider.py",ok=False)

    def test_scip_graph_and_freshness(self):
        self.add_file("src/unusual.ts","const container = { decode: () => 2 }")
        self.add_file("src/use.ts","container.decode()")
        sym = "scip-typescript npm example 1.0.0 src/unusual.ts/container.decode()."
        report = self.root.parent / "scip.json"
        docs = [{"relative_path":"src/unusual.ts","symbols":[{"symbol":sym,"displayName":"decode"}],
                 "occurrences":[{"symbol":sym,"range":[0,20,26],"symbolRoles":1}]},
                {"relativePath":"src/use.ts","occurrences":[{"symbol":sym,"range":[0,10,0,16],"symbol_roles":8}]}]
        report.write_text(json.dumps({"documents":docs}))
        result = self.query("static-analysis","--scip-report",str(report))
        self.assertEqual(result["count"],0)
        self.assertEqual(result["symbols"][0]["name"],"decode")
        self.assertEqual(self.paths("callers","--symbol","decode"),["src/use.ts"])
        self.assertEqual(self.paths("callees","--file","src/use.ts"),["src/unusual.ts"])
        docs[0]["relative_path"] = "../outside.ts"
        report.write_text(json.dumps({"documents":docs}))
        self.run_cli("static-analysis","--scip-report",str(report),ok=False)
        self.assertEqual(self.paths("callers","--symbol","decode"),["src/use.ts"])
        self.add_file("src/use.ts","// gone")
        self.assertEqual(self.paths("callees","--file","src/use.ts"),[])

    def test_mcp_cache_refresh(self):
        self.query("init")
        with subprocess.Popen([self.binary, "serve", ".", "--tools", "full"], cwd=self.root, env=self.env,
                              text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as server:
            try:
                def call(name, **args):
                    server.stdin.write(json.dumps(dict(jsonrpc="2.0", id=4,method="tools/call",
                                            params=dict(name=name,arguments=args)))+"\n")
                    server.stdin.flush()
                    return json.loads(server.stdout.readline())["result"]["content"][0]["text"]
                for _ in range(2):
                    self.assertIn("src/main.ts",call("callers",file="src/token.ts"))
                call("search",query="absentExample")
                self.assertIn("src/main.ts",call("callers",file="src/token.ts"))
                self.assertIn("fresh",call("freshness"))
                self.add_file("src/main.ts","// removed")
                self.assertNotIn("src/main.ts",call("callers",file="src/token.ts"))
                self.add_file("src/aaa.ts",'import "./token.js"')
                self.assertIn("src/aaa.ts",call("callers",file="src/token.ts"))
                (self.root/"src/aaa.ts").unlink()
                self.add_file("src/ref.ts", "// real sample")
                for _ in range(3):
                    self.assertIn("src/ref.ts",call("search", query="real sample"))
                prev = (self.root/"src/ref.ts").stat()
                self.add_file("src/ref.ts", "// fake marker")
                os.utime(self.root/"src/ref.ts", ns=(prev.st_atime_ns, prev.st_mtime_ns))
                self.assertNotIn("src/ref.ts", call("search", query="real sample"))
                self.add_file("src/bar.ts", 'import "@/token"')
                self.add_file("tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}')
                for _ in range(2):
                    self.assertIn("src/bar.ts", call("callers",file="src/token.ts"))
                self.add_file("tsconfig.json", "{}")
                self.assertNotIn("src/bar.ts", call("callers",file="src/token.ts"))
                self.assertNotIn("src/aaa.ts",call("callers",file="src/token.ts"))
            finally:
                server.stdin.close()
                server.wait(timeout=3)

    def test_setup_preflight_and_config_integrity(self):
        self.add_file(".codex/hooks.json", "{}")
        self.run_cli("init", ok=False)
        cfg = self.root / ".codex/config.toml"
        self.assertFalse(cfg.exists())
        self.query("init", "--no-hooks", "--tools", "full")
        self.assertTrue(self.query("doctor")["configured"])
        self.assertIn('"--tools", "full"', cfg.read_text())
        cfg.write_text(cfg.read_text() + "command = 'unexpected'\n")
        self.assertFalse(self.query("doctor")["configured"])
        self.run_cli("worktree-receipt", "issue", ".", ok=False)

    def test_workspace_selection(self):
        self.history()
        workspace = self.root.parent
        focus = workspace / "focus.md"
        focus.write_text(f"## Active Sessions\n| Session | Repo | Status |\n|---|---|---|\n"
                         f"| dead | {workspace} | done |\n| active | {self.root} | edit-ready |\n")
        args = ["serve", str(workspace), "--workspace-focus-file", str(focus)]
        query = json.dumps(dict(jsonrpc="2.0",id=1,method="tools/call",
                           params=dict(name="search",arguments=dict(query="getToken"))))+"\n"
        def run(*extra):
            return subprocess.run([self.binary,*args,*extra], input=query, cwd=workspace, env=self.env,
                                  capture_output=True, text=True, timeout=3)
        self.assertIn("src/token.ts", run("--workspace-session","active").stdout)
        selected = self.run_cli("search", str(workspace), "--query", "getToken",
                                "--workspace-focus-file", str(focus), "--workspace-session", "active", "--json")
        self.assertEqual(json.loads(selected)["results"][0]["path"],"src/token.ts")
        self.assertEqual(json.loads(self.run_cli("doctor",str(workspace),"--workspace-focus-file",str(focus),"--json"))["files"],8)
        self.assertEqual(run("--workspace-session","dead").returncode,2)
        focus.write_text(f"## Active Focus\nProject: {self.root}\n")
        self.assertIn("src/token.ts",run().stdout)
        focus.write_text(f"Focused project: {self.root}\nFocused repo: {workspace}\n")
        self.assertEqual(run().returncode,2)
        with tempfile.TemporaryDirectory() as outside:
            subprocess.check_call(["/usr/bin/git","init","-q",outside],env=self.env)
            link = workspace/"escape"
            link.symlink_to(outside)
            focus.write_text(f"Focused project: {link}\n")
            self.assertEqual(run().returncode,2)

    def test_mcp_http(self):
        import http.client
        import re
        import select
        with subprocess.Popen([self.binary, "serve", ".", "--transport", "http",
                               "--port", "0", "--endpoint", "/local"], cwd=self.root, env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as server:
            try:
                self.assertTrue(select.select([server.stderr], [], [], 3)[0])
                port = int(re.search(r":(\d+)/local", server.stderr.readline())[1])
                def send(method="tools/list", *, path="/local", status=200, headers=None, body=None, verb="POST", params=None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                    with contextlib.closing(conn):
                        data = json.dumps(dict(jsonrpc="2.0", id=5, method=method, params=params or {})) if body is None else body
                        conn.request(verb, path, data, {"Content-Type":"application/json", "Accept":"application/json, text/event-stream", **(headers or {})})
                        resp = conn.getresponse()
                        self.assertEqual(resp.status, status)
                        content = resp.read()
                        return json.loads(content) if content else None
                self.assertIn("serverInfo", send("initialize")["result"])
                send(body='{"jsonrpc":"2.0","method":"notifications/initialized"}', status=202)
                send(path="/wrong", status=404)
                send(verb="GET", status=405)
                send(headers={"Origin":"https://invalid.example"}, status=403)
                send(headers={"Host":"localhost.invalid"}, status=403)
                send(headers={"Content-Type":"text/plain"}, status=415)
                send(headers={"Accept":"application/json"}, status=406)
                send(body="a"*65536, status=413)
                self.assertEqual({t["name"] for t in send()["result"]["tools"]}, {"search","capabilities","change_plan"})
                args = {"name":"impact","arguments":{"file":"src/token.ts"}}
                self.assertIn("error",send("tools/call",params=args))
                args = {"name":"capabilities","arguments":{"operation":"impact","arguments":args["arguments"]}}
                self.assertIn("src/main.ts",send("tools/call",params=args)["result"]["content"][0]["text"])
                self.assertIn("result",send("ping",headers={"Origin":"http://localhost:3000"}))
            finally:
                server.terminate()
                server.wait(timeout=3)

    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix="codexa ic ")
        self.addCleanup(work.cleanup)
        base = Path(work.name)
        self.binary = base / "codexa"
        shutil.copy2(os.environ.get("IC_TEST_BINARY", "ic/build/codexa-ic"), self.binary)
        self.env = {"PATH": str(base / "empty"), "HOME": str(base)}
        self.root = base / "project"
        self.root.mkdir()
        for path, source in {
            "src/token.ts": "export function getToken() { return 'hello'; }\n",
            "src/main.ts": 'import { getToken } from "./token.js";\ngetToken();',
            "tests/main.test.ts": 'import "../src/main";',
            "other.py": "from worker import task\ntask()\n",
            "worker.py": "def task():\n    return 42\n",
            "lib.ic": "double_it(n: i32) -> i32 = { n+n }",
            "app.ic": '@use "lib.ic"\nmain() -> i32 = { double_it(2) }',
            "unrelated.md": "miscellaneous",
        }.items():
            self.add_file(path, source)

    def add_file(self, path, source):
        f = self.root / path
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(source)

    def run_cli(self, *args, ok=True):
        proc = subprocess.run([self.binary, *args], cwd=self.root, env=self.env,
                              timeout=5, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(proc.returncode, 0 if ok else 2, proc.stderr)
        if not ok:
            self.assertTrue(proc.stderr)
        return proc.stdout

    def query(self, cmd, *args):
        return json.loads(self.run_cli(cmd, ".", "--json", *args))

    def paths(self, *args):
        return [row["path"] for row in self.query(*args)["results"]]

    def git(self, *args):
        # Fixture setup and independent assertions only. Codexa's own PATH stays empty.
        return subprocess.check_output(["/usr/bin/git", *args], cwd=self.root, text=True,
                                       env={**self.env, "GIT_CONFIG_NOSYSTEM": "1"}).strip()

    def history(self):
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Tester")
        self.git("config", "user.email", "tester@example.invalid")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.git("remote", "add", "origin", "git@github.com:example/demo.git")

    def test_native_setup(self):
        import shlex
        self.assertFalse(self.query("doctor", "--mcp-readiness")["configured"])
        self.assertTrue(self.query("init", "--policy-pack")["indexed"])
        self.assertTrue(self.query("init")["hooks"])
        hook = json.loads((self.root / ".codex/hooks.json").read_text())
        self.assertEqual(shlex.split(hook["hooks"]["SessionStart"][0]["hooks"][0]["command"]),
                         [str(self.binary), "session-start", str(self.root)])
        self.assertEqual(self.query("policy-init")["skipped"], 3)
        self.assertEqual(self.query("policy-init", "--force")["written"], 3)
        for action in ["issue", "validate"]:
            receipt = json.loads(self.run_cli("worktree-receipt", action, ".", "--json"))
            self.assertEqual(receipt["state"], "verified")
        start = self.query("session-start", "--strict", "--context")
        self.assertTrue(start["ready"])
        self.assertIn("entryPoint", start)
        self.assertEqual(start["mcpActivation"], "unverified")
        self.add_file("new.ts", "let n = 1")
        self.assertEqual(self.query("doctor")["index"], "stale")
        self.assertEqual(self.query("status")["index"], "stale")
        self.assertEqual(self.query("session-start", "--auto-refresh")["index"], "fresh")
        self.add_file(".codex/config.toml", "# existing user settings\n")
        self.assertFalse(self.query("doctor")["configured"])
        self.run_cli("init", ".", ok=False)
        self.assertEqual((self.root / ".codex/config.toml").read_text(), "# existing user settings\n")

    def test_init_symlink_and_options(self):
        (self.root / ".codex").symlink_to(self.root.parent)
        self.run_cli("init", ".", ok=False)
        self.assertFalse((self.root.parent / "config.toml").exists())
        self.run_cli("doctor", ".", "--unsupported", ok=False)
        self.run_cli("watch", ".", "--max-runs", "0", ok=False)

    def test_watch(self):
        self.assertEqual(self.query("watch", "--max-runs", "1")["run"], 1)
        with subprocess.Popen([self.binary, "watch", ".", "--max-runs", "2", "--poll-ms", "10",
                               "--debounce-ms", "20"], env=self.env, cwd=self.root,
                              stdout=subprocess.PIPE, text=True) as watcher:
            import select
            try:
                self.assertTrue(select.select([watcher.stdout], [], [], 5)[0])
                first = json.loads(watcher.stdout.readline())
                self.add_file("edit.py", "print(123)")
                second = json.loads(watcher.communicate(timeout=5)[0])
                self.assertEqual(second["run"], 2)
                self.assertNotEqual(first["digest"], second["digest"])
                self.assertEqual(self.query("doctor")["index"], "fresh")
            finally:
                if watcher.poll() is None:
                    watcher.kill()

    def test_autonomy(self):
        self.assertEqual(self.query("autonomy")["mode"], "read-only")
        self.query("autonomy", "--global", "--mode", "full-access")
        self.assertEqual(self.query("autonomy")["mode"], "full-access")
        self.query("autonomy", "--mode", "read-only")
        self.assertEqual(self.query("autonomy")["mode"], "read-only")
        self.env["CODEXA_AUTONOMY"] = "full-access"
        self.assertEqual(self.query("autonomy")["source"], "environment")
        self.env["CODEXA_AUTOVERIFY"] = "0"
        self.assertEqual(self.query("autonomy")["mode"], "read-only")
        self.assertFalse((self.root / ".codex").exists())

    def test_hooks(self):
        self.assertEqual(self.run_cli("hook-review-state", ".").strip(), "review")
        path = "src/token.ts"
        event = {"cwd": str(self.root), "tool_input": {"file_path": str(self.root / path)}}
        result = subprocess.run([self.binary, "hook-pre-edit", "."], input=json.dumps(event),
                                capture_output=True, text=True, check=True, cwd=self.root, env=self.env)
        self.assertTrue(json.loads(result.stdout)["snapshotSaved"])
        self.assertTrue(self.query("hook-pre-edit")["existingSnapshot"])
        self.add_file(path, "export function changed(){}")
        self.assertEqual(self.query("hook-post-edit")["changed"], 1)
        self.assertEqual(self.run_cli("hook-review-state", ".").strip(), "review")
        report = '{"command":"test","exitCode":0}'
        reviewed = self.query("hook-post-edit", "--ran-command-report", report)
        self.assertEqual(reviewed["verdict"], "run_tests")
        self.assertEqual(self.run_cli("hook-review-state", ".").strip(), "review")
        self.query("hook-post-edit", "--ran-command-report", '{"command":"test","exitCode":1}')
        self.assertEqual(self.run_cli("hook-review-state", ".").strip(), "review")
        self.add_file("worker.py", "pass")
        self.assertEqual(self.query("hook-post-edit")["outsidePlan"], 1)
        self.assertEqual(self.run_cli("hook-review-state", ".").strip(), "review")

    def test_session_journal(self):
        row = json.dumps({"kind": "decision", "summary": "Use the token helper", "topics": ["authentication"]})
        self.query("session-memory", "--session-id", "s", "--action", "remember",
                   "--entry-json", row, "--task-id", "test", "--file", "src/token.ts")
        read = self.query("session-memory", "--action", "read", "--topic", "auth", "--kind", "decision")
        self.assertEqual(read["sessionId"], "s")
        self.assertEqual(read["entries"][0]["files"], ["src/token.ts"])
        self.assertEqual(self.query("session-memory", "--kind", "risk")["shown"], 0)
        self.run_cli("session-memory", ".", "--session-id", "../bad", ok=False)
        self.run_cli("session-memory", ".", "--action", "remember", "--entry-json", row, "{}", ok=False)
        self.add_file("app.ic", "changed")
        self.assertTrue(self.query("session-memory")["entries"][0]["stale"])
        self.assertEqual(self.query("session-memory", "--no-include-stale")["shown"], 0)
        self.assertEqual(self.query("session-memory", "--action", "compact")["total"], 0)
        self.assertEqual(self.query("session-memory")["total"], 0)

    def test_history_review(self):
        self.history()
        self.add_file("src/token.ts", "export function changed() {}")
        self.git("add", "src/token.ts")
        self.add_file("new.ts", "let added = 1")
        (self.root / "worker.py").unlink()
        diff = self.query("diff-impact")
        self.assertEqual({r["path"] for r in diff["changes"]}, {"new.ts", "src/token.ts", "worker.py"})
        self.assertEqual(diff["testCount"], 1)
        self.assertEqual(self.query("test-plan", "--diff")["tests"], diff["tests"])
        self.run_cli("review", ".", "--base", "HEAD", ok=False)
        self.git("add", "-A")
        self.git("commit", "-qm", "edit")
        report = self.query("review", "--base", "HEAD~1", "--ran-command-report",
                            '{"command":"run checks","exitCode":1}')
        self.assertEqual(report["changed"], 3)
        self.assertEqual(report["reported"][0]["outcome"], "failed")
        self.assertTrue(report["needsReview"])
        self.run_cli("review", ".", "--base", "HEAD", "--head", "HEAD~1", ok=False)
        self.assertIn("::warning::", self.run_cli("review", ".", "--base", "HEAD~1", "--format", "github"))

    def test_release_preview(self):
        self.add_file("package.json", '{"name":"@team/Widget","version":"1.2.3"}')
        self.history()
        self.git("switch","-qc","feature/ready")
        self.add_file("new.py","print(1)")
        self.env.update(GITHUB_TOKEN="never-send",CODEXA_GITHUB_LOOPBACK_PORT="1")
        preview = self.query("github-release","--dry-run","--no-create-tag")
        self.assertEqual(preview["tag"], "v1.2.3")
        self.assertEqual(preview["title"], "Widget v1.2.3")
        self.assertEqual(preview["projectSlug"],"widget")
        self.assertEqual(preview["localHead"],self.git("rev-parse","HEAD"))
        self.assertEqual(preview["githubRepo"],"example/demo")
        self.assertEqual(preview["releaseUrl"],"https://github.com/example/demo/releases/tag/v1.2.3")
        self.assertEqual(preview["dirtyFileCount"],1)
        self.assertEqual(len(preview["warnings"]),3)
        self.assertFalse(preview["tagCreated"])
        self.assertTrue(preview["dryRun"])
        self.assertEqual(self.git("tag"),"")
        self.run_cli("github-release","--allow-non-main","--no-push","--no-github-release",ok=False)
        self.assertEqual(self.git("tag"),"")
        (self.root/"new.py").unlink()
        original = (self.root/"src/token.ts").read_text()
        self.add_file("src/token.ts","temporary")
        self.git("add","src/token.ts")
        self.add_file("src/token.ts",original)
        self.assertEqual(self.query("github-sync-check","--no-network")["dirtyFileCount"],1)
        self.run_cli("github-release","--allow-non-main","--no-push","--no-github-release",ok=False)
        self.assertEqual(self.git("tag"),"")
        self.add_file("package.json","{}")
        default = self.query("github-release","--dry-run")
        self.assertRegex(default["tag"],r"^project-release-\d{8}T\d{6}Z-[a-f0-9]{7}$")

    def test_github_offline(self):
        self.history()
        sync = self.query("github-sync-check", "--no-network")
        self.assertEqual(sync["repository"], "example/demo")
        self.assertTrue(sync["clean"])
        self.assertTrue(self.query("github-release", "--dry-run", "--tag", "v1")["preview"])
        self.assertEqual(self.git("tag"), "")
        notes = self.root.parent / "notes.md"
        self.run_cli("github-release", ".", "--tag", "v1", "--notes-file", str(notes))
        self.assertIn("git revert " + self.git("rev-parse", "HEAD"), notes.read_text())
        self.run_cli("github-release", ".", "--tag", "v1", ok=False)
        self.assertEqual(self.git("tag"), "")
        self.assertTrue(self.query("github-release", "--tag", "v1", "--no-push",
                                   "--no-github-release")["tagCreated"])
        self.assertEqual(self.git("cat-file", "-t", "v1"), "tag")
        self.assertEqual(self.git("rev-parse", "v1^{}"), self.git("rev-parse", "HEAD"))

    def test_evidence(self):
        self.history()
        task = ["--file", "src/token.ts", "--task-id", "task-1"]
        state = self.query("prove", *task)
        self.assertEqual(state["headCommit"], self.git("rev-parse", "HEAD"))
        self.assertEqual(state["evidence"], "missing")
        manifest = {"schemaVersion": 1, "kind": "codexa-verification-summary",
                    "binding": {k: state[k] for k in ["taskId", "headCommit", "workspaceStateDigest"]},
                    "run": {"id": "run-12", "category": "live-validation", "outcome": "passed"},
                    "checks": [{"kind": "workflow", "target": "smoke", "outcome": "passed",
                                "summary": "private-content"}]}
        external = self.root.parent / "summary.json"
        external.write_text(json.dumps(manifest))
        key = self.query("verification-artifact", "--file", str(external))["artifactId"]
        bound = self.query("verification-artifact", "--file", str(external),"--session-id","proof")
        self.assertTrue(bound["sessionMemoryRecorded"])
        entry = self.query("session-memory","--session-id","proof","--kind","verification")["entries"][0]
        self.assertIn(key,entry["summary"])
        self.assertEqual(self.query("verification-artifact", "--file", str(external))["artifactId"], key)
        record = self.root / ".codex/cache/codexa-ic" / ("@artifact." + key)
        self.assertNotIn("private-content", record.read_text())
        proof = self.query("prove", *task, "--artifact-id", key)
        self.assertEqual(proof["evidence"], "external-summary")
        self.assertFalse(proof["verifiedByCodexa"])
        self.run_cli("prove", ".", "--task-id", "other", "--artifact-id", key, ok=False)
        self.add_file("src/token.ts", "let different = true")
        self.run_cli("prove", ".", *task, "--artifact-id", key, ok=False)
        self.run_cli("verification-artifact", ".", "--file", str(external), ok=False)

    def test_analysis(self):
        report = self.root.parent / "report.json"
        report.write_text(json.dumps({"runs": [{"results": [{"ruleId": "sample", "locations": [
            {"physicalLocation": {"artifactLocation": {"uri": "src/token.ts"}, "region": {"startLine": 1}}}
        ]}]}]}))
        self.assertEqual(self.query("static-analysis", "--sarif", str(report))["count"], 1)
        self.assertEqual(self.query("prove")["analysisFindings"][0]["rule"], "sample")
        report.write_text('{"findings":[{"file":"../outside","ruleId":"invalid"}]}')
        self.run_cli("static-analysis", ".", "--generic-report", str(report), ok=False)
        self.add_file("worker.py", "pass")
        self.assertNotIn("analysisFindings", self.query("prove"))

    def test_guidance(self):
        self.assertEqual(self.query("focus-brief", "--task", "fix getToken")["intent"], "debug")
        self.assertEqual(self.query("session-context", "--task", "getToken")["next"]["file"], "src/token.ts")
        for key, arg in [("--file", "src/token.ts"), ("--symbol", "getToken"), ("--query", "getToken")]:
            rows = self.query("workflow-path", key, arg)["traces"]
            self.assertEqual(rows[0]["path"], ["tests/main.test.ts", "src/main.ts", "src/token.ts"])
        self.assertEqual(self.query("eval", "--suite", "project", "--limit", "3")["queries"], 3)
        pack = self.root.parent / "tasks.json"
        pack.write_text('{"tasks":[{"task":"getToken","expectedReadFirst":["src/token.ts"]}]}')
        self.assertEqual(self.query("eval", "--task-pack", str(pack))["top1"], 1)

    def test_concept_search(self):
        self.assertEqual(self.query("semantic-index")["indexed"], 8)
        self.assertEqual(self.query("semantic-index")["reused"], 8)
        result = self.query("search", "--semantic", "--query", "authentication")
        self.assertEqual(result["conceptCacheHits"], 8)
        self.assertIn("src/token.ts", [r["path"] for r in result["results"]])
        self.add_file("src/token.ts", "function unrelated() {}")
        self.assertNotIn("src/token.ts", self.paths("search", "--semantic", "--query", "authentication"))
        self.assertEqual(self.query("semantic-index")["reused"], 7)
        self.assertEqual(self.query("semantic-index", "--force")["reused"], 0)
        self.run_cli("semantic-index", ".", "--provider", "openai", ok=False)

    def test_regex_before_declaration(self):
        tick = chr(96)
        self.add_file("src/regex.ts", "const pattern = /[" + tick + "]/g;\nfunction rightTarget() {}")
        self.add_file("scripts/util.js", "function rightTarget() {}")
        rows = self.query("search", "--query", "rightTarget")["results"]
        self.assertEqual(rows[0]["path"], "src/regex.ts")
        self.assertTrue(rows[0]["declaration"])

    def test_clients_and_help(self):
        self.assertIn("--entry-json", self.run_cli("session-memory", "--help"))
        self.query("init", "--cursor", "--claude", "--agents-md", "--claude-md",
                   "--no-index", "--no-hooks", "--tools", "full")
        for name in [".cursor/mcp.json", ".mcp.json"]:
            cfg = json.loads((self.root / name).read_text())["mcpServers"]["codexa"]
            self.assertEqual(cfg, {"command": str(self.binary), "args": ["serve", str(self.root), "--tools", "full"]})
        self.assertFalse((self.root / ".codex/hooks.json").exists())
        self.assertEqual(self.query("doctor")["index"], "missing")
        for name in ["AGENTS.md", "CLAUDE.md"]:
            self.assertIn("Codexa IC", (self.root / name).read_text())

    def test_plan_evidence_and_reindex(self):
        self.history()
        self.query("init", "--policy-pack")
        self.query("change-plan", "--file", "src/token.ts", "--save-snapshot", "--task-id", "refactor")
        self.add_file("src/token.ts", "function getToken(){return 123;}")
        self.assertEqual(self.query("doctor")["index"], "stale")
        self.assertEqual(self.query("status")["index"], "stale")
        self.query("reindex")
        card = self.query("prove", "--task-id", "refactor", "--no-diff")
        self.assertEqual(card["freshness"], "fresh")
        self.assertTrue(card["policies"]["verification"]["rules"])
        self.assertEqual(card["plan"]["changed"], 1)
        post = self.query("post-edit-review", "--task-id", "refactor", "--ran-command", "npm test",
                          "--waiver", '{"target":"fixture","kind":"test","reason":"manual"}')
        self.assertEqual(post["verdict"], "run_tests")
        self.assertEqual(post["waivers"][0]["reason"], "manual")
        self.assertEqual(post["reported"][0]["outcome"], "unverified")
        self.assertEqual(card["testCount"], 1)
        self.add_file(".codex/cache/codexa-ic/refactor", "corrupt")
        self.run_cli("prove", ".", "--task-id", "refactor", ok=False)

    def test_hook_boundaries(self):
        for payload in [{"cwd":str(self.root),"tool_input":{"path":"../another.ts"}},
                        {"cwd":"/","tool_input":{"path":"src/token.ts"}}, []]:
            for command in ["hook-pre-edit", "hook-post-edit"]:
                run = subprocess.run([self.binary, command, "."], cwd=self.root, env=self.env,
                                     input=json.dumps(payload, indent=2), text=True,
                                     capture_output=True, timeout=3)
                self.assertEqual(run.returncode, 2)
        self.assertFalse((self.root / ".codex").exists())

    def test_merged_lexical_candidates(self):
        words = "zephyr quartz meadow willow meteor saffron zinnia orchid cobalt".split()
        for i, name in enumerate(words):
            self.add_file(f"src/case{i}.ts", ("zephyr " * 32 if i == 0 else " " * (47+i)) + name.upper())
        for count in (4,5,6,7,8,9):
            result = self.query("search", "--query", " ".join(words[:count]), "--limit", "30")
            self.assertEqual({r["path"] for r in result["results"]},
                             {f"src/case{i}.ts" for i in range(count)})

    def test_task_sentence_in_fixture(self):
        task = "Improve invoice payment retry scheduling"
        self.add_file("tests/benchmark.py", "request = " + repr(task))
        self.add_file("src/payment.ts", "export function scheduleInvoicePaymentRetry() {}")
        for command in ("brief", "context-pack"):
            result = self.query(command, "--task", task)
            self.assertEqual(result["matchMode"], "lexical")
            self.assertEqual(result["results"][0]["path"], "src/payment.ts")
            self.assertEqual(result["occurrences"], 1)
        literal = self.query("search", "--query", task)
        self.assertEqual([r["path"] for r in literal["results"]], ["tests/benchmark.py"])

    def test_task_ranking(self):
        self.add_file("src/consumer.ts", "getToken();\n" * 20)
        self.add_file("src/decoy.ts", "function getTokenHelper() {}")
        brief = self.query("brief", "--task", "Refactor getToken without breaking the consumer")
        self.assertEqual(brief["results"][0]["path"], "src/token.ts")
        self.assertEqual(brief["occurrences"], 0)
        for suite, size in [("historical-fixture", 6), ("synthetic", 3)]:
            result = self.query("eval", "--suite", suite, "--seed", "test-48")
            self.assertEqual(result["queries"], size)
            self.assertEqual(result["top5"], size)

    def test_focused_brief_identifiers_and_impact(self):
        self.add_file("src/extra.ts", "export function getTokenLater() {}")
        self.add_file("src/consumer.ts", 'import * as tokens from "./token"')
        task = "Refactor getToken without changing the consumer"
        paths = self.paths("brief", "--file", "src/token.ts", "--task", task)
        self.assertEqual(paths[0], "src/token.ts")
        self.assertNotIn("src/extra.ts", paths)
        self.assertIn("src/consumer.ts", paths)
        self.assertIn("src/extra.ts", self.paths("search","--query","getToken"))
        pack = self.root.parent / "seed.json"
        pack.write_text(json.dumps({"tasks": [{"task": task, "files": ["src/token.ts"],
            "expectedReadFirst": ["src/token.ts", "src/consumer.ts"],
            "forbiddenFiles": ["src/extra.ts"]}]}))
        result = self.query("eval", "--task-pack", str(pack))
        self.assertEqual((result["foundFilesAt10"], result["forbiddenHitsAt10"]), (2, 0))

    def test_context_test_relevance(self):
        self.add_file("catalog.json", '{"name":"copper.widget"}')
        self.add_file("tests/check.py", 'assert value() == "copper.widget"')
        self.add_file("tests/other.py", "# tests for unrelated code")
        out = self.query("context-pack","--file","catalog.json","--task","copper.widget tests")
        self.assertEqual([r["path"] for r in out["tests"]], ["tests/check.py"])
        self.add_file("src/main.ts", 'export const sessionFeature = "copper_widget"')
        self.add_file("worker.py", 'def copper_widget(): return 0')
        self.add_file("tests/test_worker.py", 'from worker import copper_widget')
        out = self.query("brief","--task","copper widget feature worker")
        self.assertEqual({r["path"] for r in out["tests"]}, {"tests/main.test.ts","tests/test_worker.py"})

    def test_brief_focus_inputs(self):
        self.history()
        self.add_file("tests/worker.test.ts",'import "../src/main"')
        self.add_file("worker.py", "def task(): return 33")
        for cmd in ["brief","context-pack"]:
            out = self.query(cmd,"--file","other.py","--symbol","getToken","--no-snippets")
            self.assertEqual([r["path"] for r in out["results"]], ["other.py","src/token.ts"])
            self.assertEqual(len(out["tests"]), 2)
            self.assertEqual((out["matchMode"], out["occurrences"]), ("focus", 0))
            self.assertEqual(self.paths(cmd,"--diff"), ["tests/worker.test.ts","worker.py"])
            self.assertEqual(self.paths(cmd,"--file","src/main.ts","--query","getToken","--budget","128"), ["src/main.ts"])
            self.assertEqual(self.paths(cmd,"--task","getToken","--file","worker.py","--no-diff")[0], "worker.py")
            self.run_cli(cmd,"--symbol","unknown",ok=False)
            self.run_cli(cmd,"--file","../other.py",ok=False)
            self.run_cli(cmd,"--file","other.py","--change-type","invalid",ok=False)

    def test_brief_mcp_focus_isolation(self):
        cases = [{"symbols":["getToken"],"files":["worker.py"], "snippets":False},
                 {"files":["nonexistent.py"]}, {"task":"getToken"}]
        lines = [json.dumps({"jsonrpc":"2.0","id":i,"method":"tools/call",
                             "params":{"name":"task_brief","arguments":args}}) for i,args in enumerate(cases)]
        proc = subprocess.run([self.binary,"serve",".","--tools","full"], cwd=self.root, env=self.env,
                              input="\n".join(lines)+"\n", capture_output=True, text=True, timeout=5, check=True)
        results = [json.loads(row)["result"] for row in proc.stdout.splitlines()]
        first,last = [r["content"][0]["text"] for r in (results[0],results[2])]
        self.assertLess(first.index("worker.py"),first.index("src/token.ts"))
        self.assertTrue(results[1]["isError"])
        self.assertEqual(last, self.run_cli("brief","--task","getToken"))

    def test_extended_mcp_isolation(self):
        self.history()
        calls = [("session_memory", {"action":"remember","entries":[{"kind":"claim","summary":"local"}]}),
                 ("session_memory", {"action":"read"}),
                 ("proof_card", {"files":["src/token.ts"],"ranCommandReports":[{"command":"sample","exitCode":1}]}),
                 ("proof_card", {"files":["worker.py"]}),
                 ("focus_brief", {"task":"getToken"}),
                 ("session_context", {}),
                 ("freshness", {}),
                 ("workflow_path", {"file":"src/token.ts"}),
                 ("diff_impact", {}),
                 ("change_review", {"base":"HEAD"}),
                 ("session_memory", {"action":"compact","repo":"/"})]
        lines = [json.dumps({"jsonrpc":"2.0","id":"test-"+str(i),"method":"tools/call",
                            "params":{"name":name,"arguments":args}}) for i,(name,args) in enumerate(calls)]
        for flags in [[], ["--allow-memory"]]:
            server = subprocess.run([self.binary,"serve",".","--tools","full",*flags], cwd=self.root, env=self.env,
                                    input="\n".join(lines)+"\n", capture_output=True, text=True, timeout=5, check=True)
            replies = list(map(json.loads, server.stdout.splitlines()))
            self.assertEqual([r["id"] for r in replies], ["test-"+str(i) for i in range(len(lines))])
            self.assertIn("error", replies[-1])
            self.assertEqual("error" in replies[0], not flags)
            data = [json.loads(r["result"]["content"][0]["text"]) for r in replies[1:-1]]
            self.assertEqual(data[0]["total"], int(bool(flags)))
            self.assertEqual(data[1]["evidence"], "failed")
            self.assertEqual(data[2]["evidence"], "missing")
            self.assertEqual(data[2]["scope"], [{"path":"worker.py"}])
            self.assertEqual(data[3]["next"]["file"], "src/token.ts")
            self.assertEqual(data[4]["intent"], "explore")
            self.assertEqual(data[5]["files"], 8)
            self.assertEqual(data[6]["traces"][0]["kind"], "test")
            self.assertEqual(data[7]["changed"], 0)
            self.assertEqual(data[8]["changed"], 0)

    def test_search(self):
        self.add_file('retrieval-token.ts', 'const value = "token"')
        data = self.query("search", "--query", "getToken")
        self.assertEqual(data["occurrences"], 3)
        self.assertEqual([r["path"] for r in data["results"]], ["src/token.ts", "src/main.ts"])
        self.assertTrue(data["results"][0]["declaration"])
        self.assertEqual(data["results"][0]["line"], 1)
        self.assertEqual(self.paths("find-context", "--query", "get token", "--limit", "1"), ["src/token.ts"])
        self.assertEqual(self.paths("search", "--query", "missing235"), [])
        self.assertNotIn("text", self.query("search", "--query", "getToken", "--no-snippets")["results"][0])

    def test_graph(self):
        self.assertEqual(self.paths("callers", "--file", "src/token.ts"), ["src/main.ts"])
        self.assertEqual(self.paths("callees", "--file", "app.ic"), ["lib.ic"])
        self.assertEqual(self.paths("callees", "--file", "other.py"), ["worker.py"])
        self.assertEqual(self.paths("impact", "--file", "src/token.ts", "--depth", "1"), ["src/main.ts"])
        self.assertEqual(self.paths("test-plan", "--file", "src/token.ts"), ["tests/main.test.ts"])
        chain = ["tests/main.test.ts", "src/main.ts", "src/token.ts"]
        self.assertEqual(self.paths("dependency-path", "--from-file", chain[0], "--to-file", chain[-1]), chain)
        self.assertEqual(self.paths("dependency-path", "--from-file", chain[-1], "--to-file", chain[0]), [])
        for command in ("brief", "context-pack"):
            result = self.query(command, "--task", "getToken")
            self.assertEqual(result["tests"][0]["path"], chain[0])

    def test_explain_and_ambiguity(self):
        out = self.query("explain", "--symbol", "getToken")
        self.assertEqual(out["target"], "src/token.ts")
        self.assertEqual(out["line"], 1)
        self.assertEqual(out["results"][0]["path"], "src/main.ts")
        file = self.query("explain", "--file", "src/main.ts")
        self.assertEqual(file["dependencies"][0]["path"], "src/token.ts")
        self.assertEqual(self.paths("callers", "--symbol", "getToken"), ["src/main.ts"])
        self.add_file("other.ts", "export function getToken() {}")
        self.run_cli("explain", "--symbol", "getToken", ok=False)
        self.run_cli("impact", "--symbol", "unknown", ok=False)

    def test_cycle(self):
        self.add_file("src/token.ts", 'import "./main";')
        self.assertEqual(self.paths("impact", "--file", "src/token.ts"), ["src/main.ts"])
        self.assertEqual(self.paths("impact", "--file", "src/token.ts", "--depth", "3"),
                         ["src/main.ts", "tests/main.test.ts"])

    def test_empty(self):
        shutil.rmtree(self.root)
        self.root.mkdir()
        self.assertEqual(self.query("status")["files"], 0)
        self.assertEqual(self.paths("search", "--query", "a"), [])

    def test_inventory(self):
        for command in ("index", "reindex", "repo-map"):
            data = self.query(command)
            self.assertEqual(data["files"], 8)
            self.assertEqual(data["imports"], 4)
        self.assertFalse((self.root / ".codex").exists())

    def test_tracked_ignored_sources(self):
        self.git("init", "-q")
        self.add_file(".gitignore", "*\n")
        self.git("add", "-f", ".gitignore", "src/token.ts")
        self.git("config", "core.ignorecase", "true")
        self.add_file("src/TOKEN.ts", "export const getToken = 0")
        self.assertEqual(self.query("index")["files"], 1)
        self.assertEqual(self.paths("search", "--query", "getToken"), ["src/token.ts"])
        # Descend into src only for tracked files, even if the ignore
        # pattern applies solely to the directory.
        self.add_file(".gitignore", "src/\n")
        with self.rpc_session() as rpc:
            def matches():
                result = rpc("tools/call", name="search", arguments=dict(
                    query="getToken", responseFormat="detailed"))["result"]
                return [row["path"] for row in result["structuredContent"]["data"]["results"]]
            self.assertEqual(matches(), ["src/token.ts"])
            self.git("add", "-f", "src/main.ts")
            self.assertEqual(set(matches()), {"src/token.ts", "src/main.ts"})
            self.git("rm", "--cached", "-q", "src/token.ts")
            self.assertEqual(matches(), ["src/main.ts"])

    def test_exclusions(self):
        for f in (".git/file.ts", ".codex/cache/x.ts", "node_modules/x.ts", "dist/x.ts",
                  "a.min.js", "package-lock.json", "hidden/a.py", "no.log", "src/password.ts"):
            self.add_file(f, "secretToken")
        self.add_file(".gitignore", "/hidden/\n**/password.ts\n")
        (self.root / "link.ts").symlink_to(self.root / "src/password.ts")
        (self.root / "cycle").symlink_to(self.root)
        os.mkfifo(self.root / "pipe.ts")
        self.assertEqual(self.query("status")["files"], 8)
        self.assertEqual(self.query("search", "--query", "secretToken")["occurrences"], 0)

    def test_nested_ignore(self):
        self.add_file("a/.gitignore", "/private.ts\n*.py\n!allow.py\n")
        for path in ("a/private.ts", "a/exclude.py", "a/allow.py", "b/private.ts"):
            self.add_file(path, "scopedMarker")
        self.assertEqual(self.paths("search", "--query", "scopedMarker"), ["a/allow.py", "b/private.ts"])

    def test_ignore_globstar_and_components(self):
        self.add_file(".gitignore", "**/omit.ts\nsrc/*/skip.ts\nsrc/**/draft?.ts\n")
        for path in ("omit.ts","a/b/omit.ts","src/a/skip.ts","src/a/b/skip.ts",
                     "src/draft1.ts","src/a/b/draft2.ts","src/a/b/draft11.ts"):
            self.add_file(path, "localMarker")
        self.assertEqual(set(self.paths("search", "--query", "localMarker")),
                         {"src/a/b/skip.ts","src/a/b/draft11.ts"})

    def test_bad_encoding(self):
        (self.root / "invalid.txt").write_bytes(b"needle \x90\xf0")
        self.assertEqual(self.query("search", "--query", "needle")["results"][0]["text"], "[non-text line]")

    def test_binary_and_oversize(self):
        (self.root / "huge.ts").write_bytes(b"a" * 4194305)
        (self.root / "binary.ts").write_bytes(b"a\x00b")
        self.assertEqual(self.query("search", "--query", "needle")["skipped"], 2)

    def test_unicode(self):
        self.add_file('nested/a"b.ts', 'line one\nconst k = "🍉かな"')
        data = self.query("search", "--query", "🍉かな")
        self.assertEqual(data["results"][0]["path"], 'nested/a"b.ts')
        self.assertEqual(data["results"][0]["line"], 2)

    def test_bad_arguments(self):
        for args in (("release",), ("search", "--query", ""), ("search", "--query", "a"*1025),
                     ("search", "--query", "ok", "--limit", "-1"), ("impact", "--file", "missing"),
                     ("index", "no-such-folder"), ("status", "--limit", "1.2"),
                     ("serve", "--transport", "http", "--host", "0.0.0.0"), ("brief",)):
            self.run_cli(*args, ok=False)

    def test_short_terms_at_vector_boundaries(self):
        for terms in (["qz", "vx", "kb", "jr"], ["qzw", "vxp", "kbg", "jrc"]):
            for offset in range(33):
                text = " " * offset + terms[offset % 4].upper()
                self.add_file(f"boundary/{offset}.ts", text)
                self.add_file(f"padded/{offset}.ts", text + " " * 35)
            for count in range(1, 5):
                expected = {f"{folder}/{i}.ts" for folder in ["boundary", "padded"]
                            for i in range(33) if i % 4 < count}
                rows = self.paths("search", "--query", " ".join(terms[:count]), "--limit", "100")
                self.assertEqual({p for p in rows if p.startswith(("boundary/", "padded/"))}, expected)

    def test_exact_against_source(self):
        rng = random.Random(453)
        files = {}
        for i in range(60):
            path = f'sample/{i}.ts'
            files[path] = ' '.join(f'identifier{rng.randrange(150):03d}' for _ in range(80))
            self.add_file(path, files[path])
        for i in range(40):
            key = f'identifier{i:03d}'
            out = self.query("search", "--query", key, "--limit", "1000")
            self.assertEqual({r["path"]: r["occurrences"] for r in out["results"]},
                             {f: s.count(key) for f,s in files.items() if key in s})

    def test_noncode_and_declarations(self):
        self.add_file("notes.md", "function getToken() {}\nimport './src/token';")
        self.add_file("comment.ts", "/*\nfunction getToken() {}\nimport './src/token';\n*/")
        self.add_file("message.ts", "const msg = \"require('./src/token')\";\n"
                     "const docs = " + chr(96) + "\nfunction getToken() {}\n" + chr(96))
        self.add_file("doc.py", '"""\ndef getToken():\nfrom worker import task\n"""')
        self.add_file("src/token.ts", "// function getToken() {}\nexport function getToken() {}")
        match = self.query("explain", "--symbol", "getToken")
        self.assertEqual((match["target"], match["line"]), ("src/token.ts", 2))
        self.assertEqual([r["path"] for r in match["results"]], ["src/main.ts"])
        self.assertEqual(self.paths("callers", "--file", "worker.py"), ["other.py"])
        self.assertEqual(self.query("search", "--query", "getToken")["occurrences"], 8)

    def test_import_forms(self):
        self.add_file("src/load.ts", """const lib = import('./token'); require ("./main");
export {getToken}
  from './token.js';""")
        self.add_file("src/reexport.ts", "export {\n getToken\n}\nfrom\n'./token.js'")
        self.assertEqual(set(self.paths("callees", "--file", "src/load.ts")),
                         {"src/main.ts", "src/token.ts"})
        self.assertEqual(self.paths("callees", "--file", "src/reexport.ts"), ["src/token.ts"])
        self.add_file("app/util.py", "x = 1")
        self.add_file("app/run.py", "from . import util\nimport worker as w, other\n")
        self.assertEqual(set(self.paths("callees", "--file", "app/run.py")),
                         {"worker.py", "other.py", "app/util.py"})

    def test_partial_coverage(self):
        self.add_file("bad\nname.js", "getToken")
        self.add_file("bin.js", "a\0b")
        self.add_file("big.ts", "x" * 4194305)
        out = self.query("search", "--query", "getToken", "--limit", "1")
        self.assertEqual((out["matchedFiles"], out["truncated"], out["skipped"]), (2, True, 3))
        for target in ("bin.js", "big.ts"):
            self.run_cli("explain", "--file", target, ok=False)
            self.run_cli("dependency-path", "--from-file", "worker.py", "--to-file", target, ok=False)
        self.run_cli("change-plan", "--task", "getToken", "--save-snapshot", ok=False)
        self.assertFalse((self.root / ".codex").exists())

    def test_snapshot_scope_and_review(self):
        quick = self.query("change-plan", "--task", "getToken")
        self.assertEqual(quick["scope"], [{"path":"src/token.ts"}])
        self.assertFalse((self.root / ".codex").exists())
        plan = self.query("change-plan", "--file", "src/token.ts", "--file", "worker.py",
                          "--task-id", "check_1", "--save-snapshot")
        self.assertEqual(plan["taskId"], "check_1")
        self.assertEqual(plan["tests"], [{"path": "tests/main.test.ts"}])
        self.assertEqual(plan["impactCount"], 3)
        self.assertEqual(self.query("post-edit-review")["changes"], [])
        cache = self.root / ".codex/cache/codexa-ic/check_1"
        self.assertNotIn("hello", cache.read_text())
        self.assertEqual(cache.stat().st_mode & 0o777, 0o600)
        source = self.root / "src/token.ts"
        before = source.stat()
        self.add_file("src/token.ts", source.read_text().replace("hello", "world"))
        os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
        (self.root / "worker.py").unlink()
        self.add_file("new.py", "extra = 1")
        self.add_file("unrelated.md", "unexpected")
        out = self.query("post-edit", "--task-id", "check_1")
        self.assertFalse(out["testsRun"])
        self.assertEqual((out["changed"], out["outsidePlan"]), (4, 2))
        self.assertEqual([(r["path"],r["change"],r["planned"]) for r in out["changes"]], [
            ("new.py","added",False), ("src/token.ts","modified",True),
            ("unrelated.md","modified",False), ("worker.py","deleted",True)])
        short = self.query("post-edit-review", "--limit", "1")
        self.assertEqual(short["changed"], 4)
        self.assertEqual(len(short["changes"]), 1)
        self.assertTrue(short["changesTruncated"])
        cache.write_bytes(cache.read_bytes()[:-3])
        self.run_cli("post-edit-review", ok=False)

    def test_snapshot_identity_and_deleted_target(self):
        self.run_cli("post-edit-review", ok=False)
        for bad in ("../bad", "a b", "latest", "a"*65, ""):
            self.run_cli("change-plan", "--file", "lib.ic", "--task-id", bad, "--save-snapshot", ok=False)
        args = ("change-plan", "--symbol", "getToken", "--save-snapshot", "--task-id", "first")
        self.query(*args)
        self.run_cli(*args, ok=False)
        (self.root / "src/token.ts").unlink()
        next_plan = self.query("change-plan", "--file", "app.ic", "--save-snapshot")
        self.assertEqual(self.query("post-edit-review")["taskId"], next_plan["taskId"])
        old = self.query("post-edit-review", "--task-id", "first")
        self.assertEqual(old["tests"], [{"path":"tests/main.test.ts"}])
        self.assertEqual(old["changes"][0]["change"], "deleted")
        self.add_file("binary.py", "\0")
        self.run_cli("post-edit-review", ok=False)

    def test_cache_symlink(self):
        outside = self.root.parent / "outside"
        outside.mkdir()
        (self.root / ".codex").symlink_to(outside)
        self.run_cli("change-plan", "--file", "lib.ic", "--save-snapshot", ok=False)
        self.assertEqual(list(outside.iterdir()), [])

    def test_mcp_plan_permissions(self):
        def calls(options, items):
            msgs = [dict(jsonrpc="2.0", id=i, method="tools/call",
                         params=dict(name=name, arguments=args)) for i,(name,args) in enumerate(items)]
            output = subprocess.run([self.binary, "serve", ".", "--tools", "full", *options], cwd=self.root, env=self.env,
                                    input="".join(json.dumps(msg)+"\n" for msg in msgs),
                                    capture_output=True, check=True, timeout=5, text=True)
            return list(map(json.loads, output.stdout.splitlines()))
        plan = ("change_plan", {"files":["src/token.ts"], "taskId":"mcp1", "saveSnapshot":True})
        self.assertIn("error", calls([], [plan])[0])
        self.assertFalse((self.root / ".codex").exists())
        replies = calls(["--allow-snapshots"], [plan, ("post_edit_review", {}),
                         ("change_plan", {"task":"task"}), ("symbol_context", {"symbol":"getToken"}),
                         ("dependency_path", {"fromFile":"tests/main.test.ts", "toFile":"src/token.ts"}),
                         ("impact", {"symbol":"getToken", "depth":1})])
        for reply in replies:
            self.assertFalse(reply["result"].get("isError"), reply)
        self.assertIn("0 changed", replies[1]["result"]["content"][0]["text"])
        self.assertIn("src/token.ts:1", replies[3]["result"]["content"][0]["text"])
        self.assertIn("src/main.ts", replies[4]["result"]["content"][0]["text"])
        self.assertNotIn("tests/", replies[5]["result"]["content"][0]["text"])
        invalid = [("change_plan", {"files":[None]}), ("impact", {"file":"lib.ic","symbol":"a"}),
                   ("impact", {"depth":"1","symbol":"a"}), ("change_plan", {"saveSnapshot":1}),
                   ("post_edit_review", {"taskId":5}), ("search", {"query":False})]
        self.assertTrue(all("error" in r for r in calls(["--allow-snapshots"], invalid)))

    def test_multiple_patterns(self):
        out = self.query("search", "--query", "getToken", "--pattern", "task", "task",
                         "--pattern", "double_it", "getToken", "--no-raw")
        self.assertEqual(out["occurrences"], 8)
        self.assertEqual(out["matchedFiles"], 6)
        self.assertTrue(all("text" not in r for r in out["results"]))
        self.assertEqual(self.query("search", "--query", "get token")["matchMode"], "lexical")
        self.assertEqual(self.paths("search", "--query", "get token", "--exact"), [])
        self.run_cli("search", "--query", "q", "--pattern", *list("abcdefgh"), ok=False)
        self.run_cli("search", "--query", "q", "--pattern", "", ok=False)
        self.add_file("huge.txt", "A"*1024)
        self.assertEqual(self.query("search", "--query", "A"*1024, "--pattern",
                         *["a"*1024]*7)["occurrences"], 1)

    def test_symbol_endpoints(self):
        self.add_file("src/main.ts", 'import "./token.js";\nexport function runApp() {}')
        chain = ["src/main.ts", "src/token.ts"]
        self.assertEqual(self.paths("dependency-path", "--from-symbol", "runApp",
                         "--to-symbol", "getToken"), chain)
        self.assertEqual(self.paths("dependency-path", "--from-symbol", "runApp",
                         "--to-file", "src/token.ts"), chain)
        self.assertEqual(self.paths("dependency-path", "--from-file", "tests/main.test.ts",
                         "--to-symbol", "getToken", "--max-depth", "1"), [])
        self.run_cli("dependency-path", "--from-symbol", "runApp", "--to-symbol", "missing", ok=False)
        self.run_cli("dependency-path", "--from-symbol", "runApp", "--to-symbol", "getToken",
                     "--to-file", "src/token.ts", ok=False)
        self.add_file("duplicate.ts", "function getToken() {}")
        self.run_cli("dependency-path", "--from-symbol", "runApp", "--to-symbol", "getToken", ok=False)

    def test_placeholder_deltas(self):
        self.add_file("src/stub.ts", 'const label = "TODO";\n// FIXME later\nthrow new Error("Not implemented")')
        self.add_file("tests/stub.ts", "// TODO review")
        self.add_file("notes.md", "TODO foo")
        self.add_file("worker.py", '"""# TODO ignore"""\nraise NotImplementedError()')
        report = self.query("placeholder-report")
        self.assertEqual([(r["line"],r["signal"]) for r in report["results"]],
                         [(2,"fixme"), (3,"not-implemented"), (2,"not-implemented")])
        more = self.query("placeholder-report", "--include-tests", "--include-docs", "--limit", "2")
        self.assertEqual((more["truncated"], more["findings"], len(more["results"])), (True,5,2))
        self.query("change-plan", "--file", "src/stub.ts", "--save-snapshot")
        self.add_file("src/stub.ts", "export const ready = true")
        self.add_file("worker.py", "raise NotImplementedError()\n# TODO finish")
        delta = self.query("post-edit-review")
        self.assertEqual([r["placeholderDelta"] for r in delta["changes"]], [-2,1])

    def test_concurrent_publication(self):
        jobs = [subprocess.Popen([self.binary, "change-plan", "--task-id", "same",
                                  "--file", path, "--save-snapshot", "--json"],
                                 env=self.env, cwd=self.root, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True)
                for path in ("src/main.ts", "src/token.ts")]
        replies = [job.communicate(timeout=5) for job in jobs]
        self.assertEqual(sorted(job.returncode for job in jobs), [0,2])
        winner = next(json.loads(out) for out,err in replies if out)
        review = self.query("post-edit-review")
        self.assertEqual(review["scope"], winner["scope"])
        self.assertEqual(review["changes"], [])

    def test_deep_nul_and_long_line(self):
        self.add_file("data.ts", "a"*9000+"\0"+"b")
        self.add_file("many.ts", "x " * 100000 + "function exampleName() {}")
        result = self.query("search", "--query", "exampleName")
        self.assertEqual(result["skipped"], 1)
        self.assertIn("exampleName", result["results"][0]["text"])
        self.assertEqual(result["results"][0]["byteColumn"], 200010)
        self.assertEqual(self.query("explain", "--symbol", "exampleName")["target"], "many.ts")
        self.assertEqual(self.query("search", "--query", "x ", "--exact")["occurrences"], 100000)

    def test_live_mcp(self):
        with subprocess.Popen([self.binary, "serve", ".", "--tools", "full"], cwd=self.root, env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as server:
            def rpc(method, **params):
                msg = dict(jsonrpc="2.0", id='a"b', method=method, params=params)
                server.stdin.write(json.dumps(msg) + "\n")
                server.stdin.flush()
                response = json.loads(server.stdout.readline())
                self.assertEqual(response["id"], msg["id"])
                return response
            try:
                self.assertIn("serverInfo", rpc("initialize")["result"])
                self.assertEqual(len(rpc("tools/list")["result"]["tools"]), 23)
                def capability(**args):
                    return rpc("tools/call", name="capabilities", arguments=args)
                def descriptors(**args):
                    return json.loads(capability(**args)["result"]["content"][0]["text"])
                names = [entry["name"] for entry in descriptors()]
                self.assertIn("post_edit_review", names)
                self.assertNotIn("change_plan", names)
                self.assertEqual(descriptors(operation="impact")[0]["name"], "impact")
                out = capability(action="invoke", operation="impact", arguments={"symbol":"getToken"})
                self.assertIn("src/main.ts", out["result"]["content"][0]["text"])
                for invalid in ({"operation":"capabilities"}, {"action":"list","operation":"impact"},
                                {"operation":"change_plan","arguments":{"saveSnapshot":True}},
                                {"operation":"impact","arguments":{"repo":"/"}}):
                    self.assertIn("error", capability(**invalid))
                self.assertIn("error", rpc("tools/call", name="search", arguments={"repo":"/","query":"x"}))
                rep = rpc("tools/call", name="search", arguments={"query":"zzz", "exact":True,
                          "patterns":["double_it","getToken"], "includeRaw":False})
                body = rep["result"]["content"][0]["text"]
                self.assertIn("lib.ic", body)
                self.assertNotIn("hello", body)
                rep = rpc("tools/call", name="dependency_path",
                          arguments={"fromSymbol":"main","toSymbol":"double_it"})
                self.assertIn("lib.ic", rep["result"]["content"][0]["text"])
                rep = rpc("tools/call", name="search", arguments={"query":"get token"})
                body = rep["result"]["content"][0]["text"]
                self.assertIn("hello", body)
                self.assertNotIn("lib.ic", body)
                for expected in (True,False):
                    arg = {"query":"getToken"}
                    rep = rpc("tools/call", name="search", arguments=arg)
                    self.assertEqual("src/token.ts" in rep["result"]["content"][0]["text"], expected)
                    (self.root / "src/token.ts").unlink(missing_ok=True)
                self.add_file("new.ts","const answer = '🍉';")
                rep = rpc("tools/call", name="search", arguments={"query":"🍉"})
                self.assertIn("new.ts", rep["result"]["content"][0]["text"])
            finally:
                server.stdin.close()
                server.wait(timeout=3)

    def test_rpc_recovery(self):
        invalid = ["{", '{"id":1,}', "[]"*100, "["*50 + "]"*50, "x"*70000]
        ping = '{"jsonrpc":"2.0","method":"ping","id":0}'
        run = subprocess.run([self.binary,"serve"], input="\n".join(invalid+[ping])+"\n",
                             capture_output=True, env=self.env, text=True, cwd=self.root,
                             timeout=5, check=True)
        replies = list(map(json.loads, run.stdout.splitlines()))
        self.assertEqual(len(replies), len(invalid)+1)
        self.assertTrue(all("error" in reply for reply in replies[:-1]))
        self.assertEqual(replies[-1]["result"], {})


if __name__ == "__main__":
    unittest.main()
