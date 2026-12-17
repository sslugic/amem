import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { ContextPacket } from "./context.js";
import { loadPolicy } from "./policy.js";

/**
 * Keeping injected memory worth what it costs.
 *
 * Every byte a hook adds to a prompt is billed as input, on that turn and (cached) on every
 * later turn. Memory only pays for itself when it is relevant, new to the session and small.
 * Sessions nobody is typing into (scheduled tasks, `claude -p` runs from other tools) mostly
 * ignore it, and their long instruction prompts match far too much when used as a query.
 */

/** What a session gets: full memory, a lean packet (automated), or nothing (holdout / off). */
export type SessionArm = "full" | "lean" | "holdout" | "off";

export type SessionMode = {
  arm: SessionArm;
  automated: boolean;
  /** Why it was classed automated, for the activity log and tests. */
  reason: string | null;
};

const SDK_ENTRYPOINTS = /^sdk[-_]/i;

/** First part of a transcript, enough to hold the session header lines. */
function transcriptHead(path: string | null | undefined, bytes = 16_384): string {
  if (!path) return "";
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd != null) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

/**
 * Is anyone typing into this session? Signals, strongest first:
 * - AMEM_CONTEXT=lean|off|full set by the tool that started the agent (explicit wins);
 * - the agent's entrypoint is an SDK / print run (`claude -p` reports "sdk-cli");
 * - the prompt is a scheduled task.
 * The transcript header is checked too because a child process can inherit its parent's
 * CLAUDE_CODE_ENTRYPOINT while writing its own, correct one to the transcript.
 */
export function detectAutomated(input: {
  prompt?: string;
  transcriptPath?: string | null;
  env?: NodeJS.ProcessEnv;
}): { automated: boolean; reason: string | null; explicit: SessionArm | null } {
  const env = input.env ?? process.env;
  const explicit = (env.AMEM_CONTEXT ?? "").trim().toLowerCase();
  if (explicit === "off") return { automated: true, reason: "AMEM_CONTEXT=off", explicit: "off" };
  if (explicit === "lean") return { automated: true, reason: "AMEM_CONTEXT=lean", explicit: "lean" };
  if (explicit === "full") return { automated: false, reason: null, explicit: "full" };

  const head = transcriptHead(input.transcriptPath);
  const fromTranscript = /"entrypoint":"([^"]+)"/.exec(head)?.[1];
  if (fromTranscript && SDK_ENTRYPOINTS.test(fromTranscript)) {
    return { automated: true, reason: `entrypoint ${fromTranscript}`, explicit: null };
  }
  if (!fromTranscript && SDK_ENTRYPOINTS.test(env.CLAUDE_CODE_ENTRYPOINT ?? "")) {
    return { automated: true, reason: `entrypoint ${env.CLAUDE_CODE_ENTRYPOINT}`, explicit: null };
  }
  const prompt = (input.prompt ?? "").trimStart();
  if (/^<scheduled-task\b/i.test(prompt)) return { automated: true, reason: "scheduled task", explicit: null };
  return { automated: false, reason: null, explicit: null };
}

/** Stable 0-99 bucket per session, so a session stays in the same arm for its whole life. */
export function sessionBucket(sessionId: string): number {
  const h = createHash("sha256").update(`amem-holdout:${sessionId}`).digest();
  return h.readUInt16BE(0) % 100;
}

export function sessionMode(input: {
  sessionId: string;
  prompt?: string;
  transcriptPath?: string | null;
  env?: NodeJS.ProcessEnv;
}): SessionMode {
  const { policy } = loadPolicy();
  const auto = detectAutomated(input);
  const envPct = Number((input.env ?? process.env).AMEM_HOLDOUT_PERCENT);
  const pct = Number.isFinite(envPct) && (input.env ?? process.env).AMEM_HOLDOUT_PERCENT !== undefined
    ? Math.max(0, Math.min(50, envPct))
    : policy.holdout_percent;
  // An unknown session id cannot be bucketed consistently across hooks: never hold it out.
  const holdout = input.sessionId !== "unknown" && pct > 0 && sessionBucket(input.sessionId) < pct;
  if (auto.explicit === "off") return { arm: "off", automated: true, reason: auto.reason };
  if (holdout) return { arm: "holdout", automated: auto.automated, reason: auto.reason };
  if (auto.explicit === "full") return { arm: "full", automated: false, reason: null };
  if (auto.automated) {
    const setting = policy.automated_context;
    return { arm: setting === "full" ? "full" : setting, automated: true, reason: auto.reason };
  }
  return { arm: "full", automated: false, reason: null };
}

/** Byte budgets per arm and event. Lean prompts get a small packet, lean starts only the hint. */
export const BUDGETS = {
  full: { sessionStart: 4000, prompt: 2400 },
  lean: { sessionStart: 0, prompt: 1200 },
} as const;

/**
 * A long instruction prompt makes a bad query: everything matches it. Tools that wrap a
 * person's question in instructions put the question last, so search on the prompt's end.
 */
export const LEAN_QUERY_CHARS = 600;

export function leanQuery(prompt: string): string {
  return prompt.length <= LEAN_QUERY_CHARS ? prompt : prompt.slice(-LEAN_QUERY_CHARS);
}

/**
 * Trim a packet for a hook. Chat notes are never sent from a hook (they are the user's own
 * earlier prompts, often from other sessions). A prompt gets only claims it has not been
 * handed yet in this session, plus skills; tasks and nudges belong to session start.
 */
export function shapeForHook(
  packet: ContextPacket,
  opts: { event: "sessionStart" | "prompt"; seenClaimIds?: Set<string>; lean?: boolean },
): ContextPacket {
  const seen = opts.seenClaimIds ?? new Set<string>();
  const claims = packet.claims.filter((c) => !seen.has(c.id));
  if (opts.event === "sessionStart") {
    return {
      ...packet,
      claims,
      notes: [],
      flows: [],
      components: [],
      tasks: (packet.tasks ?? []).filter((t) => t.status !== "done").slice(0, 3),
    };
  }
  return {
    ...packet,
    claims,
    notes: [],
    flows: [],
    components: [],
    tasks: [],
    skillDrafts: [],
    skills: opts.lean ? [] : packet.skills,
  };
}

/** A prompt packet is worth sending only when it carries a memory the session has not seen. */
export function worthSending(packet: ContextPacket, event: "sessionStart" | "prompt"): boolean {
  if (packet.claims.length > 0) return true;
  if (event === "prompt") return (packet.skills?.length ?? 0) > 0;
  return (packet.tasks?.length ?? 0) > 0 || (packet.skills?.length ?? 0) > 0;
}

export type TranscriptUsage = {
  model: string | null;
  turns: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  startedAt: string | null;
};

/**
 * What the model was actually billed for in this session, from the host's transcript.
 * Claude Code writes one line per content block, each repeating the message's usage, so
 * usage is counted once per message id. Sub-agent (sidechain) messages are counted too:
 * they are part of the session's bill.
 */
export function readTranscriptUsage(path: string | null | undefined, maxBytes = 64 * 1024 * 1024): TranscriptUsage | null {
  if (!path) return null;
  let raw: string;
  try {
    if (statSync(path).size > maxBytes) return null;
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const byId = new Map<string, { model: string | null; u: Record<string, unknown> }>();
  let startedAt: string | null = null;
  let anon = 0;
  for (const line of raw.split("\n")) {
    if (!line.includes('"usage"')) {
      if (!startedAt) startedAt = /"timestamp":"([^"]+)"/.exec(line)?.[1] ?? null;
      continue;
    }
    let row: { type?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type !== "assistant" || !row.message?.usage) continue;
    if (!startedAt && row.timestamp) startedAt = row.timestamp;
    const id = row.message.id || `anon-${anon++}`;
    byId.set(id, { model: row.message.model ?? null, u: row.message.usage });
  }
  if (byId.size === 0) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const out: TranscriptUsage = {
    model: null,
    turns: byId.size,
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    startedAt,
  };
  const models = new Map<string, number>();
  for (const { model, u } of byId.values()) {
    out.inputTokens += n(u.input_tokens);
    out.cacheWriteTokens += n(u.cache_creation_input_tokens);
    out.cacheReadTokens += n(u.cache_read_input_tokens);
    out.outputTokens += n(u.output_tokens);
    if (model && model !== "<synthetic>") models.set(model, (models.get(model) ?? 0) + 1);
  }
  out.model = [...models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return out;
}

/**
 * Input-equivalent tokens: cache writes cost 1.25x input and cache reads 0.1x on Anthropic
 * models, so this one number tracks the input bill whatever the model's base price.
 */
export function inputEquivalent(u: { input_tokens: number; cache_write_tokens: number; cache_read_tokens: number }): number {
  return u.input_tokens + 1.25 * u.cache_write_tokens + 0.1 * u.cache_read_tokens;
}
