import { RERANK_CANDIDATES, RERANK_THRESHOLD, rerankDoc, rerankScores, rerankStatus } from "./rerank.js";
import { contentTokens, matchesTopic, topicDocFreq, topicTokens, topicWords, wordHit } from "./search.js";
import { basename } from "node:path";
import {
  getRepoByName,
  listClaims,
  listComponents,
  listConversationNotes,
  listEdges,
  listFlows,
  listOpenTasksForContext,
  listRepos,
  listTasks,
  openDb,
  type AgentTaskRow,
  type ClaimRow,
  type ComponentRow,
  type ConversationNoteRow,
  type FlowRow,
  type RepoRow,
  type UsageEventRow,
  listSkillDrafts,
  type SkillDraftRow,
} from "./db.js";
import {
  assessClaimFreshness,
  freshnessPass,
  freshnessScoreMultiplier,
  type ClaimFreshness,
  type FreshnessStatus,
} from "./freshness.js";
import { kindRankBoost } from "./kinds.js";
import {
  ftsBoostFromBm25,
  keywordScoreClaim,
  searchClaimsFts,
  stem,
  tokenize,
} from "./search.js";
import { embedBoostFromScore, searchClaimsEmbed, searchClaimsEmbedLive } from "./embed.js";
import { FEATURE_LOCAL_EMBED, hasFeature } from "./license.js";
import { PERSONAL_SLUG } from "./personal.js";
import { listIndexedSkills, rankSkills, type RankedSkill } from "./skills.js";
import { loadPolicy } from "./policy.js";
import {
  isPrivatePersonalClaim,
  isSensitivePersonalClaim,
  listWorkPersonalClaims,
  mentionsSensitiveTopic,
  queryOverlap,
} from "./personal.js";
import { clipText } from "./text-clip.js";
import { estimateTokensFromText } from "./estimate.js";

/** Reasons are stored as JSON; a malformed row must not break the whole packet. */
function safeReasons(raw: string): string {
  try {
    const list = JSON.parse(raw) as unknown;
    if (Array.isArray(list) && list.length > 0) {
      return ` (${list.filter((r) => typeof r === "string").join(", ")})`;
    }
  } catch {
    /* fall through */
  }
  return "";
}

function scoreNote(note: ConversationNoteRow, queryTokens: string[]): number {
  if (queryTokens.length === 0) return 0;
  const hay = note.text.toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (hay.includes(token)) score += token.length > 4 ? 3 : 2;
  }
  return score;
}

function scoreTask(task: AgentTaskRow, queryTokens: string[]): number {
  if (queryTokens.length === 0) return 0;
  const hay = `${task.title} ${task.body} ${task.anchors || ""}`.toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (hay.includes(token)) score += token.length > 4 ? 3 : 2;
  }
  return score;
}

export type RankedClaim = ClaimRow & {
  score: number;
  freshness: ClaimFreshness;
  /** Human-readable ranking factors for "why was this injected?" */
  reasons: string[];
};

export type ContextPacket = {
  query: string;
  claims: RankedClaim[];
  flows: FlowRow[];
  components: ComponentRow[];
  notes: Array<ConversationNoteRow & { score: number }>;
  /** Deferred Kanban tasks (non-done), compact for agents. */
  tasks: AgentTaskRow[];
  /** Index-only skill matches; bodies load on demand via `amem_skill_view`. */
  skills: RankedSkill[];
  /** At most one pending "worth writing up" nudge from a previous session. */
  skillDrafts: SkillDraftRow[];
};

export type BuildContextOptions = {
  limit?: number;
  rootPath?: string;
  /** Include cross-repo personal prefs (default true). */
  includePersonal?: boolean;
  /** Include the ranked skill index (default true). */
  includeSkills?: boolean;
  /**
   * Prompt injection: return only what matches the question on topic words, and nothing
   * at all for a prompt like "ok lets do that". An explicit amem_context call stays loose.
   */
  strict?: boolean;
  /** Leave out this session's own chat notes: the agent already has them. */
  sessionId?: string;
  /** Skip the optional reranker even when it is on (used for its own fallback and the benchmark). */
  noRerank?: boolean;
};

/** "What did I do yesterday / this week / for standup": recent dated work is the answer. */
const TIME_INTENT =
  /\b(yesterday|today|tonight|this (?:morning|week|sprint)|last (?:week|sprint|friday|monday)|recent(?:ly)?|lately|stand-?up|(?:daily|weekly|quick) recap|recap (?:of|for) (?:my|the|this|last)|catch me up|worked on|what (?:did|have) i)\b/i;

export function hasTimeIntent(query: string): boolean {
  return TIME_INTENT.test(query);
}

/** Status-like memories go out of date: favour the newest (up to +30% for this week). */
const DATED_KINDS = new Set(["worklog", "project", "decision", "session", "fact", "plan"]);
function recencyBoost(c: ClaimRow): number {
  const kind = (c.kind || "").toLowerCase();
  // Captured chat notes are not status updates: being recent does not make them right.
  if (!DATED_KINDS.has(kind) || kind === "session") return 1;
  const ageDays = (Date.now() - Date.parse(c.updated_at)) / 86_400_000;
  if (!Number.isFinite(ageDays) || ageDays < 0) return 1;
  return 1 + 0.3 * Math.max(0, 1 - ageDays / 14);
}

/**
 * Drop older near-duplicates of a newer, similar memory (two status updates on the same
 * work), so the packet shows the current state once instead of its history.
 */
export function dropSupersededUpdates<T extends ClaimRow>(ranked: T[], threshold = 0.5): T[] {
  const kept: Array<{ claim: T; tokens: Set<string> }> = [];
  for (const claim of ranked) {
    const tokens = new Set(contentTokens(claim.text).filter((t) => t.length > 2 && !/^\d+$/.test(t)));
    const dated = DATED_KINDS.has((claim.kind || "").toLowerCase());
    const twin = dated
      ? kept.find((k) => {
          if (!DATED_KINDS.has((k.claim.kind || "").toLowerCase())) return false;
          let shared = 0;
          for (const t of tokens) if (k.tokens.has(t)) shared += 1;
          const union = tokens.size + k.tokens.size - shared;
          return union > 0 && shared / union >= threshold;
        })
      : undefined;
    if (!twin) {
      kept.push({ claim, tokens });
    } else if (claim.updated_at > twin.claim.updated_at) {
      twin.claim = claim; // keep the newer one in the older one's slot
      twin.tokens = tokens;
    }
  }
  return kept.map((k) => k.claim);
}

/** Did this claim match the question on words (or by date), not only by similarity? */
function hasDirectMatch(c: RankedClaim): boolean {
  return c.reasons.some((r) => /^(keyword|fts|lead|timely|pinned)/.test(r));
}

/**
 * When some memories match the question's words, similarity-only matches far below the
 * best one are noise (the n-gram embedder rates almost anything a little similar).
 * With no direct match at all, similarity is all there is, so keep it.
 */
export function dropWeakSemanticMatches<T extends RankedClaim>(ranked: T[], ratio = 0.35): T[] {
  const top = ranked[0]?.score ?? 0;
  if (top <= 0 || !ranked.some(hasDirectMatch)) return ranked;
  return ranked.filter((c) => hasDirectMatch(c) || c.score >= top * ratio);
}

function rankClaims(
  claims: ClaimRow[],
  query: string,
  queryTokens: string[],
  opts: {
    rootPath?: string;
    ftsBoost: Map<string, number>;
    embedBoost: Map<string, number>;
    extraReason?: string;
    timeIntent?: boolean;
  },
): RankedClaim[] {
  return claims.map((c) => {
    const freshness = assessClaimFreshness(opts.rootPath, c);
    const keyword = keywordScoreClaim(c, queryTokens);
    const boost = opts.ftsBoost.get(c.id) ?? 0;
    const embed = opts.embedBoost.get(c.id) ?? 0;
    const kindBoost = kindRankBoost(c.kind);
    // Pinning lifts a claim that matches; it must not put an unrelated claim in every
    // packet. Semantic similarity alone (no keyword or FTS hit) counts half: the n-gram
    // embedder finds something "close" to almost any question.
    // Words in the opening of a memory name its topic; the same words deep in a long
    // update are a passing mention.
    const lead = c.text.slice(0, 110).toLowerCase();
    const leadHits = queryTokens.filter((t) => t.length > 2 && lead.includes(t)).length;
    const leadBoost = leadHits >= 2 ? leadHits * 2.5 : 0;
    const lexical = keyword + boost + leadBoost;
    const embedPart = lexical > 0 ? embed : embed * 0.5;
    const pinBoost = (c.pinned ?? 0) > 0 && (lexical > 0 || embed >= 6) ? 12 : 0;
    const recency = recencyBoost(c);
    // A time question ("yesterday", "standup") matches recent dated work by date, not words.
    const ageDays = (Date.now() - Date.parse(c.updated_at)) / 86_400_000;
    const timely =
      opts.timeIntent && DATED_KINDS.has((c.kind || "").toLowerCase()) && c.kind !== "session"
        ? 16 * Math.max(0, 1 - ageDays / 4) * ((c.kind || "").toLowerCase() === "worklog" ? 1.5 : 1)
        : 0;
    const matchSignal = lexical + embedPart + pinBoost + timely;
    const reasons: string[] = [];
    if (opts.extraReason) reasons.push(opts.extraReason);
    if (timely > 0) reasons.push("timely");
    if (keyword > 0) reasons.push(`keyword+${keyword}`);
    if (leadBoost > 0) reasons.push(`lead+${leadBoost}`);
    if (boost > 0) reasons.push(`fts+${boost.toFixed(1)}`);
    if (embed > 0) reasons.push(`embed+${embed.toFixed(1)}`);
    if (pinBoost > 0) reasons.push("pinned");
    if (matchSignal > 0 && kindBoost >= 8) reasons.push(`kind:${c.kind}`);
    if (freshness.status === "stale") reasons.push("stale↓");
    else if (freshness.status === "fresh" && matchSignal > 0) reasons.push("fresh");

    const raw = matchSignal > 0 ? matchSignal + kindBoost * 0.35 : 0;
    if (raw > 0 && recency > 1) reasons.push("recent");
    const score = raw * recency * freshnessScoreMultiplier(freshness.status);
    if (score > 0 && reasons.length === 0) reasons.push("rank");
    return { ...c, score, freshness, reasons };
  });
}

/** Repository names too generic to mean "that repository" when they appear in a prompt. */
const GENERIC_SCOPE_NAMES = new Set([
  "app", "apps", "api", "web", "docs", "doc", "test", "tests", "server", "client", "src", "lib",
  "code", "development", "dev", "meetings", "meeting", "notes", "personal", "workspace", "project",
  "projects", "scratch", "tmp", "temp", "home", "work", "main", "repo", "data",
]);

/** Slugs a repository answers to: its name and its folder name. */
function repoScopeNames(repo: RepoRow): string[] {
  const names = new Set<string>();
  for (const raw of [repo.repo_name, basename(repo.root_path || "")]) {
    const slug = (raw || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (slug.length >= 3 && !GENERIC_SCOPE_NAMES.has(slug)) names.add(slug);
  }
  return [...names];
}

/**
 * Other repositories the question names ("how would you rate amem" asked from another
 * repo). Naming a project is the clearest sign of what a question is about, so its own
 * memories should answer it, wherever the question is asked from.
 */
function namedRepos(repoId: string, topics: string[]): { repo: RepoRow; scope: string }[] {
  if (topics.length === 0) return [];
  const wanted = new Set(topics);
  const out: { repo: RepoRow; scope: string }[] = [];
  for (const repo of listRepos()) {
    if (repo.id === repoId || repo.repo_name === PERSONAL_SLUG) continue;
    const scope = repoScopeNames(repo).find((n) => wanted.has(n));
    if (scope) out.push({ repo, scope });
  }
  return out;
}

export function buildContext(...args: Parameters<typeof buildContextUnpassed>): ReturnType<typeof buildContextUnpassed> {
  return freshnessPass(() => buildContextUnpassed(...args));
}

function buildContextUnpassed(
  repoId: string,
  query: string,
  limitOrOpts: number | BuildContextOptions = 12,
): ContextPacket {
  const opts: BuildContextOptions =
    typeof limitOrOpts === "number" ? { limit: limitOrOpts } : limitOrOpts;
  const limit = opts.limit ?? 12;
  const rootPath = opts.rootPath;
  const includePersonal = opts.includePersonal !== false;
  // With the reranker on, gather a wider pool without the topic-word gate and let the model
  // decide what is relevant (and, for prompt injection, whether anything is).
  const rerankOn = !opts.noRerank && rerankStatus().active;
  const strictGate = opts.strict && !rerankOn;
  const pool = rerankOn ? Math.max(limit, RERANK_CANDIDATES) : limit;

  // Rank on the words that name the topic: "how do I add a column" is about columns,
  // and "add" would otherwise match every memory that says "do not add …".
  const words = topicWords(query);
  const rankQuery = words.length > 0 ? words.join(" ") : query;
  const queryTokens = words.length > 0 ? words : contentTokens(query);
  const db = openDb();
  const allActive = listClaims(repoId);
  const ftsHits = searchClaimsFts(db, repoId, rankQuery, Math.max(limit * 2, 24));
  const ftsBoost = new Map<string, number>();
  for (const hit of ftsHits) {
    ftsBoost.set(hit.id, ftsBoostFromBm25(hit.bm25));
  }
  const embedHits = searchClaimsEmbed(db, repoId, query, Math.max(limit * 2, 24));
  const embedBoost = new Map<string, number>();
  for (const hit of embedHits) {
    embedBoost.set(hit.id, embedBoostFromScore(hit.score));
  }

  const timeIntent = hasTimeIntent(query);
  const topics = opts.strict ? topicTokens(query) : [];
  const docFreq = topicDocFreq(
    allActive.map((c) => c.text),
    topics,
  );
  const named = namedRepos(repoId, topicTokens(query));
  const scopeNames = [...new Set(named.map((n) => n.scope))];
  // Strict: a claim must name the topic, or answer a time question by date. Naming
  // another repo counts on its own, even when this repo's memory never uses that word.
  const onTopic = (text: string, reasons: string[] = []): boolean =>
    !strictGate ||
    reasons.includes("timely") ||
    scopeNames.some((n) => wordHit(text.toLowerCase(), n)) ||
    matchesTopic(text, topics, docFreq, allActive.length);
  if (opts.strict && topics.length === 0 && !timeIntent) {
    return { query, claims: [], flows: [], components: [], notes: [], tasks: [], skills: [], skillDrafts: [] };
  }
  const scoredAll = rankClaims(allActive, query, queryTokens, {
    rootPath,
    ftsBoost,
    embedBoost,
    timeIntent,
  })
    .filter((c) => (queryTokens.length === 0 ? true : c.score > 0))
    .filter((c) => onTopic(c.text, c.reasons))
    .sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at));
  const scored = dropWeakSemanticMatches(scoredAll);

  // If no keyword/FTS/embed hits, return newest fresh-leaning claims as weak fallback
  let selected: RankedClaim[] =
    scored.length > 0 || strictGate
      ? dropSupersededUpdates(scored).slice(0, pool)
      : allActive.slice(0, Math.min(5, limit)).map((c) => {
          const freshness = assessClaimFreshness(rootPath, c);
          const reasons = ["fallback:recent"];
          if ((c.pinned ?? 0) > 0) reasons.unshift("pinned");
          return { ...c, score: 0, freshness, reasons };
        });

  // Blend a few personal-prefs claims into project context (not org wiki).
  if (includePersonal) {
    const personal = getRepoByName(PERSONAL_SLUG);
    if (personal && personal.id !== repoId) {
      const minOverlap = Math.min(2, new Set(queryTokens.filter((t) => t.length >= 3)).size);
      const personalClaims = listWorkPersonalClaims(query).filter(
        (c) => minOverlap > 0 && queryOverlap(c, queryTokens) >= minOverlap,
      );
      if (personalClaims.length > 0) {
        const pFts = new Map<string, number>();
        for (const hit of searchClaimsFts(db, personal.id, rankQuery, 12)) {
          pFts.set(hit.id, ftsBoostFromBm25(hit.bm25));
        }
        const pEmbed = new Map<string, number>();
        for (const hit of searchClaimsEmbed(db, personal.id, query, 12)) {
          pEmbed.set(hit.id, embedBoostFromScore(hit.score));
        }
        const personalRanked = rankClaims(personalClaims, query, queryTokens, {
          rootPath: personal.root_path,
          ftsBoost: pFts,
          embedBoost: pEmbed,
          extraReason: "personal",
          timeIntent,
        })
          .filter((c) => c.score > 0 && onTopic(c.text, c.reasons))
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.max(1, Math.ceil(limit / 2)));
        if (personalRanked.length > 0) {
          // Personal and repo memories compete on score; personal takes at most half.
          selected = dropSupersededUpdates(
            [...selected, ...personalRanked].sort(
              (a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at),
            ),
          ).slice(0, pool);
        }
      }
    }
  }

  // Memories of a repository the question names. They get their own slots: a few, so
  // the packet stays about the question, but they are not crowded out by this repo.
  if (named.length > 0) {
    const scopeSet = new Set(scopeNames);
    const rest = queryTokens.filter((t) => !scopeSet.has(t));
    const sensitiveOk = mentionsSensitiveTopic(query);
    const fromNamed: RankedClaim[] = [];
    for (const { repo, scope } of named) {
      const claims = listClaims(repo.id).filter(
        (c) => !isPrivatePersonalClaim(c) && (sensitiveOk || !isSensitivePersonalClaim(c)),
      );
      if (claims.length === 0) continue;
      const nFts = new Map<string, number>();
      const nEmbed = new Map<string, number>();
      if (rest.length > 0) {
        for (const hit of searchClaimsFts(db, repo.id, rest.join(" "), 12)) {
          nFts.set(hit.id, ftsBoostFromBm25(hit.bm25));
        }
        for (const hit of searchClaimsEmbed(db, repo.id, query, 12)) {
          nEmbed.set(hit.id, embedBoostFromScore(hit.score));
        }
      }
      const ranked = rankClaims(claims, query, rest, {
        rootPath: repo.root_path,
        ftsBoost: nFts,
        embedBoost: nEmbed,
        extraReason: `repo:${scope}`,
        timeIntent,
      })
        .filter((c) => c.score > 0)
        .sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at));
      // Only the name matched ("rate amem"): the repo's newest memories are the answer.
      const picked =
        ranked.length > 0
          ? ranked
          : claims
              .slice()
              .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
              .map((c) => ({
                ...c,
                score: 0,
                freshness: assessClaimFreshness(repo.root_path, c),
                reasons: [`repo:${scope}`, "fallback:recent"],
              }));
      fromNamed.push(...picked);
    }
    const cap = Math.max(1, Math.ceil(limit / 3));
    const namedTop = dropSupersededUpdates(fromNamed).slice(0, cap);
    if (namedTop.length > 0) {
      const ids = new Set(namedTop.map((c) => c.id));
      selected = [...namedTop, ...selected.filter((c) => !ids.has(c.id)).slice(0, pool - namedTop.length)];
    }
  }

  if (rerankOn) {
    const scores = rerankScores(
      query,
      selected.map((c) => rerankDoc(c.text, anchorList(c.code_anchors))),
    );
    // The model is unavailable or too slow: answer exactly as amem would without it.
    if (!scores) return buildContextUnpassed(repoId, query, { ...opts, noRerank: true });
    selected = selected
      .map((c, i) => ({ ...c, score: scores[i]!, reasons: [...c.reasons, `rerank:${scores[i]!.toFixed(2)}`] }))
      .sort((a, b) => b.score - a.score)
      .filter((c) => !opts.strict || c.score >= RERANK_THRESHOLD)
      .slice(0, limit);
  }

  const edges = listEdges(repoId);
  const flowIds = new Set<string>();
  const componentIds = new Set<string>();

  for (const claim of selected) {
    for (const e of edges) {
      if (e.from_type === "claim" && e.from_id === claim.id && e.to_type === "flow") {
        flowIds.add(e.to_id);
      }
      if (e.to_type === "claim" && e.to_id === claim.id && e.from_type === "flow") {
        flowIds.add(e.from_id);
      }
    }
  }

  for (const flowId of flowIds) {
    for (const e of edges) {
      if (e.from_type === "flow" && e.from_id === flowId && e.to_type === "component") {
        componentIds.add(e.to_id);
      }
      if (e.to_type === "flow" && e.to_id === flowId && e.from_type === "component") {
        componentIds.add(e.from_id);
      }
    }
  }

  const flows = listFlows(repoId).filter((f) => flowIds.has(f.id));
  const components = listComponents(repoId).filter((c) => componentIds.has(c.id));

  const notesRaw = listConversationNotes(repoId, 40)
    .filter((n) => !opts.sessionId || n.session_id !== opts.sessionId)
    .map((n) => ({ ...n, score: scoreNote(n, queryTokens) }))
    .filter((n) => (queryTokens.length === 0 ? true : n.score > 0))
    .filter((n) => onTopic(n.text))
    .sort((a, b) => b.score - a.score || b.created_at.localeCompare(a.created_at))
    .slice(0, 5);
  const notes =
    notesRaw.length > 0 || opts.strict
      ? notesRaw
      : listConversationNotes(repoId, 5).map((n) => ({ ...n, score: 0 }));

  // Session start (no question): the open backlog. A question: only the open tasks it is
  // about, and done tasks only when they match it on two or more meaningful words.
  const openTasks =
    queryTokens.length === 0
      ? listOpenTasksForContext(repoId, 8)
      : listOpenTasksForContext(repoId, 24)
          .map((t) => ({ ...t, score: scoreTask(t, queryTokens) }))
          .filter((t) => t.score >= 3 && onTopic(`${t.title} ${t.body}`))
          .sort((a, b) => b.score - a.score)
          .slice(0, 5);
  const doneTasks =
    queryTokens.length > 0
      ? listTasks(repoId, { status: "done", includeDone: true, limit: 40 })
          .map((t) => ({ ...t, score: scoreTask(t, queryTokens) }))
          .filter((t) => t.score >= 5 && onTopic(`${t.title} ${t.body}`))
          .sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at))
          .slice(0, 3)
      : [];
  const tasks = [...openTasks, ...doneTasks];
  const skillsOn = opts.includeSkills !== false && loadPolicy().policy.skills_enabled;
  const skills = skillsOn ? rankSkillsForQuery(opts.strict ? topics.join(" ") : query) : [];
  const skillDrafts = skillsOn ? pendingSkillNudges(repoId) : [];

  return { query, claims: selected, flows, components, notes, tasks, skills, skillDrafts };
}

/**
 * amem has no model, so it cannot write a skill itself. The nudge is how a session-end
 * detection reaches an agent that can. One at a time — this rides in every packet.
 */
function pendingSkillNudges(repoId: string): SkillDraftRow[] {
  try {
    return listSkillDrafts({ status: "pending", repoId, limit: 1 });
  } catch {
    return [];
  }
}

/**
 * Progressive disclosure, level 0. Only names and descriptions reach the packet; the
 * agent pulls a body with `amem_skill_view` if it decides the procedure applies. A skills
 * directory that cannot be read must never break context, so this stays best-effort.
 */
function rankSkillsForQuery(query: string): RankedSkill[] {
  try {
    return rankSkills(listIndexedSkills(), query, 3);
  } catch {
    return [];
  }
}

export type ShowdownClaim = {
  id: string;
  kind: string;
  text: string;
  score: number;
  reasons: string[];
};

export type RetrievalShowdown = {
  query: string;
  free: ShowdownClaim[];
  pro: ShowdownClaim[];
  proLocked: boolean;
  proOnlyIds: string[];
  freeOnlyIds: string[];
};

function toShowdownClaims(ranked: RankedClaim[]): ShowdownClaim[] {
  return ranked.map((c) => ({
    id: c.id,
    kind: c.kind,
    text: c.text,
    score: Math.round(c.score * 10) / 10,
    reasons: c.reasons,
  }));
}

function rankWithLiveEmbed(
  claims: ClaimRow[],
  query: string,
  queryTokens: string[],
  ftsBoost: Map<string, number>,
  backend: "hash" | "ngram",
  rootPath: string | undefined,
  limit: number,
): RankedClaim[] {
  const embedBoost = new Map<string, number>();
  for (const hit of searchClaimsEmbedLive(claims, query, backend, Math.max(limit * 2, 24))) {
    embedBoost.set(hit.id, embedBoostFromScore(hit.score));
  }
  return rankClaims(claims, query, queryTokens, {
    rootPath,
    ftsBoost,
    embedBoost,
    extraReason: backend === "ngram" ? "embed:ngram" : "embed:hash",
  })
    .filter((c) => (queryTokens.length === 0 ? true : c.score > 0))
    .sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at))
    .slice(0, limit);
}

/** Side-by-side free hash vs Pro n-gram retrieval for the same query. */
export function buildRetrievalShowdown(
  repoId: string,
  query: string,
  limitOrOpts: number | BuildContextOptions = 8,
): RetrievalShowdown {
  const opts: BuildContextOptions =
    typeof limitOrOpts === "number" ? { limit: limitOrOpts } : limitOrOpts;
  const limit = opts.limit ?? 8;
  const rootPath = opts.rootPath;
  const queryTokens = tokenize(query);
  const db = openDb();
  const allActive = listClaims(repoId);
  const ftsBoost = new Map<string, number>();
  for (const hit of searchClaimsFts(db, repoId, query, Math.max(limit * 2, 24))) {
    ftsBoost.set(hit.id, ftsBoostFromBm25(hit.bm25));
  }

  const freeRanked = rankWithLiveEmbed(allActive, query, queryTokens, ftsBoost, "hash", rootPath, limit);
  const free = toShowdownClaims(freeRanked);

  const proLocked = !hasFeature(FEATURE_LOCAL_EMBED);
  let pro: ShowdownClaim[] = [];
  if (!proLocked) {
    const proRanked = rankWithLiveEmbed(allActive, query, queryTokens, ftsBoost, "ngram", rootPath, limit);
    pro = toShowdownClaims(proRanked);
  }

  const freeIds = new Set(free.map((c) => c.id));
  const proIds = new Set(pro.map((c) => c.id));
  return {
    query,
    free,
    pro,
    proLocked,
    proOnlyIds: pro.filter((c) => !freeIds.has(c.id)).map((c) => c.id),
    freeOnlyIds: free.filter((c) => !proIds.has(c.id)).map((c) => c.id),
  };
}

function freshnessLabel(status: FreshnessStatus): string | null {
  switch (status) {
    case "stale":
      return "stale";
    case "missing_anchor":
      return "missing_anchor";
    default:
      return null;
  }
}

/** Keyword match only. Fallback packets (score 0) are misses — the model call still happens. */
export function classifyLookup(query: string, claims: ClaimRow[]): "local_hit" | "server_trip" {
  const tokens = [...new Set(tokenize(query))];
  if (tokens.length === 0) return "server_trip";
  // Same rule as keywordScoreClaim(c, tokens) > 0, but stops at the first matching word
  // and reuses each claim's lower-cased text: Analytics classifies every event in the
  // window, and full scoring of long prompts made that take seconds.
  const stems = tokens.map((t) => stem(t));
  return claims.some((c) => {
    const hay = claimHaystack(c);
    return tokens.some((t, i) => hay.includes(t) || (stems[i] !== t && wordHit(hay, stems[i]!)));
  })
    ? "local_hit"
    : "server_trip";
}

const haystacks = new WeakMap<ClaimRow, string>();

/** The text keywordScoreClaim matches against, cached per claim object. */
function claimHaystack(c: ClaimRow): string {
  let hay = haystacks.get(c);
  if (hay === undefined) {
    hay = `${c.id} ${c.kind} ${c.text} ${c.code_anchors}`.toLowerCase();
    haystacks.set(c, hay);
  }
  return hay;
}

export function decorateUsageEvent(
  e: UsageEventRow,
  claims: ClaimRow[] | Map<string, ClaimRow>,
): UsageEventRow {
  let ids: string[] = [];
  try {
    ids = JSON.parse(e.claim_ids || "[]") as string[];
  } catch {
    ids = [];
  }
  // A Map lookup per id, not a scan of every claim per event: the Analytics page
  // decorates tens of thousands of events at once.
  const subset = !ids.length
    ? []
    : claims instanceof Map
      ? ids.map((id) => claims.get(id)).filter((c): c is ClaimRow => Boolean(c))
      : claims.filter((c) => ids.includes(c.id));
  const kind = classifyLookup(e.query || "", subset);
  if (kind === "local_hit") return { ...e, kind };
  return {
    ...e,
    kind,
    estimated_tokens_saved: 0,
    estimated_ms_saved: 0,
  };
}

/**
 * Hit/miss labels for events, kept across calls by a long-running process (the
 * dashboard re-labels the whole window on every Analytics load). The key includes the
 * served claims' updated_at, so editing, retiring or deleting a claim relabels its events.
 */
const lookupKinds = new Map<string, "local_hit" | "server_trip">();

export function decorateUsageEvents(events: UsageEventRow[]): UsageEventRow[] {
  const cache = new Map<string, Map<string, ClaimRow>>();
  if (lookupKinds.size > 200_000) lookupKinds.clear();
  return events.map((e) => {
    let claims = cache.get(e.repo_id);
    if (!claims) {
      claims = new Map(listClaims(e.repo_id).map((c) => [c.id, c]));
      cache.set(e.repo_id, claims);
    }
    let ids: unknown = [];
    try {
      ids = JSON.parse(e.claim_ids || "[]");
    } catch {
      ids = [];
    }
    const served = Array.isArray(ids)
      ? ids.map((id) => claims!.get(String(id))).filter((c): c is ClaimRow => Boolean(c))
      : [];
    const key = `${e.id}|${served.map((c) => `${c.id}@${c.updated_at}`).join(",")}`;
    let kind = lookupKinds.get(key);
    if (!kind) {
      kind = classifyLookup(e.query || "", served);
      lookupKinds.set(key, kind);
    }
    return kind === "local_hit" ? { ...e, kind } : { ...e, kind, estimated_tokens_saved: 0, estimated_ms_saved: 0 };
  });
}

/** Most-served claim ids across events, for the Analytics "top claims" list. */
export function topClaimUse(events: UsageEventRow[], limit = 20): Array<{ id: string; n: number }> {
  const counts = new Map<string, number>();
  for (const e of events) {
    let ids: unknown = [];
    try {
      ids = JSON.parse(e.claim_ids || "[]");
    } catch {
      ids = [];
    }
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id, n]) => ({ id, n }));
}

export function renderContextMarkdown(packet: ContextPacket): string {
  const lines: string[] = ["# Agent Memory Context", "", `Query: ${packet.query}`, ""];

  if (
    packet.claims.length === 0 &&
    packet.notes.length === 0 &&
    (packet.tasks?.length ?? 0) === 0 &&
    (packet.skills?.length ?? 0) === 0 &&
    (packet.skillDrafts?.length ?? 0) === 0
  ) {
    lines.push("No claims stored for this repository yet.", "");
    lines.push("Seed memory with the `amem-bootstrap` skill or `amem propose apply <file>`.");
    return lines.join("\n");
  }

  if (packet.claims.length === 0) {
    lines.push("No durable claims yet — using recent conversation memory.", "");
  }

  if (packet.tasks && packet.tasks.length > 0) {
    const hasDone = packet.tasks.some((t) => t.status === "done");
    const hasOpen = packet.tasks.some((t) => t.status !== "done");
    const header = hasDone && !hasOpen ? "## Completed tasks" : (hasDone ? "## Tasks (open & completed)" : "## Open tasks");
    lines.push(header, "");
    lines.push(
      "_Project Kanban tasks. Use `amem_task_*` to add/update/complete._",
      "",
    );
    for (const task of packet.tasks) {
      const body = task.body ? ` — ${clipText(task.body.replace(/\s+/g, " "), 140)}` : "";
      lines.push(`- **[${task.status}]** ${task.title}${body} (\`${task.id}\`)`);
    }
    lines.push("");
  }

  if (packet.skills && packet.skills.length > 0) {
    lines.push("## Relevant skills", "");
    lines.push(
      "_Procedures that may apply. Only the index is shown — call `amem_skill_view` with the name to load one before following it._",
      "",
    );
    for (const skill of packet.skills) {
      const desc = skill.description
        ? ` — ${clipText(skill.description.replace(/\s+/g, " "), 160)}`
        : "";
      lines.push(`- **${skill.name}**${desc}`);
    }
    lines.push("");
  }

  const nudge = packet.skillDrafts?.[0];
  if (nudge) {
    const why = safeReasons(nudge.reasons);
    if (nudge.kind === "revision" && nudge.target_skill) {
      lines.push("## Skill worth revising", "");
      lines.push(
        `_You followed **${nudge.target_skill}** in a recent session and the work still went sideways${why}. If you learned what it was missing, update it with \`amem_skill_save\`._`,
        "",
      );
    } else {
      lines.push("## Worth saving as a skill", "");
      lines.push(
        `_A recent session looked like a repeatable procedure: "${nudge.title}"${why}. If you can write it up, save it with \`amem_skill_save\` so the next agent does not rediscover it._`,
        "",
      );
    }
  }

  const staleCount = packet.claims.filter((c) => c.freshness.status === "stale").length;
  if (staleCount > 0) {
    lines.push(
      `_${staleCount} claim(s) marked stale — anchored files changed after the claim was written. Verify before trusting._`,
      "",
    );
  }

  if (packet.claims.length > 0) {
    lines.push("## Best Claims", "");
    for (const claim of packet.claims) {
      lines.push(`### ${claim.id}`);
      lines.push(`Kind: \`${claim.kind}\``);
      if ((claim.pinned ?? 0) > 0) {
        lines.push(`Pinned: \`yes\``);
      }
      const fl = freshnessLabel(claim.freshness.status);
      if (fl) {
        const detail =
          claim.freshness.staleAnchors.length > 0
            ? ` — ${claim.freshness.staleAnchors.map((a) => `\`${a}\``).join(", ")} changed after claim`
            : claim.freshness.missingAnchors.length > 0
              ? ` — missing ${claim.freshness.missingAnchors.map((a) => `\`${a}\``).join(", ")}`
              : "";
        lines.push(`Freshness: \`${fl}\`${detail}`);
      }
      if (claim.reasons?.length) {
        lines.push(`Why: ${claim.reasons.map((r) => `\`${r}\``).join(", ")}`);
      }
      lines.push("");
      lines.push(claim.text);
      lines.push("");
      let anchors: string[] = [];
      try {
        anchors = JSON.parse(claim.code_anchors) as string[];
      } catch {
        anchors = [];
      }
      if (anchors.length > 0) {
        lines.push(`Anchors: ${anchors.map((a) => `\`${a}\``).join(", ")}`);
        lines.push("");
      }
    }
  }

  if (packet.flows.length > 0) {
    lines.push("## Related Flows", "");
    for (const flow of packet.flows) {
      lines.push(`- \`${flow.id}\`: ${flow.name}`);
    }
    lines.push("");
  }

  if (packet.components.length > 0) {
    lines.push("## Related Components", "");
    for (const component of packet.components) {
      const anchor = component.code_anchor ? ` — \`${component.code_anchor}\`` : "";
      lines.push(`- \`${component.id}\`: ${component.name}${anchor}`);
    }
    lines.push("");
  }

  if (packet.notes.length > 0) {
    lines.push("## Recent conversation memory", "");
    for (const note of packet.notes) {
      const label = note.role === "user" ? "You asked" : note.role === "assistant" ? "Prior answer" : note.role;
      lines.push(`- (${label}) ${note.text.replace(/\s+/g, " ").slice(0, 280)}`);
    }
    lines.push("");
  }

  lines.push(
    "_Memory is personal and local (`~/.amem`). Prefer these anchors over broad exploration. Verify current code before changing anything._",
  );
  return lines.join("\n");
}

export type BudgetedContext = {
  markdown: string;
  tokens: number;
  truncated: boolean;
  dropped: number;
  /** What was actually rendered: the items left after trimming to the budget. */
  packet: ContextPacket;
};

/**
 * Render a packet under `maxTokens` (~4 chars per token). Drops the lowest-value parts
 * first: chat notes, related components/flows, completed tasks, then the lowest-ranked
 * claims and skills, then open tasks. Claims are already ranked by relevance, recency,
 * pins and kind, so trimming from the tail keeps the best ones. Never cuts an item mid-way.
 */
export function renderContextWithinBudget(packet: ContextPacket, maxTokens?: number | null): BudgetedContext {
  const full = renderContextMarkdown(packet);
  const fullTokens = estimateTokensFromText(full);
  if (!maxTokens || maxTokens <= 0 || fullTokens <= maxTokens) {
    return { markdown: full, tokens: fullTokens, truncated: false, dropped: 0, packet };
  }
  const p: ContextPacket = {
    ...packet,
    claims: [...packet.claims],
    flows: [...packet.flows],
    components: [...packet.components],
    notes: [...packet.notes],
    tasks: [...(packet.tasks ?? [])],
    skills: [...(packet.skills ?? [])],
    skillDrafts: [...(packet.skillDrafts ?? [])],
  };
  const noteFor = (dropped: number) =>
    `\n\n_Truncated to fit max_tokens=${maxTokens}: ${dropped} lower-ranked item(s) left out. Ask a narrower question or raise max_tokens._`;
  const steps: Array<() => boolean> = [
    () => p.notes.pop() !== undefined,
    () => p.components.pop() !== undefined,
    () => p.flows.pop() !== undefined,
    () => p.skillDrafts.pop() !== undefined,
    () => {
      const i = p.tasks.map((t) => t.status).lastIndexOf("done");
      if (i < 0) return false;
      p.tasks.splice(i, 1);
      return true;
    },
    () => (p.claims.length > 1 ? p.claims.pop() !== undefined : false),
    () => p.skills.pop() !== undefined,
    // The best claim always stays; if it alone is too big, the hard clip below trims it.
    () => p.tasks.pop() !== undefined,
  ];
  let dropped = 0;
  let markdown = full;
  for (const step of steps) {
    while (estimateTokensFromText(markdown + noteFor(dropped + 1)) > maxTokens && step()) {
      dropped += 1;
      markdown = renderContextMarkdown(p);
    }
  }
  markdown += noteFor(dropped);
  // Still over (a single huge claim or the fixed header): hard-clip at a line boundary.
  const cap = maxTokens * 4;
  if (markdown.length > cap) {
    const cut = markdown.slice(0, Math.max(0, cap - 40));
    markdown = `${cut.slice(0, Math.max(0, cut.lastIndexOf("\n")))}\n_…clipped to max_tokens=${maxTokens}._`;
  }
  return { markdown, tokens: estimateTokensFromText(markdown), truncated: true, dropped, packet: p };
}

function anchorList(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
