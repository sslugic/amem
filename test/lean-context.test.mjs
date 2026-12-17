import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAmemHome, makeGitRepo } from "./helpers.mjs";

function transcript(lines) {
  const dir = mkdtempSync(join(tmpdir(), "amem-tx-"));
  const path = join(dir, "t.jsonl");
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { path, dir };
}

const header = (entrypoint) => ({ type: "user", entrypoint, sessionId: "x", timestamp: "2026-12-17T10:00:00Z", message: { role: "user", content: "hi" } });
const assistant = (id, usage, model = "claude-test") => ({ type: "assistant", message: { id, model, usage } });

async function seedRepo() {
  const { upsertRepo } = await import("../dist/db.js");
  const { applyProposal } = await import("../dist/proposal.js");
  const { detectRepoIdentity } = await import("../dist/repo-identity.js");
  const repoDir = makeGitRepo();
  const repo = upsertRepo(detectRepoIdentity(repoDir), "claude");
  applyProposal(repo.id, {
    claims: [
      { id: "claim.deploy", kind: "structure", text: "Deploys run from deploy.yml through App Runner after CI passes", code_anchors: ["README.md"] },
      { id: "claim.flake", kind: "gotcha", text: "KYCLINK-07 flakes because expect.poll hides the real error; use the plain loop", code_anchors: ["src/api.ts"] },
    ],
  });
  return { repoDir, repo };
}

const ctx = (r) => r.hookSpecificOutput?.additionalContext ?? r.additional_context ?? "";

describe("lean context", () => {
  it("tells automated sessions from interactive ones", async () => {
    const { detectAutomated } = await import("../dist/lean-context.js");
    assert.equal(detectAutomated({ env: {} }).automated, false);
    assert.equal(detectAutomated({ env: { AMEM_CONTEXT: "lean" } }).explicit, "lean");
    assert.equal(detectAutomated({ env: { AMEM_CONTEXT: "off" } }).explicit, "off");
    assert.equal(detectAutomated({ env: { AMEM_CONTEXT: "full", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } }).automated, false);
    assert.equal(detectAutomated({ env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } }).automated, true);
    assert.equal(detectAutomated({ env: {}, prompt: '<scheduled-task name="x">do it</scheduled-task>' }).automated, true);
    const sdk = transcript([header("sdk-cli")]);
    const desk = transcript([header("claude-desktop")]);
    try {
      assert.equal(detectAutomated({ env: {}, transcriptPath: sdk.path }).automated, true);
      // The transcript is the session's own word: an inherited sdk entrypoint does not override it.
      assert.equal(detectAutomated({ env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, transcriptPath: desk.path }).automated, false);
    } finally {
      rmSync(sdk.dir, { recursive: true, force: true });
      rmSync(desk.dir, { recursive: true, force: true });
    }
  });

  it("puts a stable share of sessions in the holdout, and sends them nothing", async () => {
    await withAmemHome(async () => {
      const { sessionBucket, sessionMode } = await import("../dist/lean-context.js");
      const { handleHookPayload } = await import("../dist/hook.js");
      const { openDb } = await import("../dist/db.js");
      assert.equal(sessionBucket("abc"), sessionBucket("abc"));
      const ids = Array.from({ length: 400 }, (_, i) => `sess-${i}`);
      const held = ids.filter((id) => sessionMode({ sessionId: id, env: { AMEM_HOLDOUT_PERCENT: "10" } }).arm === "holdout");
      assert.ok(held.length > 15 && held.length < 70, `held out ${held.length} of 400`);
      assert.equal(sessionMode({ sessionId: "unknown", env: { AMEM_HOLDOUT_PERCENT: "50" } }).arm, "full");

      const { repoDir } = await seedRepo();
      process.env.AMEM_HOLDOUT_PERCENT = "10";
      try {
        const sid = held[0];
        assert.equal(ctx(handleHookPayload(JSON.stringify({ hook_event_name: "SessionStart", cwd: repoDir, session_id: sid }))), "");
        assert.equal(
          ctx(handleHookPayload(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repoDir, session_id: sid, prompt: "how does the app runner deploy work" }))),
          "",
        );
        const row = openDb().prepare("SELECT arm, injected_bytes FROM session_costs WHERE session_id = ?").get(sid);
        assert.equal(row.arm, "holdout");
        assert.equal(row.injected_bytes, 0);
      } finally {
        process.env.AMEM_HOLDOUT_PERCENT = "0";
      }
    });
  });

  it("gives automated sessions the hint only at start and a small packet on prompts", async () => {
    await withAmemHome(async () => {
      const { handleHookPayload } = await import("../dist/hook.js");
      const { BUDGETS } = await import("../dist/lean-context.js");
      const { repoDir } = await seedRepo();
      process.env.AMEM_CONTEXT = "lean";
      try {
        const start = ctx(handleHookPayload(JSON.stringify({ hook_event_name: "SessionStart", cwd: repoDir, session_id: "auto-1" })));
        assert.match(start, /check amem/);
        assert.doesNotMatch(start, /deploy\.yml/);
        const prompt = ctx(
          handleHookPayload(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repoDir, session_id: "auto-1", prompt: "how does the app runner deploy work" })),
        );
        assert.match(prompt, /deploy\.yml/);
        assert.ok(Buffer.byteLength(prompt) <= BUDGETS.lean.prompt, `${Buffer.byteLength(prompt)} bytes`);
        assert.doesNotMatch(prompt, /Open tasks|Relevant skills/);
        // A long instruction prompt with the question at the end: search on the question.
        const wrapped = `${"You are an operator. Follow the rules carefully and report in JSON. ".repeat(40)}Question: why does KYCLINK-07 flake?`;
        const tail = ctx(handleHookPayload(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repoDir, session_id: "auto-1", prompt: wrapped })));
        assert.match(tail, /plain loop/);
      } finally {
        delete process.env.AMEM_CONTEXT;
      }
      process.env.AMEM_CONTEXT = "off";
      try {
        assert.equal(ctx(handleHookPayload(JSON.stringify({ hook_event_name: "SessionStart", cwd: repoDir, session_id: "auto-2" }))), "");
      } finally {
        delete process.env.AMEM_CONTEXT;
      }
    });
  });

  it("does not repeat a memory within a session and never sends chat notes", async () => {
    await withAmemHome(async () => {
      const { handleHookPayload } = await import("../dist/hook.js");
      const { repoDir } = await seedRepo();
      const ask = (sid, prompt) =>
        ctx(handleHookPayload(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repoDir, session_id: sid, prompt })));
      const first = ask("dup-1", "how does the app runner deploy work");
      assert.match(first, /deploy\.yml/);
      assert.equal(ask("dup-1", "and the app runner deploy after CI, how does it work"), "");
      // Another session still gets it.
      assert.match(ask("dup-2", "how does the app runner deploy work"), /deploy\.yml/);
      // Earlier prompts are stored as notes; a hook never hands them back.
      const later = ask("dup-3", "why does KYCLINK-07 flake with expect.poll");
      assert.match(later, /plain loop/);
      assert.doesNotMatch(later, /Recent conversation memory|You asked/);
    });
  });

  it("records what was delivered, not the whole packet", async () => {
    await withAmemHome(async () => {
      const { handleHookPayload } = await import("../dist/hook.js");
      const { openDb } = await import("../dist/db.js");
      const { applyProposal } = await import("../dist/proposal.js");
      const { repoDir, repo } = await seedRepo();
      applyProposal(repo.id, {
        claims: Array.from({ length: 30 }, (_, i) => ({
          id: `claim.deploy${i}`,
          kind: "fact",
          text: `Deploy step ${i}: the app runner deploy pipeline ${"does a careful thing ".repeat(20)}`,
          code_anchors: ["README.md"],
        })),
      });
      const out = ctx(handleHookPayload(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repoDir, session_id: "big-1", prompt: "how does the app runner deploy pipeline work" })));
      assert.ok(out.length > 0);
      const ev = openDb().prepare("SELECT packet_tokens, claims_count FROM usage_events WHERE session_id = 'big-1'").get();
      // Recorded cost matches the delivered text (~4 bytes a token), not 30 claims.
      assert.ok(ev.packet_tokens * 4 <= 2400 + 200, `recorded ${ev.packet_tokens} tokens`);
      assert.ok(ev.claims_count < 30);
    });
  });

  it("reads real token use from a transcript, once per message", async () => {
    const { readTranscriptUsage, inputEquivalent } = await import("../dist/lean-context.js");
    const t = transcript([
      header("claude-desktop"),
      assistant("m1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }),
      // Claude Code repeats a message's usage on each content block line.
      assistant("m1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }),
      assistant("m2", { input_tokens: 5, cache_creation_input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 20 }),
    ]);
    try {
      const u = readTranscriptUsage(t.path);
      assert.deepEqual(
        { turns: u.turns, i: u.inputTokens, w: u.cacheWriteTokens, r: u.cacheReadTokens, o: u.outputTokens, model: u.model },
        { turns: 2, i: 15, w: 1200, r: 1000, o: 70, model: "claude-test" },
      );
      assert.equal(inputEquivalent({ input_tokens: 15, cache_write_tokens: 1200, cache_read_tokens: 1000 }), 15 + 1500 + 100);
      assert.equal(readTranscriptUsage(join(t.dir, "missing.jsonl")), null);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("stores the session's real cost at Stop under the arm it got", async () => {
    await withAmemHome(async () => {
      const { handleHookPayload } = await import("../dist/hook.js");
      const { openDb } = await import("../dist/db.js");
      const { repoDir } = await seedRepo();
      const t = transcript([
        header("claude-desktop"),
        assistant("a1", { input_tokens: 3, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000, output_tokens: 40 }),
      ]);
      try {
        handleHookPayload(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repoDir, session_id: "cost-1", prompt: "how does the app runner deploy work", transcript_path: t.path }));
        handleHookPayload(JSON.stringify({ hook_event_name: "Stop", cwd: repoDir, session_id: "cost-1", transcript_path: t.path }));
        const row = openDb().prepare("SELECT * FROM session_costs WHERE session_id = 'cost-1'").get();
        assert.equal(row.arm, "full");
        assert.equal(row.turns, 1);
        assert.equal(row.cache_read_tokens, 2000);
        assert.ok(row.injected_bytes > 0);
      } finally {
        rmSync(t.dir, { recursive: true, force: true });
      }
    });
  });

  it("compares arms per turn and says when there is too little data", async () => {
    const { compareSessionCosts, formatCostComparison, MIN_SESSIONS } = await import("../dist/cost-compare.js");
    const row = (arm, i, perTurnInput) => ({
      session_id: `${arm}-${i}`, repo_id: "r", platform: "claude", arm, automated: 0, model: "m", turns: 2,
      input_tokens: perTurnInput * 2, cache_write_tokens: 0, cache_read_tokens: 0, output_tokens: 0,
      injected_bytes: arm === "full" ? 1000 : 0, started_at: null, updated_at: "2026-12-17T00:00:00Z",
    });
    const few = compareSessionCosts([row("full", 1, 900), row("holdout", 1, 1000)], 30);
    assert.equal(few.verdicts[0].enoughData, false);
    assert.equal(few.verdicts[0].savedPerTurnPct, 10);
    const many = compareSessionCosts(
      [...Array.from({ length: MIN_SESSIONS }, (_, i) => row("full", i, 1100)), ...Array.from({ length: MIN_SESSIONS }, (_, i) => row("holdout", i, 1000))],
      30,
    );
    assert.equal(many.verdicts[0].enoughData, true);
    assert.equal(many.verdicts[0].savedPerTurnPct, -10);
    assert.match(formatCostComparison(many), /cost 10% more per turn/);
    assert.match(formatCostComparison(compareSessionCosts([], 30)), /no measured sessions yet/);
  });
});
