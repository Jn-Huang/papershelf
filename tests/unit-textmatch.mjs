// Unit checks for finding a highlight's words again in another rendering of the paper.
import { squash, findNear, findSpan, widen, lowerBound } from '../papershelf/lib/textmatch.js';
import { sortHighlights, highlightsMarkdown, highlightPlace } from '../papershelf/lib/md.js';

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failed += 1;
}

// --- squash ---
{
  const { s, map } = squash('The Trans-\nformer  uses “self-attention”.');
  check('squash keeps letters and digits only, lowercased', s === 'thetransformerusesselfattention', s);
  check('squash maps back to the source text', 'The Trans-\nformer'[map[3]] === 'T' && map[0] === 0 && map.length === s.length);
  check('ligatures and accents fold', squash('ﬁne-tuned naïve café').s === 'finetunednaivecafe', squash('ﬁne-tuned naïve café').s);
  check('math italic letters fold to plain ones', squash('𝑥 + 𝑦 = 𝟐').s === 'xy2', squash('𝑥 + 𝑦 = 𝟐').s);
  const astral = squash('a𝑥b');
  check('a two-unit character maps to its first unit', astral.map.join(',') === '0,1,3', astral.map.join(','));
  check('Greek and CJK letters count as letters', squash('α-β 注意力').s === 'αβ注意力');
  check('empty and symbol-only text squash to nothing', squash('').s === '' && squash(' — … ! ').s === '');
}

// --- findNear ---
{
  const hay = 'abcXYZabcXYZabc';
  check('findNear takes the nearest occurrence', findNear(hay, 'abc', 5) === 6 && findNear(hay, 'abc', 0) === 0 && findNear(hay, 'abc', 99) === 12);
  check('findNear reports a miss', findNear(hay, 'nope', 3) === -1 && findNear(hay, '', 3) === -1);
}

// --- findSpan ---
{
  const page = squash('We propose the Transformer, a model architecture eschewing recurrence and instead relying entirely on an attention mechanism to draw global dependencies between input and output.').s;
  const exact = squash('eschewing recur-\nrence and instead relying').s;
  const hit = findSpan(page, exact);
  check('a passage is found despite a line-break hyphen', !!hit && page.slice(hit.start, hit.end) === exact);
  check('too short a passage is not matched', findSpan(page, 'we') === null);
  check('a passage that is not there is not matched', findSpan(page, squash('convolutional networks are great').s) === null);

  // The middle differs (a formula read differently by the two renderings): matched by its ends.
  const html = squash('The complexity per layer of self-attention is O(n^2 d) which is faster than recurrent layers when the sequence length n is smaller than the representation dimensionality d as is most often the case.').s;
  const pdf = squash('The complexity per layer of self-attention is O n2 · d which is faster than recurrent layers when the sequence length n is smaller than the representation dimensionality d').s;
  const loose = findSpan(html, pdf);
  check('a long passage with a different middle is found by its two ends', !!loose && loose.start === 0 && html.slice(loose.end - 15, loose.end) === 'dimensionalityd', JSON.stringify(loose));
  check('a short passage with a different middle is not guessed', findSpan(html, squash('self-attention is O of n squared d which is faster').s) === null);

  const twice = squash('Attention is all you need. Some other words in between here. Attention is all you need.').s;
  const needle = squash('Attention is all you need').s;
  check('of two identical passages the one nearest the hint wins', findSpan(twice, needle, 0).start === 0 && findSpan(twice, needle, twice.length).start > 20);
}

// --- widen ---
{
  const text = 'He said: “Most shelves outlive  the papers.”  Then he left (quietly).';
  const at = (passage) => {
    const { s, map } = squash(text);
    const span = findSpan(s, squash(passage).s);
    const [a, b] = widen(text, map[span.start], map[span.end - 1] + 1, passage);
    return text.slice(a, b);
  };
  check('a passage found by its letters ends at its last letter', at('Most shelves outlive the papers') === 'Most shelves outlive  the papers');
  check('its own closing full stop and quotes are taken in', at('“Most shelves outlive the papers.”') === '“Most shelves outlive  the papers.”', at('“Most shelves outlive the papers.”'));
  check('marks the passage does not have are left out', at('Most shelves outlive the papers.') === 'Most shelves outlive  the papers.' && at('Then he left (quietly)') === 'Then he left (quietly)', `${at('Most shelves outlive the papers.')} / ${at('Then he left (quietly)')}`);
  check('marks that differ from the text are not taken in', at('Most shelves outlive the papers!') === 'Most shelves outlive  the papers');
}

// --- lowerBound ---
check('lowerBound finds the first index not below the value',
  lowerBound([0, 5, 9], 0) === 0 && lowerBound([0, 5, 9], 5) === 1 && lowerBound([0, 5, 9], 6) === 2 && lowerBound([0, 5, 9], 10) === 3 && lowerBound([], 3) === 0);

// --- highlights without a page (made in the reading view) ---
{
  const hs = [
    { id: 'r2', page: 0, rects: [], at: 0.8, text: 'late in the paper' },
    { id: 'p2', page: 2, rects: [[10, 100, 50, 110]], text: 'page two' },
    { id: 'r1', page: 0, rects: [], at: 0.1, text: 'early in the paper' },
    { id: 'p1', page: 1, rects: [[10, 700, 50, 710]], text: 'page one' },
  ];
  check('placed highlights come first by page, unplaced ones after by position', sortHighlights(hs).map((x) => x.id).join() === 'p1,p2,r1,r2', sortHighlights(hs).map((x) => x.id).join());
  check('a highlight without a page is labeled as from the reading view', highlightPlace(hs[0]) === 'Reading view' && highlightPlace(hs[1]) === 'Page 2');
  const md = highlightsMarkdown({ title: 'T', highlights: hs });
  check('Markdown export groups them under their own heading', md.includes('### Page 1') && md.includes('### Reading view') && !md.includes('Page 0') && md.indexOf('### Reading view') === md.lastIndexOf('### Reading view'), md);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
