import { loadCostComparison } from "../cost-compare.js";
import { declaredFiles, declareNewFiles } from "../new-file-guard.js";
import { homedir } from "node:os";
import { readVersion } from "../attest.js";
import { currentInstall, findInstalls, hostLaunches, installIssues } from "../install-check.js";
import { applyDedupe, planDedupe } from "../install-dedupe.js";
import { contentTokens } from "../search.js";
import { buildBootstrap, renderRecallMarkdown, resolveScope as resolveMemoryScope, searchMemory, type RecallType } from "../recall.js";
import { exportBlock, exportSkills, importIntoRepo, parseImportFile, renderExportMarkdown } from "../import-export.js";
import { matchSkillTriggers } from "../skills.js";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { attestUsage, ensureSavingsCorrected, recomputeUsageEstimates } from "../usage-attest.js";
import {
  calibrationRatio,
  estimateUsdSaved,
  MIN_CALIBRATION_EVENTS,
  metricsFromPacket,
  savingsBasis,
  USD_PER_MILLION_INPUT_TOKENS,
} from "../estimate.js";
import { buildActivityGraph, speedForEvent } from "../activity.js";
import { activityClientIds, activityEnabled, activitySummary, latestActivityId, listActivity } from "../activity-log.js";
import { CLIENTS_GUIDE, idleClients, scanClients } from "../connected-clients.js";
import {
  getRepoByCwd,
  getRepoById,
  getRepoByName,
  renameWorkspace,
  getSetupState,
  insertUsageEvent,
  listClaims,
  listClaimsAll,
  listComponents,
  listComponentsAll,
  listEdges,
  listEdgesAll,
  listFlows,
  listFlowsAll,
  listRepos,
  listSessions,
  listSessionsAll,
  listUsageEvents,
  listProposalDrafts,
  listProposalDraftsAll,
  countProposalDrafts,
  countProposalDraftsAll,
  getProposalDraft,
  setProposalDraftStatus,
  listTasks,
  listTasksAll,
  getSkillDraft,
  insertSkillDraft,
  listSkillDrafts,
  recordSkillUse,
  setSkillDraftStatus,
  setSkillRepo,
  findTaskAnyRepo,
  getTask,
  insertTask,
  updateTask,
  completeTask,
  deleteTask,
  countTasks,
  countTasksAll,
  normalizeTaskStatus,
  type AgentTaskStatus,
  updateClaim,
  setClaimExpiry,
  setClaimPinned,
  deleteClaim,
  setReportedOnLatest,
  setReportedTokensSaved,
  upsertRepo,
  upsertSetupState,
  wipeRepo,
  openDb,
  closeDb,
  type RepoRow,
  type UsageEventRow,
} from "../db.js";
import {
  deleteSkill,
  findSkillOnDisk,
  isValidSkillName,
  listIndexedSkills,
  listSkillAssets,
  rankSkills,
  readSkillAsset,
  readSkillBody,
  renderSkillMarkdown,
  scanSkillContent,
  skillsDir,
  slugifySkillName,
  syncSkillIndex,
  writeSkill,
  type SkillMeta,
} from "../skills.js";
import { buildContext, buildRetrievalShowdown, decorateUsageEvents, renderContextWithinBudget, topClaimUse } from "../context.js";
import { installClaude, claudeInstallHealth } from "../install/claude.js";
import { installCursor, cursorInstallHealth } from "../install/cursor.js";
import { hostInstallHealth, installHost } from "../install/hosts.js";
import { AGENT_INSTALL_IDS, agentInstallHealth, installAgent } from "../install/agents.js";
import { detectClients } from "../detect-clients.js";
import { applyInstructions, instructionTargets } from "../instructions.js";
import { seedRepoIfEmpty } from "../repo-seed.js";
import { findGitRoot, unbindableRootReason } from "../repo-identity.js";
import { decorateDraft, decorateDrafts } from "../draft-quality.js";

/**
 * Which repo owns a task. Scoped requests may only touch the current repo; an
 * all-memory request resolves the task's real owner so a board that shows every
 * memory can also edit what it shows.
 */
function taskOwnerRepoId(
  id: string,
  currentRepoId: string | undefined,
  all: boolean,
): string | null {
  if (currentRepoId) {
    const direct = getTask(currentRepoId, id);
    if (direct) return currentRepoId;
  }
  if (all) {
    return findTaskAnyRepo(id)?.repo_id ?? null;
  }
  return null;
}

import { isUsefulRememberText } from "../capture.js";
import {
  buildSavingsExport,
  formatSavingsMarkdown,
  savingsPdf,
} from "../savings-export.js";
import {
  assertPlatformAllowed,
  assertRemoteAllowed,
  loadPolicy,
} from "../policy.js";
import { applyProposal, applySupersedes, parseProposalJson, validateProposal } from "../proposal.js";
import {
  detectRepoIdentity,
  normalizeRemoteUrl,
  parseWorkspaceSlug,
  slugifyWorkspace,
  workspaceIdentity,
  type RepoIdentity,
} from "../repo-identity.js";
import { HOST_INSTALL_IDS, KNOWN_PLATFORMS, normalizePlatforms, platformLabel } from "../platforms.js";
import { amemHome, amemHomeWriteIssue, dbPath, tryEnsureDir } from "../paths.js";
import { buildAttestReport } from "../attest.js";
import { scanGitRepos } from "../scan.js";
import { provisionWorkspace } from "../workspace-setup.js";
import {
  installLoginService,
  isServiceInstalled,
  isServiceSupported,
  servicePlatform,
  uninstallLoginService,
} from "../service.js";
import { searchClaimsFts, tokenize } from "../search.js";
import { rememberContract } from "../remember-contract.js";
import { vaultStatus } from "../vault.js";
import { shopStatus } from "../shop.js";
import { prefsStatus, setAutoApplyAll } from "../prefs.js";
import { applyPendingDrafts } from "../capture.js";
import { applyLicenseJson, licenseStatus } from "../license.js";
import { embedStatus, embedIndexHealth, embedIndexIssues, reindexAllEmbeds, setEmbedBackend, type EmbedBackend } from "../embed.js";
import {
  createBackupWithRetention,
  lockDatabase,
  restoreBackup,
  unlockDatabase,
} from "../crypto.js";
import { decayStaleClaims, hygieneReport, hygienePreview, hygienePreviewAll, mergeDuplicate, acceptSafeCleanups } from "../hygiene.js";
import {
  hygieneScheduleStatus,
  installHygieneSchedule,
  uninstallHygieneSchedule,
  writeHygieneHelperScript,
} from "../hygiene-schedule.js";
import { syncPinnedRules } from "../rules-sync.js";
import { writeItPack } from "../it-pack.js";
import {
  installBackupSchedule,
  uninstallBackupSchedule,
} from "../backup-schedule.js";
import { ensurePersonalWorkspace, PERSONAL_SLUG } from "../personal.js";

export type ApiRequest = {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  body: unknown;
  cwd: string;
};

export const API_FEATURES = ["vault", "license", "embed", "recipe", "backup", "shop", "activity"] as const;

export function normalizeApiPath(pathname: string): string {
  const cut = (pathname.split("?")[0] || pathname).trim();
  let path = cut.startsWith("/") ? cut : `/${cut}`;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep raw path
  }
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path;
}

export function apiHealth(): { ok: true; version: string; features: string[] } {
  return { ok: true, version: readVersion(), features: [...API_FEATURES] };
}

export type ApiResponse = {
  status: number;
  body: unknown;
};

function ok(body: unknown): ApiResponse {
  return { status: 200, body };
}

function err(status: number, message: string): ApiResponse {
  return { status, body: { error: message } };
}

function safeJsonArray(raw: string): string[] {
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** Once a skill is saved, the nudge that prompted it has done its job. */
function resolveSuggestionFor(repoId: string | undefined, sessionId: string | undefined): void {
  if (!repoId) return;
  for (const draft of listSkillDrafts({ status: "pending", repoId, limit: 20 })) {
    if (draft.kind !== "suggestion") continue;
    if (sessionId && draft.session_id && draft.session_id !== sessionId) continue;
    setSkillDraftStatus(draft.id, "applied");
    return;
  }
}

/** Level-0 view of a skill: enough to decide whether to load it, without the body. */
function skillSummary(skill: SkillMeta & { repoId?: string | null; uses?: number }) {
  return {
    name: skill.name,
    description: skill.description,
    version: skill.version,
    tags: skill.tags,
    source: skill.source,
    repo_id: skill.repoId ?? null,
    uses: skill.uses ?? 0,
  };
}

function bodyField(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

type ResolvedScope =
  | { ok: true; identity: RepoIdentity; repo: RepoRow | null }
  | { ok: false; response: ApiResponse };

function resolveScope(req: ApiRequest): ResolvedScope {
  const repoId = req.searchParams.get("repo") || bodyField(req.body, "repoId");
  const workspace = req.searchParams.get("workspace") || bodyField(req.body, "workspace");
  const rawPath = req.searchParams.get("path") || bodyField(req.body, "path");

  if (repoId && repoId !== "current" && repoId !== "all") {
    const found = getRepoById(repoId);
    if (!found) return { ok: false, response: err(404, "Repo not found") };
    return { ok: true, identity: identityForRepo(found), repo: found };
  }

  if (workspace) {
    const found = getRepoByName(workspace);
    if (!found) {
      return {
        ok: false,
        response: err(404, `Workspace not found: ${workspace}. Run amem init --workspace ${workspace}`),
      };
    }
    return { ok: true, identity: identityForRepo(found), repo: found };
  }

  const cwd = rawPath ? resolve(rawPath) : req.cwd;
  if (rawPath && !existsSync(cwd)) {
    return { ok: false, response: err(400, `Path not found: ${cwd}`) };
  }
  return { ok: true, identity: detectRepoIdentity(cwd), repo: getRepoByCwd(cwd) };
}

/**
 * Where a memory goes when the caller named no workspace and its folder is not bound.
 * A git repository is bound on the spot, as the hooks do. Any other folder (a scratch
 * directory, Desktop, the home directory) saves to Personal, and the response says so,
 * so the agent can re-file it with workspace=<name> if it belongs to a project.
 */
export function rememberFallback(
  rootPath: string,
  cwd: string,
  platform: string,
): {
  repo: RepoRow;
  savedTo: { workspace: string; reason: "bound-git-repo" | "personal-fallback"; note: string };
} {
  const folder = resolve(cwd);
  if (existsSync(folder) && findGitRoot(folder) && !unbindableRootReason(rootPath)) {
    const repo = upsertRepo(detectRepoIdentity(folder), platform);
    return {
      repo,
      savedTo: {
        workspace: repo.repo_name,
        reason: "bound-git-repo",
        note: `Bound ${repo.root_path} as a new amem project and saved there.`,
      },
    };
  }
  const repo = ensurePersonalWorkspace(platform);
  return {
    repo,
    savedTo: {
      workspace: PERSONAL_SLUG,
      reason: "personal-fallback",
      note:
        `${folder} is not a project amem knows, so this was saved to Personal. ` +
        "If it belongs to a project, save it again with workspace=<name> (amem_repos lists them) " +
        "and supersede this id.",
    },
  };
}

function identityForRepo(repo: RepoRow): RepoIdentity {
  const slug = parseWorkspaceSlug(repo.remote_url);
  if (slug) return workspaceIdentity(slug, repo.root_path);
  return detectRepoIdentity(repo.root_path);
}

function summarizeRepo(r: RepoRow) {
  const setup = getSetupState(r.id);
  const slug = parseWorkspaceSlug(r.remote_url);
  return {
    id: r.id,
    repo_key: r.repo_key,
    repo_name: r.repo_name,
    root_path: r.root_path,
    remote_url: r.remote_url,
    platform: r.platform,
    kind: slug ? "workspace" : "git",
    slug,
    personal: slug === PERSONAL_SLUG,
    setup_completed: Boolean(setup?.setup_completed_at),
    counts: {
      claims: listClaims(r.id).length,
      flows: listFlows(r.id).length,
      components: listComponents(r.id).length,
    },
  };
}

function statusPayload(identity: RepoIdentity, repo: RepoRow | null) {
  const setup = repo ? getSetupState(repo.id) : null;
  const loaded = loadPolicy();
  const slug = repo ? parseWorkspaceSlug(repo.remote_url) : null;
  return {
    amemHome: amemHome(),
    dbPath: dbPath(),
    identity,
    repo: repo ? { ...repo, kind: slug ? "workspace" : "git", slug } : null,
    kind: repo ? (slug ? "workspace" : "git") : null,
    slug,
    setup,
    policy: loaded.policy,
    clients: KNOWN_PLATFORMS,
    doctor: [amemHomeWriteIssue(), ...doctorIssues(repo, identity.rootPath)].filter(
      (issue): issue is string => Boolean(issue),
    ),
    prefs: prefsStatus(),
    counts: repo
      ? {
          claims: listClaims(repo.id).length,
          flows: listFlows(repo.id).length,
          components: listComponents(repo.id).length,
          edges: listEdges(repo.id).length,
        }
      : null,
    repos: listRepos().map(summarizeRepo),
    vault: vaultStatus(),
    recipe: {
      version: rememberContract().version,
      mcpUrlTemplate: rememberContract().mcpUrlTemplate,
    },
    license: licenseStatus(),
    embed: embedStatus(),
  };
}

function doctorIssues(repo: RepoRow | null, rootPath: string): string[] {
  const issues: string[] = [];
  if (!repo) {
    issues.push("Repo not initialized");
    return issues;
  }
  let platforms: string[] = [];
  try {
    const setup = getSetupState(repo.id);
    platforms = setup ? (JSON.parse(setup.platforms) as string[]) : [];
  } catch {
    platforms = [];
  }
  if (platforms.length === 0 && repo.platform) platforms = [repo.platform];
  if (platforms.includes("cursor") || repo.platform === "cursor") {
    issues.push(...cursorInstallHealth(rootPath));
  }
  if (platforms.includes("claude") || repo.platform === "claude") {
    issues.push(...claudeInstallHealth());
  }
  for (const host of ["continue", "zed", "windsurf"]) {
    if (platforms.includes(host) || repo.platform === host) {
      issues.push(...hostInstallHealth(host));
    }
  }
  for (const agent of AGENT_INSTALL_IDS) {
    if (platforms.includes(agent) || repo.platform === agent) {
      issues.push(...agentInstallHealth(agent));
    }
  }
  if (platforms.length === 0) {
    issues.push(...cursorInstallHealth(rootPath));
    issues.push(...claudeInstallHealth());
  }
  return issues;
}

function dayStamp(iso: string): string {
  return iso.slice(0, 10);
}

function inclusiveDaySpan(fromIso: string, toMs: number): number {
  const from = Date.parse(`${dayStamp(fromIso)}T00:00:00Z`);
  const to = Date.parse(`${new Date(toMs).toISOString().slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 1;
  return Math.floor((to - from) / 86_400_000) + 1;
}

function projectMonthly(events: UsageEventRow[], windowDays: number) {
  const empty = {
    trendDays: 0,
    sampleQueries: 0,
    estimatedTokensSaved: 0,
    estimatedUsdSaved: 0,
    estimatedMsSaved: 0,
    queries: 0,
    anchorsAvoided: 0,
  };
  if (events.length === 0) return empty;

  const trendCap = Math.min(7, Math.max(1, windowDays));
  const now = Date.now();
  const cutoff = now - trendCap * 86_400_000;
  const recent = events.filter((e) => Date.parse(e.created_at) >= cutoff);
  const sample = recent.length > 0 ? recent : events;
  const oldest = sample.reduce((a, e) => (e.created_at < a ? e.created_at : a), sample[0]!.created_at);
  const trendDays = Math.min(trendCap, inclusiveDaySpan(oldest, now));
  const scale = 30 / trendDays;

  let tokens = 0;
  let ms = 0;
  let anchors = 0;
  for (const e of sample) {
    const speed = speedForEvent(e);
    tokens += e.estimated_tokens_saved;
    ms += speed.estimatedMsSaved;
    anchors += speed.anchorsCount;
  }

  return {
    trendDays,
    sampleQueries: sample.length,
    estimatedTokensSaved: Math.round(tokens * scale),
    estimatedUsdSaved: estimateUsdSaved(Math.round(tokens * scale)),
    estimatedMsSaved: Math.round(ms * scale),
    queries: Math.round(sample.length * scale),
    anchorsAvoided: Math.round(anchors * scale),
  };
}

function aggregateUsage(events: UsageEventRow[], windowDays = 30) {
  const byPlatform: Record<
    string,
    {
      platform: string;
      queries: number;
      estimatedTokensSaved: number;
      reportedTokensSaved: number;
      estimatedMsSaved: number;
      localHits: number;
      serverTrips: number;
      localMsTotal: number;
      localMsSamples: number;
      lastUsed: string | null;
    }
  > = {};
  const byDay: Record<
    string,
    {
      day: string;
      estimatedTokensSaved: number;
      reportedTokensSaved: number;
      estimatedMsSaved: number;
      queries: number;
      localHits: number;
      serverTrips: number;
    }
  > = {};

  let localMsTotal = 0;
  let localMsSamples = 0;
  let estimatedMsSaved = 0;
  let localHits = 0;
  let serverTrips = 0;
  let anchorsAvoided = 0;

  for (const e of events) {
    const speed = speedForEvent(e);
    estimatedMsSaved += speed.estimatedMsSaved;
    anchorsAvoided += speed.anchorsCount;
    if (speed.kind === "local_hit") localHits += 1;
    else serverTrips += 1;
    if (speed.localMs != null) {
      localMsTotal += speed.localMs;
      localMsSamples += 1;
    }

    const p = e.platform || "unknown";
    if (!byPlatform[p]) {
      byPlatform[p] = {
        platform: p,
        queries: 0,
        estimatedTokensSaved: 0,
        reportedTokensSaved: 0,
        estimatedMsSaved: 0,
        localHits: 0,
        serverTrips: 0,
        localMsTotal: 0,
        localMsSamples: 0,
        lastUsed: null,
      };
    }
    byPlatform[p]!.queries += 1;
    byPlatform[p]!.estimatedTokensSaved += e.estimated_tokens_saved;
    byPlatform[p]!.reportedTokensSaved += e.reported_tokens_saved ?? 0;
    byPlatform[p]!.estimatedMsSaved += speed.estimatedMsSaved;
    if (speed.kind === "local_hit") byPlatform[p]!.localHits += 1;
    else byPlatform[p]!.serverTrips += 1;
    if (speed.localMs != null) {
      byPlatform[p]!.localMsTotal += speed.localMs;
      byPlatform[p]!.localMsSamples += 1;
    }
    if (!byPlatform[p]!.lastUsed || e.created_at > byPlatform[p]!.lastUsed!) {
      byPlatform[p]!.lastUsed = e.created_at;
    }

    const day = e.created_at.slice(0, 10);
    if (!byDay[day]) {
      byDay[day] = {
        day,
        estimatedTokensSaved: 0,
        reportedTokensSaved: 0,
        estimatedMsSaved: 0,
        queries: 0,
        localHits: 0,
        serverTrips: 0,
      };
    }
    byDay[day]!.estimatedTokensSaved += e.estimated_tokens_saved;
    byDay[day]!.reportedTokensSaved += e.reported_tokens_saved ?? 0;
    byDay[day]!.estimatedMsSaved += speed.estimatedMsSaved;
    byDay[day]!.queries += 1;
    if (speed.kind === "local_hit") byDay[day]!.localHits += 1;
    else byDay[day]!.serverTrips += 1;
  }

  const queries = events.length;
  const estimatedTokensSaved = events.reduce((s, e) => s + e.estimated_tokens_saved, 0);
  const reportedTokensSaved = events.reduce((s, e) => s + (e.reported_tokens_saved ?? 0), 0);

  // Calibration: compare what attested events actually saved against what the
  // model predicted for those same events, then apply that correction to the
  // events nobody attested. Without this the headline stays the model's guess
  // no matter how much contrary evidence comes in.
  const attested = events.filter((e) => e.attested_at != null);
  const attestedEstimated = attested.reduce((s, e) => s + e.estimated_tokens_saved, 0);
  const attestedReported = attested.reduce((s, e) => s + (e.reported_tokens_saved ?? 0), 0);
  const ratio = calibrationRatio({
    attestedEstimatedTokens: attestedEstimated,
    attestedReportedTokens: attestedReported,
    attestedEvents: attested.length,
  });
  const unattestedEstimated = estimatedTokensSaved - attestedEstimated;
  // Below the minimum sample the ratio is null and the headline stays the
  // model's own figure, clearly labelled as such.
  const calibratedTokensSaved =
    ratio == null ? estimatedTokensSaved : attestedReported + unattestedEstimated * ratio;

  return {
    pricing: {
      usdPerMillionInputTokens: USD_PER_MILLION_INPUT_TOKENS,
      basis: "input",
      // How much to trust the numbers below. Until agents attest to what they
      // actually opened, every "saved" figure is a model, and callers must say so.
      ...savingsBasis({
        attestedEvents: attested.length,
        totalEvents: queries,
        calibrationRatio: ratio,
      }),
    },
    byPlatform: Object.values(byPlatform).map((p) => ({
      ...p,
      estimatedUsdSaved: estimateUsdSaved(p.estimatedTokensSaved),
      avgLocalMs: p.localMsSamples ? Math.round(p.localMsTotal / p.localMsSamples) : null,
    })),
    byDay: Object.values(byDay)
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => ({
        ...d,
        estimatedUsdSaved: estimateUsdSaved(d.estimatedTokensSaved),
      })),
    totals: {
      queries,
      estimatedTokensSaved,
      estimatedUsdSaved: estimateUsdSaved(estimatedTokensSaved),
      reportedTokensSaved,
      attestedEvents: attested.length,
      calibrationMinEvents: MIN_CALIBRATION_EVENTS,
      // The number to lead with once enough has been attested: modelled for
      // unattested events, measured for the rest, corrected by the ratio.
      calibratedTokensSaved: Math.round(calibratedTokensSaved),
      calibratedUsdSaved: estimateUsdSaved(calibratedTokensSaved),
      estimatedMsSaved,
      localHits,
      serverTrips,
      hitRate: queries ? localHits / queries : 0,
      avgLocalMs: localMsSamples ? Math.round(localMsTotal / localMsSamples) : null,
      anchorsAvoided,
    },
    monthly: projectMonthly(events, windowDays),
  };
}

function createWorkspace(body: unknown): ApiResponse {
  const name = bodyField(body, "name");
  if (!name) return err(400, "name required");
  let slug: string;
  try {
    slug = slugifyWorkspace(name);
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
  const platform = bodyField(body, "platform") ?? "app";
  const rawPath = bodyField(body, "path");
  const root = rawPath ? resolve(rawPath) : join(amemHome(), "workspaces", slug);
  tryEnsureDir(root);
  const identity = workspaceIdentity(slug, root);
  const created = upsertRepo(identity, platform);
  const repo = name.trim() === slug ? created : renameWorkspace(created.id, name.trim());
  upsertSetupState(repo.id, [platform], true);
  const ready = provisionWorkspace(repo, platform);
  return ok({
    workspace: slug,
    name: repo.repo_name,
    repo: summarizeRepo(repo),
    ready,
    mcp: {
      url: `http://127.0.0.1:7843/mcp?workspace=${encodeURIComponent(slug)}`,
    },
  });
}

function renameWorkspaceApi(body: unknown): ApiResponse {
  const repoId = bodyField(body, "repoId") || bodyField(body, "id");
  const name = bodyField(body, "name");
  if (!repoId) return err(400, "repoId required");
  if (!name) return err(400, "name required");
  try {
    const repo = renameWorkspace(repoId, name);
    const slug = parseWorkspaceSlug(repo.remote_url);
    return ok({
      workspace: slug,
      name: repo.repo_name,
      repo: summarizeRepo(repo),
      mcp: slug
        ? { url: `http://127.0.0.1:7843/mcp?workspace=${encodeURIComponent(slug)}` }
        : undefined,
    });
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
}

function runContext(repo: RepoRow, body: unknown, searchParams: URLSearchParams): ApiResponse {
  const query = bodyField(body, "query") || searchParams.get("query") || "";
  if (!query.trim()) return err(400, "query required");
  const platform =
    bodyField(body, "platform") || searchParams.get("platform") || repo.platform || "unknown";
  const sessionId = bodyField(body, "sessionId") || searchParams.get("sessionId") || undefined;
  const maxTokens = bodyNumber(body, "max_tokens") ?? (Number(searchParams.get("max_tokens")) || undefined);
  const result = logContextUsage({
    repoId: repo.id,
    platform,
    sessionId,
    query,
    maxTokens,
  });
  return ok({
    markdown: result.markdown,
    tokens: result.tokens,
    truncated: result.truncated,
    event: result.event,
    workspace: parseWorkspaceSlug(repo.remote_url) ?? repo.repo_name,
  });
}

/**
 * Active claims in the same repo that look like earlier versions of `text`: same topic
 * words (Jaccard >= 0.4 over meaningful tokens) and older. Most similar first, max 3.
 */
export function findOlderSimilarClaims(
  repoId: string,
  text: string,
  excludeIds: string[] = [],
): Array<{ id: string; kind: string; updatedAt: string; text: string; similarity: number }> {
  const words = (t: string) => new Set(contentTokens(t).filter((w) => w.length > 2 && !/^\d+$/.test(w)));
  const mine = words(text);
  if (mine.size < 4) return [];
  const skip = new Set(excludeIds);
  const out: Array<{ id: string; kind: string; updatedAt: string; text: string; similarity: number }> = [];
  for (const c of listClaims(repoId)) {
    if (skip.has(c.id)) continue;
    const theirs = words(c.text);
    let shared = 0;
    for (const w of mine) if (theirs.has(w)) shared += 1;
    const union = mine.size + theirs.size - shared;
    const similarity = union > 0 ? shared / union : 0;
    if (similarity >= 0.4) {
      out.push({ id: c.id, kind: c.kind, updatedAt: c.updated_at, text: c.text.slice(0, 200), similarity: Number(similarity.toFixed(2)) });
    }
  }
  return out.sort((a, b) => b.similarity - a.similarity).slice(0, 3);
}

/** Retire claims explicitly: status superseded, pointing at the claim that replaces them (or "retired"). */
function runSupersede(repo: RepoRow, body: unknown): ApiResponse {
  const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const ids = (Array.isArray(payload.ids) ? payload.ids : typeof payload.ids === "string" ? payload.ids.split(",") : [])
    .filter((s): s is string => typeof s === "string")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20);
  if (ids.length === 0) return err(400, "ids required");
  const by = bodyField(body, "by") || "retired";
  const db = openDb();
  const stmt = db.prepare(
    `UPDATE claims SET status = 'superseded', superseded_by = ?, updated_at = ?
     WHERE repo_id = ? AND id = ? AND COALESCE(status, 'active') = 'active'`,
  );
  const now = new Date().toISOString();
  const done: string[] = [];
  for (const id of ids) {
    if (id === by) continue;
    if (stmt.run(by, now, repo.id, id).changes > 0) done.push(id);
  }
  return ok({ superseded: done, by, notFound: ids.filter((i) => !done.includes(i) && i !== by) });
}

type SetupStep = { label: string; ok: boolean; detail?: string };

/**
 * The setup wizard's one write: wire each chosen tool into amem and bind each chosen
 * project. Tools that read one machine-wide config (Claude Desktop, Windsurf, Zed,
 * Continue) are set up once against the personal workspace; everything else is set up
 * per project, with the instruction file that tool reads. Every step reports on its own,
 * so one failure does not hide what did work.
 */
function runSetupApply(body: unknown): ApiResponse {
  const payload = body && typeof body === "object" ? (body as { paths?: unknown; platforms?: unknown }) : {};
  const platforms = normalizePlatforms(payload.platforms);
  const paths = (Array.isArray(payload.paths) ? payload.paths : []).filter(
    (p): p is string => typeof p === "string" && Boolean(p.trim()),
  );
  if (platforms.length === 0) return err(400, "Choose at least one AI tool");
  const policy = loadPolicy().policy;
  try {
    for (const platform of platforms) assertPlatformAllowed(platform, policy);
  } catch (e) {
    return err(403, e instanceof Error ? e.message : String(e));
  }
  const steps: SetupStep[] = [];
  const home = homedir();
  const tilde = (text: string | undefined) =>
    text ? text.split(home).join("~") : text;
  const attempt = (label: string, fn: () => string | undefined) => {
    try {
      const detail = tilde(fn());
      steps.push({ label, ok: true, ...(detail ? { detail } : {}) });
    } catch (e) {
      steps.push({ label, ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  };

  const machineWide = platforms.filter((p) => HOST_INSTALL_IDS.has(p) && p !== "aider");
  const perProject = platforms.filter((p) => !machineWide.includes(p));

  // MCP entries for command-line agents are user-wide; write them once, not per project.
  for (const platform of perProject.filter((p) => AGENT_INSTALL_IDS.has(p))) {
    attempt(`Connect ${platformLabel(platform)}`, () => installAgent(platform).paths.join(", "));
  }
  for (const platform of machineWide) {
    attempt(`Connect ${platformLabel(platform)}`, () => {
      ensurePersonalWorkspace(platform);
      return installHost(platform, { workspace: PERSONAL_SLUG }).paths.join(", ");
    });
  }

  const tracked: unknown[] = [];
  for (const raw of paths) {
    const root = resolve(raw);
    const name = root.split(/[\\/]/).pop() || root;
    if (!existsSync(root)) {
      steps.push({ label: `Add ${name}`, ok: false, detail: "That folder no longer exists" });
      continue;
    }
    const unbindable = unbindableRootReason(root);
    if (unbindable) {
      steps.push({ label: `Add ${name}`, ok: false, detail: `Skipped: ${unbindable}` });
      continue;
    }
    if (perProject.length === 0) continue;
    attempt(`Add ${name}`, () => {
      const identity = detectRepoIdentity(root);
      let current = upsertRepo(identity, perProject[0]);
      for (const platform of perProject) {
        current = upsertRepo(identity, platform);
        if (platform === "cursor") installCursor(identity.rootPath);
        else if (platform === "claude") installClaude(identity.rootPath);
        else if (platform === "aider") installHost("aider", { repoRoot: identity.rootPath });
      }
      const written = applyInstructions(
        identity.rootPath,
        instructionTargets(perProject.filter((p) => p !== "cursor")),
      ).filter((w) => w.status !== "unchanged");
      upsertSetupState(current.id, perProject, true);
      const seeded = seedRepoIfEmpty(current);
      tracked.push(summarizeRepo(current));
      const notes = [
        written.length ? `wrote ${written.map((w) => w.path).join(", ")}` : "",
        seeded ? `learned ${seeded} starting facts` : "",
      ].filter(Boolean);
      return notes.join("; ") || undefined;
    });
  }
  return ok({ steps, tracked, ok: steps.every((s) => s.ok) });
}

/**
 * Memories that bear on a question, numbered so an answer can cite them ([E1], [E2]).
 * Unlike the context packet this returns claims only, with their ids, anchors, dates
 * and freshness, so the agent can say where each statement came from and check the
 * stale ones before repeating them.
 */
export function buildEvidence(repo: RepoRow, question: string, limit = 8) {
  const packet = buildContext(repo.id, question, { rootPath: repo.root_path, strict: true });
  const evidence = packet.claims.slice(0, limit).map((c, i) => {
    let anchors: string[] = [];
    try {
      const parsed = JSON.parse(c.code_anchors) as unknown;
      if (Array.isArray(parsed)) anchors = parsed.filter((a): a is string => typeof a === "string");
    } catch {
      anchors = [];
    }
    return {
      cite: `E${i + 1}`,
      id: c.id,
      kind: c.kind,
      text: c.text,
      anchors,
      updatedAt: c.updated_at,
      freshness: c.freshness.status,
      ...(c.freshness.staleAnchors.length ? { staleAnchors: c.freshness.staleAnchors } : {}),
    };
  });
  const lines = [`# Evidence: ${question}`, ""];
  if (evidence.length === 0) {
    lines.push("No stored memory bears on this question. Say so rather than guessing, then look in the code.");
  } else {
    lines.push(
      "Answer from these entries and cite each statement, e.g. [E1]. If they do not settle the question, say what is missing.",
      "Entries marked stale point at files that changed since they were written: check those files before relying on them.",
      "",
    );
    for (const e of evidence) {
      const where = e.anchors.length ? ` · ${e.anchors.join(", ")}` : "";
      lines.push(`[${e.cite}] (${e.kind}, ${e.freshness}, ${e.updatedAt.slice(0, 10)}) ${e.text}`);
      lines.push(`  id ${e.id}${where}`);
    }
  }
  return { question, evidence, markdown: lines.join("\n") };
}

/**
 * A failed approach, written so the next agent does not repeat it: what was tried, what
 * happened, why, and what would have to change before it is worth another go. Any of
 * the four fields turns a remember into kind `fail`.
 */
export function composeFailText(body: unknown): { text: string } | { error: string } | null {
  const field = (...names: string[]) => {
    for (const n of names) {
      const v = bodyField(body, n);
      if (v && v.trim()) return v.trim().replace(/[.\s]+$/, "");
    }
    return undefined;
  };
  const approach = field("approach");
  const symptom = field("symptom");
  const cause = field("cause");
  const retryWhen = field("retry_when", "retryWhen", "retry-when");
  const note = bodyField(body, "text")?.trim();
  const kind = bodyField(body, "kind");
  if (!approach && !symptom && !cause && !retryWhen) {
    return kind === "fail" && !note ? { error: "kind fail needs approach and symptom" } : null;
  }
  if (!approach || !symptom) return { error: "a failure record needs approach and symptom" };
  const parts = [`Failed approach: ${approach}.`, `Symptom: ${symptom}.`];
  if (cause) parts.push(`Cause: ${cause}.`);
  parts.push(retryWhen ? `Retry only when: ${retryWhen}.` : "Do not retry as is.");
  if (note) parts.push(note);
  return { text: parts.join(" ") };
}

function runRemember(repo: RepoRow, body: unknown): ApiResponse {
  const fail = composeFailText(body);
  if (fail && "error" in fail) return err(400, fail.error);
  const text = fail ? fail.text : bodyField(body, "text");
  if (!text) return err(400, "text required");
  if (!isUsefulRememberText(text)) {
    return err(400, "text too trivial or secret-like — remember a durable fact with context");
  }
  const kind = fail ? "fail" : (bodyField(body, "kind") ?? "session");
  const id =
    bodyField(body, "id") ??
    `claim.remember_${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
  const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const anchorsRaw = payload.anchors;
  const anchors = Array.isArray(anchorsRaw)
    ? anchorsRaw.filter((a): a is string => typeof a === "string" && Boolean(a.trim())).slice(0, 8)
    : [];
  if (anchors.length === 0) {
    anchors.push(parseWorkspaceSlug(repo.remote_url) ?? repo.repo_name);
  }
  const supersedesRaw = payload.supersedes;
  const supersedes = (
    Array.isArray(supersedesRaw)
      ? supersedesRaw
      : typeof supersedesRaw === "string"
        ? supersedesRaw.split(",")
        : []
  )
    .filter((s): s is string => typeof s === "string")
    .map((s) => s.trim())
    .filter((s) => s && s !== id)
    .slice(0, 10);
  const applied = applyProposal(repo.id, {
    claims: [
      {
        id,
        kind,
        text,
        code_anchors: anchors,
        source_ref: bodyField(body, "source") ?? "api",
        ...(supersedes.length ? { supersedes } : {}),
      },
    ],
  });
  // TTL: re-remembering a fact without one makes it permanent again.
  const expiresAt = resolveExpiry(body);
  if (expiresAt instanceof Error) return err(400, expiresAt.message);
  setClaimExpiry(repo.id, id, expiresAt);
  // Older memories on the same topic that this one may replace: the caller decides,
  // and re-saves with `supersedes` (or calls amem supersede) to retire them.
  const possiblySupersedes = findOlderSimilarClaims(repo.id, text, [id, ...supersedes]);
  return ok({
    applied,
    claimId: id,
    workspace: parseWorkspaceSlug(repo.remote_url) ?? repo.repo_name,
    superseded: supersedes,
    ...(expiresAt ? { expiresAt } : {}),
    possiblySupersedes,
    ...(possiblySupersedes.length
      ? {
          hint: "If this replaces any of possiblySupersedes, retire them: amem_supersede { ids, by: claimId }.",
        }
      : {}),
  });
}

/** `ttl_days` (number) or `expires_at` (ISO) → ISO expiry, null for none, Error if invalid. */
function listField(body: unknown, key: string): string[] | undefined {
  const v = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).slice(0, 20);
  if (typeof v === "string" && v.trim()) return v.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
  return undefined;
}

export function resolveExpiry(body: unknown, now = new Date()): string | null | Error {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const ttl = typeof raw.ttl_days === "string" ? Number(raw.ttl_days) : raw.ttl_days;
  if (ttl !== undefined && ttl !== null && ttl !== "") {
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0 || ttl > 3650) {
      return new Error("ttl_days must be a number between 0 and 3650");
    }
    return new Date(now.getTime() + ttl * 86_400_000).toISOString();
  }
  if (typeof raw.expires_at === "string" && raw.expires_at.trim()) {
    const t = Date.parse(raw.expires_at);
    if (!Number.isFinite(t)) return new Error("expires_at must be an ISO date");
    return new Date(t).toISOString();
  }
  return null;
}

function bodyNumber(body: unknown, key: string): number | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function runVaultLock(body: unknown): ApiResponse {
  const passphrase = bodyField(body, "passphrase");
  if (!passphrase) return err(400, "passphrase required");
  try {
    closeDb();
    const result = lockDatabase(passphrase);
    return ok({ ...vaultStatus(), ...result });
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
}

function runVaultUnlock(body: unknown): ApiResponse {
  const passphrase = bodyField(body, "passphrase");
  if (!passphrase) return err(400, "passphrase required");
  try {
    closeDb();
    const result = unlockDatabase(passphrase);
    openDb();
    return ok({ ...vaultStatus(), ...result });
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
}

function runVaultBackup(body: unknown): ApiResponse {
  try {
    const result = createBackupWithRetention({
      passphrase: bodyField(body, "passphrase"),
      label: bodyField(body, "label"),
      outDir: bodyField(body, "outDir"),
    });
    return ok({ ...result, vault: vaultStatus() });
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
}

function runVaultRestore(body: unknown): ApiResponse {
  const file = bodyField(body, "file") || bodyField(body, "path");
  if (!file) return err(400, "file required");
  try {
    closeDb();
    const result = restoreBackup({
      file,
      passphrase: bodyField(body, "passphrase"),
    });
    openDb();
    return ok({ ...result, vault: vaultStatus() });
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
}

function runVaultSchedule(body: unknown): ApiResponse {
  try {
    const hour = bodyNumber(body, "hour");
    const result = installBackupSchedule({
      outDir: bodyField(body, "outDir"),
      hour,
    });
    return ok({ ...result, vault: vaultStatus() });
  } catch (error) {
    return err(400, error instanceof Error ? error.message : String(error));
  }
}

export function handleApi(req: ApiRequest): ApiResponse {
  const method = (req.method || "GET").toUpperCase();
  const pathname = normalizeApiPath(req.pathname);
  const { searchParams, body, cwd } = req;

  if (method === "GET" && pathname === "/api/health") {
    return ok(apiHealth());
  }

  if (method === "GET" && pathname === "/api/clients/detect") {
    return ok({ clients: detectClients() });
  }

  if (method === "GET" && pathname === "/api/activity") {
    const since = searchParams.get("since");
    const limit = Number(searchParams.get("limit") ?? "50");
    return ok({
      events: listActivity({ sinceId: since != null ? Number(since) : undefined, limit }),
      latestId: latestActivityId(),
      enabled: activityEnabled(),
    });
  }

  // Clients wired to amem that never called it, plus AI apps installed but not wired in.
  // Only reports whether an amem entry exists; no config values leave this machine's files.
  if (method === "GET" && pathname === "/api/activity/clients") {
    const scan = scanClients();
    const active = activityClientIds();
    return ok({
      connected: scan.connected,
      idle: idleClients(scan, active),
      detected: scan.detected,
      unsupported: scan.unsupported,
      active,
      guide: CLIENTS_GUIDE,
    });
  }

  if (method === "GET" && pathname === "/api/activity/summary") {
    return ok(activitySummary({ hours: Number(searchParams.get("hours") ?? "24") }));
  }

  if (method === "GET" && pathname === "/api/license") {
    return ok(licenseStatus());
  }

  if (method === "POST" && pathname === "/api/license/apply") {
    try {
      const raw =
        (body as { json?: unknown; text?: unknown } | null)?.json ??
        (body as { text?: unknown } | null)?.text ??
        body;
      if (raw == null || (typeof raw === "object" && raw !== null && !("kind" in (raw as object)) && Object.keys(raw as object).length === 0)) {
        return err(400, "Provide license JSON in body.json or body.text");
      }
      if (typeof raw === "string" && !raw.trim()) {
        return err(400, "Provide license JSON in body.json or body.text");
      }
      return ok(applyLicenseJson(raw));
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "GET" && pathname === "/api/shop") {
    return ok(shopStatus());
  }

  if (method === "GET" && pathname === "/api/prefs") {
    return ok(prefsStatus());
  }

  if (method === "POST" && pathname === "/api/prefs") {
    const raw = (body as { autoApplyAll?: unknown } | null)?.autoApplyAll;
    if (typeof raw !== "boolean") return err(400, "autoApplyAll must be a boolean");
    setAutoApplyAll(raw);
    const flushed = raw ? applyPendingDrafts() : { applied: [], skipped: 0 };
    return ok({ ...prefsStatus(), flushed });
  }

  if (method === "GET" && pathname === "/api/embed") {
    const db = openDb();
    return ok({
      ...embedStatus(),
      index: embedIndexHealth(db),
      issues: embedIndexIssues(db),
    });
  }

  if (method === "POST" && pathname === "/api/embed") {
    const backend = bodyField(body, "backend");
    if (backend !== "hash" && backend !== "ngram" && backend !== "external") {
      return err(400, "backend must be hash, ngram, or external");
    }
    try {
      const argsRaw = (body as { args?: unknown } | null)?.args;
      const args = Array.isArray(argsRaw) ? argsRaw.filter((a): a is string => typeof a === "string") : undefined;
      return ok(
        setEmbedBackend(backend as EmbedBackend, {
          command: bodyField(body, "command") || bodyField(body, "cmd"),
          args,
          dim: bodyNumber(body, "dim"),
        }),
      );
    } catch (error) {
      return err(403, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/embed/reindex") {
    return ok(reindexAllEmbeds(openDb()));
  }

  if (method === "GET" && pathname === "/api/recipe") {
    return ok(rememberContract());
  }

  if (method === "GET" && pathname === "/api/vault") {
    return ok(vaultStatus());
  }

  // Which amem installs exist and which version each host (Claude Desktop MCP,
  // Claude Code / Cursor hooks) launches. Read-only; powers Settings → Connections.
  if (method === "GET" && pathname === "/api/installs") {
    return ok({
      current: currentInstall(),
      installs: findInstalls(),
      hosts: hostLaunches(),
      issues: installIssues(),
    });
  }

  // Keep one amem install: same fix as `amem doctor --fix`.
  if (method === "POST" && pathname === "/api/installs/fix") {
    const plan = planDedupe();
    if (!plan) return ok({ fixed: false, message: "Only one amem install. Nothing to fix." });
    const r = applyDedupe(plan);
    return ok({ fixed: r.errors.length === 0, keep: r.keep, removed: r.removed, rewritten: r.rewritten, errors: r.errors, issues: installIssues() });
  }

  if (method === "POST" && pathname === "/api/vault/lock") {
    return runVaultLock(body);
  }

  if (method === "POST" && pathname === "/api/vault/unlock") {
    return runVaultUnlock(body);
  }

  if (method === "POST" && pathname === "/api/vault/backup") {
    return runVaultBackup(body);
  }

  if (method === "POST" && pathname === "/api/vault/restore") {
    return runVaultRestore(body);
  }

  if (method === "POST" && pathname === "/api/vault/backup/schedule") {
    return runVaultSchedule(body);
  }

  if (method === "POST" && pathname === "/api/vault/backup/unschedule") {
    try {
      const result = uninstallBackupSchedule();
      return ok({ ...result, vault: vaultStatus() });
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/workspaces/personal") {
    const platform = bodyField(body, "platform") ?? "app";
    const repo = ensurePersonalWorkspace(platform);
    upsertSetupState(repo.id, [platform], true);
    return ok({
      workspace: PERSONAL_SLUG,
      name: repo.repo_name,
      repo: summarizeRepo(repo),
      mcp: {
        url: `http://127.0.0.1:7843/mcp?workspace=${encodeURIComponent(PERSONAL_SLUG)}`,
      },
    });
  }

  if (method === "GET" && pathname === "/api/repos") {
    return ok({ repos: listRepos().map(summarizeRepo) });
  }

  if (method === "POST" && pathname === "/api/workspaces") {
    return createWorkspace(body);
  }

  if (method === "POST" && pathname === "/api/workspaces/rename") {
    return renameWorkspaceApi(body);
  }

  if (method === "GET" && pathname === "/api/scan") {
    const scanned = scanGitRepos();
    const bound = listRepos();
    return ok({
      ...scanned,
      repos: scanned.repos.map((r) => ({
        ...r,
        tracking: bound.some((b) => {
          if (b.root_path === r.path) return true;
          if (r.remote && b.remote_url && normalizeRemoteUrl(r.remote) === b.remote_url) return true;
          return false;
        }),
      })),
    });
  }

  if (method === "POST" && pathname === "/api/setup/apply") {
    return runSetupApply(body);
  }

  if (method === "POST" && pathname === "/api/track") {
    const payload = body && typeof body === "object" ? (body as { paths?: string[]; platforms?: string[] }) : {};
    const paths = (payload.paths ?? []).filter((p) => typeof p === "string" && p.trim());
    const platforms = normalizePlatforms(payload.platforms);
    if (paths.length === 0) return err(400, "Select at least one repository");
    if (platforms.length === 0) return err(400, "Select at least one LLM client");
    const policy = loadPolicy().policy;
    try {
      for (const platform of platforms) assertPlatformAllowed(platform, policy);
    } catch (e) {
      return err(403, e instanceof Error ? e.message : String(e));
    }
    const tracked: unknown[] = [];
    for (const raw of paths) {
      const root = resolve(raw);
      if (!existsSync(root)) continue;
      const identity = detectRepoIdentity(root);
      let current = upsertRepo(identity, platforms[0]);
      for (const platform of platforms) {
        current = upsertRepo(identity, platform);
        if (platform === "cursor") installCursor(identity.rootPath);
        else if (platform === "claude") installClaude(identity.rootPath);
        else if (HOST_INSTALL_IDS.has(platform)) {
          installHost(platform, {
            repoRoot: identity.rootPath,
            workspace: identity.repoName,
          });
        }
        else if (AGENT_INSTALL_IDS.has(platform)) installAgent(platform);
      }
      upsertSetupState(current.id, platforms, true);
      tracked.push(summarizeRepo(current));
    }
    return ok({ tracked, repos: listRepos().map(summarizeRepo) });
  }

  if (method === "GET" && pathname === "/api/service") {
    return ok({
      platform: process.platform,
      servicePlatform: servicePlatform(),
      supported: isServiceSupported(),
      installed: isServiceInstalled(),
    });
  }

  if (method === "POST" && pathname === "/api/service") {
    const enabled = (body as { enabled?: boolean })?.enabled;
    if (typeof enabled !== "boolean") return err(400, "enabled must be true or false");
    try {
      const result = enabled ? installLoginService() : uninstallLoginService();
      return ok({ ...result, supported: isServiceSupported() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return err(400, message);
    }
  }

  if (method === "GET" && pathname.startsWith("/api/repos/")) {
    const id = pathname.slice("/api/repos/".length);
    const found = getRepoById(id);
    if (!found) return err(404, "Repo not found");
    return ok({ repo: found, ...summarizeRepo(found) });
  }

  if (method === "GET" && pathname === "/api/hygiene/preview") {
    const days = Number(searchParams.get("days") ?? "90");
    const unused = Number.isFinite(days) ? days : 90;
    if (searchParams.get("scope") === "all") {
      return ok({ ...hygienePreviewAll(unused), schedule: hygieneScheduleStatus() });
    }
    const repoId = searchParams.get("repo");
    const found = repoId ? getRepoById(repoId) : getRepoByCwd(cwd);
    if (!found) return err(400, "Repo not initialized");
    return ok({ ...hygienePreview(found.id, unused), schedule: hygieneScheduleStatus() });
  }

  if (method === "GET" && pathname === "/api/hygiene/schedule") {
    return ok(hygieneScheduleStatus());
  }

  if (method === "POST" && pathname === "/api/hygiene/schedule") {
    try {
      const hour = bodyNumber(body, "hour");
      if (hour !== undefined && (!Number.isFinite(hour) || hour < 0 || hour > 23)) {
        return err(400, "hour must be 0–23");
      }
      const result = installHygieneSchedule({ hour });
      const helper = writeHygieneHelperScript();
      return ok({ ...result, helper, ...hygieneScheduleStatus() });
    } catch (error) {
      return err(403, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/hygiene/unschedule") {
    try {
      const result = uninstallHygieneSchedule();
      return ok({ ...result, ...hygieneScheduleStatus() });
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  const scoped = resolveScope(req);
  if (!scoped.ok) return scoped.response;
  const { identity, repo } = scoped;

  if (method === "GET" && pathname === "/api/status") {
    return ok(statusPayload(identity, repo));
  }

  if (method === "GET" && pathname === "/api/attest") {
    return ok(buildAttestReport(cwd));
  }

  if (method === "POST" && pathname === "/api/setup") {
    const platforms = (body as { platforms?: string[] })?.platforms ?? [];
    const valid = normalizePlatforms(platforms);
    if (valid.length === 0) return err(400, "Select at least one LLM client");

    const policy = loadPolicy().policy;
    try {
      assertRemoteAllowed(identity.remoteUrl, policy);
      for (const platform of valid) assertPlatformAllowed(platform, policy);
    } catch (e) {
      return err(403, e instanceof Error ? e.message : String(e));
    }

    let current = upsertRepo(identity, valid[0]);
    const results: unknown[] = [];
    for (const platform of valid) {
      current = upsertRepo(identity, platform);
      if (platform === "cursor") results.push(installCursor(identity.rootPath));
      else if (platform === "claude") results.push(installClaude(identity.rootPath));
      else if (HOST_INSTALL_IDS.has(platform)) {
        results.push(
          installHost(platform, {
            repoRoot: identity.rootPath,
            workspace: identity.repoName,
          }),
        );
      }
      else if (AGENT_INSTALL_IDS.has(platform)) results.push(installAgent(platform));
    }
    const setup = upsertSetupState(current.id, valid, true);
    return ok({
      repo: current,
      setup,
      installs: results,
      doctor: doctorIssues(current, identity.rootPath),
      status: statusPayload(identity, current),
    });
  }

  if ((method === "POST" || method === "GET") && pathname === "/api/search") {
    const query = bodyField(body, "query") || searchParams.get("q") || searchParams.get("query") || "";
    const scope = bodyField(body, "scope") || searchParams.get("scope") || "";
    const target = scope ? resolveMemoryScope(scope, cwd) : repo;
    if (scope && !target) return err(404, `Unknown scope: ${scope}`);
    const listParam = (key: string): string[] => {
      const v = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
      if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
      const q = (typeof v === "string" ? v : searchParams.get(key)) || "";
      return q.split(",").map((x) => x.trim()).filter(Boolean);
    };
    const types = listParam("types").filter((t): t is RecallType => t === "claim" || t === "skill" || t === "task");
    const maxTokens = bodyNumber(body, "max_tokens") ?? (Number(searchParams.get("max_tokens")) || undefined);
    const limit = bodyNumber(body, "limit") ?? (Number(searchParams.get("limit")) || undefined);
    const result = searchMemory({
      query,
      repo: target,
      types,
      tags: listParam("tags"),
      status: bodyField(body, "status") || searchParams.get("status") || undefined,
      maxTokens,
      limit,
    });
    return ok({ ...result, markdown: renderRecallMarkdown(result) });
  }

  if ((method === "POST" || method === "GET") && pathname === "/api/session-bootstrap") {
    const scope = bodyField(body, "scope") || searchParams.get("scope") || "";
    const target = scope ? resolveMemoryScope(scope, cwd) : repo;
    const files =
      body && typeof body === "object" && Array.isArray((body as { files?: unknown }).files)
        ? ((body as { files: unknown[] }).files.filter((f): f is string => typeof f === "string"))
        : (searchParams.get("files") || "").split(",").filter(Boolean);
    const maxTokens = bodyNumber(body, "max_tokens") ?? (Number(searchParams.get("max_tokens")) || undefined);
    return ok(buildBootstrap(target, { files, text: bodyField(body, "text") || searchParams.get("text") || "", maxTokens }));
  }

  if (method === "POST" && pathname === "/api/declare-files") {
    if (!repo) return err(400, "Unknown workspace. Pass workspace, or run amem init.");
    const raw = body && typeof body === "object" ? (body as { paths?: unknown }).paths : undefined;
    const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
    if (paths.length === 0) return err(400, "paths required: the new files you plan to create");
    const result = declareNewFiles(repo.root_path, paths);
    return ok({ ...result, planned: declaredFiles(repo.root_path), expires_in_hours: 24 });
  }

  if (method === "POST" && pathname === "/api/import") {
    const scope = bodyField(body, "scope") || "";
    const target = scope ? resolveMemoryScope(scope, cwd) : repo;
    if (!target) return err(400, "Unknown workspace. Pass scope or workspace, or run amem init.");
    const content = bodyField(body, "content");
    const filename = bodyField(body, "filename") || "import.md";
    if (!content) return err(400, "content required");
    try {
      const parsed = parseImportFile(filename, content);
      return ok(importIntoRepo(target, parsed, { dryRun: Boolean((body as { dryRun?: unknown })?.dryRun) }));
    } catch (e) {
      return err(400, e instanceof Error ? e.message : String(e));
    }
  }

  if (method === "GET" && pathname === "/api/export") {
    const scope = searchParams.get("scope") || "";
    const all = searchParams.get("all") === "1";
    const target = scope ? resolveMemoryScope(scope, cwd) : repo;
    const repos = all ? listRepos() : target ? [target] : [];
    if (repos.length === 0) return err(400, "Nothing to export: pass scope or all=1");
    const blocks = repos.map(exportBlock);
    const skills = searchParams.get("skills") === "0" ? [] : exportSkills();
    if (searchParams.get("format") === "md") return ok({ format: "md", markdown: renderExportMarkdown(blocks, skills) });
    return ok({ format: "json", exported_at: new Date().toISOString(), version: 2, repos: blocks, skills });
  }

  if ((method === "POST" || method === "GET") && pathname === "/api/context") {
    if (!repo) return err(400, "Unknown workspace. Pass workspace= or run amem init.");
    return runContext(repo, body, searchParams);
  }

  if ((method === "POST" || method === "GET") && pathname === "/api/evidence") {
    if (!repo) return err(400, "Unknown workspace. Pass workspace= or run amem init.");
    const question =
      bodyField(body, "question") || bodyField(body, "query") || searchParams.get("q") || "";
    if (!question.trim()) return err(400, "question required");
    const limit = bodyNumber(body, "limit") ?? (Number(searchParams.get("limit")) || 8);
    return ok(buildEvidence(repo, question.trim(), Math.min(20, Math.max(1, limit))));
  }

  if (method === "POST" && pathname === "/api/retrieval/showdown") {
    if (!repo) return err(400, "Unknown workspace. Pass workspace= or run amem init.");
    const query =
      bodyField(body, "query") ||
      bodyField(body, "q") ||
      searchParams.get("q") ||
      searchParams.get("query") ||
      "";
    if (!query.trim()) return err(400, "query is required");
    const limit = bodyNumber(body, "limit") ?? Number(searchParams.get("limit") ?? "8");
    return ok(
      buildRetrievalShowdown(repo.id, query.trim(), {
        limit: Number.isFinite(limit) ? Math.min(20, Math.max(1, limit)) : 8,
        rootPath: identity.rootPath,
      }),
    );
  }

  if (method === "POST" && pathname === "/api/remember") {
    if (repo) return runRemember(repo, body);
    // No workspace named and the folder is not bound: file the memory somewhere sensible
    // and say where, rather than losing it. resolveScope already rejected unknown names.
    const target = rememberFallback(identity.rootPath, req.cwd, bodyField(body, "platform") ?? "api");
    const result = runRemember(target.repo, body);
    if (result.status < 400 && result.body && typeof result.body === "object") {
      result.body = { ...(result.body as Record<string, unknown>), savedTo: target.savedTo };
    }
    return result;
  }

  if (method === "POST" && pathname === "/api/claims/restore") {
    if (!repo) return err(400, "Unknown workspace. Pass workspace= or run amem init.");
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    const changed = openDb()
      .prepare(`UPDATE claims SET status = 'active', superseded_by = NULL, updated_at = ? WHERE repo_id = ? AND id = ?`)
      .run(new Date().toISOString(), repo.id, id).changes;
    return changed ? ok({ restored: id }) : err(404, "claim not found");
  }

  if (method === "POST" && pathname === "/api/supersede") {
    if (!repo) return err(400, "Unknown workspace. Pass workspace= or run amem init.");
    return runSupersede(repo, body);
  }

  if (method === "POST" && pathname === "/api/bootstrap") {
    if (!repo) return err(400, "Run setup first");
    const proposalRaw = (body as { proposal?: unknown })?.proposal;
    if (!proposalRaw) return err(400, "Missing proposal");
    const proposal =
      typeof proposalRaw === "string" ? parseProposalJson(proposalRaw) : (proposalRaw as ReturnType<typeof parseProposalJson>);
    const policy = loadPolicy().policy;
    try {
      assertRemoteAllowed(identity.remoteUrl, policy);
    } catch (e) {
      return err(403, e instanceof Error ? e.message : String(e));
    }
    const validated = validateProposal(proposal, policy);
    if (!validated.ok) return err(400, validated.errors.join("; "));
    const applied = applyProposal(repo.id, proposal, policy);
    upsertSetupState(
      repo.id,
      (() => {
        try {
          return JSON.parse(getSetupState(repo.id)?.platforms ?? "[]") as string[];
        } catch {
          return repo.platform ? [repo.platform] : [];
        }
      })(),
      true,
    );
    return ok({ applied });
  }

  if (method === "GET" && pathname === "/api/hygiene") {
    if (!repo) return err(400, "Repo not initialized");
    try {
      const days = Number(searchParams.get("days") ?? "90");
      return ok({
        ...hygieneReport(repo.id, Number.isFinite(days) ? days : 90),
        schedule: hygieneScheduleStatus(),
      });
    } catch (error) {
      return err(403, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/hygiene/decay") {
    if (!repo) return err(400, "Repo not initialized");
    try {
      const days = bodyNumber(body, "days") ?? 90;
      return ok(decayStaleClaims(repo.id, days));
    } catch (error) {
      return err(403, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/hygiene/accept-safe") {
    if (!repo) return err(400, "Repo not initialized");
    try {
      const days = bodyNumber(body, "days") ?? 90;
      return ok(acceptSafeCleanups(repo.id, days));
    } catch (error) {
      return err(403, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/hygiene/merge") {
    if (!repo) return err(400, "Repo not initialized");
    const keepId = bodyField(body, "keepId");
    const dropId = bodyField(body, "dropId");
    if (!keepId || !dropId) return err(400, "keepId and dropId required");
    try {
      return ok(mergeDuplicate(repo.id, keepId, dropId));
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/rules/sync") {
    if (!repo) return err(400, "Repo not initialized");
    try {
      return ok(syncPinnedRules(repo));
    } catch (error) {
      return err(403, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/it-pack") {
    try {
      const outDir = bodyField(body, "out") || join(amemHome(), "it-pack");
      return ok(writeItPack(outDir));
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "GET" && pathname === "/api/graph") {
    ensureSavingsCorrected();
    const all = searchParams.get("scope") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const days = Number(searchParams.get("days") ?? "30");
    const repoId = all ? undefined : repo!.id;
    const events = decorateUsageEvents(listUsageEvents({ repoId: repoId ?? null, days }));
    const recentClaimIds = new Set<string>();
    for (const e of events.slice(0, 20)) {
      try {
        for (const id of JSON.parse(e.claim_ids) as string[]) recentClaimIds.add(id);
      } catch {
        // ignore
      }
    }
    const pendingTotal = all ? countProposalDraftsAll("pending") : countProposalDrafts(repo!.id, "pending");
    const draftLimit = Math.min(500, Math.max(pendingTotal, 100));
    return ok({
      scope: all ? "all" : "current",
      components: all ? listComponentsAll() : listComponents(repo!.id),
      flows: all ? listFlowsAll() : listFlows(repo!.id),
      claims: all ? listClaimsAll() : listClaims(repo!.id),
      edges: all ? listEdgesAll() : listEdges(repo!.id),
      drafts: decorateDrafts(
        all
          ? listProposalDraftsAll({ status: "pending", limit: draftLimit })
          : listProposalDrafts(repo!.id, { status: "pending", limit: draftLimit }),
      ),
      pendingDraftTotal: pendingTotal,
      recentClaimIds: [...recentClaimIds],
      recentEvents: events.slice(0, 30),
      activity: buildActivityGraph({
        events,
        sessions: all ? listSessionsAll() : listSessions(repo!.id),
      }),
    });
  }

  if (method === "GET" && pathname === "/api/drafts") {
    const all = searchParams.get("scope") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const status = searchParams.get("status") ?? "pending";
    const pendingTotal =
      status === "pending"
        ? all
          ? countProposalDraftsAll("pending")
          : countProposalDrafts(repo!.id, "pending")
        : undefined;
    const limit = Math.min(500, Number(searchParams.get("limit") || 500) || 500);
    return ok({
      drafts: decorateDrafts(
        all
          ? listProposalDraftsAll({ status, limit })
          : listProposalDrafts(repo!.id, { status, limit }),
      ),
      pendingDraftTotal: pendingTotal,
    });
  }

  if (method === "POST" && pathname === "/api/drafts/reject-noisy") {
    const all = searchParams.get("scope") === "all" || bodyField(body, "scope") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const pending = decorateDrafts(
      all
        ? listProposalDraftsAll({ status: "pending", limit: 500 })
        : listProposalDrafts(repo!.id, { status: "pending", limit: 500 }),
    );
    const noisy = pending.filter((d) => d.quality.reject);
    for (const d of noisy) setProposalDraftStatus(d.id, "dismissed");
    return ok({ dismissed: noisy.map((d) => d.id), count: noisy.length });
  }

  if (method === "POST" && pathname === "/api/drafts/bulk") {
    const all = searchParams.get("scope") === "all" || bodyField(body, "scope") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const action = String(bodyField(body, "action") || "").trim();
    const idsRaw = (body as { ids?: unknown } | null)?.ids;
    const ids = Array.isArray(idsRaw)
      ? idsRaw.filter((x): x is string => typeof x === "string" && Boolean(x.trim()))
      : [];
    const pending = decorateDrafts(
      all
        ? listProposalDraftsAll({ status: "pending", limit: 500 })
        : listProposalDrafts(repo!.id, { status: "pending", limit: 500 }),
    );
    const byId = new Map(pending.map((d) => [d.id, d]));
    const selected =
      ids.length > 0
        ? ids.map((id) => byId.get(id)).filter((d): d is (typeof pending)[number] => Boolean(d))
        : pending;
    const policy = loadPolicy().policy;
    const applied: string[] = [];
    const dismissed: string[] = [];
    const skipped: { id: string; reason: string }[] = [];

    const dismissOne = (d: (typeof pending)[number]) => {
      setProposalDraftStatus(d.id, "dismissed");
      dismissed.push(d.id);
    };
    const applyOne = (d: (typeof pending)[number], resolve: "keep" | "supersede" = "keep") => {
      const liveConflicts = d.conflicts.filter((c) => !c.withinProposal);
      let proposal;
      try {
        proposal = parseProposalJson(d.proposal_json);
      } catch {
        skipped.push({ id: d.id, reason: "bad_json" });
        return;
      }
      if (resolve === "supersede" && liveConflicts.length > 0) {
        proposal = applySupersedes(
          proposal,
          liveConflicts.map((c) => c.otherId),
        );
      }
      const target = getRepoById(d.repo_id);
      if (!target) {
        skipped.push({ id: d.id, reason: "missing_repo" });
        return;
      }
      applyProposal(target.id, proposal, policy);
      setProposalDraftStatus(d.id, "applied");
      applied.push(d.id);
    };

    if (action === "reject_noisy") {
      for (const d of selected) {
        if (d.quality.reject) dismissOne(d);
      }
    } else if (action === "dismiss_low" || action === "dismiss_junk") {
      for (const d of selected) {
        if (d.quality.reject || d.quality.label === "low") dismissOne(d);
      }
    } else if (action === "approve_high") {
      for (const d of selected) {
        if (d.quality.label === "high" && !d.quality.reject) applyOne(d, "keep");
        else if (ids.length) skipped.push({ id: d.id, reason: "not_high" });
      }
    } else if (action === "dismiss_all") {
      const confirmRaw = (body as { confirm?: unknown } | null)?.confirm;
      if (confirmRaw !== true && String(confirmRaw || "").toLowerCase() !== "true") {
        return err(400, "confirm=true required to dismiss all pending drafts");
      }
      for (const d of pending) dismissOne(d);
    } else if (action === "dismiss_ids") {
      if (!ids.length) return err(400, "ids required");
      for (const d of selected) dismissOne(d);
    } else if (action === "apply_ids") {
      if (!ids.length) return err(400, "ids required");
      const resolve = bodyField(body, "resolve") === "supersede" ? "supersede" : "keep";
      for (const d of selected) applyOne(d, resolve);
    } else {
      return err(
        400,
        "action must be reject_noisy, dismiss_low, dismiss_junk, approve_high, apply_ids, dismiss_ids, or dismiss_all",
      );
    }

    return ok({
      action,
      applied,
      dismissed: [...new Set(dismissed)],
      skipped,
      appliedCount: applied.length,
      dismissedCount: new Set(dismissed).size,
    });
  }

  if (method === "POST" && pathname === "/api/drafts/apply") {
    const draftId = bodyField(body, "id");
    if (!draftId) return err(400, "id required");
    const draft = getProposalDraft(draftId);
    if (!draft) return err(404, "Draft not found");
    const target = getRepoById(draft.repo_id);
    if (!target) return err(404, "Draft not found");
    if (repo && repo.id !== draft.repo_id && searchParams.get("scope") !== "all" && bodyField(body, "scope") !== "all") {
      return err(404, "Draft not found");
    }
    if (draft.status !== "pending") return err(400, `Draft is ${draft.status}`);
    let proposal;
    try {
      proposal = parseProposalJson(draft.proposal_json);
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
    const decorated = decorateDraft(draft);
    const liveConflicts = decorated.conflicts.filter((c) => !c.withinProposal);
    const resolve = bodyField(body, "resolve");
    if (liveConflicts.length > 0 && resolve !== "supersede" && resolve !== "keep") {
      return {
        status: 409,
        body: {
          error: "Draft conflicts with existing facts. Pass resolve=supersede or resolve=keep.",
          conflicts: liveConflicts,
          quality: decorated.quality,
          draft: decorated,
        },
      };
    }
    if (resolve === "supersede") {
      proposal = applySupersedes(
        proposal,
        liveConflicts.map((c) => c.otherId),
      );
    }
    const policy = loadPolicy().policy;
    const applied = applyProposal(target.id, proposal, policy);
    setProposalDraftStatus(draftId, "applied");
    return ok({ applied, draft: getProposalDraft(draftId), resolve: resolve ?? "keep" });
  }

  if (method === "POST" && pathname === "/api/drafts/dismiss") {
    const draftId = bodyField(body, "id");
    if (!draftId) return err(400, "id required");
    const draft = getProposalDraft(draftId);
    if (!draft) return err(404, "Draft not found");
    if (repo && repo.id !== draft.repo_id && bodyField(body, "scope") !== "all") {
      return err(404, "Draft not found");
    }
    setProposalDraftStatus(draftId, "dismissed");
    return ok({ draft: getProposalDraft(draftId) });
  }

  if (method === "GET" && pathname === "/api/claims/search") {
    if (!repo) return err(400, "Repo not initialized");
    const q = searchParams.get("q") || bodyField(body, "q") || "";
    if (!q.trim()) return ok({ claims: listClaims(repo.id).slice(0, 40) });
    const hits = searchClaimsFts(openDb(), repo.id, q, 40);
    const byId = new Map(listClaims(repo.id).map((c) => [c.id, c]));
    const ranked = hits.map((h) => byId.get(h.id)).filter(Boolean);
    if (ranked.length > 0) return ok({ claims: ranked });
    // keyword fallback
    const tokens = tokenize(q);
    const fallback = listClaims(repo.id)
      .map((c) => ({
        c,
        score: tokens.reduce(
          (s, t) => s + (`${c.id} ${c.text} ${c.code_anchors}`.toLowerCase().includes(t) ? 1 : 0),
          0,
        ),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 40)
      .map((x) => x.c);
    return ok({ claims: fallback });
  }

  if (method === "PATCH" && pathname === "/api/claims") {
    if (!repo) return err(400, "Repo not initialized");
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const anchorsRaw = payload.code_anchors ?? payload.anchors;
    let code_anchors: string[] | undefined;
    if (Array.isArray(anchorsRaw)) {
      code_anchors = anchorsRaw.filter((a): a is string => typeof a === "string" && Boolean(a.trim()));
    } else if (typeof anchorsRaw === "string") {
      code_anchors = anchorsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    try {
      const updated = updateClaim(repo.id, id, {
        text: typeof payload.text === "string" ? payload.text : undefined,
        kind: typeof payload.kind === "string" ? payload.kind : undefined,
        code_anchors,
        pinned: typeof payload.pinned === "boolean" ? payload.pinned : undefined,
      });
      if (!updated) return err(404, "Claim not found");
      return ok({ claim: updated });
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/claims/pin") {
    if (!repo) return err(400, "Repo not initialized");
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    const pinned = (body as { pinned?: boolean })?.pinned;
    if (typeof pinned !== "boolean") return err(400, "pinned must be true or false");
    const updated = setClaimPinned(repo.id, id, pinned);
    if (!updated) return err(404, "Claim not found");
    return ok({ claim: updated });
  }

  if (method === "DELETE" && pathname === "/api/claims") {
    if (!repo) return err(400, "Repo not initialized");
    const id = searchParams.get("id") || bodyField(body, "id");
    if (!id) return err(400, "id required");
    const removed = deleteClaim(repo.id, id);
    if (!removed) return err(404, "Claim not found");
    return ok({ deleted: id });
  }

  // Skills are a global library, not repo-scoped like claims and tasks — no `repo` guard.
  if (method === "GET" && pathname === "/api/skills") {
    const query = searchParams.get("q") || "";
    const skills = listIndexedSkills();
    const ranked = query ? rankSkills(skills, query, Number(searchParams.get("limit") || 10)) : [];
    const files = (searchParams.get("files") || "").split(",").map((f) => f.trim()).filter(Boolean);
    const hints = files.length || query ? matchSkillTriggers(skills, { files, text: query }) : [];
    return ok({
      hints,
      skills: skills.map(skillSummary),
      matches: ranked.map((s) => ({ ...skillSummary(s), score: s.score, reasons: s.reasons })),
      dir: skillsDir(),
    });
  }

  if (method === "GET" && pathname === "/api/skills/view") {
    const name = searchParams.get("name");
    if (!name) return err(400, "name required");
    const file = searchParams.get("file");
    if (file) {
      const asset = readSkillAsset(name, file);
      if (asset === null) return err(404, "Skill file not found");
      return ok({ name, file, content: asset });
    }
    const meta = findSkillOnDisk(name);
    if (!meta) return err(404, "Skill not found");
    const content = readSkillBody(name);
    if (content === null) return err(404, "Skill not found");
    // A skill can be viewed before anything indexed it, and the usage counter lives in
    // the index — reconcile first or the increment silently updates zero rows.
    syncSkillIndex();
    recordSkillUse(meta.name, {
      repoId: repo ? repo.id : null,
      sessionId: searchParams.get("session_id"),
    });
    return ok({ ...skillSummary(meta), content, files: listSkillAssets(meta.name) });
  }

  if (method === "POST" && pathname === "/api/skills") {
    const name = bodyField(body, "name");
    if (!name) return err(400, "name required");
    const slug = slugifySkillName(name);
    if (!isValidSkillName(slug)) return err(400, "Invalid skill name");
    const content = bodyField(body, "content");
    const description = bodyField(body, "description") || "";
    // Accept either a full SKILL.md or the parts, so agents can save without templating.
    const markdown =
      content && content.includes("---")
        ? content
        : renderSkillMarkdown({
            name: slug,
            description,
            body: content || "",
            version: bodyField(body, "version"),
            files: listField(body, "files"),
            keywords: listField(body, "keywords"),
          });
    const scan = scanSkillContent(markdown);
    if (!scan.ok) return err(400, `Rejected: ${scan.reason}`);

    const policy = loadPolicy().policy;
    if (!policy.skills_enabled) return err(403, "Skills are disabled by policy");

    // A SKILL.md is too long to review inline, so an approval gate stages rather than
    // blocks — the agent keeps working and a human decides later.
    if (policy.skill_write_approval) {
      const draft = insertSkillDraft({
        repoId: repo ? repo.id : null,
        name: slug,
        title: description || slug,
        summary: description,
        content: markdown,
        kind: findSkillOnDisk(slug) ? "revision" : "create",
        targetSkill: findSkillOnDisk(slug) ? slug : null,
        source: `agent-save:${slug}:${Date.now()}`,
        sessionId: bodyField(body, "session_id") ?? null,
        reasons: ["staged by skill_write_approval"],
      });
      return ok({
        staged: draft.id,
        name: slug,
        pending: true,
        message: "Skill staged for review — approve it in the Skills tab or `amem skills drafts`.",
      });
    }

    const written = writeSkill(slug, markdown);
    syncSkillIndex();
    const repoId = bodyField(body, "repo_id") ?? (repo ? repo.id : null);
    if (repoId) setSkillRepo(slug, repoId);
    resolveSuggestionFor(repo?.id, bodyField(body, "session_id"));
    return ok({ saved: written.name, path: written.path, hash: written.hash });
  }

  if (method === "GET" && pathname === "/api/skills/drafts") {
    const drafts = listSkillDrafts({
      status: searchParams.get("status") || "pending",
      limit: Number(searchParams.get("limit") || 50),
    });
    const repoNames = new Map(listRepos().map((r) => [r.id, r.repo_name]));
    return ok({
      drafts: drafts.map((d) => ({
        ...d,
        reasons: safeJsonArray(d.reasons),
        repo_name: d.repo_id ? (repoNames.get(d.repo_id) ?? null) : null,
        // A suggestion has no content yet — only an agent can write the body.
        has_content: Boolean(d.content),
      })),
      counts: { pending: listSkillDrafts({ status: "pending", limit: 200 }).length },
    });
  }

  if (method === "POST" && pathname === "/api/skills/drafts/apply") {
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    const draft = getSkillDraft(id);
    if (!draft) return err(404, "Draft not found");
    if (!draft.content || !draft.name) {
      return err(400, "This is a suggestion, not a staged skill — an agent must write it first");
    }
    const scan = scanSkillContent(draft.content);
    if (!scan.ok) return err(400, `Rejected: ${scan.reason}`);
    const written = writeSkill(draft.name, draft.content);
    syncSkillIndex();
    if (draft.repo_id) setSkillRepo(draft.name, draft.repo_id);
    setSkillDraftStatus(id, "applied");
    return ok({ applied: id, name: written.name, path: written.path });
  }

  if (method === "POST" && pathname === "/api/skills/drafts/dismiss") {
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    if (!getSkillDraft(id)) return err(404, "Draft not found");
    setSkillDraftStatus(id, "dismissed");
    return ok({ dismissed: id });
  }

  if (method === "DELETE" && pathname === "/api/skills") {
    const name = searchParams.get("name") || bodyField(body, "name");
    if (!name) return err(400, "name required");
    const removed = deleteSkill(name);
    if (!removed) return err(404, "Skill not found");
    syncSkillIndex();
    return ok({ deleted: slugifySkillName(name) });
  }

  if (method === "GET" && pathname === "/api/tasks") {
    const all =
      searchParams.get("scope") === "all" ||
      bodyField(body, "scope") === "all" ||
      searchParams.get("repo") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const statusRaw = searchParams.get("status") || bodyField(body, "status");
    const status = statusRaw ? normalizeTaskStatus(statusRaw) : null;
    if (statusRaw && !status) return err(400, "invalid status");
    const includeDone =
      searchParams.get("include_done") === "1" ||
      searchParams.get("include_done") === "true" ||
      bodyField(body, "include_done") === "1" ||
      bodyField(body, "include_done") === "true";
    const listOpts = {
      status: status || undefined,
      includeDone: includeDone || Boolean(status === "done"),
      limit: Number(searchParams.get("limit") || (all ? 200 : 100)),
    };
    const tasks = all ? listTasksAll(listOpts) : listTasks(repo!.id, listOpts);
    const count = (o: { status?: AgentTaskStatus; openOnly?: boolean }) =>
      all ? countTasksAll(o) : countTasks(repo!.id, o);
    // Name the owning memory so an all-memory board can say where each task lives.
    const repoNames = all
      ? new Map(listRepos().map((r) => [r.id, r.repo_name]))
      : new Map<string, string>();
    return ok({
      scope: all ? "all" : "current",
      tasks: all
        ? tasks.map((t) => ({ ...t, repo_name: repoNames.get(t.repo_id) ?? null }))
        : tasks,
      counts: {
        open: count({ openOnly: true }),
        backlog: count({ status: "backlog" }),
        next: count({ status: "next" }),
        doing: count({ status: "doing" }),
        blocked: count({ status: "blocked" }),
        done: count({ status: "done" }),
      },
    });
  }

  if (method === "POST" && pathname === "/api/tasks") {
    const targetRepo = repo || ensurePersonalWorkspace();
    const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const title = typeof payload.title === "string" ? payload.title : "";
    if (!title.trim()) return err(400, "title required");
    let anchors: string[] | undefined;
    if (Array.isArray(payload.anchors)) {
      anchors = payload.anchors.filter((a): a is string => typeof a === "string");
    }
    try {
      const task = insertTask({
        repoId: targetRepo.id,
        title,
        body: typeof payload.body === "string" ? payload.body : "",
        status: typeof payload.status === "string" ? payload.status : "backlog",
        anchors,
        source: typeof payload.source === "string" ? payload.source : "ui",
      });
      return ok({ task });
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "PATCH" && pathname === "/api/tasks") {
    const all =
      searchParams.get("scope") === "all" ||
      bodyField(body, "scope") === "all" ||
      searchParams.get("repo") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    // In all-memory scope the card may belong to any repo, so find its real owner.
    const ownerId = taskOwnerRepoId(id, repo?.id, all);
    if (!ownerId) return err(404, "Task not found");
    let anchors: string[] | undefined;
    if (Array.isArray(payload.anchors)) {
      anchors = payload.anchors.filter((a): a is string => typeof a === "string");
    }
    try {
      const task = updateTask(ownerId, id, {
        title: typeof payload.title === "string" ? payload.title : undefined,
        body: typeof payload.body === "string" ? payload.body : undefined,
        status: typeof payload.status === "string" ? payload.status : undefined,
        anchors,
      });
      if (!task) return err(404, "Task not found");
      return ok({ task });
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/tasks/complete") {
    const all =
      searchParams.get("scope") === "all" ||
      bodyField(body, "scope") === "all" ||
      searchParams.get("repo") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const id = bodyField(body, "id");
    if (!id) return err(400, "id required");
    const ownerId = taskOwnerRepoId(id, repo?.id, all);
    if (!ownerId) return err(404, "Task not found");
    const task = completeTask(ownerId, id);
    if (!task) return err(404, "Task not found");
    return ok({ task });
  }

  if (method === "DELETE" && pathname === "/api/tasks") {
    const all =
      searchParams.get("scope") === "all" ||
      bodyField(body, "scope") === "all" ||
      searchParams.get("repo") === "all";
    if (!all && !repo) return err(400, "Repo not initialized");
    const id = searchParams.get("id") || bodyField(body, "id");
    if (!id) return err(400, "id required");
    const ownerId = taskOwnerRepoId(id, repo?.id, all);
    if (!ownerId) return err(404, "Task not found");
    const removed = deleteTask(ownerId, id);
    if (!removed) return err(404, "Task not found");
    return ok({ deleted: id });
  }

  if (method === "GET" && pathname === "/api/usage/compare") {
    const days = Number(searchParams.get("days") || 30);
    return { status: 200, body: loadCostComparison(Number.isFinite(days) && days > 0 ? days : 30) };
  }
  if (method === "GET" && pathname === "/api/usage/export") {
    ensureSavingsCorrected();
    const scope = searchParams.get("scope") ?? "current";
    const days = Number(searchParams.get("days") ?? "30");
    const format = (searchParams.get("format") || "json").toLowerCase();
    let events: UsageEventRow[];
    if (scope === "all") {
      events = decorateUsageEvents(listUsageEvents({ days }));
    } else {
      if (!repo) return err(400, "Repo not initialized");
      events = decorateUsageEvents(listUsageEvents({ repoId: repo.id, days }));
    }
    const report = buildSavingsExport({
      scope,
      days,
      repoName: repo?.repo_name,
      aggregate: aggregateUsage(events, days),
    });
    if (format === "md" || format === "markdown") {
      return ok({
        filename: `${report.filenameBase}.md`,
        markdown: formatSavingsMarkdown(report),
        report,
      });
    }
    if (format === "pdf") {
      return ok({
        filename: `${report.filenameBase}.pdf`,
        mime: "application/pdf",
        contentBase64: savingsPdf(report).toString("base64"),
        report,
      });
    }
    return ok({ filename: `${report.filenameBase}.json`, report });
  }

  if (method === "GET" && pathname === "/api/usage") {
    ensureSavingsCorrected();
    const scope = searchParams.get("scope") ?? (searchParams.get("repo") === "all" ? "all" : "current");
    const days = Number(searchParams.get("days") ?? "30");
    let events: UsageEventRow[];
    if (scope === "all") {
      events = decorateUsageEvents(listUsageEvents({ days }));
    } else {
      if (!repo) return err(400, "Repo not initialized");
      events = decorateUsageEvents(listUsageEvents({ repoId: repo.id, days }));
    }
    // The full event list was tens of MB on a busy machine and the page only needs the
    // aggregate, the most-served claims and a short recent list.
    const limit = Math.min(2000, Math.max(0, Number(searchParams.get("events") ?? "50") || 0));
    return ok({
      scope,
      days,
      events: events.slice(0, limit),
      eventsTotal: events.length,
      topClaims: topClaimUse(events),
      aggregate: aggregateUsage(events, days),
      repos: listRepos().map((r) => ({ id: r.id, name: r.repo_name })),
    });
  }

  if (method === "POST" && pathname === "/api/usage/attest") {
    const payload = body as {
      eventId?: string;
      platform?: string;
      anchorsOpened?: unknown;
      answered?: unknown;
    };
    const anchorsOpened = Array.isArray(payload.anchorsOpened)
      ? payload.anchorsOpened.map((a) => String(a))
      : [];
    if (!payload.eventId && !repo) return err(400, "Repo not initialized");
    try {
      const result = attestUsage({
        eventId: payload.eventId ?? null,
        repoId: repo?.id ?? null,
        platform: payload.platform ?? repo?.platform ?? null,
        anchorsOpened,
        answered: payload.answered !== false,
      });
      return ok({
        eventId: result.event.id,
        query: result.event.query,
        anchorsReturned: result.anchorsReturned,
        anchorsOpened: result.anchorsOpened,
        anchorsUnopened: result.anchorsUnopened,
        reportedTokensSaved: result.reportedTokensSaved,
        estimatedTokensSaved: result.estimatedTokensSaved,
        measuredFiles: result.measuredFiles,
        uncountedAnchors: result.uncountedAnchors,
        basis: "measured",
      });
    } catch (error) {
      return err(400, error instanceof Error ? error.message : String(error));
    }
  }

  if (method === "POST" && pathname === "/api/usage/recompute") {
    const payload = (body ?? {}) as { apply?: boolean; scope?: string };
    const scope = payload.scope ?? "current";
    if (scope !== "all" && !repo) return err(400, "Repo not initialized");
    return ok(
      recomputeUsageEstimates({
        repoId: scope === "all" ? null : repo!.id,
        apply: payload.apply === true,
      }),
    );
  }

  if (method === "POST" && pathname === "/api/usage/report") {
    const payload = body as {
      eventId?: string;
      platform?: string;
      saved?: number;
    };
    if (typeof payload.saved !== "number" || payload.saved < 0) {
      return err(400, "saved must be a non-negative number");
    }
    if (payload.eventId) {
      return ok({ event: setReportedTokensSaved(payload.eventId, payload.saved) });
    }
    if (!repo) return err(400, "Repo not initialized");
    const platform = payload.platform ?? repo.platform ?? "unknown";
    return ok({ event: setReportedOnLatest(repo.id, platform, payload.saved) });
  }

  if (method === "POST" && pathname === "/api/wipe") {
    if (!repo) return err(400, "Nothing to wipe");
    const confirm = (body as { yes?: boolean })?.yes;
    if (!confirm) return err(400, "Pass { yes: true } to wipe");
    wipeRepo(repo.id);
    return ok({ wiped: true });
  }

  return err(404, `Unknown route ${method} ${pathname}`);
}

export function logContextUsage(input: {
  repoId: string;
  platform: string;
  sessionId?: string;
  query: string;
  strict?: boolean;
  /** Pack the rendered packet under this many tokens (~4 chars each). */
  maxTokens?: number;
  /** Trim the packet before rendering (hooks use it to drop chat notes and repeats). */
  shape?: (packet: ReturnType<typeof buildContext>) => ReturnType<typeof buildContext>;
}): {
  markdown: string;
  event: UsageEventRow;
  packet: ReturnType<typeof buildContext>;
  tokens: number;
  truncated: boolean;
} {
  const started = Date.now();
  const repo = getRepoById(input.repoId);
  const built = buildContext(input.repoId, input.query, {
    rootPath: repo?.root_path,
    strict: input.strict,
    sessionId: input.sessionId,
  });
  const shaped = input.shape ? input.shape(built) : built;
  const budgeted = renderContextWithinBudget(shaped, input.maxTokens);
  const markdown = budgeted.markdown;
  // Credit and charge only what was rendered: claims trimmed by the budget were never seen.
  const packet = budgeted.packet;
  const metrics = metricsFromPacket(packet, markdown, repo?.root_path);
  const localMs = Math.max(0, Date.now() - started);
  const event = insertUsageEvent({
    repoId: input.repoId,
    platform: input.platform,
    sessionId: input.sessionId,
    query: input.query,
    claimIds: metrics.claimIds,
    anchorsCount: metrics.anchorsCount,
    anchors: metrics.anchors,
    anchorTokens: metrics.anchorTokens,
    claimsCount: metrics.claimsCount,
    packetTokens: metrics.packetTokens,
    estimatedTokensSaved: metrics.estimatedTokensSaved,
    localMs,
    estimatedMsSaved: metrics.estimatedMsSaved,
    kind: metrics.kind,
  });
  return { markdown, event, packet, tokens: budgeted.tokens, truncated: budgeted.truncated };
}
