#!/usr/bin/env node
// Runs amem's real retrieval over generated projects, the same calls the CI benchmark makes
// (scripts/bench-retrieval.mjs). Input: JSONL, one project per line:
//   {project_id, facts: [{fact_id, kind, text, anchors}], queries: [{qid, query}]}
// Output: JSONL, one line per query:
//   {project_id, qid, loose: [fact_id...] (amem_context, top 20), strict: [fact_id...] (prompt hook)}
// Each project gets its own throwaway AMEM_HOME and git folder; real memory is never touched.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = (name) => pathToFileURL(join(root, "dist", name)).href;
const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: node mine.mjs <projects.jsonl> <out.jsonl>");
  process.exit(2);
}

const home = mkdtempSync(join(tmpdir(), "amem-mine-home-"));
process.env.AMEM_HOME = home;
process.env.AMEM_TELEMETRY_DISABLED = "1";
const { closeDb, upsertRepo } = await import(dist("db.js"));
const { detectRepoIdentity } = await import(dist("repo-identity.js"));
const { applyProposal } = await import(dist("proposal.js"));
const { buildContext } = await import(dist("context.js"));

writeFileSync(output, "");
const lines = readFileSync(input, "utf8").split("\n").filter(Boolean);
let done = 0;
try {
  for (const line of lines) {
    const p = JSON.parse(line);
    const repoDir = mkdtempSync(join(tmpdir(), "amem-mine-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      for (const f of p.facts) {
        for (const a of f.anchors) {
          const full = join(repoDir, a);
          if (a.endsWith("/")) {
            mkdirSync(full, { recursive: true });
            continue;
          }
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, "// fixture\n");
        }
      }
      const repo = upsertRepo(detectRepoIdentity(repoDir), "claude");
      applyProposal(repo.id, {
        claims: p.facts.map((f) => ({ id: f.fact_id, kind: f.kind, text: f.text, code_anchors: f.anchors })),
      });
      const out = [];
      for (const q of p.queries) {
        const ids = (strict, limit) =>
          buildContext(repo.id, q.query, { rootPath: repoDir, strict, includeSkills: false, limit }).claims.map((c) => c.id);
        out.push(JSON.stringify({ project_id: p.project_id, qid: q.qid, loose: ids(false, 20), strict: ids(true, 12) }));
      }
      appendFileSync(output, out.join("\n") + (out.length ? "\n" : ""));
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
    done += 1;
    if (done % 10 === 0 || done === lines.length) console.error(`mined ${done}/${lines.length} projects`);
  }
} finally {
  closeDb();
  rmSync(home, { recursive: true, force: true });
}
