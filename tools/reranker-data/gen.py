#!/usr/bin/env python3
"""Training data for an amem reranker: synthetic coding projects, file-anchored facts,
developer-style queries, vague prompts, and hard negatives mined with amem's own search.

    .venv/bin/python gen.py --dry-run --projects 3     # sync API calls, quick review
    .venv/bin/python gen.py --projects 200             # Batch API (50% off), resumable

Every LLM response is cached under cache/; rerunning skips finished work. Output goes to
out/ (JSONL + Parquet, split by project). The amem retrieval benchmark (bench/retrieval.json,
iamem/amem-retrieval-bench) is read only for the leakage check, never used for training.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import anthropic
from anthropic.types.message_create_params import MessageCreateParamsNonStreaming
from anthropic.types.messages.batch_create_params import Request

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
CACHE = HERE / "cache"
OUT = HERE / "out"
BENCH = REPO / "bench" / "retrieval.json"

FACT_MODEL = "claude-sonnet-5-5"
QUERY_MODEL = "claude-haiku-5-5"
PROJECT_MODEL = FACT_MODEL
# $ per 1M tokens (input, output), standard API. Batch API halves both.
PRICES = {"claude-sonnet-5-5": (2.00, 10.00), "claude-haiku-5-5": (0.10, 0.50)}
PROJECTS_PER_CALL = 10

DOMAINS = [
    "B2B SaaS backend (multi-tenant billing and auth)", "mobile app (React Native)", "iOS app (Swift)",
    "Android app (Kotlin)", "data pipeline (Airflow + dbt)", "streaming ingestion (Kafka consumers)",
    "command-line tool (Go)", "command-line tool (Rust)", "infrastructure as code (Terraform modules)",
    "Kubernetes operator", "CI/CD platform tooling", "ML model serving API", "ML training pipeline (PyTorch)",
    "LLM agent service", "browser extension", "game (Unity, C#)", "game server (multiplayer, Node)",
    "fintech ledger service", "payments reconciliation worker", "healthcare scheduling app (HIPAA)",
    "internal admin dashboard (React)", "developer SDK (TypeScript)", "Python library", "search service (Elasticsearch)",
    "real-time chat backend (WebSockets)", "IoT device fleet manager", "embedded firmware (C)",
    "video transcoding pipeline", "analytics event collector", "feature-flag service", "notifications service",
    "identity provider (OAuth/OIDC)", "observability agent", "static site generator", "desktop app (Electron)",
    "geospatial API (PostGIS)", "edtech LMS backend", "logistics routing optimizer", "HR/payroll integration service",
    "legal document processing (OCR)",
]
BANNED_DOMAIN = re.compile(r"e-?commerce|web ?shop|online store|storefront|shopping cart|checkout|retail", re.I)
KINDS = ["constraint", "gotcha", "decision", "howto", "structure"]
VAGUE = [
    "ok go ahead", "sounds good", "continue", "lgtm do it", "yes", "ok", "do it", "go for it", "sure, proceed",
    "keep going", "next", "looks fine", "ship it", "alright", "yep", "carry on", "that works", "perfect, continue",
    "ok thanks", "great, go", "fine by me", "makes sense, do it", "proceed", "cool", "k", "yes please",
    "go on", "sounds right", "approved", "let's do that", "ok next step", "all good", "try again", "hmm ok",
    "do the thing", "same as before", "you decide", "whatever you think", "go", "ty, continue",
]


# ----------------------------------------------------------------------------- client

def api_key() -> str:
    if os.environ.get("ANTHROPIC_API_KEY"):
        return os.environ["ANTHROPIC_API_KEY"]
    try:
        out = subprocess.run(
            ["security", "find-generic-password", "-a", os.environ.get("USER", ""), "-s", "anthropic-api-key-amem", "-w"],
            capture_output=True, text=True, check=True,
        )
        if out.stdout.strip():
            return out.stdout.strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass
    sys.exit("No API key: set ANTHROPIC_API_KEY or store it in the Keychain as anthropic-api-key-amem.")


class Spend:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.tokens: dict[str, list[int]] = {}
        self.dollars = 0.0

    def add(self, model: str, usage, batch: bool) -> None:
        inp = (usage.input_tokens or 0) + (getattr(usage, "cache_creation_input_tokens", 0) or 0) + (getattr(usage, "cache_read_input_tokens", 0) or 0)
        out = usage.output_tokens or 0
        pin, pout = PRICES[model]
        cost = (inp * pin + out * pout) / 1e6 * (0.5 if batch else 1.0)
        with self.lock:
            t = self.tokens.setdefault(model, [0, 0])
            t[0] += inp
            t[1] += out
            self.dollars += cost

    def line(self) -> str:
        parts = [f"{m.split('-')[1]} in {t[0]:,} / out {t[1]:,}" for m, t in self.tokens.items()]
        return f"tokens: {'; '.join(parts) or 'none'} | spent ~${self.dollars:.2f}"


SPEND = Spend()


def schema_obj(props: dict, required: list[str]) -> dict:
    return {"type": "object", "properties": props, "required": required, "additionalProperties": False}


def params(model: str, system: str, user: str, schema: dict, effort: str, max_tokens: int = 16000) -> dict:
    return {
        "model": model,
        "max_tokens": max_tokens,
        "system": system,
        "messages": [{"role": "user", "content": user}],
        "output_config": {"effort": effort, "format": {"type": "json_schema", "schema": schema}},
    }


def parse_message(msg) -> dict | None:
    if msg.stop_reason in ("refusal", "max_tokens"):
        return None
    text = next((b.text for b in msg.content if b.type == "text"), "")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def cache_path(stage: str, key: str) -> Path:
    return CACHE / stage / f"{key}.json"


def cached(stage: str, key: str) -> dict | None:
    p = cache_path(stage, key)
    return json.loads(p.read_text()) if p.exists() else None


def save(stage: str, key: str, data: dict) -> None:
    p = cache_path(stage, key)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, ensure_ascii=False))


def run_stage(client, stage: str, jobs: list[tuple[str, dict]], mode: str, concurrency: int) -> None:
    """jobs: (key, params) for items without a cached result. Results land in cache/<stage>/<key>.json."""
    todo = [(k, p) for k, p in jobs if cached(stage, k) is None]
    if not todo:
        print(f"[{stage}] all {len(jobs)} cached")
        return
    print(f"[{stage}] {len(todo)} to generate ({len(jobs) - len(todo)} cached) via {mode}")
    if mode == "sync":
        def one(k: str, p: dict) -> str:
            for attempt in range(3):
                try:
                    msg = client.messages.create(**p)
                except (anthropic.RateLimitError, anthropic.InternalServerError, anthropic.APIConnectionError) as e:
                    time.sleep(5 * (attempt + 1))
                    last = e
                    continue
                SPEND.add(p["model"], msg.usage, batch=False)
                data = parse_message(msg)
                if data is None:
                    return f"{k}: unusable response ({msg.stop_reason})"
                save(stage, k, data)
                return ""
            return f"{k}: {last}"

        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            futures = [pool.submit(one, k, p) for k, p in todo]
            for i, f in enumerate(as_completed(futures), 1):
                err = f.result()
                if err:
                    print(f"  ! {err}")
                if i % 5 == 0 or i == len(futures):
                    print(f"  {i}/{len(futures)} · {SPEND.line()}")
        return

    # Batch API: one batch per stage run; the id is saved so an interrupted run resumes polling.
    state_file = CACHE / "batches" / f"{stage}.json"
    state = json.loads(state_file.read_text()) if state_file.exists() else {}
    if not state.get("id"):
        reqs = [Request(custom_id=f"{stage}-{k}", params=MessageCreateParamsNonStreaming(**p)) for k, p in todo]
        batch = client.messages.batches.create(requests=reqs)
        state = {"id": batch.id, "models": {f"{stage}-{k}": p["model"] for k, p in todo}}
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(json.dumps(state))
        print(f"  submitted batch {batch.id} ({len(reqs)} requests)")
    while True:
        b = client.messages.batches.retrieve(state["id"])
        c = b.request_counts
        print(f"  batch {b.processing_status}: {c.succeeded} done, {c.processing} running, {c.errored} errored")
        if b.processing_status == "ended":
            break
        time.sleep(30)
    failed = 0
    for r in client.messages.batches.results(state["id"]):
        key = r.custom_id[len(stage) + 1:]
        if r.result.type != "succeeded":
            failed += 1
            continue
        msg = r.result.message
        SPEND.add(state["models"].get(r.custom_id, msg.model), msg.usage, batch=True)
        data = parse_message(msg)
        if data is None:
            failed += 1
            continue
        save(stage, key, data)
    state_file.unlink()
    print(f"  batch results saved ({failed} failed; rerun to retry them) · {SPEND.line()}")


# ----------------------------------------------------------------------------- prompts

PROJECT_SYS = (
    "You invent realistic software projects for a dataset about coding-agent memory. "
    "Each project must feel like a real repository a small team maintains. Never invent "
    "e-commerce, web shops, online stores, carts or checkout systems."
)

FACT_SYS = (
    "You write the durable facts a coding agent would remember about a repository after a few "
    "weeks of work: constraints, gotchas, decisions, how-tos and where things live. Each fact is "
    "one or two sentences, specific and realistic, names the concrete reason, and is anchored to "
    "the file(s) it is about. Example: \"Stripe webhooks must be verified against the raw request "
    "body; the JSON body parser breaks the signature check.\" anchored to src/webhooks/stripe.ts."
)

QUERY_SYS = (
    "You write what developers actually type to a coding agent when a remembered fact would help. "
    "Never reuse the fact's distinctive words: paraphrase, describe the symptom, or ask about the goal "
    "(fact 'Stripe webhooks must be verified against the raw body' -> query 'why does the signature "
    "check keep failing on incoming events?'). Messy queries look like real chat: typos, lowercase, "
    "half sentences, vague references like 'that thing with the webhook'."
)


def project_job(chunk: int, domains: list[str]) -> tuple[str, dict]:
    listing = "\n".join(f"{i + 1}. {d}" for i, d in enumerate(domains))
    user = (
        f"Invent {len(domains)} distinct software projects, one per domain below, in this order.\n{listing}\n\n"
        "For each: a short repo-style name, the domain (copy it), the stack (3-6 items), a one-sentence summary, "
        "and a plausible file tree of 15 to 40 repository-relative file paths (no directories, no leading ./). "
        "Use the conventions of that stack; include config, source, tests and CI files."
    )
    schema = schema_obj({
        "projects": {"type": "array", "items": schema_obj({
            "name": {"type": "string"}, "domain": {"type": "string"},
            "stack": {"type": "array", "items": {"type": "string"}},
            "summary": {"type": "string"},
            "files": {"type": "array", "items": {"type": "string"}},
        }, ["name", "domain", "stack", "summary", "files"])},
    }, ["projects"])
    return f"chunk-{chunk:03d}", params(PROJECT_MODEL, PROJECT_SYS, user, schema, effort="low")


def fact_job(p: dict) -> tuple[str, dict]:
    user = (
        f"Project: {p['name']} ({p['domain']}). Stack: {', '.join(p['stack'])}. {p['summary']}\n\n"
        "File tree:\n" + "\n".join(p["files"]) + "\n\n"
        "Write 30 to 40 facts about this repository. Mix kinds: constraint, gotcha, decision, howto, and a few "
        "structure facts (where a concern lives, which module to extend). Each fact is anchored to 1 or 2 paths "
        "copied exactly from the file tree. Cover many different files; no two facts may say the same thing."
    )
    schema = schema_obj({
        "facts": {"type": "array", "items": schema_obj({
            "kind": {"type": "string", "enum": KINDS},
            "text": {"type": "string"},
            "anchors": {"type": "array", "items": {"type": "string"}},
        }, ["kind", "text", "anchors"])},
    }, ["facts"])
    return p["project_id"], params(FACT_MODEL, FACT_SYS, user, schema, effort="medium")


def avoid_words(f: dict, limit: int = 10) -> list[str]:
    """The fact's distinctive words (and its file names), which queries should not reuse."""
    raw = re.findall(r"[A-Za-z][A-Za-z0-9_.-]+", f["text"]) + [Path(a).stem for a in f["anchors"]]
    seen, out = set(), []
    for w in sorted(raw, key=len, reverse=True):
        lw = w.lower().strip(".-_")
        if len(lw) < 4 or lw in STOP or lw in seen:
            continue
        seen.add(lw)
        out.append(lw)
        if len(out) >= limit:
            break
    return out


def query_job(p: dict, facts: list[dict]) -> tuple[str, dict]:
    listing = "\n".join(
        f"{f['short']}: {f['text']} (files: {', '.join(f['anchors'])}) [avoid: {', '.join(avoid_words(f))}]" for f in facts
    )
    user = (
        f"Project: {p['name']} ({p['domain']}).\nFacts:\n{listing}\n\n"
        "For EVERY fact write exactly 4 queries a developer might send their coding agent when that fact is the answer:\n"
        "1-2. two 'natural' queries that use NONE of the fact's [avoid] words: describe only the symptom the developer "
        "sees, the error, or the goal, the way someone who does not know the fact would ask "
        "('my settings change does nothing after restart' rather than naming the config loader);\n"
        "3. one 'natural' query that may reuse at most one avoid word;\n"
        "4. one 'messy' query (typos, lowercase, half sentence, vague reference).\n"
        "Every query must still be clearly answered by its fact. "
        "Then add 6 to 10 extra queries whose answer needs two facts together; list both fact ids. "
        "fact_ids uses the ids shown (F01, F02, ...)."
    )
    schema = schema_obj({
        "queries": {"type": "array", "items": schema_obj({
            "text": {"type": "string"},
            "type": {"type": "string", "enum": ["natural", "messy"]},
            "fact_ids": {"type": "array", "items": {"type": "string"}},
        }, ["text", "type", "fact_ids"])},
    }, ["queries"])
    return p["project_id"], params(QUERY_MODEL, QUERY_SYS, user, schema, effort="low")


# ----------------------------------------------------------------------------- text utils

STOP = set("""a an the and or but if then so to of in on at for from by with without into onto over under is are was were be
been being it its this that these those there here what which who whom whose why how when where do does did done doing
can could should would will shall may might must not no yes i you we they he she me my our your their them us
about again just only also very too more most some any all each other such own same than up down out off once
get got make made use used using need needs needed want wants keep keeps still ever never always""".split())
# Generic developer words: sharing them with a fact does not count as reusing its key words.
STOP |= set("""new data error errors run runs running app test tests testing after before first last return returns fail
fails failing failed work works working file files code change changes changed add added adding set setting thing things
way right wrong issue problem fix fixed broken break breaks something anything everything time thing""".split())


def words(text: str) -> set[str]:
    out = set()
    for w in re.findall(r"[a-z0-9]+", text.lower()):
        if len(w) < 3 or w in STOP:
            continue
        for suf in ("ing", "ed", "es", "s"):
            if len(w) > len(suf) + 3 and w.endswith(suf):
                w = w[: -len(suf)]
                break
        out.add(w)
    return out


def jaccard(a: set[str], b: set[str]) -> float:
    return len(a & b) / len(a | b) if a and b else 0.0


def norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", " ", text.lower())).strip()


# ----------------------------------------------------------------------------- pipeline

def build_projects(client, n: int, mode: str, concurrency: int, seed: int) -> list[dict]:
    rng = random.Random(seed)
    pool = DOMAINS[:]
    domains = []
    while len(domains) < n:
        rng.shuffle(pool)
        domains.extend(pool)
    domains = domains[:n]
    chunks = [domains[i: i + PROJECTS_PER_CALL] for i in range(0, n, PROJECTS_PER_CALL)]
    run_stage(client, "projects", [project_job(i, c) for i, c in enumerate(chunks)], mode, concurrency)
    projects = []
    for i, chunk in enumerate(chunks):
        data = cached("projects", f"chunk-{i:03d}") or {"projects": []}
        for j, p in enumerate(data["projects"][: len(chunk)]):
            idx = i * PROJECTS_PER_CALL + j
            files = sorted({f.strip().lstrip("./") for f in p.get("files", []) if f.strip() and not f.endswith("/")})
            if BANNED_DOMAIN.search(f"{p.get('name', '')} {p.get('summary', '')}") or not (12 <= len(files) <= 45):
                continue
            projects.append({"project_id": f"p{idx:04d}", "name": p["name"], "domain": chunk[j],
                             "stack": p["stack"], "summary": p["summary"], "files": files})
    return projects


def build_facts(client, projects: list[dict], mode: str, concurrency: int) -> dict[str, list[dict]]:
    run_stage(client, "facts", [fact_job(p) for p in projects], mode, concurrency)
    out: dict[str, list[dict]] = {}
    for p in projects:
        data = cached("facts", p["project_id"])
        if not data:
            continue
        files = set(p["files"])
        facts, seen = [], []
        for f in data["facts"]:
            anchors = [a for a in f["anchors"] if a in files][:2]
            text = f["text"].strip()
            ws = words(text)
            if not anchors or not text or any(jaccard(ws, s) >= 0.8 for s in seen):
                continue
            seen.append(ws)
            n = len(facts) + 1
            facts.append({"fact_id": f"{p['project_id']}-f{n:02d}", "short": f"F{n:02d}", "project_id": p["project_id"],
                          "kind": f["kind"], "text": text, "anchors": anchors})
        if len(facts) >= 15:
            out[p["project_id"]] = facts
    return out


def build_queries(client, projects: list[dict], facts: dict, mode: str, concurrency: int, rng: random.Random) -> dict[str, list[dict]]:
    with_facts = [p for p in projects if p["project_id"] in facts]
    run_stage(client, "queries", [query_job(p, facts[p["project_id"]]) for p in with_facts], mode, concurrency)
    out: dict[str, list[dict]] = {}
    for p in with_facts:
        pid = p["project_id"]
        by_short = {f["short"]: f["fact_id"] for f in facts[pid]}
        data = cached("queries", pid) or {"queries": []}
        rows, seen = [], set()
        for q in data["queries"]:
            ids = sorted({by_short[s] for s in q["fact_ids"] if s in by_short})
            key = norm(q["text"])
            if not ids or not key or key in seen:
                continue
            seen.add(key)
            rows.append({"query": q["text"].strip(), "query_type": q["type"], "positives": ids})
        for v in rng.sample(VAGUE, 8):
            rows.append({"query": v, "query_type": "vague", "positives": []})
        for i, r in enumerate(rows):
            r["qid"] = f"{pid}-q{i:03d}"
        out[pid] = rows
    return out


def leakage_filter(facts: dict, queries: dict) -> dict:
    bench = json.loads(BENCH.read_text())
    texts = [m["text"] for m in bench["memories"]] + [q["q"] for q in bench["queries"] if q.get("expect")]
    bench_sets = [words(t) for t in texts]
    bench_norm = {norm(t) for t in texts}

    def leaks(t: str) -> bool:
        ws = words(t)
        return norm(t) in bench_norm or (len(ws) >= 4 and any(jaccard(ws, b) >= 0.6 for b in bench_sets))

    dropped_f = dropped_q = 0
    for pid in list(facts):
        bad = {f["fact_id"] for f in facts[pid] if leaks(f["text"])}
        dropped_f += len(bad)
        facts[pid] = [f for f in facts[pid] if f["fact_id"] not in bad]
        keep = []
        for q in queries.get(pid, []):
            if q["query_type"] != "vague" and (leaks(q["query"]) or any(i in bad for i in q["positives"])):
                dropped_q += 1
                continue
            keep.append(q)
        queries[pid] = keep
    return {"facts_dropped": dropped_f, "queries_dropped": dropped_q, "threshold": "jaccard>=0.6 or exact"}


def mine(facts: dict, queries: dict) -> dict[str, dict]:
    OUT.mkdir(parents=True, exist_ok=True)
    src, dst = OUT / "_mine_in.jsonl", OUT / "_mine_out.jsonl"
    with src.open("w") as fh:
        for pid, fs in facts.items():
            fh.write(json.dumps({"project_id": pid, "facts": fs,
                                 "queries": [{"qid": q["qid"], "query": q["query"]} for q in queries[pid]]}) + "\n")
    subprocess.run(["node", str(HERE / "mine.mjs"), str(src), str(dst)], check=True)
    ranked = {}
    for line in dst.read_text().splitlines():
        r = json.loads(line)
        ranked[r["qid"]] = r
    src.unlink()
    dst.unlink()
    return ranked


def assemble(facts: dict, queries: dict, ranked: dict, rng: random.Random) -> dict[str, list[dict]]:
    rows_by_project = {}
    for pid, qs in queries.items():
        by_id = {f["fact_id"]: f for f in facts[pid]}
        rows = []
        for q in qs:
            pos = [i for i in q["positives"] if i in by_id]
            if q["query_type"] != "vague" and not pos:
                continue
            loose = ranked.get(q["qid"], {}).get("loose", [])
            hard = [i for i in loose if i not in pos and i in by_id][:7]
            pool = [i for i in by_id if i not in pos and i not in hard]
            rand = rng.sample(pool, min(3, len(pool)))
            cand = ([(i, 1, "positive") for i in pos] + [(i, 0, "hard") for i in hard] + [(i, 0, "random") for i in rand])
            rows.append({
                "project_id": pid, "query": q["query"], "query_type": q["query_type"], "positives": pos,
                "candidates": [{"fact_id": i, "text": by_id[i]["text"], "anchors": by_id[i]["anchors"], "label": lab, "source": src}
                               for i, lab, src in cand],
                "_strict": ranked.get(q["qid"], {}).get("strict", []), "_loose": loose,
            })
        rows_by_project[pid] = rows
    return rows_by_project


def split_projects(pids: list[str], seed: int) -> dict[str, str]:
    order = sorted(pids)
    random.Random(seed).shuffle(order)
    n = len(order)
    n_test = max(1, round(n * 0.05)) if n >= 3 else 0
    n_val = max(1, round(n * 0.05)) if n >= 3 else 0
    split = {}
    for i, pid in enumerate(order):
        split[pid] = "test" if i < n_test else "validation" if i < n_test + n_val else "train"
    return split


def score(rows: list[dict]) -> dict:
    spec = [r for r in rows if r["query_type"] != "vague"]
    vague = [r for r in rows if r["query_type"] == "vague"]
    out = {"specific_queries": len(spec), "vague_prompts": len(vague)}
    for key, name in (("_strict", "prompt_hook"), ("_loose", "amem_context")):
        if spec:
            out[f"{name}_top1"] = sum(1 for r in spec if r[key][:1] and r[key][0] in r["positives"]) / len(spec)
            out[f"{name}_top3"] = sum(1 for r in spec if any(i in r["positives"] for i in r[key][:3])) / len(spec)
    if vague:
        out["prompt_hook_vague_rejected"] = sum(1 for r in vague if not r["_strict"]) / len(vague)
    return out


def write_outputs(projects: list[dict], facts: dict, rows_by_project: dict, split: dict, leak: dict) -> dict:
    import pyarrow as pa
    import pyarrow.parquet as pq

    OUT.mkdir(parents=True, exist_ok=True)
    by_split = {"train": [], "validation": [], "test": []}
    for pid, rows in rows_by_project.items():
        by_split[split[pid]].extend(rows)
    for name, rows in by_split.items():
        clean = [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows]
        with (OUT / f"{name}.jsonl").open("w") as fh:
            for r in clean:
                fh.write(json.dumps(r, ensure_ascii=False) + "\n")
        if clean:
            pq.write_table(pa.Table.from_pylist(clean), OUT / f"{name}.parquet")
    with (OUT / "facts.jsonl").open("w") as fh:
        for fs in facts.values():
            for f in fs:
                fh.write(json.dumps({k: v for k, v in f.items() if k != "short"}, ensure_ascii=False) + "\n")
    kept = {p["project_id"] for p in projects if p["project_id"] in rows_by_project}
    with (OUT / "projects.jsonl").open("w") as fh:
        for p in projects:
            if p["project_id"] in kept:
                fh.write(json.dumps({**p, "split": split[p["project_id"]]}, ensure_ascii=False) + "\n")

    all_rows = [r for rows in rows_by_project.values() for r in rows]
    natural = [r for r in all_rows if r["query_type"] == "natural"]
    by_id = {f["fact_id"]: f for fs in facts.values() for f in fs}
    zero = sum(1 for r in natural if not any(words(r["query"]) & words(by_id[i]["text"]) for i in r["positives"]))
    report = {
        "projects": len(kept), "facts": sum(len(facts[p]) for p in kept),
        "queries": len(all_rows),
        "query_types": {t: sum(1 for r in all_rows if r["query_type"] == t) for t in ("natural", "messy", "vague")},
        "multi_positive_queries": sum(1 for r in all_rows if len(r["positives"]) > 1),
        "avg_candidates": round(sum(len(r["candidates"]) for r in all_rows) / max(1, len(all_rows)), 2),
        "avg_hard_negatives": round(sum(sum(c["source"] == "hard" for c in r["candidates"]) for r in all_rows) / max(1, len(all_rows)), 2),
        "natural_zero_overlap_fraction": round(zero / max(1, len(natural)), 3),
        "splits": {s: {"projects": sum(1 for p in kept if split[p] == s), "rows": len(rs)} for s, rs in by_split.items()},
        "leakage_vs_amem_retrieval_bench": leak,
        "baseline_test": score(by_split["test"]),
        "baseline_all": score(all_rows),
        "models": {"projects": PROJECT_MODEL, "facts": FACT_MODEL, "queries": QUERY_MODEL},
    }
    (OUT / "report.json").write_text(json.dumps(report, indent=2))
    return report


def estimate(n_projects: int, batch: bool) -> float:
    """Rough $ for n projects, from cached usage when a dry run exists, else conservative defaults."""
    per = {"projects": (PROJECT_MODEL, 1500 / PROJECTS_PER_CALL, 9000 / PROJECTS_PER_CALL),
           "facts": (FACT_MODEL, 1500, 9000), "queries": (QUERY_MODEL, 3500, 9000)}
    total = 0.0
    for model, tin, tout in per.values():
        pin, pout = PRICES[model]
        total += n_projects * (tin * pin + tout * pout) / 1e6
    return total * (0.5 if batch else 1.0)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--projects", type=int, default=200)
    ap.add_argument("--dry-run", action="store_true", help="sync API calls (no batch), for a quick review")
    ap.add_argument("--mode", choices=["sync", "batch"], help="default: sync for --dry-run, batch otherwise")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--budget", type=float, default=30.0, help="stop before spending more than this estimate ($)")
    ap.add_argument("--yes", action="store_true", help="run even if the estimate is over --budget")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    mode = args.mode or ("sync" if args.dry_run else "batch")

    est = estimate(args.projects, batch=mode == "batch")
    print(f"Plan: {args.projects} projects via {mode} · facts {FACT_MODEL} · queries {QUERY_MODEL} · estimate ~${est:.2f}")
    if est > args.budget and not args.yes:
        sys.exit(f"Estimate ${est:.2f} is over the ${args.budget:.0f} budget. Rerun with --yes to proceed.")

    client = anthropic.Anthropic(api_key=api_key(), max_retries=4)
    rng = random.Random(args.seed)
    projects = build_projects(client, args.projects, mode, args.concurrency, args.seed)
    print(f"projects usable: {len(projects)}")
    facts = build_facts(client, projects, mode, args.concurrency)
    print(f"projects with facts: {len(facts)} · facts: {sum(len(v) for v in facts.values())}")
    queries = build_queries(client, projects, facts, mode, args.concurrency, rng)
    leak = leakage_filter(facts, queries)
    ranked = mine(facts, queries)
    rows = assemble(facts, queries, ranked, rng)
    split = split_projects(list(rows), args.seed)
    report = write_outputs(projects, facts, rows, split, leak)
    print("\n" + json.dumps(report, indent=2))
    print(f"\n{SPEND.line()}")
    print(f"Wrote {OUT}")


if __name__ == "__main__":
    main()
