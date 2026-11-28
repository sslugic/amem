import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Team server storage: one SQLite file in a folder the team chooses, on their own
 * machine or server. Tokens and invite codes are stored only as SHA-256 hashes.
 */

export type Role = "admin" | "member";
export type FactStatus = "proposed" | "approved" | "rejected" | "retired";

export type Member = { id: string; name: string; role: Role; created_at: string; revoked_at: string | null };
export type Space = { id: string; key: string; name: string; created_at: string };
export type TeamFact = {
  id: string;
  space_id: string;
  space_key: string;
  space_name: string;
  kind: string;
  text: string;
  code_anchors: string[];
  author_id: string;
  author_name: string;
  status: FactStatus;
  origin_claim_id: string | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  /** Monotonic change counter; clients sync with `since`. */
  seq: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by TEXT,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  code_anchors TEXT NOT NULL DEFAULT '[]',
  author_id TEXT NOT NULL REFERENCES members(id),
  status TEXT NOT NULL,
  origin_claim_id TEXT,
  approved_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS facts_seq ON facts(seq);
CREATE INDEX IF NOT EXISTS facts_status ON facts(status);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  member_id TEXT,
  action TEXT NOT NULL,
  target TEXT
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function newSecret(prefix: string): string {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

const now = () => new Date().toISOString();

export class TeamStore {
  readonly db: Database.Database;

  constructor(dataDir: string) {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, "team.db");
    this.db = new Database(file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // best effort on filesystems without modes
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }

  audit(memberId: string | null, action: string, target: string | null = null): void {
    this.db.prepare(`INSERT INTO audit (ts, member_id, action, target) VALUES (?, ?, ?, ?)`).run(now(), memberId, action, target);
  }

  listAudit(limit = 200): Array<{ ts: string; member_id: string | null; action: string; target: string | null }> {
    return this.db.prepare(`SELECT ts, member_id, action, target FROM audit ORDER BY id DESC LIMIT ?`).all(limit) as never;
  }

  // --- members & invites ---------------------------------------------------

  countAdmins(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM members WHERE role = 'admin' AND revoked_at IS NULL`).get() as { n: number }).n;
  }

  createInvite(role: Role, createdBy: string | null, ttlHours = 72): { code: string; expires_at: string } {
    const code = newSecret("amemtinv");
    const expires_at = new Date(Date.now() + Math.max(1, ttlHours) * 3_600_000).toISOString();
    this.db
      .prepare(`INSERT INTO invites (code_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .run(hashSecret(code), role, createdBy, now(), expires_at);
    this.audit(createdBy, "invite.create", role);
    return { code, expires_at };
  }

  /** Redeem an invite once; returns the new member and their token (shown only now). */
  redeemInvite(code: string, name: string): { member: Member; token: string } | null {
    const hash = hashSecret(code);
    return this.db.transaction(() => {
      const inv = this.db.prepare(`SELECT * FROM invites WHERE code_hash = ?`).get(hash) as
        | { role: Role; expires_at: string; used_by: string | null }
        | undefined;
      if (!inv || inv.used_by || Date.parse(inv.expires_at) < Date.now()) return null;
      const token = newSecret("amemt");
      const member: Member = { id: `m_${randomUUID()}`, name: name.slice(0, 80) || "member", role: inv.role, created_at: now(), revoked_at: null };
      this.db
        .prepare(`INSERT INTO members (id, name, role, token_hash, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(member.id, member.name, member.role, hashSecret(token), member.created_at);
      this.db.prepare(`UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ?`).run(member.id, now(), hash);
      this.audit(member.id, "member.join", member.role);
      return { member, token };
    })();
  }

  memberByToken(token: string): Member | null {
    if (!token) return null;
    const row = this.db
      .prepare(`SELECT id, name, role, created_at, revoked_at FROM members WHERE token_hash = ?`)
      .get(hashSecret(token)) as Member | undefined;
    return row && !row.revoked_at ? row : null;
  }

  listMembers(): Member[] {
    return this.db.prepare(`SELECT id, name, role, created_at, revoked_at FROM members ORDER BY created_at`).all() as Member[];
  }

  revokeMember(id: string, by: string): boolean {
    const r = this.db.prepare(`UPDATE members SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(now(), id);
    if (r.changes) this.audit(by, "member.revoke", id);
    return r.changes > 0;
  }

  // --- spaces & facts -------------------------------------------------------

  ensureSpace(key: string, name: string): Space {
    const k = key.trim().toLowerCase().slice(0, 300);
    const existing = this.db.prepare(`SELECT * FROM spaces WHERE key = ?`).get(k) as Space | undefined;
    if (existing) return existing;
    const space: Space = { id: `s_${randomUUID()}`, key: k, name: (name || k).slice(0, 120), created_at: now() };
    this.db.prepare(`INSERT INTO spaces (id, key, name, created_at) VALUES (?, ?, ?, ?)`).run(space.id, space.key, space.name, space.created_at);
    return space;
  }

  listSpaces(): Array<Space & { facts: number }> {
    return this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM facts f WHERE f.space_id = s.id AND f.status = 'approved') AS facts FROM spaces s ORDER BY s.name`,
      )
      .all() as never;
  }

  private nextSeq(): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM facts`).get() as { n: number };
    return row.n;
  }

  addFact(input: {
    space: Space;
    kind: string;
    text: string;
    code_anchors: string[];
    author: Member;
    origin_claim_id?: string | null;
    approve: boolean;
  }): TeamFact {
    return this.db.transaction(() => {
      // Sharing the same fact again updates it instead of duplicating it.
      const dup = input.origin_claim_id
        ? (this.db
            .prepare(`SELECT id FROM facts WHERE space_id = ? AND author_id = ? AND origin_claim_id = ? AND status != 'retired'`)
            .get(input.space.id, input.author.id, input.origin_claim_id) as { id: string } | undefined)
        : undefined;
      const ts = now();
      const status: FactStatus = input.approve ? "approved" : "proposed";
      const anchors = JSON.stringify(input.code_anchors.slice(0, 20));
      const id = dup?.id ?? `tf_${randomUUID()}`;
      if (dup) {
        this.db
          .prepare(`UPDATE facts SET kind = ?, text = ?, code_anchors = ?, status = ?, approved_by = ?, updated_at = ?, seq = ? WHERE id = ?`)
          .run(input.kind, input.text, anchors, status, input.approve ? input.author.id : null, ts, this.nextSeq(), id);
      } else {
        this.db
          .prepare(
            `INSERT INTO facts (id, space_id, kind, text, code_anchors, author_id, status, origin_claim_id, approved_by, created_at, updated_at, seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, input.space.id, input.kind, input.text, anchors, input.author.id, status, input.origin_claim_id ?? null, input.approve ? input.author.id : null, ts, ts, this.nextSeq());
      }
      this.audit(input.author.id, input.approve ? "fact.share.approved" : "fact.share.proposed", id);
      return this.getFact(id)!;
    })();
  }

  getFact(id: string): TeamFact | null {
    const row = this.db
      .prepare(
        `SELECT f.*, s.key AS space_key, s.name AS space_name, m.name AS author_name
         FROM facts f JOIN spaces s ON s.id = f.space_id JOIN members m ON m.id = f.author_id WHERE f.id = ?`,
      )
      .get(id) as (Omit<TeamFact, "code_anchors"> & { code_anchors: string }) | undefined;
    return row ? { ...row, code_anchors: parseAnchors(row.code_anchors) } : null;
  }

  /** Changes since a cursor: approved facts, plus retired/rejected ones so clients can drop them. */
  changesSince(seq: number, limit = 500): TeamFact[] {
    const rows = this.db
      .prepare(
        `SELECT f.*, s.key AS space_key, s.name AS space_name, m.name AS author_name
         FROM facts f JOIN spaces s ON s.id = f.space_id JOIN members m ON m.id = f.author_id
         WHERE f.seq > ? AND f.status IN ('approved', 'retired', 'rejected') ORDER BY f.seq LIMIT ?`,
      )
      .all(seq, Math.min(Math.max(limit, 1), 1000)) as Array<Omit<TeamFact, "code_anchors"> & { code_anchors: string }>;
    return rows.map((r) => ({ ...r, code_anchors: parseAnchors(r.code_anchors) }));
  }

  listByStatus(status: FactStatus, limit = 200): TeamFact[] {
    const rows = this.db
      .prepare(
        `SELECT f.*, s.key AS space_key, s.name AS space_name, m.name AS author_name
         FROM facts f JOIN spaces s ON s.id = f.space_id JOIN members m ON m.id = f.author_id
         WHERE f.status = ? ORDER BY f.created_at DESC LIMIT ?`,
      )
      .all(status, limit) as Array<Omit<TeamFact, "code_anchors"> & { code_anchors: string }>;
    return rows.map((r) => ({ ...r, code_anchors: parseAnchors(r.code_anchors) }));
  }

  setStatus(id: string, status: FactStatus, by: Member): TeamFact | null {
    const fact = this.getFact(id);
    if (!fact) return null;
    this.db
      .prepare(`UPDATE facts SET status = ?, approved_by = CASE WHEN ? = 'approved' THEN ? ELSE approved_by END, updated_at = ?, seq = ? WHERE id = ?`)
      .run(status, status, by.id, now(), this.nextSeq(), id);
    this.audit(by.id, `fact.${status}`, id);
    return this.getFact(id);
  }
}

function parseAnchors(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
