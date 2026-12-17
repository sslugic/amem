import { listSessionCosts, type SessionCostRow } from "./db.js";
import { USD_PER_MILLION_INPUT_TOKENS } from "./estimate.js";
import { inputEquivalent } from "./lean-context.js";

/**
 * Does amem save money? Measured, not modelled: real token use per session, read from the
 * agent's transcripts, compared between sessions that got memory and a random holdout that
 * got none. Per-turn medians, so a few very long sessions cannot swing the answer.
 */

/** Output is billed at 5x input on Anthropic models; used only to put both on one scale. */
const OUTPUT_PRICE_RATIO = 5;
/** Below this many sessions in a group the difference is noise, and the report says so. */
export const MIN_SESSIONS = 30;

export type ArmStats = {
  arm: string;
  automated: boolean;
  sessions: number;
  turns: number;
  /** Median per-turn cost in input-equivalent tokens (input + 1.25 cache writes + 0.1 cache reads + 5x output). */
  medianTokensPerTurn: number;
  meanTokensPerTurn: number;
  medianTurnsPerSession: number;
  medianInjectedBytesPerSession: number;
  usdPerTurn: number;
};

export type CostComparison = {
  days: number;
  usdPerMillionInput: number;
  groups: ArmStats[];
  verdicts: Array<{
    automated: boolean;
    treatment: string;
    treatmentSessions: number;
    holdoutSessions: number;
    /** Positive: sessions with amem cost less per turn than the holdout. */
    savedPerTurnPct: number | null;
    enoughData: boolean;
    note: string;
  }>;
};

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function sessionTokens(r: SessionCostRow): number {
  return inputEquivalent(r) + OUTPUT_PRICE_RATIO * r.output_tokens;
}

export function compareSessionCosts(rows: SessionCostRow[], days: number, usdPerMillionInput = USD_PER_MILLION_INPUT_TOKENS): CostComparison {
  const buckets = new Map<string, SessionCostRow[]>();
  for (const r of rows) {
    if (r.turns <= 0) continue;
    const key = `${r.arm}|${r.automated ? 1 : 0}`;
    (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(r);
  }
  const groups: ArmStats[] = [...buckets].map(([key, rs]) => {
    const [arm, auto] = key.split("|");
    const perTurn = rs.map((r) => sessionTokens(r) / r.turns);
    const turns = rs.reduce((n, r) => n + r.turns, 0);
    const medianPerTurn = median(perTurn);
    return {
      arm: arm!,
      automated: auto === "1",
      sessions: rs.length,
      turns,
      medianTokensPerTurn: Math.round(medianPerTurn),
      meanTokensPerTurn: Math.round(perTurn.reduce((a, b) => a + b, 0) / perTurn.length),
      medianTurnsPerSession: median(rs.map((r) => r.turns)),
      medianInjectedBytesPerSession: Math.round(median(rs.map((r) => r.injected_bytes))),
      usdPerTurn: (medianPerTurn * usdPerMillionInput) / 1_000_000,
    };
  });
  groups.sort((a, b) => Number(a.automated) - Number(b.automated) || a.arm.localeCompare(b.arm));

  const verdicts: CostComparison["verdicts"] = [];
  for (const automated of [false, true]) {
    const holdout = groups.find((g) => g.arm === "holdout" && g.automated === automated);
    for (const treatment of groups.filter((g) => g.automated === automated && (g.arm === "full" || g.arm === "lean"))) {
      const enough = !!holdout && holdout.sessions >= MIN_SESSIONS && treatment.sessions >= MIN_SESSIONS;
      const pct =
        holdout && holdout.medianTokensPerTurn > 0
          ? ((holdout.medianTokensPerTurn - treatment.medianTokensPerTurn) / holdout.medianTokensPerTurn) * 100
          : null;
      verdicts.push({
        automated,
        treatment: treatment.arm,
        treatmentSessions: treatment.sessions,
        holdoutSessions: holdout?.sessions ?? 0,
        savedPerTurnPct: pct == null ? null : Math.round(pct * 10) / 10,
        enoughData: enough,
        note: !holdout
          ? "No holdout sessions yet: nothing to compare against."
          : enough
            ? pct! >= 0
              ? `Sessions with amem cost ${Math.abs(Math.round(pct!))}% less per turn than without.`
              : `Sessions with amem cost ${Math.abs(Math.round(pct!))}% more per turn than without.`
            : `Too few sessions to tell (need ${MIN_SESSIONS} in each group).`,
      });
    }
  }
  return { days, usdPerMillionInput, groups, verdicts };
}

export function loadCostComparison(days = 30): CostComparison {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  return compareSessionCosts(listSessionCosts(since), days);
}

export function formatCostComparison(c: CostComparison): string {
  const lines = [
    `Real token use per turn, last ${c.days} days (from session transcripts, not amem's estimate)`,
    "",
    "group                      sessions  turns   median tok/turn  $/turn   median injected",
  ];
  for (const g of c.groups) {
    const name = `${g.automated ? "automated" : "interactive"} · ${g.arm}`.padEnd(26);
    lines.push(
      `${name} ${String(g.sessions).padStart(8)}  ${String(g.turns).padStart(5)}   ${String(g.medianTokensPerTurn).padStart(15)}  ${g.usdPerTurn.toFixed(4).padStart(6)}   ${String(g.medianInjectedBytesPerSession).padStart(7)} B`,
    );
  }
  if (c.groups.length === 0) lines.push("(no measured sessions yet: they are recorded as sessions stop)");
  lines.push("");
  for (const v of c.verdicts) lines.push(`${v.automated ? "Automated" : "Interactive"} (${v.treatment} vs holdout): ${v.note}`);
  lines.push(
    "",
    `Tokens are input-equivalent: input + 1.25x cache writes + 0.1x cache reads + 5x output, priced at $${c.usdPerMillionInput}/M input.`,
    "Sessions differ in what they do, so treat small differences as noise.",
  );
  return lines.join("\n");
}
