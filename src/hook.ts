import { wordHit } from "./search.js";
import { seedRepoIfEmpty } from "./repo-seed.js";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { amemHome } from "./paths.js";
import { logContextUsage } from "./api/routes.js";
import {
  captureMissLearnDraft,
  captureSessionDraft,
  findRecentContextMisses,
  isUsefulCaptureText,
} from "./capture.js";
import {
  addSessionInjectedBytes,
  getRepoByCwd,
  insertConversationNote,
  listConversationNotes,
  listSessionClaimIds,
  upsertRepo,
  upsertSessionCost,
  type RepoRow,
} from "./db.js";
import { BUDGETS, leanQuery, readTranscriptUsage, sessionMode, shapeForHook, worthSending, type SessionMode } from "./lean-context.js";
import { detectRepoIdentity, findGitRoot, unbindableRootReason } from "./repo-identity.js";
import { attestSessionFromTranscript } from "./usage-attest.js";
import { stopCheckpoint } from "./checkpoint.js";
import { listWorkPersonalClaims, repoTokens } from "./personal.js";
import { clipText } from "./text-clip.js";
import { captureSkillRevision, captureSkillSuggestion } from "./skill-capture.js";
import { redactSecrets } from "./secret-detect.js";
import { recordActivity } from "./activity-log.js";
import { isOff } from "./toggle.js";
import { declareFromPlan, guardNewFile } from "./new-file-guard.js";

export type HookPayload = {
  hook_event_name?: string;
  /** Claude Code uses `hook_event_name` or top-level event aliases */
  event?: string;
  prompt?: string;
  text?: string;
  conversation_id?: string;
  session_id?: string;
  workspace_roots?: string[];
  cwd?: string;
  transcript_path?: string | null;
  /** Claude Code: true while the agent is continuing because a Stop hook blocked */
  stop_hook_active?: boolean;
  /** Claude Code PreToolUse: the tool about to run and its input. */
  tool_name?: string;
  tool_input?: { file_path?: string; content?: string; plan?: string; todos?: unknown } & Record<string, unknown>;
};

export type HookResponse = Record<string, unknown>;


function workspaceRoot(payload: HookPayload): string {
  const roots = payload.workspace_roots;
  if (Array.isArray(roots) && typeof roots[0] === "string" && roots[0]) {
    return resolve(roots[0]);
  }
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    return resolve(payload.cwd);
  }
  const envRoot = process.env.CURSOR_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR;
  if (envRoot) return resolve(envRoot);
  return process.cwd();
}

function sessionId(payload: HookPayload): string {
  return payload.conversation_id || payload.session_id || process.env.CURSOR_SESSION_ID || "unknown";
}

/**
 * The repo this hook runs for. An existing binding (a repo or a workspace) always wins;
 * otherwise only a git checkout is bound, never a home directory, the filesystem root
 * or some other folder an agent happened to start in.
 */
function bindRepo(cwd: string): RepoRow | null {
  if (!existsSync(cwd)) return null;
  const existing = getRepoByCwd(cwd);
  if (existing) return existing;
  if (!findGitRoot(cwd)) return null;
  const identity = detectRepoIdentity(cwd);
  if (unbindableRootReason(identity.rootPath)) return null;
  return upsertRepo(identity, hookPlatform());
}

/** Hard ceiling for injected context, in UTF-8 bytes of the final string the agent sees. */
export const HOOK_CONTEXT_MAX_BYTES = 2400;
/** Session start carries the "check amem" hint and personal memory too, once per session. */
export const SESSION_START_MAX_BYTES = 4000;

const TRUNCATED = "\n\n_[amem truncated]_";

/**
 * Cap by UTF-8 bytes, not UTF-16 length: 2,400 characters of CJK or emoji is three or four
 * times that many bytes. Cuts on a code point (never inside a surrogate pair) and then
 * prefers a sentence, line or word end; the marker is counted inside the budget.
 */
export function capBytes(text: string, maxBytes = HOOK_CONTEXT_MAX_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = maxBytes - Buffer.byteLength(TRUNCATED, "utf8");
  let bytes = 0;
  let units = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > budget) break;
    bytes += size;
    units += ch.length;
  }
  return `${clipText(text, units, "")}${TRUNCATED}`;
}

/**
 * Who is running the hook, for attribution. Grok Build runs Claude Code's hooks from
 * ~/.claude/settings.json and sets CLAUDE_PROJECT_DIR, so hookPlatform() says "claude"
 * (and the Claude reply format is right for it), but its own GROK_* variables say who it is.
 */
export function hookClient(): "cursor" | "claude" | "grok" {
  if (process.env.GROK_HOOK_EVENT || process.env.GROK_SESSION_ID) return "grok";
  return hookPlatform();
}

/**
 * Grok Build drops what a UserPromptSubmit hook prints and shows a SessionStart reply to
 * the user only, so a context packet built for it never reaches the model. Skip building
 * one there: it would cost time and log a "saving" that did not happen.
 */
function deliversHookContext(): boolean {
  return hookClient() !== "grok";
}

function hookPlatform(): "cursor" | "claude" {
  if (process.env.CLAUDE_PROJECT_DIR && !process.env.CURSOR_PROJECT_DIR) return "claude";
  return "cursor";
}

/** Normalize Cursor + Claude Code event names into the Cursor-style set. */
export function normalizeHookEvent(raw: string): string {
  const e = (raw || "").trim();
  if (!e) return "";
  const lower = e.toLowerCase();
  if (lower === "userpromptsubmit" || e === "UserPromptSubmit") return "beforeSubmitPrompt";
  if (lower === "stop" || e === "Stop") return "stop";
  if (lower === "sessionstart" || e === "SessionStart") return "sessionStart";
  if (lower === "sessionend" || e === "SessionEnd") return "sessionEnd";
  return e;
}

/** Claude Code event names arrive PascalCase; Cursor uses camelCase. */
function isClaudeEvent(raw: string): boolean {
  return /^(?:SessionStart|UserPromptSubmit|Stop|SessionEnd|PreToolUse|PostToolUse)$/.test(raw.trim());
}

/**
 * Context for the agent in both dialects. Cursor reads `additional_context`; Claude Code
 * only reads `hookSpecificOutput.additionalContext` (anything else is ignored).
 */
function contextResponse(rawEvent: string, full: string, maxBytes = HOOK_CONTEXT_MAX_BYTES): HookResponse {
  const text = capBytes(full, maxBytes);
  const out: HookResponse = { continue: true, additional_context: text };
  if (isClaudeEvent(rawEvent)) {
    out.hookSpecificOutput = { hookEventName: rawEvent.trim(), additionalContext: text };
  }
  return out;
}

/** Personal memories about how the user works: they apply in every repository. */
const STANDING_KINDS = new Set(["preference", "feedback", "constraint", "gotcha", "howto", "procedure", "people", "convention"]);

/**
 * Recent personal memories (cross-repo) for session start. Private ones are left out.
 * Worklogs, findings and other facts come only when they mention this repository:
 * another project's are noise here, and a question about them still finds them.
 */
export function recentPersonalContext(
  repo?: Pick<RepoRow, "repo_name" | "remote_url"> | null,
  days = 7,
  limit = 8,
): string | null {
  const since = Date.now() - days * 86_400_000;
  const tokens = repo ? repoTokens(repo) : [];
  const relevance = (text: string) => {
    const lower = text.toLowerCase();
    return tokens.reduce((n, t) => n + (wordHit(lower, t) ? 1 : 0), 0);
  };
  const recent = listWorkPersonalClaims()
    .filter((c) => Date.parse(c.updated_at) >= since)
    .map((c) => ({ c, score: relevance(c.text) }))
    .filter(({ c, score }) => !repo || score > 0 || STANDING_KINDS.has((c.kind || "").toLowerCase()))
    .sort((a, b) => b.score - a.score || b.c.updated_at.localeCompare(a.c.updated_at))
    .slice(0, limit)
    .map(({ c }) => c);
  if (recent.length === 0) return null;
  const lines = recent.map(
    (c) => `- (${c.kind}, ${c.updated_at.slice(0, 10)}) ${clipText(c.text.replace(/\s+/g, " "), 420)}`,
  );
  return `Recent personal memory (last ${days} days):\n${lines.join("\n")}`;
}

/** Rough header the hook adds around a packet, kept out of the packet's own budget. */
const HEADER_BYTES = 120;

function injectPacket(
  repo: RepoRow,
  query: string,
  session: string,
  platform: string,
  opts: { maxBytes: number; lean?: boolean },
): string | null {
  const event = query.length > 0 ? "prompt" : "sessionStart";
  if (opts.maxBytes <= HEADER_BYTES) return null;
  // Already handed to this session: repeating a claim costs tokens and tells the agent nothing.
  const seen = event === "prompt" && session !== "unknown" ? listSessionClaimIds(repo.id, session) : undefined;
  let worth = true;
  const { markdown } = logContextUsage({
    repoId: repo.id,
    platform,
    sessionId: session,
    query: query || "(session start)",
    // A prompt only gets memories that are about it; session start gets the overview.
    strict: query.length > 0,
    // Budget to what is actually delivered, so the recorded cost is the real one.
    maxTokens: Math.floor((opts.maxBytes - HEADER_BYTES) / 4),
    shape: (packet) => {
      const shaped = shapeForHook(packet, { event, seenClaimIds: seen, lean: opts.lean });
      worth = worthSending(shaped, event);
      return shaped;
    },
  });
  return worth ? markdown : null;
}

/** Record the bytes amem added to a session, for the cost comparison. Never throws. */
function noteInjected(session: string, platform: string, mode: SessionMode, response: HookResponse): HookResponse {
  try {
    const text = hookContextText(response);
    if (session !== "unknown") {
      addSessionInjectedBytes(session, platform, mode.arm, mode.automated, text ? Buffer.byteLength(text, "utf8") : 0);
    }
  } catch {
    // bookkeeping only
  }
  return response;
}

/** Read the session's real token use from its transcript and store it. Never throws. */
function recordSessionCost(repo: RepoRow, session: string, platform: string, transcriptPath: string | null, prompt = ""): void {
  if (session === "unknown") return;
  try {
    const usage = readTranscriptUsage(transcriptPath);
    if (!usage) return;
    const mode = sessionMode({ sessionId: session, prompt, transcriptPath });
    upsertSessionCost({
      session_id: session,
      repo_id: repo.id,
      platform,
      arm: mode.arm,
      automated: mode.automated ? 1 : 0,
      model: usage.model,
      turns: usage.turns,
      input_tokens: usage.inputTokens,
      cache_write_tokens: usage.cacheWriteTokens,
      cache_read_tokens: usage.cacheReadTokens,
      output_tokens: usage.outputTokens,
      injected_bytes: 0,
      started_at: usage.startedAt,
    });
  } catch {
    // measurement must never break a session
  }
}

export function handleHookPayload(raw: string): HookResponse {
  // `amem off`: a hook still wired somewhere (a project settings file) must not inject
  // anything, or the amem-off measurement is not clean.
  if (hookPlatform() === "claude" && isOff("claude")) return { continue: true };
  const started = Date.now();
  let response: HookResponse;
  let ok = true;
  try {
    response = handleHookPayloadInner(raw);
  } catch (err) {
    logHookError(err);
    ok = false;
    response = { continue: true };
  }
  logHookActivity(raw, response, ok, Date.now() - started);
  return response;
}

/** Hook events worth naming in the activity log; anything else is logged as "other". */
const HOOK_ACTIONS = new Set([
  "sessionStart",
  "beforeSubmitPrompt",
  "afterAgentResponse",
  "stop",
  "sessionEnd",
  "PreToolUse",
]);

/** Metadata only: the event name and how much context went back, never the prompt. */
function logHookActivity(raw: string, response: HookResponse, ok: boolean, latencyMs: number): void {
  try {
    let event = "";
    try {
      const p = JSON.parse(raw.trim() || "{}") as HookPayload;
      event = normalizeHookEvent(p.hook_event_name || p.event || "");
    } catch {
      event = "";
    }
    if (!event) return;
    const injected = hookContextText(response);
    recordActivity({
      client: hookClient() === "grok" ? "grok" : hookPlatform() === "claude" ? "claude-code" : "cursor",
      channel: "hook",
      action: `hook ${HOOK_ACTIONS.has(event) ? event : "other"}`,
      // A hook that injected context fed the agent; the rest only handed amem data.
      direction: injected ? "out" : "in",
      ok,
      resultBytes: injected ? Buffer.byteLength(injected, "utf8") : 0,
      latencyMs,
    });
  } catch {
    // never block the agent
  }
}

function hookContextText(response: HookResponse): string {
  const r = response as {
    additional_context?: unknown;
    hookSpecificOutput?: { additionalContext?: unknown };
  };
  const a = r.hookSpecificOutput?.additionalContext ?? r.additional_context;
  return typeof a === "string" ? a : "";
}

/** A hook must never block the agent, but a failure should leave a trace. Kept under 256 KB. */
export function logHookError(err: unknown): void {
  try {
    mkdirSync(amemHome(), { recursive: true });
    const path = join(amemHome(), "hook.err.log");
    const line = `${new Date().toISOString()} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`;
    if (existsSync(path) && statSync(path).size > 256 * 1024) writeFileSync(path, line);
    else appendFileSync(path, line);
  } catch {
    // Nowhere left to report it.
  }
}

function handleHookPayloadInner(raw: string): HookResponse {
  let payload: HookPayload = {};
  const trimmed = raw.trim();
  if (trimmed) {
    try {
      payload = JSON.parse(trimmed) as HookPayload;
    } catch {
      return { continue: true };
    }
  }

  const rawEvent = payload.hook_event_name || payload.event || "";
  const event = normalizeHookEvent(rawEvent);
  const cwd = workspaceRoot(payload);
  const repo = bindRepo(cwd);
  if (!repo) return { continue: true };

  const sid = sessionId(payload);
  const platform = hookClient();

  // Claude Code is about to create a file: check whether existing code already does this.
  if (rawEvent.trim() === "PreToolUse") {
    if (platform !== "claude") return { continue: true };
    const root = repo.root_path || cwd;
    // A plan or todo list names the files it will create: those are never turned away.
    if (payload.tool_name === "ExitPlanMode" || payload.tool_name === "TodoWrite") {
      const input = payload.tool_input ?? {};
      const text =
        typeof input.plan === "string"
          ? input.plan
          : Array.isArray(input.todos)
            ? input.todos.map((t) => (t && typeof t === "object" ? String((t as { content?: unknown }).content ?? "") : "")).join("\n")
            : "";
      if (text) declareFromPlan(root, text);
      return { continue: true };
    }
    if (payload.tool_name !== "Write") return { continue: true };
    const filePath = typeof payload.tool_input?.file_path === "string" ? payload.tool_input.file_path : "";
    if (!filePath) return { continue: true };
    const verdict = guardNewFile({
      repo,
      root: repo.root_path || cwd,
      filePath,
      content: typeof payload.tool_input?.content === "string" ? payload.tool_input.content : "",
      session: sid,
    });
    if (!verdict) return { continue: true };
    if (verdict.action === "deny") {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.text,
        },
      };
    }
    return contextResponse(rawEvent, verdict.text);
  }

  if (event === "sessionStart") {
    seedRepoIfEmpty(repo);
    if (!deliversHookContext()) return { continue: true };
    const mode = sessionMode({ sessionId: sid, transcriptPath: payload.transcript_path ?? null });
    if (mode.arm === "holdout" || mode.arm === "off") return noteInjected(sid, platform, mode, { continue: true });
    const hint =
      "Before answering anything that builds on earlier work, check amem (amem_context, amem_skill_list).";
    // Automated sessions get the hint only: the overview is rarely used there.
    if (mode.arm === "lean") return noteInjected(sid, platform, mode, contextResponse(rawEvent, hint, SESSION_START_MAX_BYTES));
    const personal = recentPersonalContext(repo);
    const fixed = [hint, personal ?? ""].filter(Boolean).join("\n\n");
    const room = SESSION_START_MAX_BYTES - Buffer.byteLength(fixed, "utf8");
    const packet = injectPacket(repo, "", sid, platform, { maxBytes: room });
    // Hint and personal memory first: the repo packet is the part that is cheapest to
    // fetch again with amem_context.
    const parts = [
      fixed,
      packet ? `amem local memory for ${repo.repo_name}. Prefer these file anchors over broad exploration.\n\n${packet}` : "",
    ].filter(Boolean);
    return noteInjected(sid, platform, mode, contextResponse(rawEvent, parts.join("\n\n"), SESSION_START_MAX_BYTES));
  }

  if (event === "beforeSubmitPrompt") {
    // A prompt with a key in it is still a real question: redact, don't drop.
    const prompt = redactSecrets(typeof payload.prompt === "string" ? payload.prompt : "");
    const mode = sessionMode({ sessionId: sid, prompt, transcriptPath: payload.transcript_path ?? null });
    const lean = mode.arm === "lean";
    const budget = lean ? BUDGETS.lean.prompt : BUDGETS.full.prompt;
    // Build the packet before saving the prompt, or the prompt comes back as a "note".
    const context =
      deliversHookContext() && (mode.arm === "full" || lean) && isUsefulCaptureText(prompt)
        ? injectPacket(repo, lean ? leanQuery(prompt) : prompt, sid, platform, { maxBytes: budget, lean })
        : null;
    if (isUsefulCaptureText(prompt)) {
      insertConversationNote({
        repoId: repo.id,
        platform,
        sessionId: sid,
        role: "user",
        text: prompt,
      });
    }
    return noteInjected(
      sid,
      platform,
      mode,
      context
        ? contextResponse(
            rawEvent,
            `amem already knows this about ${repo.repo_name}. Use it before grepping broadly.\n\n${context}`,
            budget,
          )
        : { continue: true },
    );
  }

  if (event === "afterAgentResponse") {
    const text = redactSecrets(typeof payload.text === "string" ? payload.text : "");
    if (text.trim().length > 40) {
      insertConversationNote({
        repoId: repo.id,
        platform,
        sessionId: sid,
        role: "assistant",
        text,
      });
      // Miss → learn: if a recent context lookup returned nothing, draft from this answer.
      const misses = findRecentContextMisses(repo.id, { sessionId: sid, limit: 3 });
      for (const miss of misses) {
        captureMissLearnDraft({
          repo,
          platform,
          sessionId: sid,
          miss,
          answer: text,
        });
      }
    }
    return {};
  }

  if (event === "stop" || event === "sessionEnd") {
    const recent = listConversationNotes(repo.id, 12);
    const lastUser = recent.find((n) => n.role === "user");
    const lastAssistant = recent.find((n) => n.role === "assistant");
    if (lastAssistant?.text) {
      const misses = findRecentContextMisses(repo.id, { sessionId: sid, limit: 3 });
      for (const miss of misses) {
        captureMissLearnDraft({
          repo,
          platform,
          sessionId: sid,
          miss,
          answer: lastAssistant.text,
        });
      }
    }
    if (lastUser) {
      captureSessionDraft({
        repo,
        platform,
        sessionId: sid,
        prompt: lastUser.text,
        answer: lastAssistant?.text,
        notes: recent.slice(0, 8).map((n) => ({ role: n.role, text: n.text })),
      });
    }
    // Procedural memory: was this session a workflow worth writing up, or evidence that a
    // skill we already followed is wrong? Chronological order matters to the heuristics.
    const ordered = [...recent].reverse().map((n) => ({ role: n.role, text: n.text }));
    captureSkillRevision({ repo, sessionId: sid, notes: ordered }) ??
      captureSkillSuggestion({ repo, sessionId: sid, notes: ordered });
    // What the session really cost, from the transcript: the ground truth amem is judged on.
    recordSessionCost(repo, sid, platform, payload.transcript_path ?? null, lastUser?.text ?? "");
    // Close the savings loop from the transcript rather than hoping the agent
    // remembered to self-report. Skips itself when the transcript is unreadable.
    try {
      attestSessionFromTranscript({
        repoId: repo.id,
        sessionId: sid,
        transcriptPath: payload.transcript_path ?? null,
      });
    } catch {
      // attestation is bookkeeping; never fail a session stop over it
    }
    if (event === "stop") {
      try {
        const checkpoint = stopCheckpoint({
          sessionId: sid,
          transcriptPath: payload.transcript_path ?? null,
          stopHookActive: payload.stop_hook_active === true,
        });
        if (checkpoint) return checkpoint;
      } catch {
        // a checkpoint is a nudge; never fail a session stop over it
      }
    }
    return {};
  }

  return { continue: true };
}
