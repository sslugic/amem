#!/usr/bin/env python3
"""Fine-tune a small cross-encoder reranker on iamem/amem-memory-queries (local out/ files).

    .venv/bin/python train.py                 # MiniLM-L6, 1 epoch, saves models/amem-reranker-minilm
    .venv/bin/python train.py --max-rows 2000 # quick smoke run

Pairs are (query, fact text + its files) with label 1 for a correct fact, 0 otherwise.
Vague prompts contribute only negatives, which teaches the model to score them low.
"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path

import torch
from datasets import Dataset
from sentence_transformers.cross_encoder import (
    CrossEncoder,
    CrossEncoderTrainer,
    CrossEncoderTrainingArguments,
)
from sentence_transformers.cross_encoder.losses import BinaryCrossEntropyLoss

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"
MODELS = HERE / "models"
BASE = "cross-encoder/ms-marco-MiniLM-L6-v2"


def doc(text: str, anchors: list[str]) -> str:
    return f"{text} [files: {', '.join(anchors)}]" if anchors else text


def pairs(split: str, max_rows: int | None, seed: int) -> Dataset:
    rows = [json.loads(l) for l in (OUT / f"{split}.jsonl").open()]
    if max_rows:
        random.Random(seed).shuffle(rows)
        rows = rows[:max_rows]
    q, d, y = [], [], []
    for r in rows:
        for c in r["candidates"]:
            q.append(r["query"])
            d.append(doc(c["text"], c["anchors"]))
            y.append(float(c["label"]))
    return Dataset.from_dict({"query": q, "document": d, "label": y})


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default=BASE)
    ap.add_argument("--epochs", type=float, default=1.0)
    ap.add_argument("--batch", type=int, default=64)
    ap.add_argument("--lr", type=float, default=2e-5)
    ap.add_argument("--max-rows", type=int)
    ap.add_argument("--name", default="amem-reranker-minilm")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()

    train = pairs("train", args.max_rows, args.seed)
    val = pairs("validation", args.max_rows and max(200, args.max_rows // 10), args.seed)
    pos = sum(train["label"])
    print(f"train pairs {len(train):,} ({int(pos):,} positive) · validation pairs {len(val):,}")

    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    model = CrossEncoder(args.base, num_labels=1, max_length=256, device=device)
    # Positives are ~1 in 10 pairs; weight them so the model doesn't learn to say "no" to everything.
    loss = BinaryCrossEntropyLoss(model, pos_weight=torch.tensor((len(train) - pos) / max(pos, 1)))
    out_dir = MODELS / args.name
    targs = CrossEncoderTrainingArguments(
        output_dir=str(out_dir / "checkpoints"),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch,
        per_device_eval_batch_size=args.batch * 2,
        learning_rate=args.lr,
        warmup_steps=int(0.1 * len(train) / args.batch * args.epochs),
        eval_strategy="steps",
        eval_steps=500,
        save_strategy="no",
        logging_steps=100,
        seed=args.seed,
        report_to=[],
        dataloader_drop_last=False,
    )
    trainer = CrossEncoderTrainer(model=model, args=targs, train_dataset=train, eval_dataset=val, loss=loss)
    trainer.train()
    model.save_pretrained(str(out_dir))
    print(f"saved {out_dir}")


if __name__ == "__main__":
    main()
