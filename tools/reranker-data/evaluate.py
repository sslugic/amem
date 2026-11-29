#!/usr/bin/env python3
"""Measure a trained reranker the way amem would use it: rescore amem's own top-20.

For every query, amem's real retrieval (amem_context, top 20, via mine.mjs) produces the
candidate list; the reranker reorders it. A query counts as a hit only if a correct fact is
in that list and ends up first (top-1) or in the first three (top-3). That is stricter and
more honest than scoring the dataset's prepared candidates, which always contain a positive.

Scored on: the test split (10 unseen projects) and the hand-written amem retrieval benchmark
(bench/retrieval.json, never used for training). A score threshold for "say nothing" is picked
on the validation split and reported for vague prompts.

    .venv/bin/python evaluate.py --model models/amem-reranker-minilm
"""
from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
from collections import defaultdict
from pathlib import Path

import numpy as np
import torch
from sentence_transformers.cross_encoder import CrossEncoder

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"
BENCH = HERE.parent.parent / "bench" / "retrieval.json"


def doc(text: str, anchors: list[str]) -> str:
    return f"{text} [files: {', '.join(anchors)}]" if anchors else text


def split_cases(split: str) -> tuple[list[dict], dict]:
    facts = defaultdict(list)
    for l in (OUT / "facts.jsonl").open():
        f = json.loads(l)
        facts[f["project_id"]].append(f)
    rows = [json.loads(l) for l in (OUT / f"{split}.jsonl").open()]
    cases, projects = [], {}
    for i, r in enumerate(rows):
        pid = r["project_id"]
        projects[pid] = facts[pid]
        cases.append({"qid": f"{split}-{i}", "project_id": pid, "query": r["query"], "positives": r["positives"]})
    return cases, projects


def bench_cases() -> tuple[list[dict], dict]:
    data = json.loads(BENCH.read_text())
    facts = [{"fact_id": m["id"], "project_id": "bench", "kind": m["kind"], "text": m["text"], "anchors": m["anchors"] or ["README.md"]}
             for m in data["memories"]]
    cases = [{"qid": f"bench-{i}", "project_id": "bench", "query": q["q"], "positives": q["expect"]} for i, q in enumerate(data["queries"])]
    return cases, {"bench": facts}


def amem_rankings(cases: list[dict], projects: dict) -> dict:
    by_project = defaultdict(list)
    for c in cases:
        by_project[c["project_id"]].append({"qid": c["qid"], "query": c["query"]})
    with tempfile.TemporaryDirectory() as tmp:
        src, dst = Path(tmp) / "in.jsonl", Path(tmp) / "out.jsonl"
        with src.open("w") as fh:
            for pid, qs in by_project.items():
                fh.write(json.dumps({"project_id": pid, "facts": projects[pid], "queries": qs}) + "\n")
        subprocess.run(["node", str(HERE / "mine.mjs"), str(src), str(dst)], check=True, capture_output=True)
        return {json.loads(l)["qid"]: json.loads(l) for l in dst.read_text().splitlines()}


def score_all(model: CrossEncoder, cases: list[dict], projects: dict, ranked: dict) -> None:
    by_id = {f["fact_id"]: f for fs in projects.values() for f in fs}
    pairs, index = [], []
    for c in cases:
        cand = ranked[c["qid"]]["loose"]
        c["amem"] = cand
        c["strict"] = ranked[c["qid"]]["strict"]
        for fid in cand:
            pairs.append((c["query"], doc(by_id[fid]["text"], by_id[fid]["anchors"])))
            index.append((c, fid))
    scores = model.predict(pairs, batch_size=128, show_progress_bar=False) if pairs else []
    for c in cases:
        c["scores"] = {}
    for (c, fid), s in zip(index, scores):
        c["scores"][fid] = float(s)
    for c in cases:
        c["reranked"] = sorted(c["amem"], key=lambda f: -c["scores"][f])
        c["top_score"] = max(c["scores"].values()) if c["scores"] else float("-inf")


def metrics(cases: list[dict], threshold: float | None = None) -> dict:
    spec = [c for c in cases if c["positives"]]
    vague = [c for c in cases if not c["positives"]]
    hit = lambda lst, c, k: any(f in c["positives"] for f in lst[:k])
    m = {
        "queries": len(spec),
        "amem_recall_at_20": np.mean([hit(c["amem"], c, 20) for c in spec]),
        "amem_context_top1": np.mean([hit(c["amem"], c, 1) for c in spec]),
        "amem_context_top3": np.mean([hit(c["amem"], c, 3) for c in spec]),
        "prompt_hook_top1": np.mean([hit(c["strict"], c, 1) for c in spec]),
        "prompt_hook_top3": np.mean([hit(c["strict"], c, 3) for c in spec]),
        "reranked_top1": np.mean([hit(c["reranked"], c, 1) for c in spec]),
        "reranked_top3": np.mean([hit(c["reranked"], c, 3) for c in spec]),
    }
    if vague:
        m["vague_prompts"] = len(vague)
        m["prompt_hook_vague_rejected"] = np.mean([not c["strict"] for c in vague])
        if threshold is not None:
            m["reranker_vague_rejected"] = np.mean([c["top_score"] < threshold for c in vague])
    if threshold is not None:
        m["reranked_top1_with_threshold"] = np.mean([hit(c["reranked"], c, 1) and c["top_score"] >= threshold for c in spec])
    return {k: (round(float(v), 4) if isinstance(v, (float, np.floating)) else v) for k, v in m.items()}


def pick_threshold(cases: list[dict]) -> float:
    """Highest threshold that keeps 97% of correct top-1 answers; rejects as many vague prompts as that allows."""
    good = sorted(c["top_score"] for c in cases if c["positives"] and c["reranked"][:1] and c["reranked"][0] in c["positives"])
    return float(good[int(len(good) * 0.03)]) if good else 0.0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=str(HERE / "models" / "amem-reranker-minilm"))
    args = ap.parse_args()
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = CrossEncoder(args.model, device=device)

    results = {}
    val_cases, val_projects = split_cases("validation")
    score_all(model, val_cases, val_projects, amem_rankings(val_cases, val_projects))
    threshold = pick_threshold(val_cases)
    results["threshold_from_validation"] = round(threshold, 4)
    for name, (cases, projects) in {"test": split_cases("test"), "benchmark": bench_cases()}.items():
        score_all(model, cases, projects, amem_rankings(cases, projects))
        results[name] = metrics(cases, threshold)
    print(json.dumps(results, indent=2))
    (Path(args.model) / "eval.json").write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
