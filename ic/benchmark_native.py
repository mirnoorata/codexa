"""Compare native Codexa builds against the same frozen Codexa checkout."""
import argparse
from collections import Counter, defaultdict
import json
import math
from pathlib import Path
import random
import statistics
import subprocess
import time


WORKLOADS = [
    ("search", "--query", "createRetrievalQueryMatcher"),
    ("search", "--query", "absentSearchTermXyz"),
    ("brief", "--task", "Improve dependency graph traversal and test selection", "--no-snippets"),
    ("impact", "--file", "src/retrieval.ts", "--depth", "1"),
    ("status",),
    ("index",),
]


def invoke(binary, root, args):
    return subprocess.check_output([binary, args[0], ".", "--json", *args[1:]],
                                   cwd=root, env={"PATH": ""}, timeout=30)


def measure(binaries, root, runs):
    for command in WORKLOADS:
        timings = [[] for _ in binaries]
        outputs = [None] * len(binaries)
        for i in range(runs + 1):
            order = range(len(binaries))
            for j in (reversed(order) if i % 2 else order):
                start = time.monotonic_ns()
                raw = invoke(binaries[j], root, command)
                elapsed = (time.monotonic_ns() - start) / 1e6
                if i:
                    if outputs[j] != raw:
                        raise RuntimeError(f"unstable output for {command[0]}")
                    timings[j].append(elapsed)
                else:
                    outputs[j] = raw
        data = [json.loads(raw) for raw in outputs]
        print(json.dumps(dict(command=command, files=[d["files"] for d in data],
                              sameResults=data[0]["results"] == data[-1]["results"],
                              medians=[round(statistics.median(t), 3) for t in timings],
                              p95=[round(sorted(t)[math.ceil(runs * .95)-1], 3) for t in timings])))


def quality(binary, root, reference):
    # A trusted, frozen legacy index supplies names and import edges. Literal
    # occurrence counts and result files come directly from source bytes.
    data = json.loads(reference.read_text())
    files = {}
    for entry in data["files"]:
        p = (root / entry["path"]).resolve()
        if not p.is_relative_to(root):
            raise ValueError("index entry outside fixture")
        files[entry["path"]] = p.read_bytes()
    names = defaultdict(set)
    for item in data["symbols"]:
        name = item["name"]
        if (item["kind"] == "function" and name.isidentifier() and len(name) >= 10
                and item["path"].startswith("src/")):
            names[name].add(item["path"])
    pool = sorted(name for name, paths in names.items() if len(paths) == 1)
    queries = random.Random(573902).sample(pool, min(len(pool), 500))
    exact = sets = first = five = 0
    for key in queries:
        result = json.loads(invoke(binary, root, ("search", "--query", key, "--limit", "1000")))
        found = [row["path"] for row in result["results"]]
        literal = key.encode()
        expected = {path: s.count(literal) for path, s in files.items() if literal in s}
        sets += set(found) == expected.keys()
        exact += result["occurrences"] == sum(expected.values())
        first += bool(names[key].intersection(found[:1]))
        five += bool(names[key].intersection(found[:5]))
    sources = {p for p in files if p.endswith((".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs"))}
    prior = {(e["path"], e["resolvedPath"]) for e in data["imports"]
             if e["path"] in sources and e.get("resolvedPath") in sources}
    current = set()
    for path in sorted(sources):
        req = ("callees", "--file", path, "--limit", "1000")
        found = json.loads(invoke(binary, root, req))["results"]
        current.update((path, row["path"]) for row in found if row["path"] in sources)
    print(json.dumps(dict(queries=len(queries), fileSets=sets, counts=exact, top1=first,
                          top5=five, sources=len(sources), commonEdges=len(prior & current),
                          missingEdges=len(prior-current), extraEdges=len(current-prior))))


def compare_semantics(binary, root, reference, samples):
    """Compare unique functions and call locations to a trusted index."""
    data = json.loads(reference.read_text())
    counts = Counter(sym["name"] for sym in data["symbols"])
    pool = [sym for sym in data["symbols"]
            if sym["kind"] == "function" and sym["language"] == "typescript"
            and sym["qualifiedName"] == sym["name"]
            and sym["name"].isidentifier() and counts[sym["name"]] == 1]
    calls = defaultdict(set)
    for edge in data["graphEdges"]:
        if edge["edgeKind"] == "CALLS" and "range" in edge:
            calls[edge["toId"]].add((edge["fromPath"], edge["range"]["startByte"]))
    cases = random.Random(9325).sample(pool, min(samples, len(pool)))
    metrics = Counter(dict(eligible=len(pool), queried=len(cases), rejected=0, truncated=0))
    for symbol in cases:
        try:
            reply = json.loads(invoke(binary, root, ("explain", "--symbol", symbol["name"],
                                                     "--limit", "1000")))
        except subprocess.CalledProcessError as exc:
            if exc.returncode != 2:
                raise
            metrics["rejected"] += 1
            reply = {}
        metrics["truncated"] += bool(reply.get("semanticAnalysis", {}).get("truncated"))
        current = reply.get("symbol", {})
        for key in ("path", "range", "id"):
            metrics[key] += current.get(key) == symbol[key]
        expected = calls[symbol["id"]]
        actual = {(call["fromPath"], call["range"]["startByte"]) for call in reply.get("callers", [])}
        metrics["expectedCalls"] += len(expected)
        metrics["commonCalls"] += len(expected & actual)
        metrics["extraCalls"] += len(actual - expected)
        metrics["missingCalls"] += len(expected - actual)
    print(json.dumps(metrics))


def warm_measure(binaries, root, runs):
    """Alternate long-lived stdio servers and require byte-identical results."""
    import contextlib
    import select
    cases = [
        ("impact", {"file": "src/retrieval.ts", "depth": 1}),
        ("search", {"query": "absentSearchTermXyz"}),
        ("search", {"query": "createRetrievalQueryMatcher"}),
        ("task_brief", {"task": WORKLOADS[2][2]}),
    ]
    for name, arguments in cases:
        request = json.dumps(dict(jsonrpc="2.0", id=1, method="tools/call",
                                  params=dict(name=name, arguments=arguments))).encode() + b"\n"
        timings = [[] for _ in binaries]
        expected = None
        with contextlib.ExitStack() as stack:
            servers = []
            for binary in binaries:
                help_text = subprocess.check_output([binary, "serve", "--help"], env={"PATH": ""})
                profile = ["--tools", "full"] if b"--tools" in help_text else []
                server = stack.enter_context(subprocess.Popen(
                    [binary, "serve", ".", *profile], cwd=root, env={"PATH": ""},
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE))
                stack.callback(server.terminate)
                servers.append(server)
            for i in range(runs + 2):
                order = range(len(servers))
                for j in (reversed(order) if i % 2 else order):
                    server = servers[j]
                    start = time.monotonic_ns()
                    server.stdin.write(request)
                    server.stdin.flush()
                    if not select.select([server.stdout], [], [], 30)[0]:
                        raise TimeoutError(name)
                    body = server.stdout.readline()
                    elapsed = (time.monotonic_ns() - start) / 1e6
                    reply = json.loads(body)
                    if "result" not in reply or reply["result"].get("isError"):
                        raise ValueError(reply)
                    # Compare the complete legacy envelope, checking new metadata separately.
                    data = reply["result"].pop("structuredContent", None)
                    if data is not None:
                        payload = data["data"]
                        if payload["delivery"]["effectiveFormat"] != "detailed":
                            raise ValueError(f"unexpected truncation for {name}")
                        if "text" in payload and payload["text"] != reply["result"]["content"][0]["text"]:
                            raise ValueError(f"inconsistent structured response for {name}")
                    if expected is not None and expected != reply:
                        raise ValueError(f"mismatched warm result for {name}")
                    expected = reply
                    if i >= 2:
                        timings[j].append(elapsed)
        print(json.dumps(dict(tool=name, arguments=arguments, sameResults=True,
                              medians=[round(statistics.median(t), 3) for t in timings],
                              p95=[round(sorted(t)[math.ceil(.95 * len(t))-1], 3) for t in timings])))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path)
    parser.add_argument("--binary", type=Path, default=Path("ic/build/codexa-ic"))
    parser.add_argument("--before", type=Path)
    parser.add_argument("--index", type=Path, help="optional trusted legacy index for this fixture")
    parser.add_argument("--symbols", type=int, help="compare up to N unique TypeScript functions and exit")
    parser.add_argument("--mcp", action="store_true", help="also measure warm stdio tool calls")
    parser.add_argument("--runs", type=int, default=31)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    binaries = [args.binary.resolve()]
    if args.before:
        binaries.insert(0, args.before.resolve())
    if args.symbols is not None:
        if args.symbols < 1 or not args.index:
            parser.error("--symbols needs a positive sample size and --index")
        for binary in binaries:
            compare_semantics(binary, args.repo.resolve(), args.index, args.symbols)
        raise SystemExit(0)
    measure(binaries, args.repo.resolve(), args.runs)
    if args.mcp:
        warm_measure(binaries, args.repo.resolve(), args.runs)
    if args.index:
        for binary in binaries:
            quality(binary, args.repo.resolve(), args.index)
