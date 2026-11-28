/**
 * Grok Build runs Claude Code's hooks (it reads ~/.claude/settings.json and sets
 * CLAUDE_PROJECT_DIR) but drops UserPromptSubmit output and shows SessionStart replies to
 * the user only. amem must attribute those runs to Grok and not log savings it never made.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withAmemHome, makeGitRepo } from "./helpers.mjs";

async function seed(dir) {
  const { upsertRepo } = await import("../dist/db.js");
  const { detectRepoIdentity } = await import("../dist/repo-identity.js");
  const { applyProposal } = await import("../dist/proposal.js");
  const repo = upsertRepo(detectRepoIdentity(dir), "claude");
  applyProposal(repo.id, {
    claims: [{ id: "claim.deploy", kind: "howto", text: "Deploy runs through the release pipeline after smoke tests pass on staging", code_anchors: ["README.md"] }],
  });
  return repo;
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const prompt = (dir) => JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: dir, prompt: "how does the deploy pipeline work for staging" });

describe("hooks under Grok Build", () => {
  it("attributes to grok, skips the context packet, still saves the prompt", async () => {
    await withAmemHome(async () => {
      const dir = makeGitRepo();
      const repo = await seed(dir);
      await withEnv({ CLAUDE_PROJECT_DIR: dir, GROK_HOOK_EVENT: "UserPromptSubmit", GROK_SESSION_ID: "g1", CURSOR_PROJECT_DIR: undefined }, async () => {
        const { handleHookPayload, hookClient } = await import("../dist/hook.js");
        assert.equal(hookClient(), "grok");
        assert.deepEqual(handleHookPayload(prompt(dir)), { continue: true });
        const start = handleHookPayload(JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", cwd: dir }));
        assert.deepEqual(start, { continue: true });
      });
      const { listUsageEvents, listConversationNotes } = await import("../dist/db.js");
      assert.equal(listUsageEvents({ repoId: repo.id, days: 1 }).length, 0, "no saving logged for context Grok drops");
      const notes = listConversationNotes(repo.id, 10);
      assert.ok(notes.some((n) => n.platform === "grok" && /deploy pipeline/.test(n.text)));
    });
  });

  it("leaves Claude Code unchanged: context injected and logged as claude", async () => {
    await withAmemHome(async () => {
      const dir = makeGitRepo();
      const repo = await seed(dir);
      await withEnv({ CLAUDE_PROJECT_DIR: dir, GROK_HOOK_EVENT: undefined, GROK_SESSION_ID: undefined, CURSOR_PROJECT_DIR: undefined }, async () => {
        const { handleHookPayload, hookClient } = await import("../dist/hook.js");
        assert.equal(hookClient(), "claude");
        const r = handleHookPayload(prompt(dir));
        assert.match(JSON.stringify(r), /release pipeline/);
      });
      const { listUsageEvents } = await import("../dist/db.js");
      const events = listUsageEvents({ repoId: repo.id, days: 1 });
      assert.equal(events.length, 1);
      assert.equal(events[0].platform, "claude");
    });
  });
});
