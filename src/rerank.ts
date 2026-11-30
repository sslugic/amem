/**
 * Optional reranker: a small cross-encoder (iamem/amem-reranker-minilm, 23 MB int8 ONNX)
 * that rescores amem's top memories for a prompt and decides when nothing is relevant.
 *
 * Off by default and never bundled. `amem rerank enable` installs onnxruntime-node and
 * downloads the pinned, checksummed model into ~/.amem/rerank, then sets `rerank = true` in
 * ~/.amem/policy.toml. Scoring runs locally in a worker thread; amem's retrieval code is
 * synchronous, so callers block on Atomics.wait with a timeout. Any failure (missing files,
 * timeout, runtime error) returns null and amem falls back to its normal ranking.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { amemHome } from "./paths.js";
import { loadPolicy, setUserPolicyBool } from "./policy.js";

export const RERANK_MODEL = "iamem/amem-reranker-minilm";
/** Pinned model revision; files are verified against these checksums after download. */
export const RERANK_REVISION = "108f671631248033d72114885370531b1b28e9ea";
const FILES: Record<string, { remote: string; sha256: string; bytes: number }> = {
  "model_quantized.onnx": {
    remote: "onnx/model_quantized.onnx",
    sha256: "235fa7a6f1778ac37168aa78a28c2b3bea0547281b4f68f811d95ed6e8241864",
    bytes: 23_041_057,
  },
  "tokenizer.json": {
    remote: "tokenizer.json",
    sha256: "851ca67100d372ca3ae031a6abd168f53489eebfd7d89523f35c5c9b4d372c3c",
    bytes: 711_649,
  },
};
export const ORT_VERSION = "1.31.1";
/** Raw score below which a memory is not relevant (picked on the validation split for the int8 model). */
export const RERANK_THRESHOLD = -0.215;
/** How many retrieved memories the reranker looks at. */
export const RERANK_CANDIDATES = 20;

/** Where the runtime and model live; AMEM_RERANK_HOME points a throwaway home (benchmarks) at an install. */
export function rerankHome(): string {
  return process.env.AMEM_RERANK_HOME?.trim() || join(amemHome(), "rerank");
}

function modelPath(): string {
  return join(rerankHome(), "model", "model_quantized.onnx");
}

function tokenizerPath(): string {
  return join(rerankHome(), "model", "tokenizer.json");
}

function runtimeInstalled(): boolean {
  return existsSync(join(rerankHome(), "node_modules", "onnxruntime-node", "package.json"));
}

export function rerankInstalled(): boolean {
  return runtimeInstalled() && existsSync(modelPath()) && existsSync(tokenizerPath());
}

export type RerankStatus = { enabled: boolean; installed: boolean; active: boolean; reason: string };

/** Whether retrieval should rerank. AMEM_RERANK=0/1 overrides the policy (for benchmarks). */
export function rerankStatus(): RerankStatus {
  const installed = rerankInstalled();
  const env = (process.env.AMEM_RERANK ?? "").trim();
  let enabled: boolean;
  let reason: string;
  if (env === "0" || env === "1") {
    enabled = env === "1";
    reason = `AMEM_RERANK=${env}`;
  } else {
    enabled = loadPolicy().policy.rerank === true;
    reason = enabled ? "policy rerank = true" : "off (amem rerank enable)";
  }
  if (enabled && !installed && !testScorer) reason = "enabled but not installed (amem rerank enable)";
  return { enabled, installed, active: enabled && (installed || testScorer !== null) && !broken, reason };
}

// --- scoring --------------------------------------------------------------------------

type Scorer = (query: string, docs: string[]) => number[] | null;
let testScorer: Scorer | null = null;
let broken = false;
let worker: { w: Worker; port: MessagePort; signal: Int32Array; calls: number } | null = null;

/** Tests inject a deterministic scorer instead of the model; pass null to restore. */
export function setRerankScorerForTests(fn: Scorer | null): void {
  testScorer = fn;
  broken = false;
}

function startWorker() {
  const sab = new SharedArrayBuffer(4);
  const { port1, port2 } = new MessageChannel();
  const here = dirname(fileURLToPath(import.meta.url));
  const w = new Worker(join(here, "rerank-worker.js"), {
    workerData: { home: rerankHome(), modelPath: modelPath(), tokenizerPath: tokenizerPath(), signal: sab, port: port2 },
    transferList: [port2],
    // Don't inherit the parent's Node flags: some (e.g. --input-type from `node -e`) stop a
    // worker from starting, and reranking would silently fall back.
    execArgv: [],
  });
  w.unref();
  port1.unref();
  w.on("error", () => {
    broken = true;
  });
  return { w, port: port1, signal: new Int32Array(sab), calls: 0 };
}

/**
 * Score (query, doc) pairs. Returns null when the reranker is unavailable or too slow, so the
 * caller keeps amem's own order. Higher is more relevant; below RERANK_THRESHOLD means not relevant.
 */
export function rerankScores(query: string, docs: string[]): number[] | null {
  if (docs.length === 0) return [];
  if (testScorer) return testScorer(query, docs);
  if (broken || !rerankInstalled()) return null;
  try {
    worker ??= startWorker();
    const timeout = worker.calls === 0 ? 8000 : 3000;
    Atomics.store(worker.signal, 0, 0);
    worker.port.postMessage({ query, docs });
    const waited = Atomics.wait(worker.signal, 0, 0, timeout);
    worker.calls += 1;
    if (waited === "timed-out") {
      broken = true;
      return null;
    }
    const msg = receiveMessageOnPort(worker.port)?.message as { scores?: number[]; error?: string } | undefined;
    if (!msg?.scores || msg.scores.length !== docs.length || msg.scores.some((s) => !Number.isFinite(s))) {
      broken = true;
      return null;
    }
    return msg.scores;
  } catch {
    broken = true;
    return null;
  }
}

/** How a memory is shown to the reranker; it was trained on this format. */
export function rerankDoc(text: string, anchors: string[]): string {
  const files = anchors.filter(Boolean);
  return files.length ? `${text} [files: ${files.join(", ")}]` : text;
}

// --- install ------------------------------------------------------------------------

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function npmCommand(): string {
  const sibling = join(dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
  return existsSync(sibling) ? sibling : process.platform === "win32" ? "npm.cmd" : "npm";
}

/** Keep only this machine's onnxruntime binaries (the package ships every platform). */
export function pruneRuntime(home = rerankHome()): number {
  const bin = join(home, "node_modules", "onnxruntime-node", "bin");
  if (!existsSync(bin)) return 0;
  let removed = 0;
  for (const napi of readdirSync(bin)) {
    const napiDir = join(bin, napi);
    for (const platform of readdirSync(napiDir)) {
      const platDir = join(napiDir, platform);
      if (platform !== process.platform) {
        rmSync(platDir, { recursive: true, force: true });
        removed += 1;
        continue;
      }
      for (const arch of readdirSync(platDir)) {
        if (arch !== process.arch) {
          rmSync(join(platDir, arch), { recursive: true, force: true });
          removed += 1;
        }
      }
    }
  }
  return removed;
}

async function download(name: string, log: (s: string) => void): Promise<void> {
  const spec = FILES[name]!;
  const dest = join(rerankHome(), "model", name);
  if (existsSync(dest) && sha256(dest) === spec.sha256) return;
  const url = `https://huggingface.co/${RERANK_MODEL}/resolve/${RERANK_REVISION}/${spec.remote}`;
  log(`Downloading ${name} (${(spec.bytes / 1e6).toFixed(1)} MB) from huggingface.co…`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}) for ${url}`);
  const tmp = `${dest}.part`;
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  const got = sha256(tmp);
  if (got !== spec.sha256) {
    rmSync(tmp, { force: true });
    throw new Error(`Checksum mismatch for ${name}: expected ${spec.sha256}, got ${got}`);
  }
  renameSync(tmp, dest);
}

/** Install the runtime and model, check that scoring works, then turn reranking on. */
export async function enableRerank(log: (s: string) => void = (s) => process.stdout.write(`${s}\n`)): Promise<void> {
  const managed = loadPolicy().sources.some((s) => s.applied && (s.role === "system" || s.role === "env"));
  if (managed) throw new Error("Reranking is controlled by a managed policy on this machine.");
  const home = rerankHome();
  mkdirSync(home, { recursive: true });
  if (!existsSync(join(home, "package.json"))) {
    writeFileSync(join(home, "package.json"), `${JSON.stringify({ name: "amem-rerank", private: true }, null, 2)}\n`);
  }
  if (!runtimeInstalled()) {
    log(`Installing onnxruntime-node ${ORT_VERSION} into ${home} (one time)…`);
    const r = spawnSync(npmCommand(), ["install", `onnxruntime-node@${ORT_VERSION}`, "--no-audit", "--no-fund", "--omit=dev", "--prefix", home], {
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (r.status !== 0) throw new Error("npm install onnxruntime-node failed; is npm on your PATH?");
    const pruned = pruneRuntime(home);
    if (pruned) log(`Removed onnxruntime binaries for other platforms (${pruned}).`);
  }
  for (const name of Object.keys(FILES)) await download(name, log);
  broken = false;
  const t = performance.now();
  const s = rerankScores("why does the webhook signature check fail?", [
    rerankDoc("Stripe webhooks must be verified against the raw request body.", ["src/webhooks/stripe.ts"]),
  ]);
  if (!s) throw new Error("The reranker installed but could not score; run amem doctor or amem rerank disable.");
  log(`Model check passed (${Math.round(performance.now() - t)} ms).`);
  setUserPolicyBool("rerank", true);
}

export function disableRerank(purge = false): void {
  setUserPolicyBool("rerank", false);
  if (purge) rmSync(rerankHome(), { recursive: true, force: true });
}
