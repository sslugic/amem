import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getClaim, getRepoById, listRepos, setClaimStatus, type ClaimRow, type RepoRow } from "../db.js";
import { amemHome } from "../paths.js";
import { applyProposal } from "../proposal.js";
import { normalizeRemoteUrl, parseWorkspaceSlug } from "../repo-identity.js";
import { looksLikeSecretValue } from "../secret-detect.js";
import type { Member, TeamFact } from "./store.js";

/**
 * Client side of amem team: one team connection in ~/.amem/team.json (mode 600),
 * sharing local facts to the team server and pulling approved team facts into the
 * matching local memory. Personal memory is never sent unless a fact is shared.
 */

export type TeamConfig = {
  url: string;
  token: string;
  team: string;
  member: Pick<Member, "id" | "name" | "role">;
  cursor: number;
  lastSync: string | null;
};

export function teamConfigPath(): string {
  return join(amemHome(), "team.json");
}

export function loadTeamConfig(): TeamConfig | null {
  try {
    const cfg = JSON.parse(readFileSync(teamConfigPath(), "utf8")) as TeamConfig;
    return cfg?.url && cfg?.token ? cfg : null;
  } catch {
    return null;
  }
}

export function saveTeamConfig(cfg: TeamConfig): void {
  const path = teamConfigPath();
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort
  }
}

export function leaveTeam(): boolean {
  const path = teamConfigPath();
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/** Public view of the connection: never includes the token. */
export function teamStatus(): { joined: false } | { joined: true; url: string; team: string; member: TeamConfig["member"]; lastSync: string | null } {
  const cfg = loadTeamConfig();
  return cfg ? { joined: true, url: cfg.url, team: cfg.team, member: cfg.member, lastSync: cfg.lastSync } : { joined: false };
}

function cleanUrl(raw: string): string {
  const u = new URL(raw.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Team server URL must start with https:// or http://");
  return u.toString().replace(/\/+$/, "");
}

async function call<T>(url: string, path: string, init: { method?: string; token?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      method: init.method ?? "GET",
      headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new Error(`Could not reach the team server at ${url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || `Team server returned ${res.status}`);
  return data as T;
}

export async function teamApi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const cfg = loadTeamConfig();
  if (!cfg) throw new Error("Not connected to a team. Run: amem team join <server-url> <invite>");
  return call<T>(cfg.url, path, { ...init, token: cfg.token });
}

export async function joinTeam(url: string, invite: string, name: string): Promise<TeamConfig> {
  const base = cleanUrl(url);
  const out = await call<{ token: string; member: Member; team: string }>(base, "/v1/join", { method: "POST", body: { invite, name } });
  const cfg: TeamConfig = { url: base, token: out.token, team: out.team, member: { id: out.member.id, name: out.member.name, role: out.member.role }, cursor: 0, lastSync: null };
  saveTeamConfig(cfg);
  return cfg;
}

/** How a local memory is named on the team server, so teammates' clones match it. */
export function spaceForRepo(repo: RepoRow): { key: string; name: string } {
  const slug = parseWorkspaceSlug(repo.remote_url);
  if (slug) return { key: `workspace:${slug}`, name: repo.repo_name };
  if (repo.remote_url) return { key: normalizeRemoteUrl(repo.remote_url), name: repo.repo_name };
  return { key: `name:${repo.repo_name.toLowerCase()}`, name: repo.repo_name };
}

/** The local memory a team space belongs to, if this machine has it. */
export function repoForSpace(spaceKey: string, repos: RepoRow[] = listRepos()): RepoRow | null {
  const key = spaceKey.toLowerCase();
  return repos.find((r) => spaceForRepo(r).key === key) ?? null;
}

export type ShareResult = { shared: number; approved: boolean; refused: Array<{ id: string; reason: string }> };

export async function shareClaims(repoId: string, claimIds: string[]): Promise<ShareResult> {
  const repo = getRepoById(repoId);
  if (!repo) throw new Error(`Unknown memory: ${repoId}`);
  const refused: Array<{ id: string; reason: string }> = [];
  const facts: Array<{ kind: string; text: string; code_anchors: string[]; origin_claim_id: string }> = [];
  for (const id of claimIds) {
    const c = getClaim(repoId, id);
    if (!c) {
      refused.push({ id, reason: "not found" });
      continue;
    }
    if (c.source_ref?.startsWith("team:")) {
      refused.push({ id, reason: "already a team fact" });
      continue;
    }
    if (looksLikeSecretValue(c.text)) {
      refused.push({ id, reason: "looks like it contains a secret" });
      continue;
    }
    facts.push({ kind: c.kind, text: c.text, code_anchors: anchorsOf(c), origin_claim_id: c.id });
  }
  if (!facts.length) return { shared: 0, approved: false, refused };
  const out = await teamApi<{ facts: TeamFact[]; refused: Array<{ origin_claim_id: string | null; reason: string }>; approved: boolean }>("/v1/facts", {
    method: "POST",
    body: { space: spaceForRepo(repo), facts },
  });
  for (const r of out.refused) refused.push({ id: r.origin_claim_id ?? "?", reason: r.reason });
  return { shared: out.facts.length, approved: out.approved, refused };
}

function anchorsOf(c: ClaimRow): string[] {
  try {
    const v = JSON.parse(c.code_anchors || "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function teamClaimId(factId: string): string {
  return `team.${factId}`;
}

export type SyncResult = { pulled: number; removed: number; skipped: number; unmatchedSpaces: string[]; cursor: number };

/** Pull approved team facts into local memory; drop ones the team retired or rejected. */
export async function syncTeam(): Promise<SyncResult> {
  const cfg = loadTeamConfig();
  if (!cfg) throw new Error("Not connected to a team. Run: amem team join <server-url> <invite>");
  const repos = listRepos();
  const result: SyncResult = { pulled: 0, removed: 0, skipped: 0, unmatchedSpaces: [], cursor: cfg.cursor };
  const unmatched = new Set<string>();
  for (let page = 0; page < 50; page += 1) {
    const out = await call<{ facts: TeamFact[]; cursor: number }>(cfg.url, `/v1/facts?since=${result.cursor}&limit=500`, { token: cfg.token });
    for (const f of out.facts) {
      const repo = repoForSpace(f.space_key, repos);
      if (!repo) {
        unmatched.add(f.space_name || f.space_key);
        result.skipped += 1;
        continue;
      }
      // My own shares already exist locally as the original fact.
      if (f.author_id === cfg.member.id && f.origin_claim_id && getClaim(repo.id, f.origin_claim_id)) {
        result.skipped += 1;
        continue;
      }
      const id = teamClaimId(f.id);
      if (f.status === "approved") {
        if (applyTeamFact(repo, f)) result.pulled += 1;
        else result.skipped += 1;
      } else if (getClaim(repo.id, id)) {
        setClaimStatus(repo.id, id, "decayed");
        result.removed += 1;
      }
    }
    result.cursor = out.cursor;
    if (out.facts.length < 500) break;
  }
  result.unmatchedSpaces = [...unmatched];
  saveTeamConfig({ ...cfg, cursor: result.cursor, lastSync: new Date().toISOString() });
  return result;
}

function applyTeamFact(repo: RepoRow, f: TeamFact): boolean {
  const base = {
    id: teamClaimId(f.id),
    kind: f.kind,
    text: f.text,
    source_ref: `team:${f.id} by ${f.author_name}`,
  };
  try {
    applyProposal(repo.id, { claims: [{ ...base, code_anchors: f.code_anchors.length ? f.code_anchors : ["team"] }] });
    return true;
  } catch {
    // Anchors that do not fit this clone (another layout): keep the fact, anchor it to the team.
    try {
      applyProposal(repo.id, { claims: [{ ...base, code_anchors: ["team"] }] });
      return true;
    } catch {
      return false;
    }
  }
}
