/**
 * BERT WordPiece tokenizer (uncased), enough to feed amem's reranker without a tokenizer
 * dependency. Matches Hugging Face's `tokenizers` output for the reranker's tokenizer.json:
 * clean text, pad CJK characters, lowercase, strip accents, split on whitespace and
 * punctuation, greedy longest-match WordPiece with "##" continuations, and pair encoding
 * `[CLS] a [SEP] b [SEP]` with longest-first truncation.
 */
import { readFileSync } from "node:fs";

export type WordPiece = {
  vocab: Map<string, number>;
  cls: number;
  sep: number;
  unk: number;
  pad: number;
};

export type EncodedPair = { inputIds: number[]; typeIds: number[] };

/** Load the vocabulary from a Hugging Face tokenizer.json (WordPiece model). */
export function loadWordPiece(tokenizerJsonPath: string): WordPiece {
  const tj = JSON.parse(readFileSync(tokenizerJsonPath, "utf8")) as { model?: { vocab?: Record<string, number> } };
  const vocab = new Map(Object.entries(tj.model?.vocab ?? {}));
  return fromVocab(vocab);
}

export function fromVocab(vocab: Map<string, number>): WordPiece {
  const id = (t: string) => {
    const v = vocab.get(t);
    if (v === undefined) throw new Error(`tokenizer vocab has no ${t}`);
    return v;
  };
  return { vocab, cls: id("[CLS]"), sep: id("[SEP]"), unk: id("[UNK]"), pad: vocab.get("[PAD]") ?? 0 };
}

function isPunct(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
  return /\p{P}/u.test(ch);
}

function isCjk(c: number): boolean {
  return (
    (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x20000 && c <= 0x2a6df) ||
    (c >= 0x2a700 && c <= 0x2b73f) || (c >= 0x2b740 && c <= 0x2b81f) || (c >= 0x2b820 && c <= 0x2ceaf) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0x2f800 && c <= 0x2fa1f)
  );
}

/** BertNormalizer: clean, pad CJK, lowercase, strip accents. */
export function normalizeBert(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0 || c === 0xfffd) continue;
    if (/\s/u.test(ch)) {
      out += " ";
      continue;
    }
    if (/\p{Cc}|\p{Cf}/u.test(ch)) continue;
    out += isCjk(c) ? ` ${ch} ` : ch;
  }
  return out.toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "");
}

function wordPiece(wp: WordPiece, word: string): number[] {
  const chars = [...word];
  if (chars.length > 100) return [wp.unk];
  const ids: number[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = chars.length;
    let cur: number | undefined;
    while (start < end) {
      const sub = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
      cur = wp.vocab.get(sub);
      if (cur !== undefined) break;
      end -= 1;
    }
    if (cur === undefined) return [wp.unk];
    ids.push(cur);
    start = end;
  }
  return ids;
}

export function tokenize(wp: WordPiece, text: string): number[] {
  const ids: number[] = [];
  for (const w of normalizeBert(text).split(" ")) {
    if (!w) continue;
    let buf = "";
    for (const ch of w) {
      if (isPunct(ch)) {
        if (buf) ids.push(...wordPiece(wp, buf));
        buf = "";
        ids.push(...wordPiece(wp, ch));
      } else {
        buf += ch;
      }
    }
    if (buf) ids.push(...wordPiece(wp, buf));
  }
  return ids;
}

/** `[CLS] a [SEP] b [SEP]`, truncated longest-first to `maxLength` tokens. */
export function encodePair(wp: WordPiece, a: string, b: string, maxLength = 256): EncodedPair {
  const x = tokenize(wp, a);
  const y = tokenize(wp, b);
  const budget = maxLength - 3;
  if (x.length + y.length > budget) {
    // Hugging Face tokenizers' LongestFirst rule: keep the shorter input whole if it fits in
    // half, otherwise split the budget, with the odd token going to the second input.
    const swap = x.length > y.length;
    let n1 = Math.min(x.length, y.length);
    let n2 = n1 > budget ? n1 : Math.max(n1, budget - n1);
    if (n1 + n2 > budget) {
      n1 = Math.floor(budget / 2);
      n2 = n1 + (budget % 2);
    }
    const [lenX, lenY] = swap ? [n2, n1] : [n1, n2];
    x.length = Math.min(x.length, lenX);
    y.length = Math.min(y.length, lenY);
  }
  return {
    inputIds: [wp.cls, ...x, wp.sep, ...y, wp.sep],
    typeIds: [0, ...x.map(() => 0), 0, ...y.map(() => 1), 1],
  };
}
