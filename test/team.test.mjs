import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { closeDb, getClaim, openDb, upsertRepo } = await import("../dist/db.js");
const { applyProposal } = await import("../dist/proposal.js");
const { workspaceIdentity } = await import("../dist/repo-identity.js");
const { startTeamServer } = await import("../dist/team/server.js");
const client = await import("../dist/team/client.js");

/** Two teammates on one machine: each has its own AMEM_HOME (memory + team.json). */
const homes = {};
function as(who) {
  closeDb();
  process.env.AMEM_HOME = homes[who];
}

function workspace(name) {
  return upsertRepo(workspaceIdentity(name, join(process.env.AMEM_HOME, "workspaces", name)), "claude");
}

function remember(repo, id, text, anchors = ["docs/deploy.md"]) {
  applyProposal(repo.id, { claims: [{ id, kind: "howto", text, code_anchors: anchors }] });
}

async function raw(url, path, { token, method = "GET", body } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe("amem team", () => {
  let srv;
  let url;
  const prevHome = process.env.AMEM_HOME;
  const tmp = mkdtempSync(join(tmpdir(), "amem-team-"));

  before(async () => {
    homes.ann = join(tmp, "ann");
    homes.bob = join(tmp, "bob");
    srv = await startTeamServer({ dataDir: join(tmp, "server"), port: 0, name: "Acme" });
    url = srv.url;
  });

  after(() => {
    srv.server.close();
    srv.store.close();
    closeDb();
    if (prevHome === undefined) delete process.env.AMEM_HOME;
    else process.env.AMEM_HOME = prevHome;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("stores the server data privately and only token hashes", () => {
    // Windows has no POSIX modes; access there follows the folder's ACLs.
    if (process.platform !== "win32") assert.equal(statSync(join(tmp, "server", "team.db")).mode & 0o777, 0o600);
    const { code } = srv.store.createInvite("admin", null, 1);
    const cols = srv.store.db.prepare(`SELECT * FROM invites`).all();
    assert.ok(cols.every((r) => !Object.values(r).includes(code)), "invite codes are hashed");
    srv.adminInvite = code;
  });

  it("the first admin joins, shares a fact, and it is approved right away", async () => {
    as("ann");
    const repo = workspace("acme");
    remember(repo, "deploy-steps", "Deploy with `make release` from main; it tags and pushes the image.");
    const cfg = await client.joinTeam(url, srv.adminInvite, "Ann");
    assert.equal(cfg.member.role, "admin");
    if (process.platform !== "win32") assert.equal(statSync(client.teamConfigPath()).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(client.teamStatus()).includes(cfg.token), false, "status never shows the token");
    const r = await client.shareClaims(repo.id, ["deploy-steps"]);
    assert.deepEqual([r.shared, r.approved], [1, true]);
  });

  it("an invite works once", async () => {
    const again = await raw(url, "/v1/join", { method: "POST", body: { invite: srv.adminInvite, name: "Mallory" } });
    assert.equal(again.status, 403);
  });

  it("a member joins and receives the team's facts for the same workspace", async () => {
    as("ann");
    const { code } = await client.teamApi("/v1/invites", { method: "POST", body: { role: "member" } });
    as("bob");
    const repo = workspace("acme");
    await client.joinTeam(url, code, "Bob");
    const r = await client.syncTeam();
    assert.equal(r.pulled, 1);
    const shared = srv.store.listByStatus("approved")[0];
    const local = getClaim(repo.id, client.teamClaimId(shared.id));
    assert.match(local.text, /make release/);
    assert.match(local.source_ref, /^team:.* by Ann$/);
  });

  it("a member's share waits for an admin, then reaches the admin on sync", async () => {
    as("bob");
    const repo = workspace("acme");
    remember(repo, "flaky-test", "checkout.spec.ts is flaky on CI when Redis starts slowly; retry once.", ["tests/checkout.spec.ts"]);
    const r = await client.shareClaims(repo.id, ["flaky-test"]);
    assert.deepEqual([r.shared, r.approved], [1, false]);
    as("ann");
    assert.equal((await client.syncTeam()).pulled, 0, "nothing until approved");
    const queue = await client.teamApi("/v1/review");
    assert.equal(queue.facts.length, 1);
    await client.teamApi(`/v1/facts/${queue.facts[0].id}/approve`, { method: "POST", body: {} });
    const s = await client.syncTeam();
    assert.equal(s.pulled, 1);
    assert.ok(getClaim(workspace("acme").id, client.teamClaimId(queue.facts[0].id)));
  });

  it("refuses secrets on the client and on the server", async () => {
    as("bob");
    const repo = workspace("acme");
    // Write the claim directly: local saves already scrub secrets, so simulate an older fact.
    openDb()
      .prepare(`INSERT INTO claims (repo_id, id, kind, text, code_anchors, created_at, updated_at) VALUES (?, 'leaky', 'note', ?, '["x"]', datetime('now'), datetime('now'))`)
      .run(repo.id, "publish with npm_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    const r = await client.shareClaims(repo.id, ["leaky"]);
    assert.equal(r.shared, 0);
    assert.match(r.refused[0].reason, /secret/);
    const token = JSON.parse(readFileSync(client.teamConfigPath(), "utf8")).token;
    const direct = await raw(url, "/v1/facts", {
      token,
      method: "POST",
      body: { space: { key: "workspace:acme" }, facts: [{ kind: "note", text: "key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789" }] },
    });
    assert.equal(direct.status, 201);
    assert.equal(direct.body.facts.length, 0);
    assert.match(direct.body.refused[0].reason, /secret/);
  });

  it("enforces tokens and admin-only actions", async () => {
    assert.equal((await raw(url, "/v1/facts")).status, 401);
    assert.equal((await raw(url, "/v1/facts", { token: "amemt_nope" })).status, 401);
    as("bob");
    const token = JSON.parse(readFileSync(client.teamConfigPath(), "utf8")).token;
    assert.equal((await raw(url, "/v1/members", { token })).status, 403);
    assert.equal((await raw(url, "/v1/invites", { token, method: "POST", body: {} })).status, 403);
    assert.equal((await raw(url, "/v1/health")).body.name, "Acme");
  });

  it("a retired fact disappears from teammates on their next sync", async () => {
    as("ann");
    const annFact = srv.store.listByStatus("approved").find((f) => f.author_name === "Ann");
    await client.teamApi(`/v1/facts/${annFact.id}/retire`, { method: "POST", body: {} });
    as("bob");
    const r = await client.syncTeam();
    assert.equal(r.removed, 1);
    assert.equal(getClaim(workspace("acme").id, client.teamClaimId(annFact.id)).status, "decayed");
  });

  it("a removed member's token stops working, and the audit log records it", async () => {
    as("ann");
    const { members } = await client.teamApi("/v1/members");
    const bob = members.find((m) => m.name === "Bob");
    await client.teamApi(`/v1/members/${bob.id}/revoke`, { method: "POST", body: {} });
    as("bob");
    await assert.rejects(() => client.syncTeam(), /invalid team token/);
    as("ann");
    const { entries } = await client.teamApi("/v1/audit");
    assert.ok(entries.some((e) => e.action === "member.revoke"));
    assert.ok(entries.some((e) => e.action === "fact.refused.secret"));
  });

  it("facts for a memory this machine does not have are skipped, not guessed", async () => {
    as("ann");
    const repo = workspace("acme");
    assert.equal(client.repoForSpace("workspace:acme").id, repo.id);
    assert.equal(client.repoForSpace("workspace:other"), null);
    assert.deepEqual(client.spaceForRepo({ remote_url: "https://github.com/Acme/App", repo_name: "App" }), { key: "https://github.com/acme/app", name: "App" });
  });
});
