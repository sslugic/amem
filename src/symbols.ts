/**
 * A cheap map of what code already exists: tracked source files and the names they export.
 * Used by the new-file guard ("does something already do this?") and by amem_bootstrap's
 * code map. Regex extraction only: no parser, no language server, no network. Cached per
 * repo under ~/.amem/cache/symbols and refreshed by file mtime and size.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { amemHome } from "./paths.js";

const CODE_EXT = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rb", ".rs", ".java", ".kt", ".swift", ".cs", ".php",
]);
const SKIP_DIR = /(^|\/)(node_modules|dist|build|out|vendor|\.next|coverage|target|__pycache__|\.venv|venv|migrations?|fixtures?|__snapshots__)(\/|$)/;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|^test_.*\.py$/i;
const MAX_FILES = 4000;
const MAX_BYTES = 256 * 1024;
const MAX_SYMBOLS_PER_FILE = 40;

/** Path pieces that say nothing about what a module does. */
const STOP = new Set([
  "src", "lib", "app", "apps", "pkg", "packages", "internal", "cmd", "index", "main", "mod", "init",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rb", "rs", "java", "kt", "swift", "cs", "php",
  "the", "a", "an", "of", "to", "and", "or", "for", "in", "on", "new", "file", "files", "util", "utils",
  "helper", "helpers", "common", "core", "shared", "types", "type", "test", "tests", "spec", "get", "set",
  "default", "export", "const", "function", "class", "impl", "base",
]);

export type FileSymbols = { path: string; symbols: string[] };
export type SymbolIndex = { root: string; files: FileSymbols[]; builtAt: string };

type CacheEntry = { m: number; s: number; y: string[] };
type CacheFile = { root: string; files: Record<string, CacheEntry> };

/** Split `PaymentService`, `stripe_client`, `src/billing/refund-flow.ts` into lower-case words. */
export function wordsOf(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w))
    .map(stem);
}

/** Tiny stemmer so `payments`/`payment` and `refunds`/`refund` meet. */
function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

const PATTERNS: Array<[RegExp, RegExp[]]> = [
  [
    /\.(m|c)?[jt]sx?$/,
    [
      /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gm,
      /^\s*export\s*\{([^}]+)\}/gm,
      /^\s*module\.exports\.([A-Za-z_$][\w$]*)\s*=/gm,
    ],
  ],
  [/\.py$/, [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, /^class\s+([A-Za-z_]\w*)/gm]],
  [/\.go$/, [/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm, /^type\s+([A-Z]\w*)/gm]],
  [/\.rb$/, [/^\s*(?:class|module)\s+([A-Z][\w:]*)/gm, /^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/gm]],
  [/\.rs$/, [/^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+([A-Za-z_]\w*)/gm]],
  [
    /\.(java|kt|cs|swift|php)$/,
    [/^\s*(?:public\s+|internal\s+|open\s+|export\s+|final\s+|abstract\s+|static\s+)*(?:class|interface|enum|object|struct|protocol|record|trait|fun|func|function)\s+([A-Za-z_]\w*)/gm],
  ],
];

/** Exported or top-level names in one source file. */
export function extractSymbols(path: string, text: string): string[] {
  const out = new Set<string>();
  for (const [ext, regs] of PATTERNS) {
    if (!ext.test(path)) continue;
    for (const re of regs) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        const raw = m[1] ?? "";
        const names = raw.includes(",") || raw.includes(" as ") ? raw.split(",").map((p) => p.trim().split(/\s+as\s+/).pop() ?? "") : [raw];
        for (const n of names) {
          const name = n.replace(/[^\w$:?!]/g, "");
          if (name && !name.startsWith("_") && name !== "default") out.add(name);
          if (out.size >= MAX_SYMBOLS_PER_FILE) return [...out];
        }
      }
    }
  }
  return [...out];
}

function listTracked(root: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    timeout: 3000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return [];
  return r.stdout
    .split("\0")
    .filter((p) => p && CODE_EXT.has(extname(p).toLowerCase()) && !SKIP_DIR.test(p) && !TEST_FILE.test(p))
    .slice(0, MAX_FILES);
}

function cachePath(root: string): string {
  const key = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return join(amemHome(), "cache", "symbols", `${key}.json`);
}

function readCache(root: string): CacheFile {
  try {
    const raw = JSON.parse(readFileSync(cachePath(root), "utf8")) as CacheFile;
    if (raw && raw.root === root && raw.files && typeof raw.files === "object") return raw;
  } catch {
    /* rebuild */
  }
  return { root, files: {} };
}

/**
 * Build (or refresh from cache) the symbol index for a repository root. Returns an empty
 * index outside a git checkout. Never throws.
 */
export function buildSymbolIndex(root: string | null | undefined): SymbolIndex {
  const empty: SymbolIndex = { root: root ?? "", files: [], builtAt: new Date().toISOString() };
  if (!root || !existsSync(root)) return empty;
  try {
    const paths = listTracked(root);
    if (paths.length === 0) return empty;
    const cache = readCache(root);
    const next: CacheFile = { root, files: {} };
    let changed = Object.keys(cache.files).length !== paths.length;
    const files: FileSymbols[] = [];
    for (const rel of paths) {
      let st;
      try {
        st = statSync(join(root, rel));
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const hit = cache.files[rel];
      let symbols: string[];
      if (hit && hit.m === Math.floor(st.mtimeMs) && hit.s === st.size) {
        symbols = hit.y;
      } else {
        changed = true;
        try {
          symbols = extractSymbols(rel, readFileSync(join(root, rel), "utf8"));
        } catch {
          symbols = [];
        }
      }
      next.files[rel] = { m: Math.floor(st.mtimeMs), s: st.size, y: symbols };
      files.push({ path: rel.split(sep).join("/"), symbols });
    }
    if (changed) {
      try {
        const file = cachePath(root);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
      } catch {
        /* cache is optional */
      }
    }
    return { root, files, builtAt: new Date().toISOString() };
  } catch {
    return empty;
  }
}

export type SimilarModule = {
  path: string;
  symbols: string[];
  /** Words the new file shares with this module (path or exported names). */
  shared: string[];
  score: number;
};

/**
 * Existing modules that look like they already cover what a new file at `newPath` would do.
 * Scores shared words between the new path (and any names declared in `content`) and each
 * module's path and exports, weighted by how rare each word is in the repo.
 */
export function findSimilarModules(
  index: SymbolIndex,
  newPath: string,
  content = "",
  limit = 3,
): SimilarModule[] {
  if (index.files.length === 0) return [];
  const rel = isAbsolute(newPath) && index.root ? relative(index.root, newPath).split(sep).join("/") : newPath.replace(/\\/g, "/");
  if (rel.startsWith("..") || SKIP_DIR.test(rel) || TEST_FILE.test(rel)) return [];
  if (!CODE_EXT.has(extname(rel).toLowerCase())) return [];
  const stemWords = new Set(wordsOf(basename(rel, extname(rel))));
  const pathWords = new Set(wordsOf(rel.replace(extname(rel), "")));
  const declared = extractSymbols(rel, content);
  const declaredSet = new Set(declared);
  const contentWords = new Set(declared.flatMap(wordsOf));
  const want = new Set([...pathWords, ...contentWords]);
  if (want.size === 0) return [];

  // Document frequency for IDF: how many modules mention each word.
  const df = new Map<string, number>();
  const docs = index.files.map((f) => {
    const pw = new Set(wordsOf(f.path.replace(extname(f.path), "")));
    const sw = new Set(f.symbols.flatMap(wordsOf));
    for (const w of new Set([...pw, ...sw])) df.set(w, (df.get(w) ?? 0) + 1);
    return { f, pw, sw, stem: new Set(wordsOf(basename(f.path, extname(f.path)))) };
  });
  const n = index.files.length;
  const idf = (w: string) => Math.log(1 + n / (1 + (df.get(w) ?? 0)));

  const scored: SimilarModule[] = [];
  for (const d of docs) {
    if (d.f.path === rel) continue;
    const shared = new Set<string>();
    let score = 0;
    for (const w of want) {
      const inPath = d.pw.has(w);
      const inSym = d.sw.has(w);
      if (!inPath && !inSym) continue;
      shared.add(w);
      // The new file's own name matching a module's name or exports is the strongest sign.
      const weight = (stemWords.has(w) ? 2 : 1) * (inPath && d.stem.has(w) ? 1.5 : 1) * (inSym ? 1.2 : 1);
      score += idf(w) * weight;
    }
    const sameName = d.f.symbols.filter((s) => declaredSet.has(s));
    if (sameName.length) score += 3 * sameName.length;
    // One generic shared word is not a duplicate; need two words, or the file's own name.
    // And the new file's path must share something: names inside it alone are too weak.
    const stemHit = [...stemWords].some((w) => shared.has(w));
    const pathHit = [...pathWords].some((w) => shared.has(w));
    if (sameName.length === 0 && (!pathHit || (shared.size < 2 && !stemHit))) continue;
    if (score < 2.5) continue;
    scored.push({ path: d.f.path, symbols: d.f.symbols.slice(0, 6), shared: [...shared], score: Math.round(score * 100) / 100 });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  // Runners-up only when they are close to the best match; weak extras are noise.
  return scored.filter((m, i) => i === 0 || m.score >= top * 0.6).slice(0, limit);
}

export type CodeMapLine = { dir: string; files: number; symbols: string[] };

/**
 * The repo's main areas for session start: top directories (two levels deep) by number of
 * source files, each with a few of its most prominent exported names.
 */
export function codeMap(index: SymbolIndex, limit = 8): CodeMapLine[] {
  const byDir = new Map<string, FileSymbols[]>();
  for (const f of index.files) {
    const parts = f.path.split("/");
    const dir = parts.length <= 1 ? "." : parts.slice(0, Math.min(parts.length - 1, 2)).join("/");
    const list = byDir.get(dir) ?? [];
    list.push(f);
    byDir.set(dir, list);
  }
  return [...byDir.entries()]
    .map(([dir, files]) => {
      const symbols = files
        .slice()
        .sort((a, b) => b.symbols.length - a.symbols.length)
        .flatMap((f) => f.symbols.filter((s) => /^[A-Z]/.test(s)).slice(0, 2))
        .slice(0, 4);
      return { dir, files: files.length, symbols };
    })
    .filter((l) => l.files > 0)
    .sort((a, b) => b.files - a.files)
    .slice(0, limit);
}
