import Database from "better-sqlite3";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { dbPath, ensureAmemHome } from "./paths.js";
import { detectRepoIdentity, newId, parseWorkspaceSlug, slugifyWorkspace, type RepoIdentity } from "./repo-identity.js";
import {
  ensureClaimsFts,
  ensureItemsFts,
  reindexAllClaimsFts,
  reindexRepoClaimsFts,
  removeClaimFts,
  removeItemFts,
  upsertClaimFts,
  upsertItemFts,
} from "./search.js";
import {
  ensureClaimsEmbed,
  reindexRepoEmbeds,
  removeClaimEmbed,
  upsertClaimEmbed,
} from "./embed.js";
import { isDbEncryptedAtRest, resolvePassphrase, unlockDatabase } from "./crypto.js";
import { redactDeep, redactSecrets } from "./secret-detect.js";
import { anchorsOutsideRoot, hashAnchors, parseAnchors } from "./freshness.js";

export type RepoRow = {
  id: string;
  repo_key: string;
  remote_url: string | null;
  root_path: string;
  repo_name: string;
  default_branch: string;
  platform: string | null;
  created_at: string;
  updated_at: string;
};

export type ClaimRow = {
  repo_id: string;
  id: string;
  kind: string;
  text: string;
  code_anchors: string;
  source_ref: string | null;
  created_at: string;
  updated_at: string;
  /** active | superseded — superseded claims are excluded from retrieval */
  status: string;
  superseded_by: string | null;
  /** 1 when pinned — boosted in retrieval and sorted first in Memory */
  pinned: number;
  /** JSON {anchor: sha256} of the file anchors when the claim was written; drives freshness. */
  anchor_hashes?: string | null;
  /** ISO time after which the claim is excluded from recall (TTL); null = never. */
  expires_at?: string | null;
};

export type ProposalDraftRow = {
  id: string;
  repo_id: string;
  platform: string;
  session_id: string | null;
  title: string;
  proposal_json: string;
  status: string;
  source: string;
  created_at: string;
  updated_at: string;
};

export type ComponentRow = {
  repo_id: string;
  id: string;
  name: string;
  code_anchor: string | null;
};

export type FlowRow = {
  repo_id: string;
  id: string;
  name: string;
};

export type EdgeRow = {
  repo_id: string;
  id: string;
  from_id: string;
  from_type: string;
  to_id: string;
  to_type: string;
  kind: string;
};

export type UsageEventRow = {
  id: string;
  repo_id: string;
  platform: string;
  session_id: string | null;
  query: string;
  claim_ids: string;
  /** Returned anchors that are real files (anchors_json also holds tags). */
  anchors_count: number;
  claims_count: number;
  packet_tokens: number;
  estimated_tokens_saved: number;
  reported_tokens_saved: number | null;
  /** JSON array of anchors the packet returned. Null on pre-attestation rows. */
  anchors_json: string | null;
  /** Measured token cost of those anchors. */
  anchor_tokens: number | null;
  /** JSON array of anchors the agent reported actually opening. */
  anchors_opened_json: string | null;
  /** 1 when the agent reported the packet answered it without more exploration. */
  answered: number | null;
  attested_at: string | null;
  created_at: string;
  local_ms: number | null;
  estimated_ms_saved: number | null;
  kind: string | null;
};

export type SessionRow = {
  platform: string;
  session_id: string;
  repo_id: string;
  last_seen: string;
};

export type ConversationNoteRow = {
  id: string;
  repo_id: string;
  platform: string;
  session_id: string | null;
  role: string;
  text: string;
  created_at: string;
};

export type SetupStateRow = {
  repo_id: string;
  platforms: string;
  setup_completed_at: string | null;
  updated_at: string;
};

export type AgentTaskStatus = "backlog" | "next" | "doing" | "blocked" | "done";

export type AgentTaskRow = {
  repo_id: string;
  id: string;
  title: string;
  body: string;
  status: AgentTaskStatus;
  anchors: string;
  source: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export const AGENT_TASK_STATUSES: readonly AgentTaskStatus[] = [
  "backlog",
  "next",
  "doing",
  "blocked",
  "done",
] as const;

export function normalizeTaskStatus(raw: unknown): AgentTaskStatus | null {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  return (AGENT_TASK_STATUSES as readonly string[]).includes(s) ? (s as AgentTaskStatus) : null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL UNIQUE,
  remote_url TEXT,
  root_path TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  platform TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS components (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  code_anchor TEXT,
  PRIMARY KEY(repo_id, id)
);

CREATE TABLE IF NOT EXISTS flows (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY(repo_id, id)
);

CREATE TABLE IF NOT EXISTS claims (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  code_anchors TEXT NOT NULL DEFAULT '[]',
  source_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(repo_id, id)
);

CREATE TABLE IF NOT EXISTS edges (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  from_type TEXT NOT NULL,
  to_id TEXT NOT NULL,
  to_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY(repo_id, id)
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  platform TEXT NOT NULL,
  session_id TEXT NOT NULL,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  last_seen TEXT NOT NULL,
  PRIMARY KEY(platform, session_id)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  session_id TEXT,
  query TEXT NOT NULL,
  claim_ids TEXT NOT NULL,
  anchors_count INTEGER NOT NULL,
  claims_count INTEGER NOT NULL,
  packet_tokens INTEGER NOT NULL,
  estimated_tokens_saved INTEGER NOT NULL,
  reported_tokens_saved INTEGER,
  created_at TEXT NOT NULL,
  local_ms INTEGER,
  estimated_ms_saved INTEGER,
  kind TEXT
);

CREATE TABLE IF NOT EXISTS setup_state (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  platforms TEXT NOT NULL,
  setup_completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_notes (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  session_id TEXT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposal_drafts (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  session_id TEXT,
  title TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'session-end',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_tasks (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog',
  anchors TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'ui',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY(repo_id, id)
);

CREATE TABLE IF NOT EXISTS skills (
  name TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  repo_id TEXT REFERENCES repos(id) ON DELETE SET NULL,
  content_hash TEXT NOT NULL,
  origin_hash TEXT,
  source TEXT NOT NULL DEFAULT 'local',
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_drafts (
  id TEXT PRIMARY KEY,
  repo_id TEXT REFERENCES repos(id) ON DELETE CASCADE,
  name TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT,
  kind TEXT NOT NULL DEFAULT 'suggestion',
  target_skill TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'session-end',
  session_id TEXT,
  reasons TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_uses (
  id TEXT PRIMARY KEY,
  skill_name TEXT NOT NULL,
  repo_id TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS claims_repo_idx ON claims(repo_id);
CREATE INDEX IF NOT EXISTS edges_repo_idx ON edges(repo_id);
CREATE INDEX IF NOT EXISTS components_repo_idx ON components(repo_id);
CREATE INDEX IF NOT EXISTS flows_repo_idx ON flows(repo_id);
CREATE INDEX IF NOT EXISTS agent_sessions_repo_idx ON agent_sessions(repo_id);
CREATE INDEX IF NOT EXISTS usage_events_repo_idx ON usage_events(repo_id);
CREATE INDEX IF NOT EXISTS usage_events_created_idx ON usage_events(created_at);
CREATE INDEX IF NOT EXISTS conversation_notes_repo_idx ON conversation_notes(repo_id);
CREATE INDEX IF NOT EXISTS conversation_notes_created_idx ON conversation_notes(created_at);
CREATE INDEX IF NOT EXISTS proposal_drafts_repo_idx ON proposal_drafts(repo_id);
CREATE INDEX IF NOT EXISTS proposal_drafts_status_idx ON proposal_drafts(status);
CREATE INDEX IF NOT EXISTS agent_tasks_repo_idx ON agent_tasks(repo_id);
CREATE INDEX IF NOT EXISTS agent_tasks_status_idx ON agent_tasks(repo_id, status);
CREATE INDEX IF NOT EXISTS skills_repo_idx ON skills(repo_id);
CREATE INDEX IF NOT EXISTS skill_drafts_status_idx ON skill_drafts(status);
CREATE INDEX IF NOT EXISTS skill_uses_session_idx ON skill_uses(session_id);
`;

/** One memory is a fact or a short session summary, not a document. */
export const CLAIM_TEXT_MAX_CHARS = 2000;

let cached: Database.Database | null = null;

export function openDb(): Database.Database {
  if (cached) return cached;
  ensureAmemHome();
  if (isDbEncryptedAtRest()) {
    try {
      unlockDatabase(resolvePassphrase(process.env.AMEM_PASSPHRASE));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `amem database is encrypted at rest. Unlock with \`amem unlock --passphrase …\` or set AMEM_PASSPHRASE. (${detail})`,
      );
    }
  }
  const db = new Database(dbPath());
  // busy_timeout first: switching to WAL needs a lock that another process may hold.
  // On a brand-new file SQLite can still return SQLITE_BUSY without waiting, so retry.
  db.pragma("busy_timeout = 5000");
  retryBusy(() => db.pragma("journal_mode = WAL"), () => true);
  db.pragma("foreign_keys = ON");
  migrate(db);
  cached = db;
  try {
    expireDueClaims();
  } catch {
    // A busy database must not block opening; the next open sweeps again.
  }
  return db;
}

/**
 * Schema steps, applied in order and recorded in PRAGMA user_version. Each step is also
 * idempotent, because databases from before the ladder start at version 0 with some or
 * all of it already in place. Append new steps; never edit or reorder old ones.
 */
const MIGRATIONS: Array<(db: Database.Database) => void> = [
  (db) => {
    db.exec(SCHEMA);
    migrateUsageEvents(db);
    migrateClaimsColumns(db);
    ensureClaimsFts(db);
    migrateClaimsFtsBootstrap(db);
    ensureProposalDrafts(db);
    ensureAgentTasks(db);
    ensureClaimsEmbed(db);
  },
  // 2: secrets written before every write path redacted them.
  (db) => redactStoredSecrets(db),
  // 3: content hashes of code anchors, so freshness compares bytes rather than mtimes.
  (db) => addColumn(db, "claims", "anchor_hashes", "TEXT"),
  // 4: activity log for the live Activity view. Metadata only: who called, which action,
  // which way data flowed, how big and how long. Never memory text, prompts or arguments.
  (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS activity_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        client TEXT NOT NULL,
        channel TEXT NOT NULL,
        action TEXT NOT NULL,
        direction TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 1,
        result_bytes INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS activity_events_ts_idx ON activity_events(ts);
    `),
  // 5: TTL on claims, and one FTS5 index over skills and tasks (claims keep claims_fts).
  (db) => {
    addColumn(db, "claims", "expires_at", "TEXT");
    db.exec(`CREATE INDEX IF NOT EXISTS claims_expires_idx ON claims(expires_at) WHERE expires_at IS NOT NULL`);
    ensureItemsFts(db);
    const tasks = db.prepare(`SELECT * FROM agent_tasks`).all() as AgentTaskRow[];
    for (const t of tasks) indexTaskFts(db, t);
  },
  // 6: real token use per session, read from the agent's own transcript, so amem's effect
  // is measured from what the model was billed for, not from amem's own estimate. `arm`
  // says what the session got: full memory, lean (automated), or none (holdout).
  (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_costs (
        session_id TEXT PRIMARY KEY,
        repo_id TEXT,
        platform TEXT NOT NULL,
        arm TEXT NOT NULL,
        automated INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        injected_bytes INTEGER NOT NULL DEFAULT 0,
        started_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_costs_updated_idx ON session_costs(updated_at);
    `),
];

function indexTaskFts(db: Database.Database, t: AgentTaskRow): void {
  upsertItemFts(db, {
    type: "task",
    ref: `${t.repo_id}:${t.id}`,
    repoId: t.repo_id,
    title: t.title,
    body: t.body ?? "",
    tags: [t.status],
  });
}

function redactStoredSecrets(db: Database.Database): void {
  const notes = db.prepare(`SELECT id, text FROM conversation_notes`).all() as Array<{ id: string; text: string }>;
  const setNote = db.prepare(`UPDATE conversation_notes SET text = ? WHERE id = ?`);
  for (const n of notes) {
    const clean = redactSecrets(n.text);
    if (clean !== n.text) setNote.run(clean, n.id);
  }
  const events = db.prepare(`SELECT id, query FROM usage_events`).all() as Array<{ id: string; query: string }>;
  const setQuery = db.prepare(`UPDATE usage_events SET query = ? WHERE id = ?`);
  for (const e of events) {
    const clean = redactSecrets(e.query ?? "");
    if (clean !== (e.query ?? "")) setQuery.run(clean, e.id);
  }
  const tasks = db.prepare(`SELECT repo_id, id, title, body FROM agent_tasks`).all() as Array<{ repo_id: string; id: string; title: string; body: string }>;
  const setTask = db.prepare(`UPDATE agent_tasks SET title = ?, body = ? WHERE repo_id = ? AND id = ?`);
  for (const t of tasks) {
    const title = redactSecrets(t.title);
    const body = redactSecrets(t.body);
    if (title !== t.title || body !== t.body) setTask.run(title, body, t.repo_id, t.id);
  }
  const claims = db.prepare(`SELECT * FROM claims`).all() as ClaimRow[];
  const setClaim = db.prepare(`UPDATE claims SET text = ? WHERE repo_id = ? AND id = ?`);
  for (const c of claims) {
    const text = redactSecrets(c.text);
    if (text === c.text) continue;
    setClaim.run(text, c.repo_id, c.id);
    upsertClaimFts(db, { ...c, text });
    if ((c.status ?? "active") === "active") upsertClaimEmbed(db, { ...c, text });
  }
}

export const SCHEMA_VERSION = MIGRATIONS.length;

function schemaVersion(db: Database.Database): number {
  return Number(db.pragma("user_version", { simple: true }) ?? 0);
}

/**
 * Bring the schema up to date. Several processes can start at once on a new database
 * (hooks, MCP servers, the dashboard), so the steps run under the write lock and the
 * version is read again once the lock is held: whoever got there first already did the work.
 */
function migrate(db: Database.Database): void {
  if (schemaVersion(db) >= SCHEMA_VERSION) return;
  immediateWithRetry(db, () => {
    const from = schemaVersion(db);
    if (from >= SCHEMA_VERSION) return;
    for (const step of MIGRATIONS.slice(from)) step(db);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  });
}

/** ALTER TABLE … ADD COLUMN that treats an existing column as already applied. */
function addColumn(db: Database.Database, table: string, column: string, type: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (err) {
    if (!/duplicate column name/i.test(String((err as Error)?.message))) throw err;
  }
}

function migrateUsageEvents(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(usage_events)").all() as { name: string }[];
  const have = new Set(cols.map((c) => c.name));
  const add = (column: string, type: string) => {
    if (!have.has(column)) addColumn(db, "usage_events", column, type);
  };
  add("local_ms", "INTEGER");
  add("estimated_ms_saved", "INTEGER");
  add("kind", "TEXT");
  // Attestation: what amem handed over, and what the agent still had to open.
  // Without the anchor list a reported saving cannot be recomputed or audited.
  add("anchors_json", "TEXT");
  add("anchor_tokens", "INTEGER");
  add("anchors_opened_json", "TEXT");
  add("answered", "INTEGER");
  add("attested_at", "TEXT");
}

function migrateClaimsColumns(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(claims)").all() as { name: string }[];
  const have = new Set(cols.map((c) => c.name));
  if (!have.has("status")) addColumn(db, "claims", "status", "TEXT NOT NULL DEFAULT 'active'");
  if (!have.has("superseded_by")) addColumn(db, "claims", "superseded_by", "TEXT");
  if (!have.has("pinned")) addColumn(db, "claims", "pinned", "INTEGER NOT NULL DEFAULT 0");
}

function ensureProposalDrafts(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proposal_drafts (
      id TEXT PRIMARY KEY,
      repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      session_id TEXT,
      title TEXT NOT NULL,
      proposal_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      source TEXT NOT NULL DEFAULT 'session-end',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proposal_drafts_repo_idx ON proposal_drafts(repo_id);
    CREATE INDEX IF NOT EXISTS proposal_drafts_status_idx ON proposal_drafts(status);
  `);
}

function ensureAgentTasks(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_tasks (
      repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'backlog',
      anchors TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'ui',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY(repo_id, id)
    );
    CREATE INDEX IF NOT EXISTS agent_tasks_repo_idx ON agent_tasks(repo_id);
    CREATE INDEX IF NOT EXISTS agent_tasks_status_idx ON agent_tasks(repo_id, status);
  `);
}

/** One-shot FTS rebuild flag so upgrades populate the index. */
function migrateClaimsFtsBootstrap(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS amem_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const row = db
    .prepare(`SELECT value FROM amem_meta WHERE key = 'claims_fts_v1'`)
    .get() as { value: string } | undefined;
  if (row?.value === "1") return;
  reindexAllClaimsFts(db);
  db.prepare(
    `INSERT INTO amem_meta (key, value) VALUES ('claims_fts_v1', '1')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run();
}

/** SQLITE_BUSY / SQLITE_LOCKED and their extended codes (BUSY_SNAPSHOT, …). */
export function isBusyError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code);
}

const WRITE_ATTEMPTS = 5;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Run a write as one IMMEDIATE transaction. IMMEDIATE takes the write lock up front, so
 * busy_timeout applies. A plain BEGIN that reads first and writes later fails at once with
 * SQLITE_BUSY when another process committed in between — which is what crashed concurrent
 * MCP servers. The retry covers the few busy cases the timeout does not.
 */
export function writeTx<T>(fn: () => T): T {
  return immediateWithRetry(openDb(), fn);
}

function immediateWithRetry<T>(db: Database.Database, fn: () => T): T {
  return retryBusy(() => db.transaction(fn).immediate(), () => !db.inTransaction);
}

function retryBusy<T>(fn: () => T, canRetry: () => boolean): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isBusyError(err) || !canRetry() || attempt >= WRITE_ATTEMPTS) throw err;
      Atomics.wait(sleepCell, 0, 0, 20 * 2 ** attempt + Math.random() * 40);
    }
  }
}

export function closeDb(): void {
  if (cached) {
    cached.close();
    cached = null;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

export function upsertRepo(...args: Parameters<typeof upsertRepoUnlocked>): ReturnType<typeof upsertRepoUnlocked> {
  return writeTx(() => upsertRepoUnlocked(...args));
}

function upsertRepoUnlocked(
  identity: RepoIdentity = detectRepoIdentity(),
  platform?: string,
): RepoRow {
  const db = openDb();
  const existing = db
    .prepare("SELECT * FROM repos WHERE repo_key = ?")
    .get(identity.repoKey) as RepoRow | undefined;

  const ts = nowIso();
  if (existing) {
    db.prepare(
      `UPDATE repos SET remote_url = ?, root_path = ?, repo_name = ?, default_branch = ?,
       platform = COALESCE(?, platform), updated_at = ? WHERE id = ?`,
    ).run(
      identity.remoteUrl,
      identity.rootPath,
      identity.repoName,
      identity.defaultBranch,
      platform ?? null,
      ts,
      existing.id,
    );
    return db.prepare("SELECT * FROM repos WHERE id = ?").get(existing.id) as RepoRow;
  }

  const id = newId("repo");
  db.prepare(
    `INSERT INTO repos (id, repo_key, remote_url, root_path, repo_name, default_branch, platform, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    identity.repoKey,
    identity.remoteUrl,
    identity.rootPath,
    identity.repoName,
    identity.defaultBranch,
    platform ?? null,
    ts,
    ts,
  );
  return db.prepare("SELECT * FROM repos WHERE id = ?").get(id) as RepoRow;
}

function normalizeFsPath(p: string): string {
  const resolved = resolve(p).replace(/[/\\]+$/, "");
  try {
    if (existsSync(resolved)) return realpathSync(resolved);
  } catch {
    // ignore
  }
  return resolved;
}

export function getRepoByCwd(cwd: string = process.cwd()): RepoRow | null {
  const identity = detectRepoIdentity(cwd);
  const db = openDb();
  const byKey = db
    .prepare("SELECT * FROM repos WHERE repo_key = ?")
    .get(identity.repoKey) as RepoRow | undefined;
  if (byKey) return byKey;

  const byExact = db
    .prepare("SELECT * FROM repos WHERE root_path = ?")
    .get(identity.rootPath) as RepoRow | undefined;
  if (byExact) return byExact;

  const want = normalizeFsPath(identity.rootPath);
  const rows = db.prepare("SELECT * FROM repos").all() as RepoRow[];
  return rows.find((r) => normalizeFsPath(r.root_path) === want) ?? null;
}

export function requireRepo(cwd: string = process.cwd()): RepoRow {
  const repo = getRepoByCwd(cwd);
  if (!repo) {
    throw new Error(
      "No amem binding here. Run `amem init --platform cursor|claude` in a git repo, or `amem init --workspace <name>` for an app.",
    );
  }
  return repo;
}

export function getMeta(key: string): string | null {
  const row = openDb()
    .prepare(`SELECT value FROM amem_meta WHERE key = ?`)
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(key: string, value: string): void {
  openDb()
    .prepare(
      `INSERT INTO amem_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

export function listClaims(
  repoId: string,
  opts: { includeSuperseded?: boolean } = {},
): ClaimRow[] {
  if (opts.includeSuperseded) {
    return openDb()
      .prepare(
        `SELECT * FROM claims WHERE repo_id = ?
         ORDER BY COALESCE(pinned, 0) DESC, updated_at DESC`,
      )
      .all(repoId) as ClaimRow[];
  }
  return openDb()
    .prepare(
      `SELECT * FROM claims WHERE repo_id = ?
       AND COALESCE(status, 'active') = 'active'
       AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY COALESCE(pinned, 0) DESC, updated_at DESC`,
    )
    .all(repoId, nowIso()) as ClaimRow[];
}

export function listClaimsAll(opts: { includeSuperseded?: boolean } = {}): ClaimRow[] {
  if (opts.includeSuperseded) {
    return openDb()
      .prepare(
        `SELECT * FROM claims
         ORDER BY COALESCE(pinned, 0) DESC, updated_at DESC`,
      )
      .all() as ClaimRow[];
  }
  return openDb()
    .prepare(
      `SELECT * FROM claims
       WHERE COALESCE(status, 'active') = 'active'
       AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY COALESCE(pinned, 0) DESC, updated_at DESC`,
    )
    .all(nowIso()) as ClaimRow[];
}

export function getClaim(repoId: string, claimId: string): ClaimRow | null {
  return (
    (openDb()
      .prepare("SELECT * FROM claims WHERE repo_id = ? AND id = ?")
      .get(repoId, claimId) as ClaimRow | undefined) ?? null
  );
}

/**
 * TTL: set (or clear, with null) when a claim stops being served. Recall already skips
 * claims past expires_at; expireDueClaims() later flips them to status 'expired'.
 */
export function setClaimExpiry(repoId: string, claimId: string, expiresAt: string | null): ClaimRow | null {
  return writeTx(() => {
    openDb()
      .prepare(`UPDATE claims SET expires_at = ? WHERE repo_id = ? AND id = ?`)
      .run(expiresAt, repoId, claimId);
    return getClaim(repoId, claimId);
  });
}

/**
 * Mark active claims past their expires_at as 'expired' (kept for history, not served)
 * and drop them from the search indexes. Reads first so the common case takes no lock.
 */
export function expireDueClaims(now: string = nowIso()): number {
  const db = openDb();
  const due = db
    .prepare(
      `SELECT repo_id, id FROM claims
       WHERE expires_at IS NOT NULL AND expires_at <= ? AND COALESCE(status, 'active') = 'active'`,
    )
    .all(now) as Array<{ repo_id: string; id: string }>;
  if (due.length === 0) return 0;
  return writeTx(() => {
    const stmt = db.prepare(`UPDATE claims SET status = 'expired', updated_at = ? WHERE repo_id = ? AND id = ?`);
    for (const c of due) {
      stmt.run(now, c.repo_id, c.id);
      removeClaimFts(db, c.repo_id, c.id);
      removeClaimEmbed(db, c.repo_id, c.id);
    }
    return due.length;
  });
}

export function updateClaim(...args: Parameters<typeof updateClaimUnlocked>): ReturnType<typeof updateClaimUnlocked> {
  return writeTx(() => updateClaimUnlocked(...args));
}

function updateClaimUnlocked(
  repoId: string,
  claimId: string,
  patch: {
    text?: string;
    kind?: string;
    code_anchors?: string[];
    pinned?: boolean;
  },
): ClaimRow | null {
  const existing = getClaim(repoId, claimId);
  if (!existing) return null;
  const ts = nowIso();
  const text = patch.text !== undefined ? patch.text.trim() : existing.text;
  const kind = patch.kind !== undefined ? patch.kind.trim() : existing.kind;
  const anchors =
    patch.code_anchors !== undefined
      ? JSON.stringify(patch.code_anchors)
      : existing.code_anchors;
  const root = getRepoById(repoId)?.root_path;
  if (patch.code_anchors !== undefined && root) {
    const outside = anchorsOutsideRoot(root, patch.code_anchors);
    if (outside.length) throw new Error(`code anchors must be inside the repo: ${outside.join(", ")}`);
  }
  // New text or anchors re-assert the claim against the files as they are now.
  const anchorHashes =
    patch.text !== undefined || patch.code_anchors !== undefined
      ? JSON.stringify(hashAnchors(root, parseAnchors(anchors)))
      : (existing.anchor_hashes ?? null);
  const pinned =
    patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (existing.pinned ?? 0);
  if (!text || !kind) throw new Error("claim text and kind are required");
  // Only new text is checked: pinning an older, longer memory must still work.
  if (patch.text !== undefined && text.length > CLAIM_TEXT_MAX_CHARS) {
    throw new Error(`claim text is ${text.length} characters; the limit is ${CLAIM_TEXT_MAX_CHARS}`);
  }
  const clean = redactSecrets(text);
  openDb()
    .prepare(
      `UPDATE claims SET text = ?, kind = ?, code_anchors = ?, anchor_hashes = ?, pinned = ?, updated_at = ?
       WHERE repo_id = ? AND id = ?`,
    )
    .run(clean, kind, anchors, anchorHashes, pinned, ts, repoId, claimId);
  const updated = getClaim(repoId, claimId);
  if (updated) {
    upsertClaimFts(openDb(), updated);
    upsertClaimEmbed(openDb(), updated);
  }
  return updated;
}

export function setClaimPinned(repoId: string, claimId: string, pinned: boolean): ClaimRow | null {
  return updateClaim(repoId, claimId, { pinned });
}

export function setClaimStatus(...args: Parameters<typeof setClaimStatusUnlocked>): ReturnType<typeof setClaimStatusUnlocked> {
  return writeTx(() => setClaimStatusUnlocked(...args));
}

function setClaimStatusUnlocked(
  repoId: string,
  claimId: string,
  status: "active" | "decayed" | "superseded",
): ClaimRow | null {
  const existing = getClaim(repoId, claimId);
  if (!existing) return null;
  const ts = nowIso();
  openDb()
    .prepare(`UPDATE claims SET status = ?, updated_at = ? WHERE repo_id = ? AND id = ?`)
    .run(status, ts, repoId, claimId);
  const updated = getClaim(repoId, claimId);
  if (updated) {
    upsertClaimFts(openDb(), updated);
    if ((updated.status ?? "active") !== "active") removeClaimEmbed(openDb(), repoId, claimId);
    else upsertClaimEmbed(openDb(), updated);
  }
  return updated;
}

export function deleteClaim(...args: Parameters<typeof deleteClaimUnlocked>): ReturnType<typeof deleteClaimUnlocked> {
  return writeTx(() => deleteClaimUnlocked(...args));
}

function deleteClaimUnlocked(repoId: string, claimId: string): boolean {
  const db = openDb();
  removeClaimFts(db, repoId, claimId);
  removeClaimEmbed(db, repoId, claimId);
  const result = db.prepare(`DELETE FROM claims WHERE repo_id = ? AND id = ?`).run(repoId, claimId);
  return Number(result.changes ?? 0) > 0;
}

/** Reindex FTS + local embeddings for one repo (after propose apply / wipe helpers). */
export function reindexClaimsSearch(repoId: string): void {
  const db = openDb();
  reindexRepoClaimsFts(db, repoId);
  reindexRepoEmbeds(db, repoId);
}

export function listComponents(repoId: string): ComponentRow[] {
  return openDb()
    .prepare("SELECT * FROM components WHERE repo_id = ? ORDER BY name")
    .all(repoId) as ComponentRow[];
}

export function listComponentsAll(): ComponentRow[] {
  return openDb().prepare("SELECT * FROM components ORDER BY name").all() as ComponentRow[];
}

export function listFlows(repoId: string): FlowRow[] {
  return openDb()
    .prepare("SELECT * FROM flows WHERE repo_id = ? ORDER BY name")
    .all(repoId) as FlowRow[];
}

export function listFlowsAll(): FlowRow[] {
  return openDb().prepare("SELECT * FROM flows ORDER BY name").all() as FlowRow[];
}

export function listEdges(repoId: string): EdgeRow[] {
  return openDb()
    .prepare("SELECT * FROM edges WHERE repo_id = ?")
    .all(repoId) as EdgeRow[];
}

export function listEdgesAll(): EdgeRow[] {
  return openDb().prepare("SELECT * FROM edges").all() as EdgeRow[];
}

export function wipeRepo(...args: Parameters<typeof wipeRepoUnlocked>): ReturnType<typeof wipeRepoUnlocked> {
  return writeTx(() => wipeRepoUnlocked(...args));
}

function wipeRepoUnlocked(repoId: string): void {
  const db = openDb();
  const claimIds = db
    .prepare("SELECT id FROM claims WHERE repo_id = ?")
    .all(repoId) as Array<{ id: string }>;
  for (const c of claimIds) {
    removeClaimFts(db, repoId, c.id);
    removeClaimEmbed(db, repoId, c.id);
  }
  db.prepare("DELETE FROM repos WHERE id = ?").run(repoId);
}

/** Delete every bound repo (cascade clears claims/flows/usage). Returns count wiped. */
export function wipeAllRepos(...args: Parameters<typeof wipeAllReposUnlocked>): ReturnType<typeof wipeAllReposUnlocked> {
  return writeTx(() => wipeAllReposUnlocked(...args));
}

function wipeAllReposUnlocked(): number {
  const db = openDb();
  const row = db.prepare("SELECT COUNT(*) AS c FROM repos").get() as { c: number };
  const repos = db.prepare("SELECT id FROM repos").all() as Array<{ id: string }>;
  for (const r of repos) {
    const claimIds = db
      .prepare("SELECT id FROM claims WHERE repo_id = ?")
      .all(r.id) as Array<{ id: string }>;
    for (const c of claimIds) {
      removeClaimFts(db, r.id, c.id);
      removeClaimEmbed(db, r.id, c.id);
    }
  }
  db.exec("DELETE FROM repos");
  db.exec("DELETE FROM activity_events");
  return row.c;
}

export function touchSession(
  platform: string,
  sessionId: string,
  repoId: string,
): void {
  openDb()
    .prepare(
      `INSERT INTO agent_sessions (platform, session_id, repo_id, last_seen)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(platform, session_id) DO UPDATE SET
         repo_id = excluded.repo_id,
         last_seen = excluded.last_seen`,
    )
    .run(platform, sessionId, repoId, nowIso());
}

export function insertUsageEvent(...args: Parameters<typeof insertUsageEventUnlocked>): ReturnType<typeof insertUsageEventUnlocked> {
  return writeTx(() => insertUsageEventUnlocked(...args));
}

function insertUsageEventUnlocked(input: {
  repoId: string;
  platform: string;
  sessionId?: string | null;
  query: string;
  claimIds: string[];
  anchorsCount: number;
  claimsCount: number;
  packetTokens: number;
  estimatedTokensSaved: number;
  localMs?: number | null;
  estimatedMsSaved?: number | null;
  kind?: string | null;
  /** Anchors the packet returned — kept so a saving can be attested later. */
  anchors?: string[];
  anchorTokens?: number | null;
}): UsageEventRow {
  const id = newId("usage");
  const ts = nowIso();
  if (input.sessionId) {
    touchSession(input.platform, input.sessionId, input.repoId);
  }
  openDb()
    .prepare(
      `INSERT INTO usage_events (
         id, repo_id, platform, session_id, query, claim_ids,
         anchors_count, claims_count, packet_tokens, estimated_tokens_saved,
         reported_tokens_saved, created_at, local_ms, estimated_ms_saved, kind,
         anchors_json, anchor_tokens
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.repoId,
      input.platform,
      input.sessionId ?? null,
      redactSecrets(input.query),
      JSON.stringify(input.claimIds),
      input.anchorsCount,
      input.claimsCount,
      input.packetTokens,
      input.estimatedTokensSaved,
      ts,
      input.localMs ?? null,
      input.estimatedMsSaved ?? null,
      input.kind ?? null,
      input.anchors ? JSON.stringify(input.anchors) : null,
      input.anchorTokens ?? null,
    );
  return openDb().prepare("SELECT * FROM usage_events WHERE id = ?").get(id) as UsageEventRow;
}

export function listSessions(repoId: string): SessionRow[] {
  return openDb()
    .prepare(
      `SELECT * FROM agent_sessions WHERE repo_id = ? ORDER BY last_seen DESC`,
    )
    .all(repoId) as SessionRow[];
}

export function listSessionsAll(): SessionRow[] {
  return openDb()
    .prepare(`SELECT * FROM agent_sessions ORDER BY last_seen DESC`)
    .all() as SessionRow[];
}

export function getUsageEvent(eventId: string): UsageEventRow | null {
  return (
    (openDb()
      .prepare("SELECT * FROM usage_events WHERE id = ?")
      .get(eventId) as UsageEventRow | undefined) ?? null
  );
}

export function latestUsageEvent(repoId: string, platform?: string | null): UsageEventRow | null {
  const db = openDb();
  const row = platform
    ? db
        .prepare(
          `SELECT * FROM usage_events WHERE repo_id = ? AND platform = ?
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(repoId, platform)
    : db
        .prepare(`SELECT * FROM usage_events WHERE repo_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(repoId);
  return (row as UsageEventRow | undefined) ?? null;
}

/**
 * Record what the agent actually opened. `reportedTokensSaved` is computed by
 * the caller from measured file sizes — this only persists it, along with the
 * evidence, so the number can be re-derived instead of taken on faith.
 */
export function setUsageAttestation(
  eventId: string,
  input: {
    anchorsOpened: string[];
    answered: boolean;
    reportedTokensSaved: number;
    anchors?: string[];
    anchorTokens?: number | null;
  },
): UsageEventRow {
  const existing = getUsageEvent(eventId);
  if (!existing) throw new Error(`Unknown usage event: ${eventId}`);
  openDb()
    .prepare(
      `UPDATE usage_events
         SET anchors_opened_json = ?, answered = ?, attested_at = ?,
             reported_tokens_saved = ?,
             anchors_json = COALESCE(anchors_json, ?),
             anchor_tokens = COALESCE(?, anchor_tokens)
       WHERE id = ?`,
    )
    .run(
      JSON.stringify(input.anchorsOpened),
      input.answered ? 1 : 0,
      nowIso(),
      Math.round(input.reportedTokensSaved),
      input.anchors ? JSON.stringify(input.anchors) : null,
      input.anchorTokens ?? null,
      eventId,
    );
  return getUsageEvent(eventId) as UsageEventRow;
}

/** Rewrite recomputed savings onto a historical event (backfill). */
export function setRecomputedSavings(input: {
  id: string;
  estimatedTokensSaved: number;
  /** Null leaves the stored value alone (event was never attested). */
  reportedTokensSaved: number | null;
  anchorsCount: number;
  anchorTokens: number;
  estimatedMsSaved: number;
  anchors: string[];
}): void {
  openDb()
    .prepare(
      `UPDATE usage_events
         SET estimated_tokens_saved = ?,
             reported_tokens_saved = COALESCE(?, reported_tokens_saved),
             anchors_count = ?,
             anchor_tokens = ?,
             estimated_ms_saved = ?,
             anchors_json = COALESCE(anchors_json, ?)
       WHERE id = ?`,
    )
    .run(
      Math.round(input.estimatedTokensSaved),
      input.reportedTokensSaved == null ? null : Math.round(input.reportedTokensSaved),
      input.anchorsCount,
      input.anchorTokens,
      input.estimatedMsSaved,
      JSON.stringify(input.anchors),
      input.id,
    );
}

/** Events from one session that nobody has attested yet. */
export function listUnattestedEvents(
  repoId: string,
  sessionId: string,
  limit = 25,
): UsageEventRow[] {
  return openDb()
    .prepare(
      `SELECT * FROM usage_events
        WHERE repo_id = ? AND session_id = ? AND attested_at IS NULL
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(repoId, sessionId, limit) as UsageEventRow[];
}

/** Claim ids this session has already been handed, so a prompt does not repeat them. */
export function listSessionClaimIds(repoId: string, sessionId: string): Set<string> {
  const rows = openDb()
    .prepare(`SELECT claim_ids FROM usage_events WHERE repo_id = ? AND session_id = ? AND claims_count > 0`)
    .all(repoId, sessionId) as Array<{ claim_ids: string | null }>;
  const seen = new Set<string>();
  for (const r of rows) {
    try {
      const ids = JSON.parse(r.claim_ids || "[]") as unknown;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") seen.add(id);
    } catch {
      // a damaged row only means a claim may repeat
    }
  }
  return seen;
}

export type SessionCostRow = {
  session_id: string;
  repo_id: string | null;
  platform: string;
  arm: string;
  automated: number;
  model: string | null;
  turns: number;
  input_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  injected_bytes: number;
  started_at: string | null;
  updated_at: string;
};

/** Upsert a session's measured token totals (recomputed from the whole transcript each time). */
export function upsertSessionCost(row: Omit<SessionCostRow, "updated_at">): void {
  openDb()
    .prepare(
      `INSERT INTO session_costs (session_id, repo_id, platform, arm, automated, model, turns, input_tokens,
         cache_write_tokens, cache_read_tokens, output_tokens, injected_bytes, started_at, updated_at)
       VALUES (@session_id, @repo_id, @platform, @arm, @automated, @model, @turns, @input_tokens,
         @cache_write_tokens, @cache_read_tokens, @output_tokens, @injected_bytes, @started_at, @updated_at)
       ON CONFLICT(session_id) DO UPDATE SET
         repo_id = excluded.repo_id, platform = excluded.platform,
         -- the arm recorded when context was (or was not) sent is the truth; keep it
         arm = session_costs.arm, automated = MAX(session_costs.automated, excluded.automated),
         model = excluded.model, turns = excluded.turns,
         input_tokens = excluded.input_tokens, cache_write_tokens = excluded.cache_write_tokens,
         cache_read_tokens = excluded.cache_read_tokens, output_tokens = excluded.output_tokens,
         injected_bytes = MAX(session_costs.injected_bytes, excluded.injected_bytes),
         started_at = COALESCE(session_costs.started_at, excluded.started_at),
         updated_at = excluded.updated_at`,
    )
    .run({ ...row, updated_at: new Date().toISOString() });
}

/** Add bytes amem injected into a session (called by the hooks as they send context). */
export function addSessionInjectedBytes(sessionId: string, platform: string, arm: string, automated: boolean, bytes: number): void {
  const now = new Date().toISOString();
  openDb()
    .prepare(
      `INSERT INTO session_costs (session_id, platform, arm, automated, injected_bytes, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET injected_bytes = session_costs.injected_bytes + excluded.injected_bytes,
         arm = excluded.arm, automated = excluded.automated, updated_at = excluded.updated_at`,
    )
    .run(sessionId, platform, arm, automated ? 1 : 0, bytes, now, now);
}

export function listSessionCosts(sinceIso: string): SessionCostRow[] {
  return openDb()
    .prepare(`SELECT * FROM session_costs WHERE updated_at >= ? AND turns > 0 ORDER BY updated_at DESC`)
    .all(sinceIso) as SessionCostRow[];
}

export function listAllUsageEvents(repoId?: string | null): UsageEventRow[] {
  const db = openDb();
  return (
    repoId
      ? db
          .prepare("SELECT * FROM usage_events WHERE repo_id = ? ORDER BY created_at ASC")
          .all(repoId)
      : db.prepare("SELECT * FROM usage_events ORDER BY created_at ASC").all()
  ) as UsageEventRow[];
}

export function setReportedTokensSaved(eventId: string, saved: number): UsageEventRow {
  const row = openDb()
    .prepare("SELECT * FROM usage_events WHERE id = ?")
    .get(eventId) as UsageEventRow | undefined;
  if (!row) throw new Error(`Unknown usage event: ${eventId}`);
  openDb()
    .prepare("UPDATE usage_events SET reported_tokens_saved = ? WHERE id = ?")
    .run(saved, eventId);
  return openDb().prepare("SELECT * FROM usage_events WHERE id = ?").get(eventId) as UsageEventRow;
}

export function setReportedOnLatest(
  repoId: string,
  platform: string,
  saved: number,
): UsageEventRow {
  const row = openDb()
    .prepare(
      `SELECT * FROM usage_events WHERE repo_id = ? AND platform = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(repoId, platform) as UsageEventRow | undefined;
  if (!row) throw new Error("No usage events to update for this platform");
  return setReportedTokensSaved(row.id, saved);
}

export function listUsageEvents(opts: {
  repoId?: string | null;
  days?: number;
}): UsageEventRow[] {
  const days = opts.days ?? 30;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  if (opts.repoId) {
    return openDb()
      .prepare(
        `SELECT * FROM usage_events WHERE repo_id = ? AND created_at >= ?
         ORDER BY created_at DESC`,
      )
      .all(opts.repoId, since) as UsageEventRow[];
  }
  return openDb()
    .prepare(
      `SELECT * FROM usage_events WHERE created_at >= ? ORDER BY created_at DESC`,
    )
    .all(since) as UsageEventRow[];
}

export function listRepos(): RepoRow[] {
  return openDb()
    .prepare("SELECT * FROM repos ORDER BY updated_at DESC")
    .all() as RepoRow[];
}

export function getSetupState(repoId: string): SetupStateRow | null {
  return (
    (openDb()
      .prepare("SELECT * FROM setup_state WHERE repo_id = ?")
      .get(repoId) as SetupStateRow | undefined) ?? null
  );
}

export function upsertSetupState(
  repoId: string,
  platforms: string[],
  completed: boolean,
): SetupStateRow {
  const ts = nowIso();
  const existing = getSetupState(repoId);
  const completedAt = completed
    ? (existing?.setup_completed_at ?? ts)
    : existing?.setup_completed_at ?? null;
  openDb()
    .prepare(
      `INSERT INTO setup_state (repo_id, platforms, setup_completed_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(repo_id) DO UPDATE SET
         platforms = excluded.platforms,
         setup_completed_at = COALESCE(excluded.setup_completed_at, setup_state.setup_completed_at),
         updated_at = excluded.updated_at`,
    )
    .run(repoId, JSON.stringify(platforms), completed ? completedAt ?? ts : completedAt, ts);
  if (completed && !existing?.setup_completed_at) {
    openDb()
      .prepare("UPDATE setup_state SET setup_completed_at = ? WHERE repo_id = ?")
      .run(ts, repoId);
  }
  return getSetupState(repoId)!;
}

export function getRepoById(id: string): RepoRow | null {
  return (
    (openDb().prepare("SELECT * FROM repos WHERE id = ?").get(id) as RepoRow | undefined) ??
    null
  );
}

export function getRepoByName(name: string): RepoRow | null {
  const byId = getRepoById(name);
  if (byId) return byId;
  const raw = name.trim();
  if (!raw) return null;
  let slug: string;
  try {
    slug = slugifyWorkspace(raw);
  } catch {
    return null;
  }
  const rows = listRepos();
  const lower = raw.toLowerCase();
  return (
    rows.find((r) => parseWorkspaceSlug(r.remote_url) === slug) ??
    rows.find((r) => r.repo_name.toLowerCase() === lower) ??
    rows.find((r) => {
      try {
        return slugifyWorkspace(r.repo_name) === slug;
      } catch {
        return false;
      }
    }) ??
    null
  );
}

/** Change a workspace display name. Keeps id, repo_key, and amem:// slug so memory stays bound. */
export function renameWorkspace(repoId: string, displayName: string): RepoRow {
  const repo = getRepoById(repoId);
  if (!repo) throw new Error("Workspace not found");
  if (!parseWorkspaceSlug(repo.remote_url)) {
    throw new Error("Only named workspaces can be renamed (git repos follow the folder / remote name)");
  }
  const label = displayName.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!label) throw new Error("Name required");
  slugifyWorkspace(label);
  const ts = nowIso();
  openDb()
    .prepare("UPDATE repos SET repo_name = ?, updated_at = ? WHERE id = ?")
    .run(label, ts, repoId);
  return getRepoById(repoId)!;
}

export function insertConversationNote(...args: Parameters<typeof insertConversationNoteUnlocked>): ReturnType<typeof insertConversationNoteUnlocked> {
  return writeTx(() => insertConversationNoteUnlocked(...args));
}

function insertConversationNoteUnlocked(input: {
  repoId: string;
  platform: string;
  sessionId?: string | null;
  role: string;
  text: string;
}): ConversationNoteRow {
  const id = newId("note");
  const ts = nowIso();
  const text = redactSecrets(input.text.trim()).slice(0, 2000);
  openDb()
    .prepare(
      `INSERT INTO conversation_notes (id, repo_id, platform, session_id, role, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.repoId, input.platform, input.sessionId ?? null, input.role, text, ts);
  pruneConversationNotes(input.repoId);
  return openDb()
    .prepare("SELECT * FROM conversation_notes WHERE id = ?")
    .get(id) as ConversationNoteRow;
}

function pruneConversationNotes(repoId: string): void {
  const cutoff = openDb()
    .prepare(
      `SELECT created_at FROM conversation_notes WHERE repo_id = ?
       ORDER BY created_at DESC LIMIT 1 OFFSET 100`,
    )
    .get(repoId) as { created_at: string } | undefined;
  if (!cutoff) return;
  openDb()
    .prepare("DELETE FROM conversation_notes WHERE repo_id = ? AND created_at < ?")
    .run(repoId, cutoff.created_at);
}

export function listConversationNotes(repoId: string, limit = 40): ConversationNoteRow[] {
  return openDb()
    .prepare(
      `SELECT * FROM conversation_notes WHERE repo_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(repoId, limit) as ConversationNoteRow[];
}

export function insertProposalDraft(input: {
  repoId: string;
  platform: string;
  sessionId?: string | null;
  title: string;
  proposal: unknown;
  source?: string;
}): ProposalDraftRow {
  const id = newId("draft");
  const ts = nowIso();
  openDb()
    .prepare(
      `INSERT INTO proposal_drafts (
         id, repo_id, platform, session_id, title, proposal_json, status, source, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    .run(
      id,
      input.repoId,
      input.platform,
      input.sessionId ?? null,
      redactSecrets(input.title).slice(0, 200),
      JSON.stringify(redactDeep(input.proposal)),
      input.source ?? "session-end",
      ts,
      ts,
    );
  return getProposalDraft(id)!;
}

export function getProposalDraft(id: string): ProposalDraftRow | null {
  return (
    (openDb().prepare(`SELECT * FROM proposal_drafts WHERE id = ?`).get(id) as
      | ProposalDraftRow
      | undefined) ?? null
  );
}

export function listProposalDrafts(
  repoId: string,
  opts: { status?: string; limit?: number } = {},
): ProposalDraftRow[] {
  const limit = opts.limit ?? 40;
  if (opts.status) {
    return openDb()
      .prepare(
        `SELECT * FROM proposal_drafts WHERE repo_id = ? AND status = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(repoId, opts.status, limit) as ProposalDraftRow[];
  }
  return openDb()
    .prepare(
      `SELECT * FROM proposal_drafts WHERE repo_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(repoId, limit) as ProposalDraftRow[];
}

export function listProposalDraftsAll(opts: { status?: string; limit?: number } = {}): ProposalDraftRow[] {
  const limit = opts.limit ?? 80;
  if (opts.status) {
    return openDb()
      .prepare(
        `SELECT * FROM proposal_drafts WHERE status = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(opts.status, limit) as ProposalDraftRow[];
  }
  return openDb()
    .prepare(`SELECT * FROM proposal_drafts ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as ProposalDraftRow[];
}

export function countProposalDrafts(repoId: string, status = "pending"): number {
  const row = openDb()
    .prepare(`SELECT COUNT(*) AS n FROM proposal_drafts WHERE repo_id = ? AND status = ?`)
    .get(repoId, status) as { n: number };
  return Number(row?.n || 0);
}

export function countProposalDraftsAll(status = "pending"): number {
  const row = openDb()
    .prepare(`SELECT COUNT(*) AS n FROM proposal_drafts WHERE status = ?`)
    .get(status) as { n: number };
  return Number(row?.n || 0);
}

export function setProposalDraftStatus(
  id: string,
  status: "pending" | "applied" | "dismissed",
): ProposalDraftRow | null {
  const ts = nowIso();
  openDb()
    .prepare(`UPDATE proposal_drafts SET status = ?, updated_at = ? WHERE id = ?`)
    .run(status, ts, id);
  return getProposalDraft(id);
}

function encodeTaskAnchors(anchors?: string[] | null): string {
  const list = (anchors ?? [])
    .filter((a): a is string => typeof a === "string" && Boolean(a.trim()))
    .map((a) => a.trim().slice(0, 200))
    .slice(0, 20);
  return JSON.stringify(list);
}

const TASK_STATUS_ORDER: Record<AgentTaskStatus, number> = {
  doing: 0,
  next: 1,
  blocked: 2,
  backlog: 3,
  done: 4,
};

export type SkillRow = {
  name: string;
  path: string;
  description: string;
  version: string | null;
  tags: string;
  repo_id: string | null;
  content_hash: string;
  origin_hash: string | null;
  source: string;
  uses: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
};

export function listSkillRows(): SkillRow[] {
  return openDb().prepare(`SELECT * FROM skills ORDER BY name`).all() as SkillRow[];
}

export function getSkillRow(name: string): SkillRow | null {
  return (
    (openDb().prepare(`SELECT * FROM skills WHERE name = ?`).get(name) as SkillRow | undefined) ??
    null
  );
}

/**
 * Index one skill found on disk. Disk is the source of truth, so this only ever refreshes
 * derived columns — it must not clobber the repo tag or usage counters a user built up.
 */
export function upsertSkillRow(...args: Parameters<typeof upsertSkillRowUnlocked>): ReturnType<typeof upsertSkillRowUnlocked> {
  return writeTx(() => upsertSkillRowUnlocked(...args));
}

function upsertSkillRowUnlocked(input: {
  name: string;
  path: string;
  description?: string;
  version?: string | null;
  tags?: string[];
  contentHash: string;
  source?: string;
  repoId?: string | null;
}): SkillRow {
  const ts = nowIso();
  const existing = getSkillRow(input.name);
  const tags = JSON.stringify(input.tags ?? []);
  if (existing) {
    openDb()
      .prepare(
        `UPDATE skills SET path = ?, description = ?, version = ?, tags = ?,
         content_hash = ?, source = ?, updated_at = ? WHERE name = ?`,
      )
      .run(
        input.path,
        redactSecrets(input.description ?? ""),
        input.version ?? null,
        tags,
        input.contentHash,
        input.source ?? existing.source,
        ts,
        input.name,
      );
    if (input.repoId !== undefined) setSkillRepo(input.name, input.repoId);
    return getSkillRow(input.name)!;
  }
  openDb()
    .prepare(
      `INSERT INTO skills (name, path, description, version, tags, repo_id, content_hash,
        origin_hash, source, uses, last_used_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    )
    .run(
      input.name,
      input.path,
      redactSecrets(input.description ?? ""),
      input.version ?? null,
      tags,
      input.repoId ?? null,
      input.contentHash,
      input.contentHash,
      input.source ?? "local",
      ts,
      ts,
    );
  return getSkillRow(input.name)!;
}

/** Optional memory tag. Skills are a global library; the tag is only a filter hint. */
export function setSkillRepo(name: string, repoId: string | null): void {
  openDb()
    .prepare(`UPDATE skills SET repo_id = ?, updated_at = ? WHERE name = ?`)
    .run(repoId, nowIso(), name);
}

export function deleteSkillRow(name: string): boolean {
  const info = openDb().prepare(`DELETE FROM skills WHERE name = ?`).run(name);
  return Number(info.changes || 0) > 0;
}

/** Drop index rows whose skill is no longer on disk. */
export function pruneSkillRows(keepNames: string[]): number {
  const keep = new Set(keepNames);
  let removed = 0;
  for (const row of listSkillRows()) {
    if (!keep.has(row.name)) {
      deleteSkillRow(row.name);
      removed += 1;
    }
  }
  return removed;
}

export function recordSkillUse(
  name: string,
  ctx: { repoId?: string | null; sessionId?: string | null } = {},
): void {
  openDb()
    .prepare(`UPDATE skills SET uses = uses + 1, last_used_at = ? WHERE name = ?`)
    .run(nowIso(), name);
  // Per-session trail so session-end can tell which procedures were actually followed.
  openDb()
    .prepare(
      `INSERT INTO skill_uses (id, skill_name, repo_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(newId("skilluse"), name, ctx.repoId ?? null, ctx.sessionId ?? null, nowIso());
}

/**
 * Skills used recently in a repo. MCP clients do not always carry a session id, so
 * recency in the same memory is the fallback for correlating a view to a session.
 */
export function listRecentSkillUses(repoId: string, minutes = 120, limit = 5): string[] {
  const since = new Date(Date.now() - minutes * 60_000).toISOString();
  const rows = openDb()
    .prepare(
      `SELECT skill_name, MAX(created_at) AS last FROM skill_uses
       WHERE repo_id = ? AND created_at >= ? GROUP BY skill_name ORDER BY last DESC LIMIT ?`,
    )
    .all(repoId, since, limit) as Array<{ skill_name: string }>;
  return rows.map((r) => r.skill_name);
}

export function listSkillsUsedInSession(sessionId: string, limit = 5): string[] {
  if (!sessionId) return [];
  const rows = openDb()
    .prepare(
      `SELECT skill_name, MAX(created_at) AS last FROM skill_uses
       WHERE session_id = ? GROUP BY skill_name ORDER BY last DESC LIMIT ?`,
    )
    .all(sessionId, limit) as Array<{ skill_name: string }>;
  return rows.map((r) => r.skill_name);
}

export type SkillDraftRow = {
  id: string;
  repo_id: string | null;
  name: string | null;
  title: string;
  summary: string;
  content: string | null;
  kind: string;
  target_skill: string | null;
  status: string;
  source: string;
  session_id: string | null;
  reasons: string;
  created_at: string;
  updated_at: string;
};

export function insertSkillDraft(input: {
  repoId?: string | null;
  name?: string | null;
  title: string;
  summary?: string;
  content?: string | null;
  kind?: "suggestion" | "create" | "revision";
  targetSkill?: string | null;
  source?: string;
  sessionId?: string | null;
  reasons?: string[];
}): SkillDraftRow {
  const id = newId("skilldraft");
  const ts = nowIso();
  openDb()
    .prepare(
      `INSERT INTO skill_drafts (id, repo_id, name, title, summary, content, kind, target_skill,
        status, source, session_id, reasons, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.repoId ?? null,
      input.name ?? null,
      redactSecrets(input.title),
      redactSecrets(input.summary ?? ""),
      input.content == null ? null : redactSecrets(input.content),
      input.kind ?? "suggestion",
      input.targetSkill ?? null,
      input.source ?? "session-end",
      input.sessionId ?? null,
      JSON.stringify(input.reasons ?? []),
      ts,
      ts,
    );
  return getSkillDraft(id)!;
}

export function getSkillDraft(id: string): SkillDraftRow | null {
  return (
    (openDb().prepare(`SELECT * FROM skill_drafts WHERE id = ?`).get(id) as
      | SkillDraftRow
      | undefined) ?? null
  );
}

export function listSkillDrafts(
  opts: { status?: string; repoId?: string; limit?: number } = {},
): SkillDraftRow[] {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.status) {
    where.push("status = ?");
    args.push(opts.status);
  }
  if (opts.repoId) {
    where.push("repo_id = ?");
    args.push(opts.repoId);
  }
  const sql = `SELECT * FROM skill_drafts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
  return openDb()
    .prepare(sql)
    .all(...args, limit) as SkillDraftRow[];
}

export function setSkillDraftStatus(id: string, status: string): SkillDraftRow | null {
  openDb()
    .prepare(`UPDATE skill_drafts SET status = ?, updated_at = ? WHERE id = ?`)
    .run(status, nowIso(), id);
  return getSkillDraft(id);
}

export function skillDraftExists(source: string): boolean {
  const row = openDb()
    .prepare(`SELECT 1 AS hit FROM skill_drafts WHERE source = ? LIMIT 1`)
    .get(source) as { hit: number } | undefined;
  return Boolean(row);
}

export function getTask(repoId: string, id: string): AgentTaskRow | null {
  return (
    (openDb()
      .prepare(`SELECT * FROM agent_tasks WHERE repo_id = ? AND id = ?`)
      .get(repoId, id) as AgentTaskRow | undefined) ?? null
  );
}

export function listTasks(
  repoId: string,
  opts: { status?: AgentTaskStatus; includeDone?: boolean; limit?: number } = {},
): AgentTaskRow[] {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 100));
  let rows: AgentTaskRow[];
  if (opts.status) {
    rows = openDb()
      .prepare(
        `SELECT * FROM agent_tasks WHERE repo_id = ? AND status = ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(repoId, opts.status, limit) as AgentTaskRow[];
  } else if (opts.includeDone) {
    rows = openDb()
      .prepare(
        `SELECT * FROM agent_tasks WHERE repo_id = ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(repoId, limit) as AgentTaskRow[];
  } else {
    rows = openDb()
      .prepare(
        `SELECT * FROM agent_tasks WHERE repo_id = ? AND status != 'done'
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(repoId, limit) as AgentTaskRow[];
  }
  return rows.sort(
    (a, b) =>
      (TASK_STATUS_ORDER[a.status] ?? 9) - (TASK_STATUS_ORDER[b.status] ?? 9) ||
      b.updated_at.localeCompare(a.updated_at),
  );
}

/**
 * Tasks across every memory. The UI's "All memory" scope needs this because agents file
 * tasks against whatever repo they were working in, which is often not the repo the UI
 * was launched from — without it those tasks are invisible.
 */
export function listTasksAll(
  opts: { status?: AgentTaskStatus; includeDone?: boolean; limit?: number } = {},
): AgentTaskRow[] {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  let rows: AgentTaskRow[];
  if (opts.status) {
    rows = openDb()
      .prepare(`SELECT * FROM agent_tasks WHERE status = ? ORDER BY updated_at DESC LIMIT ?`)
      .all(opts.status, limit) as AgentTaskRow[];
  } else if (opts.includeDone) {
    rows = openDb()
      .prepare(`SELECT * FROM agent_tasks ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as AgentTaskRow[];
  } else {
    rows = openDb()
      .prepare(`SELECT * FROM agent_tasks WHERE status != 'done' ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as AgentTaskRow[];
  }
  return rows.sort(
    (a, b) =>
      (TASK_STATUS_ORDER[a.status] ?? 9) - (TASK_STATUS_ORDER[b.status] ?? 9) ||
      b.updated_at.localeCompare(a.updated_at),
  );
}

export function countTasksAll(opts: { status?: AgentTaskStatus; openOnly?: boolean } = {}): number {
  if (opts.status) {
    const row = openDb()
      .prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE status = ?`)
      .get(opts.status) as { n: number };
    return Number(row?.n || 0);
  }
  if (opts.openOnly) {
    const row = openDb()
      .prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE status != 'done'`)
      .get() as { n: number };
    return Number(row?.n || 0);
  }
  const row = openDb().prepare(`SELECT COUNT(*) AS n FROM agent_tasks`).get() as { n: number };
  return Number(row?.n || 0);
}

/** Find a task without knowing its repo, so all-memory edits can resolve their owner. */
export function findTaskAnyRepo(id: string): AgentTaskRow | null {
  return (
    (openDb().prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(id) as
      | AgentTaskRow
      | undefined) ?? null
  );
}

/** Open tasks for context injection — prefer doing/next/blocked, then backlog. */
export function listOpenTasksForContext(repoId: string, limit = 8): AgentTaskRow[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM agent_tasks WHERE repo_id = ? AND status != 'done'
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(repoId, Math.max(limit * 3, 24)) as AgentTaskRow[];
  return rows
    .sort(
      (a, b) =>
        (TASK_STATUS_ORDER[a.status] ?? 9) - (TASK_STATUS_ORDER[b.status] ?? 9) ||
        b.updated_at.localeCompare(a.updated_at),
    )
    .slice(0, limit);
}

export function countTasks(
  repoId: string,
  opts: { status?: AgentTaskStatus; openOnly?: boolean } = {},
): number {
  if (opts.status) {
    const row = openDb()
      .prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE repo_id = ? AND status = ?`)
      .get(repoId, opts.status) as { n: number };
    return Number(row?.n || 0);
  }
  if (opts.openOnly) {
    const row = openDb()
      .prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE repo_id = ? AND status != 'done'`)
      .get(repoId) as { n: number };
    return Number(row?.n || 0);
  }
  const row = openDb()
    .prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE repo_id = ?`)
    .get(repoId) as { n: number };
  return Number(row?.n || 0);
}

export function insertTask(input: {
  repoId: string;
  title: string;
  body?: string;
  status?: AgentTaskStatus | string;
  anchors?: string[];
  source?: string;
}): AgentTaskRow {
  const title = redactSecrets(String(input.title || "").trim()).slice(0, 200);
  if (!title) throw new Error("title is required");
  const status = normalizeTaskStatus(input.status) || "backlog";
  const id = newId("task");
  const ts = nowIso();
  const completed = status === "done" ? ts : null;
  openDb()
    .prepare(
      `INSERT INTO agent_tasks (
         repo_id, id, title, body, status, anchors, source, created_at, updated_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.repoId,
      id,
      title,
      redactSecrets(String(input.body || "")).slice(0, 4000),
      status,
      encodeTaskAnchors(input.anchors),
      String(input.source || "ui").slice(0, 80),
      ts,
      ts,
      completed,
    );
  const row = getTask(input.repoId, id)!;
  indexTaskFts(openDb(), row);
  return row;
}

export function updateTask(...args: Parameters<typeof updateTaskUnlocked>): ReturnType<typeof updateTaskUnlocked> {
  return writeTx(() => updateTaskUnlocked(...args));
}

function updateTaskUnlocked(
  repoId: string,
  id: string,
  patch: {
    title?: string;
    body?: string;
    status?: AgentTaskStatus | string;
    anchors?: string[];
  },
): AgentTaskRow | null {
  const existing = getTask(repoId, id);
  if (!existing) return null;
  const ts = nowIso();
  let title = existing.title;
  let body = existing.body;
  let status = existing.status;
  let anchors = existing.anchors;
  let completedAt = existing.completed_at;

  if (typeof patch.title === "string") {
    const t = redactSecrets(patch.title.trim()).slice(0, 200);
    if (!t) throw new Error("title cannot be empty");
    title = t;
  }
  if (typeof patch.body === "string") body = redactSecrets(patch.body).slice(0, 4000);
  if (patch.status !== undefined) {
    const next = normalizeTaskStatus(patch.status);
    if (!next) throw new Error("invalid status");
    status = next;
    if (status === "done") completedAt = completedAt || ts;
    else completedAt = null;
  }
  if (patch.anchors !== undefined) anchors = encodeTaskAnchors(patch.anchors);

  openDb()
    .prepare(
      `UPDATE agent_tasks SET title = ?, body = ?, status = ?, anchors = ?,
       updated_at = ?, completed_at = ? WHERE repo_id = ? AND id = ?`,
    )
    .run(title, body, status, anchors, ts, completedAt, repoId, id);
  const row = getTask(repoId, id);
  if (row) indexTaskFts(openDb(), row);
  return row;
}

export function completeTask(repoId: string, id: string): AgentTaskRow | null {
  return updateTask(repoId, id, { status: "done" });
}

export function deleteTask(repoId: string, id: string): boolean {
  const info = openDb()
    .prepare(`DELETE FROM agent_tasks WHERE repo_id = ? AND id = ?`)
    .run(repoId, id);
  removeItemFts(openDb(), "task", `${repoId}:${id}`);
  return Number(info.changes || 0) > 0;
}

export { nowIso };
