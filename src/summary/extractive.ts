/**
 * Extractive summary without a model: score each sentence by how often its
 * words appear in the whole text, keep the best few in document order.
 */

/** Text past this is ignored: keeps a giant file from stalling the host. */
const MAX_TEXT = 100_000;
const MAX_SENTENCES = 2_000;

const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'dr', 'no', 'fig', 'approx', 'cf']);

const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have how if in into is it its ' +
    'just may more most must no not of on or our out so such than that the their them then there these they ' +
    'this those to too under up use used uses using very was we were what when where which while who will with ' +
    'would you your also any all each other only over same some about after before both between'
  ).split(' '),
);

export function splitSentences(text: string): string[] {
  const src = text.slice(0, MAX_TEXT);
  const out: string[] = [];
  const boundary = /([.!?]+)(["')\]]*)(\s+)(?=["'(\[]?[\p{Lu}\p{N}])|\n\s*\n/gu;
  let start = 0;
  for (const m of src.matchAll(boundary)) {
    const end = (m.index ?? 0) + (m[1]?.length ?? 0) + (m[2]?.length ?? 0);
    if (m[1]) {
      const before = src.slice(start, m.index).match(/([\p{L}.]+)$/u)?.[1]?.toLowerCase();
      if (before && ABBREVIATIONS.has(before)) {
        continue;
      }
    }
    const s = src.slice(start, m[1] ? end : m.index).replace(/\s+/g, ' ').trim();
    if (s) {
      out.push(s);
    }
    start = (m.index ?? 0) + m[0].length;
    if (out.length >= MAX_SENTENCES) {
      return out;
    }
  }
  const rest = src.slice(start).replace(/\s+/g, ' ').trim();
  if (rest) {
    out.push(rest);
  }
  return out;
}

function tokens(sentence: string): string[] {
  return (sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

/** The `n` most representative sentences, in the order they appear. */
export function topSentences(text: string, n: number, exclude: ReadonlySet<string> = new Set()): string[] {
  const sentences = splitSentences(text);
  if (sentences.length === 0 || n <= 0) {
    return [];
  }
  const freq = new Map<string, number>();
  const toks = sentences.map(tokens);
  for (const list of toks) {
    for (const w of list) {
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }
  const scored = sentences
    .map((s, i) => {
      const words = s.split(/\s+/).length;
      const unique = new Set(toks[i]);
      let score = 0;
      for (const w of unique) {
        score += freq.get(w) ?? 0;
      }
      return { s, i, words, score: unique.size ? score / Math.sqrt(toks[i].length) : 0 };
    })
    .filter((x) => !exclude.has(x.s) && x.words >= 4 && x.words <= 60 && x.score > 0);
  return scored
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, n)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.s);
}
