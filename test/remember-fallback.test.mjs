import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { withAmemHome, makeGitRepo, root } from "./helpers.mjs";

const cli = join(root, "dist", "cli.js");
const FACT = "Payments retry with exponential backoff and stop after 5 attempts in the worker";

function remember(cwd, body) {
  return import("../dist/api/routes.js").then(({ handleApi }) =>
    handleApi({ method: "POST", pathname: "/api/remember", searchParams: new URLSearchParams(), body, cwd }),
  );
}

describe("remember from a folder amem does not know", () => {
  it("binds an unbound git repo and saves there", async () => {
    await withAmemHome(async () => {
      const repoDir = makeGitRepo("fallback-git");
      const { getRepoByCwd } = await import("../dist/db.js");
      assert.equal(getRepoByCwd(repoDir), null);
      const res = await remember(repoDir, { text: FACT });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.savedTo.reason, "bound-git-repo");
      const bound = getRepoByCwd(repoDir);
      assert.ok(bound, "the repo is now bound");
      assert.equal(res.body.savedTo.workspace, bound.repo_name);
    });
  });

  it("saves to Personal from a plain folder and says how to re-file it", async () => {
    await withAmemHome(async () => {
      const folder = mkdtempSync(join(tmpdir(), "amem-plain-"));
      try {
        const res = await remember(folder, { text: FACT });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.savedTo.reason, "personal-fallback");
        assert.equal(res.body.savedTo.workspace, "personal");
        assert.match(res.body.savedTo.note, /workspace=<name>/);
        const { getRepoByName, listClaims } = await import("../dist/db.js");
        const personal = getRepoByName("personal");
        assert.ok(listClaims(personal.id).some((c) => c.text === FACT));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });
  });

  it("still refuses an unknown named workspace instead of guessing", async () => {
    await withAmemHome(async () => {
      const folder = mkdtempSync(join(tmpdir(), "amem-plain-"));
      try {
        const res = await remember(folder, { text: FACT, workspace: "no-such-project" });
        assert.equal(res.status, 404);
        assert.match(res.body.error, /Workspace not found/);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });
  });

  it("works from the CLI in a plain folder", async () => {
    await withAmemHome(async (home) => {
      const folder = mkdtempSync(join(tmpdir(), "amem-plain-"));
      try {
        const env = { ...process.env, AMEM_HOME: home };
        delete env.AMEM_WORKSPACE;
        const out = execFileSync(process.execPath, [cli, "remember", FACT], { cwd: folder, env, encoding: "utf8" });
        assert.match(out, /Remembered claim\.remember_/);
        assert.match(out, /saved to Personal/);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });
  });
});
