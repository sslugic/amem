import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { withAmemHome, makeGitRepo } from "./helpers.mjs";

/** A repo plus a writer for events as versions before 0.21.2 stored them: 4,000 tokens per tag. */
async function setup() {
  const db = await import("../dist/db.js");
  const { detectRepoIdentity } = await import("../dist/repo-identity.js");
  const { handleApi } = await import("../dist/api/routes.js");
  const dir = makeGitRepo("savings-fix-");
  writeFileSync(join(dir, "src/big.ts"), "x".repeat(4000)); // 1,000 tokens
  const repo = db.upsertRepo(detectRepoIdentity(dir), "claude");
  const anchors = ["src/big.ts", "worklog", "release", "BACK-1"];
  const add = (over = {}) =>
    db.insertUsageEvent({
      repoId: repo.id,
      platform: "claude",
      query: "old",
      claimIds: [],
      anchors,
      anchorsCount: 4,
      claimsCount: 1,
      packetTokens: 500,
      estimatedTokensSaved: 12_700,
      estimatedMsSaved: 4 * 1200 + 80,
      kind: "local_hit",
      ...over,
    });
  const get = (pathname) =>
    handleApi({ method: "GET", pathname, searchParams: new URLSearchParams({ repo: repo.id, days: "30" }), body: null, cwd: dir });
  return { db, repo, add, get };
}

describe("correcting savings stored by older versions", () => {
  it("rebuilds tokens, time, file count and the attested figure from real files", async () => {
    await withAmemHome(async () => {
      const { db, add, get } = await setup();
      const plain = add();
      const attested = add();
      db.setUsageAttestation(attested.id, { anchorsOpened: ["src/big.ts"], answered: true, reportedTokensSaved: 11_700 });
      const manual = add();
      db.setReportedTokensSaved(manual.id, 777);
      const miss = add({ kind: "server_trip", claimsCount: 0, anchorsCount: 0, anchors: [], estimatedTokensSaved: 0, estimatedMsSaved: 0 });

      assert.equal(get("/api/usage").status, 200);

      const p = db.getUsageEvent(plain.id);
      assert.equal(p.estimated_tokens_saved, 1000 + 200 - 500);
      assert.equal(p.anchors_count, 1);
      assert.equal(p.estimated_ms_saved, 1200 + 80);
      assert.equal(JSON.parse(p.anchors_json).length, 4, "tags stay on record");
      assert.equal(p.reported_tokens_saved, null);
      // It opened the one real file, so the packet was a net loss.
      assert.equal(db.getUsageEvent(attested.id).reported_tokens_saved, 200 - 500);
      assert.equal(db.getUsageEvent(manual.id).reported_tokens_saved, 777, "a typed figure is not amem's to change");
      assert.equal(db.getUsageEvent(miss.id).estimated_tokens_saved, 0);
    });
  });

  it("runs once, so later file changes do not rewrite history", async () => {
    await withAmemHome(async () => {
      const { db, add, get } = await setup();
      get("/api/usage");
      const later = add({ estimatedTokensSaved: 123 });
      get("/api/usage");
      get("/api/usage/export");
      assert.equal(db.getUsageEvent(later.id).estimated_tokens_saved, 123);
    });
  });

  it("a dry run reports the change without writing it", async () => {
    await withAmemHome(async () => {
      const { db, add } = await setup();
      const { recomputeUsageEstimates } = await import("../dist/usage-attest.js");
      const e = add();
      const dry = recomputeUsageEstimates();
      assert.deepEqual(
        { before: dry.before, after: dry.after, changed: dry.changed, files: dry.measuredFiles, uncounted: dry.uncountedAnchors },
        { before: 12_700, after: 700, changed: 1, files: 1, uncounted: 3 },
      );
      assert.equal(db.getUsageEvent(e.id).estimated_tokens_saved, 12_700);
    });
  });
});
