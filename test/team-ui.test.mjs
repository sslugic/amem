import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAmemHome } from "./helpers.mjs";

const app = readFileSync(new URL("../ui-static/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../ui-static/index.html", import.meta.url), "utf8");

describe("team in the dashboard", () => {
  it("has a Team page in the sidebar and the tab list", () => {
    assert.match(html, /data-tab="team"/);
    assert.match(app, /const TABS = \[[^\]]*"team"/);
    assert.match(app, /function renderTeam\(/);
  });

  it("offers Share with team on your own facts, not on facts that came from the team", () => {
    assert.match(app, /id="claimShareTeam"/);
    assert.match(app, /String\(d\.id\)\.startsWith\("team\."\)\s*\?\s*""/);
  });

  it("never mentions paid tiers", () => {
    const team = app.slice(app.indexOf("function renderTeam("), app.indexOf("function bindCopyButtons("));
    assert.doesNotMatch(team, /enterprise|pricing|upgrade|paid/i);
  });

  it("the team API reports not joined and never returns the token", async () => {
    await withAmemHome(async () => {
      const { handleTeamUiApi } = await import("../dist/team/ui-api.js");
      const st = await handleTeamUiApi("GET", "/api/team/status", null);
      assert.deepEqual(st, { status: 200, body: { joined: false } });
      assert.equal((await handleTeamUiApi("GET", "/api/team/nope", null)).status, 404);
      assert.equal(await handleTeamUiApi("GET", "/api/other", null), null);
      const bad = await handleTeamUiApi("POST", "/api/team/join", { url: "", invite: "" });
      assert.equal(bad.status, 400);
    });
  });

  it("status through the dashboard hides the token of a joined machine", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "amem-team-ui-"));
    const { startTeamServer } = await import("../dist/team/server.js");
    const srv = await startTeamServer({ dataDir: join(tmp, "srv"), port: 0, name: "UI" });
    try {
      await withAmemHome(async () => {
        const { handleTeamUiApi } = await import("../dist/team/ui-api.js");
        const { code } = srv.store.createInvite("admin", null, 1);
        const joined = await handleTeamUiApi("POST", "/api/team/join", { url: srv.url, invite: code, name: "Ann" });
        assert.equal(joined.status, 200);
        const st = await handleTeamUiApi("GET", "/api/team/status", null);
        assert.equal(st.body.reachable, true);
        assert.equal(st.body.member.role, "admin");
        const { loadTeamConfig } = await import("../dist/team/client.js");
        assert.equal(JSON.stringify(st.body).includes(loadTeamConfig().token), false);
        const inv = await handleTeamUiApi("POST", "/api/team/invite", { role: "member" });
        assert.match(inv.body.code, /^amemtinv_/);
        assert.equal(inv.body.url, srv.url);
      });
    } finally {
      srv.server.close();
      srv.store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
