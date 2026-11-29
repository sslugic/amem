# Reranker training data

Generates [iamem/amem-memory-queries](https://huggingface.co/datasets/iamem/amem-memory-queries): synthetic coding projects, file-anchored facts, developer-style queries, vague prompts, and hard negatives mined with amem's own retrieval. Offline tooling, not part of the npm package.

- `gen.py`: the pipeline. Projects and facts come from Claude Sonnet 5.5, queries from Claude Haiku 5.5. Every response is cached under `cache/`, so reruns skip finished work.
- `mine.mjs`: loads each project into a throwaway amem store and runs every query through the same retrieval the CI benchmark uses (`npm run bench`). Needs `npm run build` first.

```bash
python3.12 -m venv .venv && .venv/bin/pip install anthropic pyarrow
npm run build                                   # from the repo root
.venv/bin/python gen.py --dry-run --projects 3  # sync calls, cents
.venv/bin/python gen.py --projects 200          # Batch API (50% off), ~$5, resumable
```

The API key comes from `ANTHROPIC_API_KEY`, or from the macOS Keychain item `anthropic-api-key-amem`. A run stops before starting if its estimate is over `--budget` (default $30).

Output in `out/`: `train`/`validation`/`test` as JSONL and Parquet (split by project), `facts.jsonl`, `projects.jsonl` and `report.json` with the quality checks and amem's baseline on the test split. `bench/retrieval.json` is read only for the leakage check and is never used for training. `cache/`, `out/` and `.venv/` stay out of git.

## Training and evaluating the reranker

```bash
.venv/bin/pip install torch sentence-transformers datasets accelerate
.venv/bin/python train.py                    # fine-tunes cross-encoder/ms-marco-MiniLM-L6-v2, ~13 min on Apple silicon
.venv/bin/python evaluate.py --model models/amem-reranker-minilm
```

`evaluate.py` scores the model the way amem would use it: it rescores amem's own top-20 for each query (from `mine.mjs`), on the test split and on the hand-written benchmark, and picks a "say nothing" score threshold on the validation split. Models are written to `models/` (gitignored).
