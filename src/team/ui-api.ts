import { joinTeam, leaveTeam, loadTeamConfig, shareClaims, syncTeam, teamApi, teamStatus } from "./client.js";
import type { Member, TeamFact } from "./store.js";

/**
 * Dashboard endpoints under /api/team/*. Async (they call the team server), so the UI
 * server routes them here before the synchronous API. Tokens never reach the browser.
 */

type Out = { status: number; body: unknown };
type Body = Record<string, unknown>;

const s = (v: unknown, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export async function handleTeamUiApi(method: string, pathname: string, rawBody: unknown): Promise<Out | null> {
  if (!pathname.startsWith("/api/team")) return null;
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Body;
  try {
    if (method === "GET" && pathname === "/api/team/status") {
      const st = teamStatus();
      if (!st.joined) return { status: 200, body: st };
      try {
        const [me, spaces] = await Promise.all([
          teamApi<{ member: Member; autoApprove: boolean }>("/v1/me"),
          teamApi<{ spaces: Array<{ id: string; key: string; name: string; facts: number }> }>("/v1/spaces"),
        ]);
        const review = me.member.role === "admin" ? (await teamApi<{ facts: TeamFact[] }>("/v1/review")).facts.length : 0;
        return { status: 200, body: { ...st, member: me.member, autoApprove: me.autoApprove, spaces: spaces.spaces, review, reachable: true } };
      } catch (e) {
        return { status: 200, body: { ...st, reachable: false, error: e instanceof Error ? e.message : String(e) } };
      }
    }
    if (method === "POST" && pathname === "/api/team/join") {
      const url = s(body.url, 500);
      const invite = s(body.invite, 200);
      if (!url || !invite) return { status: 400, body: { error: "Server address and invite are both required." } };
      const cfg = await joinTeam(url, invite, s(body.name, 80) || "member");
      const sync = await syncTeam();
      return { status: 200, body: { joined: true, team: cfg.team, member: cfg.member, sync } };
    }
    if (method === "POST" && pathname === "/api/team/sync") return { status: 200, body: await syncTeam() };
    if (method === "POST" && pathname === "/api/team/leave") return { status: 200, body: { left: leaveTeam() } };
    if (method === "POST" && pathname === "/api/team/share") {
      const repoId = s(body.repoId, 200);
      const ids = Array.isArray(body.claimIds) ? body.claimIds.map((x) => s(x, 200)).filter(Boolean) : [];
      if (!repoId || !ids.length) return { status: 400, body: { error: "repoId and claimIds are required." } };
      return { status: 200, body: await shareClaims(repoId, ids) };
    }
    if (method === "GET" && pathname === "/api/team/review") return { status: 200, body: await teamApi("/v1/review") };
    if (method === "POST" && pathname === "/api/team/review") {
      const id = s(body.id, 80);
      const action = body.action === "approve" ? "approve" : body.action === "reject" ? "reject" : "";
      if (!id || !action) return { status: 400, body: { error: "id and action (approve|reject) are required." } };
      const out = await teamApi(`/v1/facts/${encodeURIComponent(id)}/${action}`, { method: "POST", body: {} });
      if (action === "approve") await syncTeam().catch(() => null);
      return { status: 200, body: out };
    }
    if (method === "GET" && pathname === "/api/team/members") return { status: 200, body: await teamApi("/v1/members") };
    if (method === "POST" && pathname === "/api/team/members/remove") {
      const id = s(body.id, 80);
      if (!id) return { status: 400, body: { error: "id is required." } };
      return { status: 200, body: await teamApi(`/v1/members/${encodeURIComponent(id)}/revoke`, { method: "POST", body: {} }) };
    }
    if (method === "POST" && pathname === "/api/team/invite") {
      const out = await teamApi<{ code: string; expires_at: string }>("/v1/invites", {
        method: "POST",
        body: { role: body.role === "admin" ? "admin" : "member", ttl_hours: 72 },
      });
      return { status: 200, body: { ...out, url: loadTeamConfig()?.url ?? "" } };
    }
    return { status: 404, body: { error: "Unknown team route" } };
  } catch (e) {
    return { status: 400, body: { error: e instanceof Error ? e.message : String(e) } };
  }
}

/** Keep teammates' facts current while the dashboard runs. */
export function startTeamAutoSync(intervalMs = 5 * 60_000): () => void {
  const tick = () => {
    if (!loadTeamConfig()) return;
    syncTeam().catch(() => {
      // offline or server down: try again next tick
    });
  };
  const first = setTimeout(tick, 10_000);
  const timer = setInterval(tick, intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
