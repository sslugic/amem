/**
 * New-file guard: before an agent creates a source file, check whether existing code (or a
 * remembered structure fact) already covers it. Agents across sessions tend to invent a new
 * module instead of extending the one that exists; this makes them look first.
 *
 * Modes (policy `new_file_guard`):
 * - "nudge" (default): the first attempt to create a file that looks like a duplicate is
 *   turned away with the matching modules. Trying again goes through, so a genuinely new
 *   file costs one round trip.
 * - "warn": the matches are added as context; the write is never stopped.
 * - "off": nothing.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import type { RepoRow } from "./db.js";
import { amemHome } from "./paths.js";
import { loadPolicy } from "./policy.js";
import { searchMemory } from "./recall.js";
import { buildSymbolIndex, findSimilarModules, wordsOf, type SimilarModule } from "./symbols.js";

export type GuardVerdict = {
  mode: "nudge" | "warn";
  /** "deny" turns this attempt away; "context" lets it through with the note. */
  action: "deny" | "context";
  text: string;
  similar: SimilarModule[];
  facts: string[];
};

function nudgedPath(session: string): string {
  const key = createHash("sha256").update(session || "unknown").digest("hex").slice(0, 16);
  return join(amemHome(), "cache", "guard", `${key}.json`);
}

function alreadyNudged(session: string, file: string): boolean {
  try {
    const list = JSON.parse(readFileSync(nudgedPath(session), "utf8")) as unknown;
    return Array.isArray(list) && list.includes(file);
  } catch {
    return false;
  }
}

function rememberNudge(session: string, file: string): void {
  try {
    const path = nudgedPath(session);
    let list: string[] = [];
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (Array.isArray(raw)) list = raw.filter((x): x is string => typeof x === "string");
    } catch {
      list = [];
    }
    list.push(file);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(list.slice(-200)), { mode: 0o600 });
  } catch {
    /* worst case the guard asks twice */
  }
}

/** Resolve symlinks (macOS /var -> /private/var) on the part of a path that exists. */
function realish(p: string): string {
  let head = p;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) return p;
    tail.unshift(basename(head));
    head = up;
  }
  try {
    // .native expands Windows 8.3 short names (RUNNER~1) the way the bound root was stored.
    return join(realpathSync.native(head), ...tail);
  } catch {
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      return p;
    }
  }
}

const FACT_KINDS = new Set(["structure", "decision", "convention", "constraint", "howto", "rule"]);

function relatedFacts(repo: RepoRow, rel: string): string[] {
  try {
    const query = [...new Set(wordsOf(rel.replace(extname(rel), "")))].join(" ");
    if (!query) return [];
    const res = searchMemory({ query, repo, includeGlobal: false, types: ["claim"], limit: 4 });
    return res.items
      .filter((i) => FACT_KINDS.has((i.title || "").toLowerCase()) || /\b(lives? in|extend|use |don't add|do not add|instead of)\b/i.test(i.text))
      .slice(0, 2)
      .map((i) => i.text.replace(/\s+/g, " ").slice(0, 220));
  } catch {
    return [];
  }
}

/**
 * Decide what to tell the agent before it writes `filePath`. Returns null when the file
 * exists already, the guard is off, or nothing similar exists. Never throws.
 */
export function guardNewFile(opts: {
  repo: RepoRow;
  root: string;
  filePath: string;
  content?: string;
  session: string;
}): GuardVerdict | null {
  try {
    const mode = loadPolicy().policy.new_file_guard;
    if (mode === "off") return null;
    const abs = isAbsolute(opts.filePath) ? opts.filePath : join(opts.root, opts.filePath);
    if (existsSync(abs)) return null;
    // Line the file up with the repo root however each path was spelled (symlinks, 8.3 names).
    let root = "";
    let rel = "";
    for (const r of [realish(opts.root), opts.root]) {
      for (const f of [realish(abs), abs]) {
        const candidate = relative(r, f);
        if (candidate && !candidate.startsWith("..") && !isAbsolute(candidate)) {
          root = r;
          rel = candidate.split(sep).join("/");
          break;
        }
      }
      if (rel) break;
    }
    if (!rel) return null;
    if (mode === "nudge" && alreadyNudged(opts.session, rel)) return null;

    const index = buildSymbolIndex(root);
    const similar = findSimilarModules(index, rel, opts.content ?? "");
    if (similar.length === 0) return null;
    const facts = relatedFacts(opts.repo, rel);

    const lines = [
      `amem: before creating \`${rel}\`, check existing code that may already do this:`,
      ...similar.map((m) => {
        const names = m.symbols.length ? ` (${m.symbols.slice(0, 4).join(", ")})` : "";
        return `- \`${m.path}\`${names}: shares ${m.shared.slice(0, 4).join(", ")}`;
      }),
    ];
    if (facts.length) lines.push("Remembered about this area:", ...facts.map((f) => `- ${f}`));
    if (mode === "nudge") {
      lines.push(
        `Extend one of these if it fits, and name the module you are extending. If \`${basename(rel)}\` really needs to be new, write it again and amem will let it through.`,
      );
      rememberNudge(opts.session, rel);
      return { mode, action: "deny", text: lines.join("\n"), similar, facts };
    }
    lines.push("Prefer extending one of these over a new module, unless none fits.");
    return { mode, action: "context", text: lines.join("\n"), similar, facts };
  } catch {
    return null;
  }
}
