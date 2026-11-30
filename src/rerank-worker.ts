/**
 * Reranker worker thread. Loads onnxruntime-node from amem's rerank folder (installed by
 * `amem rerank enable`) and scores (query, memory) pairs one at a time, so a memory's score
 * does not depend on which other memories were retrieved with it. Replies on the message
 * port, then wakes the caller, which is blocked in Atomics.wait (see rerank.ts).
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { encodePair, loadWordPiece, type WordPiece } from "./wordpiece.js";

type Init = { home: string; modelPath: string; tokenizerPath: string; signal: SharedArrayBuffer; port: MessagePort };
type Ort = {
  InferenceSession: { create(path: string, opts?: unknown): Promise<{ run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array }>> }> };
  Tensor: new (type: string, data: BigInt64Array, dims: number[]) => unknown;
};

const init = workerData as Init;
const signal = new Int32Array(init.signal);
let ready: Promise<{ ort: Ort; session: Awaited<ReturnType<Ort["InferenceSession"]["create"]>>; wp: WordPiece }> | null = null;

function load() {
  ready ??= (async () => {
    const req = createRequire(join(init.home, "package.json"));
    const ort = req("onnxruntime-node") as Ort;
    const session = await ort.InferenceSession.create(init.modelPath, { intraOpNumThreads: 4, graphOptimizationLevel: "all" });
    return { ort, session, wp: loadWordPiece(init.tokenizerPath) };
  })();
  return ready;
}

/** All pairs in one padded batch: one model run per call (the threshold was picked on batched scores). */
async function score(query: string, docs: string[]): Promise<number[]> {
  const { ort, session, wp } = await load();
  const enc = docs.map((d) => encodePair(wp, query, d));
  const n = enc.length;
  const len = Math.max(...enc.map((e) => e.inputIds.length));
  const ids = new BigInt64Array(n * len).fill(BigInt(wp.pad));
  const mask = new BigInt64Array(n * len);
  const types = new BigInt64Array(n * len);
  enc.forEach((e, i) => {
    e.inputIds.forEach((t, j) => {
      ids[i * len + j] = BigInt(t);
      mask[i * len + j] = 1n;
      types[i * len + j] = BigInt(e.typeIds[j]!);
    });
  });
  const res = await session.run({
    input_ids: new ort.Tensor("int64", ids, [n, len]),
    attention_mask: new ort.Tensor("int64", mask, [n, len]),
    token_type_ids: new ort.Tensor("int64", types, [n, len]),
  });
  return Array.from(res.logits!.data, Number);
}

init.port.on("message", async (msg: { query: string; docs: string[] }) => {
  let reply: { scores?: number[]; error?: string };
  try {
    reply = { scores: await score(msg.query, msg.docs) };
  } catch (err) {
    reply = { error: err instanceof Error ? err.message : String(err) };
  }
  init.port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});

parentPort?.postMessage("ready");
