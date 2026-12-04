// Finding a highlight's text again in another rendering of the same paper.
//
// A highlight made on the PDF page and the same words in the reading view (arXiv's HTML)
// differ in spacing, line-break hyphens, ligatures, quotes and how formulas come out as
// text. Both sides are therefore reduced to their letters and digits before comparing.
// Pure functions: no DOM, usable from tests.

const ASCII_ALNUM = /[a-z0-9]/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Letters and digits of `text`, lowercased and compatibility-normalized (ﬁ → fi, é → e,
 * 𝑥 → x). `map[i]` is the index in `text` of the character that produced `s[i]`.
 */
export function squash(text) {
  const out = [];
  const map = [];
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      const ch = text[i].toLowerCase();
      if (ASCII_ALNUM.test(ch)) { out.push(ch); map.push(i); }
      i += 1;
      continue;
    }
    const cp = text.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;
    for (const ch of String.fromCodePoint(cp).normalize('NFKD').toLowerCase()) {
      if (LETTER_OR_DIGIT.test(ch)) { out.push(ch); map.push(i); }
    }
    i += width;
  }
  return { s: out.join(''), map };
}

/** Start of the occurrence of `needle` in `hay` nearest to index `near`, or -1. */
export function findNear(hay, needle, near = 0) {
  if (!needle) return -1;
  let best = -1;
  let bestDist = Infinity;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    const dist = Math.abs(i - near);
    if (dist < bestDist) { best = i; bestDist = dist; } else if (i > near) break;
  }
  return best;
}

const MIN = 3;        // shorter than this says nothing about where it belongs
const ANCHOR = 24;    // characters at each end used when the middle does not match
const LOOSE_MIN = 60; // only long passages are matched by their two ends

/**
 * Where the squashed `needle` lies in the squashed `hay`: {start, end} (end exclusive)
 * or null. The whole passage is tried first. A long passage whose middle differs (a
 * formula that reads differently in the two renderings) is found by its two ends.
 */
export function findSpan(hay, needle, near = 0) {
  if (needle.length < MIN) return null;
  const exact = findNear(hay, needle, near);
  if (exact !== -1) return { start: exact, end: exact + needle.length };
  if (needle.length < LOOSE_MIN) return null;

  const head = needle.slice(0, ANCHOR);
  const tail = needle.slice(-ANCHOR);
  const slack = Math.max(40, Math.round(needle.length * 0.35));
  let best = null;
  for (let i = hay.indexOf(head); i !== -1; i = hay.indexOf(head, i + 1)) {
    const from = Math.max(i + ANCHOR, i + needle.length - ANCHOR - slack);
    const j = hay.indexOf(tail, from);
    if (j === -1 || j + ANCHOR - i > needle.length + slack) continue;
    const dist = Math.abs(i - near);
    if (!best || dist < best.dist) best = { start: i, end: j + ANCHOR, dist };
  }
  return best ? { start: best.start, end: best.end } : null;
}

const EDGE_LEAD = /^[^\p{L}\p{N}]*/u;
const EDGE_TRAIL = /[^\p{L}\p{N}]*$/u;

/**
 * A passage found by its letters and digits starts at its first letter and ends at its
 * last. This takes in the punctuation the passage itself begins or ends with (an opening
 * quote, the closing full stop) when `text` has the same marks there. → [start, end)
 */
export function widen(text, start, end, passage) {
  const lead = passage.match(EDGE_LEAD)[0].replace(/\s+/g, '');
  const trail = passage.match(EDGE_TRAIL)[0].replace(/\s+/g, '');
  let a = start;
  for (let k = lead.length - 1; k >= 0; k--) {
    let j = a - 1;
    while (j >= 0 && /\s/.test(text[j])) j -= 1;
    if (j < 0 || text[j] !== lead[k]) break;
    a = j;
  }
  let b = end;
  for (let k = 0; k < trail.length; k++) {
    let j = b;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    if (j >= text.length || text[j] !== trail[k]) break;
    b = j + 1;
  }
  return [a, b];
}

/** Index of the first element of the ascending array `arr` that is >= value. */
export function lowerBound(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < value) lo = mid + 1; else hi = mid;
  }
  return lo;
}
