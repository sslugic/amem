import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { looksLikeSecretValue } from "../secret-detect.js";
import { TeamStore, type Member, type Role } from "./store.js";

/**
 * amem team server: shared memory for a team, run on the team's own machine or
 * server. Plain JSON over HTTP(S), bearer tokens per member, an approval queue,
 * and an audit log. It never calls out to anyone.
 */

export const TEAM_API_VERSION = 1;
const MAX_BODY = 1_000_000;
const MAX_FACTS_PER_SHARE = 200;
const MAX_TEXT = 2000;

export type TeamServerOptions = {
  dataDir: string;
  port?: number;
  host?: string;
  name?: string;
  /** Approve every shared fact right away (small teams). Admins' shares are always approved. */
  autoApprove?: boolean;
  tlsCert?: string;
  tlsKey?: string;
  version?: string;
};

type Json = Record<string, unknown>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Request too large");
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v as Json;
  } catch {
    throw new HttpError(400, "Body must be a JSON object");
  }
}

function str(v: unknown, max = 300): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

export type TeamRequest = { method: string; path: string; token: string; body: Json; query: URLSearchParams };

/** The API, separate from the socket so tests can call it directly. */
export function handleTeamRequest(store: TeamStore, opts: TeamServerOptions, req: TeamRequest): { status: number; body: unknown } {
  const { method, path, body, query } = req;
  const ok = (b: unknown, status = 200) => ({ status, body: b });

  if (method === "GET" && path === "/v1/health") {
    return ok({ ok: true, api: TEAM_API_VERSION, name: store.getMeta("name") ?? opts.name ?? "amem team", version: opts.version ?? null });
  }

  if (method === "POST" && path === "/v1/join") {
    const code = str(body.invite, 200);
    const name = str(body.name, 80) || "member";
    const joined = code ? store.redeemInvite(code, name) : null;
    if (!joined) throw new HttpError(403, "This invite is not valid. Ask a team admin for a new one.");
    return ok({ token: joined.token, member: joined.member, team: store.getMeta("name") ?? opts.name ?? "amem team" }, 201);
  }

  const me = store.memberByToken(req.token);
  if (!me) throw new HttpError(401, "Missing or invalid team token");
  const requireAdmin = () => {
    if (me.role !== "admin") throw new HttpError(403, "Only team admins can do that");
  };

  if (method === "GET" && path === "/v1/me") {
    return ok({ member: me, team: store.getMeta("name") ?? opts.name ?? "amem team", autoApprove: Boolean(opts.autoApprove) });
  }

  if (method === "GET" && path === "/v1/spaces") return ok({ spaces: store.listSpaces() });

  if (method === "POST" && path === "/v1/facts") {
    const spaceKey = str((body.space as Json | undefined)?.key);
    const spaceName = str((body.space as Json | undefined)?.name, 120);
    if (!spaceKey) throw new HttpError(400, "space.key is required (the repo's remote URL or workspace name)");
    const list = Array.isArray(body.facts) ? (body.facts as Json[]) : [];
    if (!list.length) throw new HttpError(400, "facts must be a non-empty array");
    if (list.length > MAX_FACTS_PER_SHARE) throw new HttpError(400, `At most ${MAX_FACTS_PER_SHARE} facts per request`);
    const space = store.ensureSpace(spaceKey, spaceName || spaceKey);
    const approve = me.role === "admin" || Boolean(opts.autoApprove);
    const saved = [];
    const refused: Array<{ origin_claim_id: string | null; reason: string }> = [];
    for (const f of list) {
      const text = str(f.text, MAX_TEXT + 1);
      const origin = str(f.origin_claim_id, 200) || null;
      if (!text) {
        refused.push({ origin_claim_id: origin, reason: "empty text" });
        continue;
      }
      if (text.length > MAX_TEXT) {
        refused.push({ origin_claim_id: origin, reason: `longer than ${MAX_TEXT} characters` });
        continue;
      }
      // Second line of defence: clients check too, but never store a secret for the whole team.
      if (looksLikeSecretValue(text)) {
        store.audit(me.id, "fact.refused.secret", origin);
        refused.push({ origin_claim_id: origin, reason: "looks like it contains a secret" });
        continue;
      }
      const anchors = Array.isArray(f.code_anchors) ? (f.code_anchors as unknown[]).map((a) => str(a, 300)).filter(Boolean) : [];
      saved.push(
        store.addFact({ space, kind: str(f.kind, 40) || "fact", text, code_anchors: anchors, author: me, origin_claim_id: origin, approve }),
      );
    }
    return ok({ facts: saved, refused, approved: approve }, 201);
  }

  if (method === "GET" && path === "/v1/facts") {
    const since = Number(query.get("since") ?? "0");
    const changes = store.changesSince(Number.isFinite(since) ? since : 0, Number(query.get("limit") ?? "500"));
    return ok({ facts: changes, cursor: changes.length ? changes[changes.length - 1]!.seq : since });
  }

  if (method === "GET" && path === "/v1/review") {
    return ok({ facts: store.listByStatus("proposed") });
  }

  const reviewMatch = /^\/v1\/facts\/([A-Za-z0-9_-]{1,80})\/(approve|reject|retire)$/.exec(path);
  if (method === "POST" && reviewMatch) {
    const [, id, action] = reviewMatch;
    const fact = store.getFact(id!);
    if (!fact) throw new HttpError(404, "No such fact");
    // Authors may retire their own facts; everything else is an admin decision.
    if (!(action === "retire" && fact.author_id === me.id)) requireAdmin();
    const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "retired";
    return ok({ fact: store.setStatus(id!, status, me) });
  }

  if (method === "GET" && path === "/v1/members") {
    requireAdmin();
    return ok({ members: store.listMembers() });
  }

  if (method === "POST" && path === "/v1/invites") {
    requireAdmin();
    const role: Role = body.role === "admin" ? "admin" : "member";
    const ttl = Number(body.ttl_hours ?? 72);
    return ok(store.createInvite(role, me.id, Number.isFinite(ttl) ? Math.min(ttl, 24 * 30) : 72), 201);
  }

  const revokeMatch = /^\/v1\/members\/([A-Za-z0-9_-]{1,80})\/revoke$/.exec(path);
  if (method === "POST" && revokeMatch) {
    requireAdmin();
    if (revokeMatch[1] === me.id) throw new HttpError(400, "You cannot remove yourself");
    return ok({ revoked: store.revokeMember(revokeMatch[1]!, me.id) });
  }

  if (method === "GET" && path === "/v1/audit") {
    requireAdmin();
    return ok({ entries: store.listAudit(Number(query.get("limit") ?? "200")) });
  }

  throw new HttpError(404, "Not found");
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** Start listening. Returns the server and the bound port. */
export async function startTeamServer(opts: TeamServerOptions): Promise<{ server: Server; port: number; store: TeamStore; url: string }> {
  const store = new TeamStore(opts.dataDir);
  if (opts.name) store.setMeta("name", opts.name);
  const host = opts.host ?? "127.0.0.1";
  const tls = opts.tlsCert && opts.tlsKey ? { cert: readFileSync(opts.tlsCert), key: readFileSync(opts.tlsKey) } : null;
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://team.local");
      const auth = String(req.headers.authorization ?? "");
      const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? "";
      const body = req.method === "POST" ? await readJson(req) : {};
      const out = handleTeamRequest(store, opts, { method: req.method ?? "GET", path: url.pathname, token, body, query: url.searchParams });
      send(res, out.status, out.body);
    } catch (e) {
      if (e instanceof HttpError) send(res, e.status, { error: e.message });
      else send(res, 500, { error: "Internal error" });
    }
  };
  const server = tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 7850, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port ?? 7850;
  return { server, port, store, url: `${tls ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${port}` };
}

export type { Member };
