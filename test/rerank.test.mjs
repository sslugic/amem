import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAmemHome, makeGitRepo } from "./helpers.mjs";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const { fromVocab, tokenize, encodePair, normalizeBert } = await import("../dist/wordpiece.js");

const VOCAB = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "hello", ",", "world", "!", "web", "##hook", "##s", "raw", "body", "caf", "##e", "中", "文", "[", "]", ":", ".", "ts", "a", "files"];
const wp = fromVocab(new Map(VOCAB.map((t, i) => [t, i])));
const ids = (s) => s.split(" ").map((t) => VOCAB.indexOf(t));

test("wordpiece: lowercases, strips accents, splits punctuation and word pieces", () => {
  assert.equal(normalizeBert("Café\tWORLD"), "cafe world");
  assert.deepEqual(tokenize(wp, "Hello, World!"), ids("hello , world !"));
  assert.deepEqual(tokenize(wp, "Webhooks raw-body"), [...ids("web ##hook ##s raw"), VOCAB.indexOf("[UNK]"), ...ids("body")]);
  assert.deepEqual(tokenize(wp, "Café"), ids("caf ##e"));
  assert.deepEqual(tokenize(wp, "中文"), ids("中 文"));
  assert.deepEqual(tokenize(wp, "zzz"), [VOCAB.indexOf("[UNK]")]);
});

test("wordpiece: pair encoding adds CLS/SEP, segment ids, and truncates longest first", () => {
  const e = encodePair(wp, "hello", "raw body [files: a.ts]");
  assert.deepEqual(e.inputIds, [2, ...ids("hello"), 3, ...ids("raw body [ files : a . ts ]"), 3]);
  assert.deepEqual(e.typeIds, [0, 0, 0, ...Array(9).fill(1), 1]);
  const t = encodePair(wp, "hello world hello", "raw body raw body raw body", 8);
  assert.equal(t.inputIds.length, 8);
  assert.deepEqual(t.inputIds, [2, ...ids("hello world"), 3, ...ids("raw body raw"), 3]);
});

async function withRepo(fn) {
  await withAmemHome(async () => {
    const dir = makeGitRepo();
    mkdirSync(join(dir, "src", "webhooks"), { recursive: true });
    writeFileSync(join(dir, "src", "webhooks", "stripe.ts"), "export {}\n");
    writeFileSync(join(dir, "src", "billing.ts"), "export {}\n");
    const { detectRepoIdentity } = await import("../dist/repo-identity.js");
    const { upsertRepo, closeDb } = await import("../dist/db.js");
    const { applyProposal } = await import("../dist/proposal.js");
    const repo = upsertRepo(detectRepoIdentity(dir), "claude");
    applyProposal(repo.id, {
      claims: [
        { id: "c.raw", kind: "gotcha", text: "Stripe webhooks must be verified against the raw request body; the JSON parser breaks it.", code_anchors: ["src/webhooks/stripe.ts"] },
        { id: "c.tax", kind: "decision", text: "Invoices round tax per line item, not per invoice total.", code_anchors: ["src/billing.ts"] },
        { id: "c.retry", kind: "constraint", text: "Webhook handlers must be idempotent because Stripe retries delivery.", code_anchors: ["src/webhooks/stripe.ts"] },
      ],
    });
    try {
      await fn({ repo, dir });
    } finally {
      closeDb();
    }
  });
}

test("reranking reorders retrieved memories and lets the prompt hook stay quiet", async () => {
  await withRepo(async ({ repo, dir }) => {
    const { buildContext } = await import("../dist/context.js");
    const { setRerankScorerForTests } = await import("../dist/rerank.js");
    const ids = (q, strict) => buildContext(repo.id, q, { rootPath: dir, strict, includeSkills: false, includePersonal: false }).claims.map((c) => c.id);
    const prev = process.env.AMEM_RERANK;
    try {
      const plain = ids("webhook delivery idempotent retries", false);
      // The model says the raw-body fact is the answer and the rest is noise.
      setRerankScorerForTests((_q, docs) => docs.map((d) => (d.includes("raw request body") ? 4 : -3)));
      process.env.AMEM_RERANK = "1";
      assert.equal(ids("webhook delivery idempotent retries", false)[0], "c.raw", "loose: reordered by the model");
      assert.deepEqual(ids("signature check fails on incoming events", true), ["c.raw"], "strict: only what clears the threshold");
      const reasons = buildContext(repo.id, "signature check", { rootPath: dir, strict: true, includeSkills: false }).claims[0].reasons;
      assert.ok(reasons.some((r) => r.startsWith("rerank:")));

      setRerankScorerForTests((_q, docs) => docs.map(() => -5));
      assert.deepEqual(ids("signature check fails on incoming events", true), [], "nothing relevant: the hook injects nothing");
      assert.ok(ids("signature check fails", false).length > 0, "amem_context still answers");

      setRerankScorerForTests(() => null);
      assert.deepEqual(ids("webhook delivery idempotent retries", false), plain, "a failing model falls back to amem's own ranking");

      process.env.AMEM_RERANK = "0";
      setRerankScorerForTests((_q, docs) => docs.map(() => -5));
      assert.deepEqual(ids("webhook delivery idempotent retries", false), plain, "off means untouched");
    } finally {
      setRerankScorerForTests(null);
      if (prev === undefined) delete process.env.AMEM_RERANK;
      else process.env.AMEM_RERANK = prev;
    }
  });
});

test("rerank policy key, status and pruning of other platforms' runtime binaries", async () => {
  await withAmemHome(async (home) => {
    const { loadPolicy, setUserPolicyBool, clearPolicyCache } = await import("../dist/policy.js");
    const { rerankStatus, pruneRuntime } = await import("../dist/rerank.js");
    delete process.env.AMEM_RERANK;
    clearPolicyCache();
    assert.equal(loadPolicy(true).policy.rerank, false);
    assert.equal(rerankStatus().active, false);
    setUserPolicyBool("rerank", true);
    assert.match(readFileSync(join(home, "policy.toml"), "utf8"), /^rerank = true$/m);
    assert.equal(loadPolicy(true).policy.rerank, true);
    const st = rerankStatus();
    assert.equal(st.enabled, true);
    assert.equal(st.active, false, "enabled but not installed is not active");
    assert.match(st.reason, /not installed/);

    const fake = mkdtempSync(join(tmpdir(), "amem-ort-"));
    const bin = join(fake, "node_modules", "onnxruntime-node", "bin", "napi-v6");
    for (const p of [`${process.platform}/${process.arch}`, `${process.platform}/other-arch`, "otheros/x64"]) {
      mkdirSync(join(bin, p), { recursive: true });
    }
    assert.equal(pruneRuntime(fake), 2);
    assert.ok(existsSync(join(bin, process.platform, process.arch)));
    assert.ok(!existsSync(join(bin, "otheros")));
  });
});

test("amem rerank status reports off by default", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  const out = spawnSync(process.execPath, [CLI, "rerank", "status"], {
    env: { ...process.env, AMEM_HOME: home, AMEM_RERANK: "" },
    encoding: "utf8",
  }).stdout;
  assert.match(out, /^rerank: off \(off \(amem rerank enable\)\)/m);
  assert.match(out, /installed: no/);
});
