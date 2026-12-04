// The Markdown and math renderer behind "Ask Claude" (lib/mdlite.js, reader/ask-md.css),
// checked inside a real extension page: what each construct turns into, that nothing in
// the input can become markup, that half-streamed answers render, speed, and KaTeX.
import path from 'node:path';
import { launch, watch, EXT, OUT } from './harness.mjs';

const EXT_ID = 'kcajdahfdkanakhimcoclllbdkmmdfgf';
const browser = await launch();
const extId = await browser.installExtension(EXT);

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}

check('extension id is the fixed one', extId === EXT_ID, extId);

// Errors from the renderer's own files, or about the page's script policy. The reader page
// around it is not this suite's business (its own errors are still printed by watch()).
const consoleErrors = [];
const dialogs = [];
async function openReader({ quiet = false } = {}) {
  const page = await browser.newPage();
  if (!quiet) watch(page, 'mdlite');
  const note = (text, url = '') => {
    if (/mdlite|katex|ask-md|Content Security Policy/i.test(`${text} ${url}`) && !/missing\.css/.test(url)) consoleErrors.push(`${text} ${url}`.trim());
  };
  page.on('console', (m) => { if (m.type() === 'error') note(m.text(), m.location()?.url); });
  page.on('pageerror', (e) => note(`${e.message} ${e.stack || ''}`));
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  await page.goto(`chrome-extension://${EXT_ID}/reader/reader.html`);
  await page.evaluate(async () => {
    const md = await import('/lib/mdlite.js');
    window.md = md;
    window.alert = () => { window.__xss = true; };
    window.html = (src) => {
      const box = document.createElement('div');
      box.appendChild(md.renderMarkdown(src));
      return box.innerHTML;
    };
    // Every element and attribute mdlite may produce. Anything else is a failure.
    const TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'STRONG', 'EM', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
      'DIV', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'HR', 'BR', 'A', 'SPAN']);
    const ATTRS = {
      A: ['href', 'target', 'rel'], SPAN: ['class', 'data-tex', 'data-display'], DIV: ['class'],
      PRE: ['data-lang'], OL: ['start'], TH: ['data-align'], TD: ['data-align'],
    };
    window.violations = (root) => {
      const bad = [];
      for (const e of root.querySelectorAll('*')) {
        if (!TAGS.has(e.tagName)) bad.push(`<${e.tagName.toLowerCase()}>`);
        for (const a of e.attributes) {
          if (!(ATTRS[e.tagName] || []).includes(a.name)) bad.push(`${e.tagName.toLowerCase()}[${a.name}]`);
        }
        if (e.tagName === 'A' && !/^https?:\/\//.test(e.getAttribute('href') || '')) bad.push(`href=${e.getAttribute('href')}`);
        if (e.tagName === 'SPAN' && e.className !== 'md-math') bad.push(`span.${e.className}`);
        if (e.tagName === 'DIV' && e.className !== 'md-table') bad.push(`div.${e.className}`);
      }
      return bad;
    };
  });
  return page;
}
const page = await openReader();
const html = (src) => page.evaluate((s) => window.html(s), src);

// --- each construct --------------------------------------------------------------------------
const A = (href, label) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
const M = (tex, display = false) => `<span class="md-math" data-tex="${tex}"${display ? ' data-display=""' : ''}>${tex}</span>`;
const cases = [
  ['paragraph lines are joined with a space', 'Hello\nworld', '<p>Hello world</p>'],
  ['blank line separates paragraphs', 'a\n\nb', '<p>a</p><p>b</p>'],
  ['hard breaks: two spaces, or a backslash', 'one  \ntwo\\\nthree', '<p>one<br>two<br>three</p>'],
  ['headings # to ####', '# A\n## B\n### C\n#### D #', '<h1>A</h1><h2>B</h2><h3>C</h3><h4>D</h4>'],
  ['# without a space is not a heading', '#tag', '<p>#tag</p>'],
  ['bold, italic, bold-italic', '**b** *i* ***bi*** __b2__ _i2_',
    '<p><strong>b</strong> <em>i</em> <em><strong>bi</strong></em> <strong>b2</strong> <em>i2</em></p>'],
  ['nested emphasis', '**bold *nested* more** and *it **b***', '<p><strong>bold <em>nested</em> more</strong> and <em>it <strong>b</strong></em></p>'],
  ['a lone star inside bold stays literal', '**a*b**', '<p><strong>a*b</strong></p>'],
  ['underscores inside words are left alone', 'snake_case_name and a * b * c', '<p>snake_case_name and a * b * c</p>'],
  ['bold closing after punctuation (CJK)', '**标题：**正文', '<p><strong>标题：</strong>正文</p>'],
  ['inline code is verbatim', '`a*b*` and ``c`d`` and `<b>`', '<p><code>a*b*</code> and <code>c`d</code> and <code>&lt;b&gt;</code></p>'],
  ['fenced code with a language', '```js\nconst a = "**x**"; // $y$ <b>\n\n  indented\n```\nafter',
    '<pre data-lang="js"><code>const a = "**x**"; // $y$ &lt;b&gt;\n\n  indented</code></pre><p>after</p>'],
  ['tilde fence', '~~~\n```\n~~~', '<pre><code>```</code></pre>'],
  ['block quote with a paragraph and a list', '> quote **b**\n>\n> - one\n> - two',
    '<blockquote><p>quote <strong>b</strong></p><ul><li>one</li><li>two</li></ul></blockquote>'],
  ['unordered list with nesting', '- a\n- b\n  - c\n  - d\n- e', '<ul><li>a</li><li>b<ul><li>c</li><li>d</li></ul></li><li>e</li></ul>'],
  ['list right after a paragraph', 'Steps:\n1. a\n2. b', '<p>Steps:</p><ol><li>a</li><li>b</li></ol>'],
  ['ordered list keeps its first number', '3. x\n4. y', '<ol start="3"><li>x</li><li>y</li></ol>'],
  ['bullets nested under a numbered item, 2 or 4 spaces', '1. a\n  - b\n2. c\n    * d', '<ol><li>a<ul><li>b</li></ul></li><li>c<ul><li>d</li></ul></li></ol>'],
  ['items separated by blank lines stay one list', '1. a\n\n2. b\n\nend', '<ol><li>a</li><li>b</li></ol><p>end</p>'],
  ['item with two paragraphs', '1. first\n\n   second\n2. next', '<ol><li><p>first</p><p>second</p></li><li>next</li></ol>'],
  ['code block inside a list item', '- run:\n  ```sh\n  ls -la\n  ```\n- done', '<ul><li>run:<pre data-lang="sh"><code>ls -la</code></pre></li><li>done</li></ul>'],
  ['table with alignment, short rows padded', 'intro\n| A | B |\n|:--|--:|\n| 1 | **2** |\n| 3 |\n\nafter',
    '<p>intro</p><div class="md-table"><table><thead><tr><th>A</th><th data-align="right">B</th></tr></thead><tbody>'
    + '<tr><td>1</td><td data-align="right"><strong>2</strong></td></tr><tr><td>3</td><td data-align="right"></td></tr></tbody></table></div><p>after</p>'],
  ['table without outer pipes', 'a | b\n--|:-:\n1 | 2', '<div class="md-table"><table><thead><tr><th>a</th><th data-align="center">b</th></tr></thead><tbody><tr><td>1</td><td data-align="center">2</td></tr></tbody></table></div>'],
  ['a pipe inside math or code does not split a cell', '| $|x|$ | `a|b` | c\\|d |\n|---|---|---|',
    `<div class="md-table"><table><thead><tr><th>${M('|x|')}</th><th><code>a|b</code></th><th>c|d</th></tr></thead><tbody></tbody></table></div>`],
  ['horizontal rules', 'a\n\n---\n\n***\nb', '<p>a</p><hr><hr><p>b</p>'],
  ['backslash escapes', '\\*not\\* \\$5 \\# \\_u\\_ \\[x] \\`c\\` \\\\ \\a', '<p>*not* $5 # _u_ [x] `c` \\ \\a</p>'],
  ['link', '[the *text*](https://example.com/a_b?c=1&d=2)', `<p>${A('https://example.com/a_b?c=1&amp;d=2', 'the <em>text</em>')}</p>`],
  ['link with a title and with parentheses', '[a](https://example.com/x "T") [b](https://example.com/f_(g))',
    `<p>${A('https://example.com/x', 'a')} ${A('https://example.com/f_(g)', 'b')}</p>`],
  ['bare URL, trailing punctuation left out', 'See https://example.org/x_y. (Or https://en.wikipedia.org/wiki/A_(b))',
    `<p>See ${A('https://example.org/x_y', 'https://example.org/x_y')}. (Or ${A('https://en.wikipedia.org/wiki/A_(b)', 'https://en.wikipedia.org/wiki/A_(b)')})</p>`],
  ['bare URL ends where CJK punctuation starts', '详见 https://arxiv.org/abs/1706.03762。', `<p>详见 ${A('https://arxiv.org/abs/1706.03762', 'https://arxiv.org/abs/1706.03762')}。</p>`],
  ['URL in angle brackets', '<https://example.com/a>', `<p>${A('https://example.com/a', 'https://example.com/a')}</p>`],
  ['a URL as its own link text is one link', '[https://example.com/](https://example.com/)', `<p>${A('https://example.com/', 'https://example.com/')}</p>`],
  ['relative and non-web links are plain text', '[sec](#intro) [rel](/x/y) [mail](mailto:a@b.c) [f](file:///etc/passwd)', '<p>sec rel mail f</p>'],
  ['bracketed text that is not a link', 'as shown in [12] and [a, b]', '<p>as shown in [12] and [a, b]</p>'],
  ['image becomes its alt text', 'x ![a *figure*](https://example.com/f.png) y', '<p>x a figure y</p>'],
  ['raw HTML is literal text', '<b>x</b> <!-- c --> &amp;', '<p>&lt;b&gt;x&lt;/b&gt; &lt;!-- c --&gt; &amp;amp;</p>'],
  ['inline math, both spellings', 'Energy $E=mc^2$ and \\(a+b\\).', `<p>Energy ${M('E=mc^2')} and ${M('a+b')}.</p>`],
  ['display math on its own lines', '$$\n\\int_0^1 x\\,dx\n$$', `<p>${M('\\int_0^1 x\\,dx', true)}</p>`],
  ['display math inside a sentence', 'so $$a^2+b^2=c^2$$ holds', `<p>so ${M('a^2+b^2=c^2', true)} holds</p>`],
  ['display math lines are never list items or headings', 'We get\n\\[\na = b\n+ c\n- d\n# e\n\\]\nas claimed.',
    `<p>We get ${M('a = b\n+ c\n- d\n# e', true)} as claimed.</p>`],
  ['display math inside a list item', '1. Bayes:\n   $$\n   P(A|B)\n   $$\n2. next', `<ol><li>Bayes: ${M('P(A|B)', true)}</li><li>next</li></ol>`],
  ['math is not parsed for emphasis or links', '$a*b*c_1$ **$x_i$** $[t](https://e.com)$ \\(a_b_c\\)',
    `<p>${M('a*b*c_1')} <strong>${M('x_i')}</strong> ${M('[t](https://e.com)')} ${M('a_b_c')}</p>`],
  ['escaped dollar inside math', '$\\$5 \\le x$', `<p>${M('\\$5 \\le x')}</p>`],
  ['code is not parsed for math', '`$x$` and `\\(y\\)`', '<p><code>$x$</code> and <code>\\(y\\)</code></p>'],
  ['an escaped citation is not an equation', 'see \\[12\\] and \\[3, 4\\]', '<p>see [12] and [3, 4]</p>'],
  ['prices are not math', 'It costs $5 and $10, or $5-$10; US$5 vs A$7 ($3 per user).', '<p>It costs $5 and $10, or $5-$10; US$5 vs A$7 ($3 per user).</p>'],
  ['a price next to real math', 'Pay $5 for $x$ units', `<p>Pay $5 for ${M('x')} units</p>`],
  ['unclosed fence runs to the end', 'text\n```py\ncode\nmore', '<p>text</p><pre data-lang="py"><code>code\nmore</code></pre>'],
  ['unclosed bold, code and math are literal', '**bold `code $x and $$y', '<p>**bold `code $x and $$y</p>'],
  ['unclosed display math keeps the rest literal', 'So\n$$\na_1 * b * c\n- d', '<p>So $$ a_1 * b * c - d</p>'],
  ['unfinished link is literal', '[text](https://exa', `<p>[text](${A('https://exa/', 'https://exa')}</p>`],
  ['half-written table row', '| a | b |\n|---|---|\n| 1 | 2 |\n| 3', '<div class="md-table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr><tr><td>3</td><td></td></tr></tbody></table></div>'],
  ['empty input', '', ''],
];
{
  const got = await page.evaluate((inputs) => inputs.map((s) => window.html(s)), cases.map((c) => c[1]));
  cases.forEach(([name, , want], i) => check(name, got[i] === want, got[i] === want ? '' : `got ${got[i]}`));
  check('a <br> written by the model is a line break', (await html('| a<br>b |\n|---|')).includes('<th>a<br>b</th>'));
  check('non-string input does not throw', (await page.evaluate(() => [window.html(null), window.html(undefined), window.html(42)].join('|'))) === '||<p>42</p>');
}

// --- nothing in the text can become markup ---------------------------------------------------
const hostile = [
  '<img src=x onerror=alert(1)>',
  '<script>alert(1)</script>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<style>*{display:none}</style><svg onload=alert(1)></svg>',
  '<a href="javascript:alert(1)" onclick="alert(1)">x</a>',
  '[x](javascript:alert(1))',
  '[x](JaVaScRiPt:alert(1))',
  '[x]( javascript:alert(1) )',
  '[x](<javascript:alert(1)>)',
  '[x](\\javascript:alert(1))',
  '[x](vbscript:msgbox(1))',
  '[x](data:text/html,<script>alert(1)</script>)',
  '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '[x](//evil.example/x) [y](https:alert(1)) [z](http:/\\evil)',
  '[x](https://example.com/" onmouseover="alert(1))',
  '[x](https://example.com/"onmouseover="alert(1)")',
  '[x](https://example.com/\'><img/src=x/onerror=alert(1)>)',
  '[x](https://example.com "t\\" onmouseover=\\"alert(1)")',
  '[<img src=x onerror=alert(1)>](https://example.com/)',
  '![x](javascript:alert(1))',
  '![<img src=x onerror=alert(1)>](https://example.com/a.png "t")',
  '<javascript:alert(1)>',
  '<https://example.com/"onmouseover="alert(1)>',
  'https://example.com/"><img src=x onerror=alert(1)>',
  'https://example.com/\'onmouseover=\'alert(1)',
  '# <img src=x onerror=alert(1)>\n## [x](javascript:alert(1))',
  '| <img src=x onerror=alert(1)> | <script>alert(1)</script> |\n|---|---|\n| <b onclick=alert(1)>x</b> | [y](javascript:alert(1)) |',
  '> <img src=x onerror=alert(1)>\n\n- <img src=x onerror=alert(1)>\n1. <script>alert(1)</script>',
  '```"><img src=x onerror=alert(1)>\n<script>alert(1)</script>\n```',
  '``` onload=alert(1) class=x\ncode',
  '`<img src=x onerror=alert(1)>`',
  '$<img src=x onerror=alert(1)>$ and $$</span><script>alert(1)</script>$$',
  '$x" onmouseover="alert(1)$ \\(<svg/onload=alert(1)>\\)',
  '$\\href{javascript:alert(1)}{x}$ $\\url{javascript:alert(1)}$',
  '$\\includegraphics{https://example.com/x.png}$ $\\htmlData{onclick=alert(1)}{x}$ $\\htmlStyle{color:red}{x}$',
  '&lt;img src=x onerror=alert(1)&gt; &#60;script&#62;alert(1)&#60;/script&#62;',
  '<br onclick=alert(1)> <br/onload=alert(1)>',
];
{
  const res = await page.evaluate(async (inputs) => {
    const out = [];
    for (const src of inputs) {
      const host = document.createElement('div');
      document.body.appendChild(host);
      host.appendChild(window.md.renderMarkdown(src));
      const before = window.violations(host);
      // KaTeX adds its own spans; after it has run only the dangerous things are looked for.
      await window.md.typesetMath(host);
      await new Promise((r) => setTimeout(r, 0));
      const after = [...host.querySelectorAll('*')].flatMap((e) => [
        ...(/^(SCRIPT|IMG|IFRAME|STYLE|OBJECT|EMBED|LINK|FORM|INPUT|BUTTON|VIDEO|AUDIO|BASE|META)$/.test(e.tagName) ? [e.tagName] : []),
        ...[...e.attributes].filter((a) => /^on/i.test(a.name) || (/^(href|src|xlink:href|action|formaction)$/i.test(a.name) && !/^https?:\/\//.test(a.value))).map((a) => `${e.tagName}[${a.name}=${a.value}]`),
      ]);
      const text = host.textContent;
      host.remove();
      out.push({ before, after, text });
    }
    return out;
  }, hostile);
  hostile.forEach((src, i) => {
    const bad = [...res[i].before, ...res[i].after];
    check(`hostile input ${i + 1} stays text: ${src.slice(0, 44).replace(/\n/g, '⏎')}`, bad.length === 0, bad.join(' '));
  });
  check('the hostile text is still shown, as text', res[0].text === hostile[0] && res[1].text === hostile[1]);
  const jsLinks = await page.evaluate((inputs) => inputs.map((s) => {
    const box = document.createElement('div');
    box.appendChild(window.md.renderMarkdown(s));
    return box.querySelectorAll('a').length;
  }), ['[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](https://example.com/" onmouseover="alert(1))']);
  check('javascript: and data: links make no <a>', jsLinks[0] === 0 && jsLinks[1] === 0, jsLinks.join());
  await new Promise((r) => setTimeout(r, 300));
  check('nothing ran: no dialog, no alert, no blocked inline script', dialogs.length === 0 && !(await page.evaluate(() => window.__xss))
    && !consoleErrors.some((e) => /Content Security Policy/i.test(e)), [...dialogs, ...consoleErrors].join(' | ').slice(0, 200));
}

// --- a realistic answer --------------------------------------------------------------------------
const SAMPLE = `## How scaled dot-product attention works

The paper computes attention as a **weighted sum of values**, where each weight measures how well a *query* matches a key (Section 3.2.1):

$$
\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right) V
$$

Here $Q \\in \\mathbb{R}^{n \\times d_k}$ holds the queries and $d_k$ is the key dimension. Dividing by $\\sqrt{d_k}$ keeps the dot products from growing with the dimension, which would otherwise leave the softmax with ***vanishing gradients***.

### Why not additive attention?

1. **Speed.** Dot-product attention is one matrix product, so it runs on tuned BLAS code.
2. **Memory.** It needs no extra hidden layer:
   - additive: $e_{ij} = v^\\top \\tanh(W q_i + U k_j)$
   - dot-product: \\(e_{ij} = q_i^\\top k_j / \\sqrt{d_k}\\)
3. **Quality.** Unscaled, it loses to additive attention once $d_k$ is large.

| Layer type | Cost per layer | Longest path |
|:--|:-:|--:|
| Self-attention | $O(n^2 \\cdot d)$ | $O(1)$ |
| Recurrent | $O(n \\cdot d^2)$ | $O(n)$ |
| Convolutional | $O(k \\cdot n \\cdot d^2)$ | $O(\\log_k n)$ |

> The authors suspect that large dot products push the softmax into a region where its gradient is tiny, and that this is what the $1/\\sqrt{d_k}$ factor repairs.

In code it is only a few lines:

\`\`\`python
def attention(q, k, v, mask=None):
    scores = q @ k.transpose(-2, -1) / math.sqrt(q.size(-1))
    if mask is not None:
        scores = scores.masked_fill(mask == 0, float("-inf"))
    return scores.softmax(dim=-1) @ v
\`\`\`

Apply \`masked_fill\` before the softmax, not after. See [the annotated implementation](https://nlp.seas.harvard.edu/annotated-transformer/) or https://arxiv.org/abs/1706.03762 for the details.

---

#### Caveat

The $O(n^2)$ cost makes long inputs expensive: a run at $0.10 is fine, but book-length inputs reach $5 to $10.
`;

// --- streaming: every prefix of the answer renders ---------------------------------------------------
{
  const r = await page.evaluate((sample, extra) => {
    const out = { threw: [], bad: [], count: 0 };
    for (const src of [sample, extra]) {
      for (let n = 0; n <= src.length; n++) {
        try {
          const box = document.createElement('div');
          box.appendChild(window.md.renderMarkdown(src.slice(0, n)));
          const bad = window.violations(box);
          if (bad.length && out.bad.length < 5) out.bad.push(`${n}: ${bad.join(' ')}`);
          out.count++;
        } catch (e) {
          if (out.threw.length < 5) out.threw.push(`${n}: ${e.message}`);
        }
      }
    }
    return out;
  }, SAMPLE, hostile.join('\n\n'));
  check(`sample is about 2 KB (${SAMPLE.length} characters)`, SAMPLE.length > 1800 && SAMPLE.length < 2600);
  check(`no prefix of a streamed answer throws (${r.count} renders)`, r.threw.length === 0, r.threw.join(' | '));
  check('no prefix produces anything but the allowed elements', r.bad.length === 0, r.bad.join(' | '));

  const full = await page.evaluate((sample) => {
    const box = document.createElement('div');
    box.appendChild(window.md.renderMarkdown(sample));
    const n = (sel) => box.querySelectorAll(sel).length;
    return { h2: n('h2'), h3: n('h3'), h4: n('h4'), ol: n('ol > li'), ul: n('ol ul > li'), rows: n('.md-table tbody tr'), quote: n('blockquote'),
      pre: n('pre[data-lang="python"]'), hr: n('hr'), a: n('a'), inline: n('.md-math:not([data-display])'), display: n('.md-math[data-display]'), top: box.children.length };
  }, SAMPLE);
  check('the whole sample has the expected structure', JSON.stringify(full) === JSON.stringify({ h2: 1, h3: 1, h4: 1, ol: 3, ul: 2, rows: 3, quote: 1, pre: 1, hr: 1, a: 2, inline: 14, display: 1, top: 14 }), JSON.stringify(full));
}

// --- speed ---------------------------------------------------------------------------------------
{
  const r = await page.evaluate((sample) => {
    let big = '';
    while (big.length < 20000) big += `${sample}\n`;
    const time = (src, runs) => {
      const all = [];
      for (let i = 0; i < runs; i++) {
        const t = performance.now();
        window.md.renderMarkdown(src);
        all.push(performance.now() - t);
      }
      return all.sort((a, b) => a - b)[runs >> 1];
    };
    time(big, 30); // warm up
    const hostileInputs = {
      stars: '*a '.repeat(7000), mixed: '_a *b '.repeat(3500), 'closing stars': 'a* '.repeat(7000), brackets: '['.repeat(20000), links: '[a](x'.repeat(4000),
      dollars: '$a '.repeat(7000), 'math openers': '\\(a '.repeat(5000), ticks: '`a ``b '.repeat(3000), quotes: '>'.repeat(20000),
      'nested lists': Array.from({ length: 400 }, (_, i) => `${' '.repeat(i * 2)}- x`).join('\n'), pipes: `${'|a'.repeat(5000)}\n|-|-|\n${'|$b'.repeat(3000)}`,
      urls: 'https://a.b/'.padEnd(20000, ')'), 'one line': 'word '.repeat(4000),
    };
    const slow = [];
    for (const [name, src] of Object.entries(hostileInputs)) {
      const ms = time(src, 3);
      if (ms > 100) slow.push(`${name} ${ms.toFixed(0)} ms`);
    }
    return { size: big.length, ms: time(big, 41), slow };
  }, SAMPLE);
  check(`a ${(r.size / 1000).toFixed(1)} KB message renders in under 30 ms`, r.ms < 30, `${r.ms.toFixed(2)} ms (median of 41)`);
  check('20 KB of pathological input still renders quickly', r.slow.length === 0, r.slow.join(', '));
}

// --- KaTeX ---------------------------------------------------------------------------------------
{
  const r = await page.evaluate(async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const src = 'Inline $E=mc^2$ here.\n\n$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$\n\nBroken: $\\frac{1}{$ and $\\notacommand{x}$ and $$\\begin{aligned} a$$';
    host.appendChild(window.md.renderMarkdown(src));
    const raw = [...host.querySelectorAll('.md-math')].map((s) => s.textContent);
    let threw = '';
    try {
      const pending = [window.md.typesetMath(host), window.md.typesetMath(host)];
      await Promise.all(pending);
      await window.md.typesetMath(host);
      await window.md.typesetMath(null);
      await window.md.typesetMath(document.createElement('div'));
      await window.md.typesetMath(document.createTextNode('x'));
    } catch (e) {
      threw = String(e);
    }
    await document.fonts.ready;
    const spans = [...host.querySelectorAll('.md-math')];
    // a second, fresh render of the same text (as on the next streamed chunk) is served from the cache
    const again = document.createElement('div');
    again.appendChild(window.md.renderMarkdown(src));
    const t = performance.now();
    await window.md.typesetMath(again);
    const cachedMs = performance.now() - t;
    const res = {
      threw,
      raw,
      katex: spans.map((s) => s.querySelectorAll('.katex').length),
      display: spans.map((s) => s.querySelectorAll('.katex-display').length),
      text: spans.map((s) => s.textContent),
      error: spans.map((s) => s.classList.contains('md-math-error')),
      done: spans.map((s) => s.classList.contains('md-math-done')),
      title: spans[2].title,
      links: document.querySelectorAll('link[href$="third_party/katex/katex.min.css"]').length,
      font: document.fonts.check('16px KaTeX_Main') && document.fonts.check('italic 16px KaTeX_Math'),
      woffOnly: [...document.fonts].filter((f) => f.family.includes('KaTeX') && f.status === 'error').length,
      againKatex: again.querySelectorAll('.katex').length,
      cachedMs,
      visible: spans.map((s) => s.getBoundingClientRect().width > 0),
      unknownColor: getComputedStyle(spans[3].querySelector('.katex-html .mord.text')).color,
      danger: (() => { const probe = host.appendChild(document.createElement('i')); probe.style.color = 'var(--danger)'; return getComputedStyle(probe).color; })(),
    };
    host.remove();
    return res;
  });
  check('typesetMath does not throw, whatever it is given', r.threw === '', r.threw);
  check('inline $E=mc^2$ is typeset by KaTeX', r.katex[0] === 1 && r.display[0] === 0 && r.done[0], JSON.stringify(r.katex));
  check('the display equation is typeset in display mode', r.katex[1] === 1 && r.display[1] === 1 && r.done[1]);
  check('TeX that cannot be parsed stays as visible source text', [2, 4].every((i) => r.katex[i] === 0 && r.text[i] === r.raw[i] && r.error[i] && !r.done[i] && r.visible[i]), JSON.stringify(r.text.slice(2)));
  check('an unknown command is shown by name, in the app\'s red, and the rest is typeset', r.katex[3] === 1 && r.text[3].includes('\\notacommand') && r.unknownColor === r.danger, `${r.unknownColor} vs ${r.danger}`);
  check('the KaTeX error is kept as a tooltip', /KaTeX parse error/.test(r.title), r.title);
  check('the KaTeX stylesheet is added once and its fonts load', r.links === 1 && r.font && r.woffOnly === 0, `${r.links} link(s), font ${r.font}, ${r.woffOnly} failed`);
  check('typesetting the same formulas again is quick', r.againKatex === 3 && r.cachedMs < 20, `${r.cachedMs.toFixed(2)} ms`);
}
{
  // A page where KaTeX cannot be loaded: the answer still shows, with its TeX as text.
  const broken = await openReader({ quiet: true }); // its failed request is the point
  const r = await broken.evaluate(async () => {
    const add = HTMLHeadElement.prototype.appendChild;
    HTMLHeadElement.prototype.appendChild = function (node) {
      if (node.tagName === 'LINK' && /katex/.test(node.href)) node.href = '/third_party/katex/missing.css';
      return add.call(this, node);
    };
    const host = document.createElement('div');
    host.appendChild(window.md.renderMarkdown('Inline $E=mc^2$ here.'));
    let threw = '';
    try {
      await window.md.typesetMath(host);
      await window.md.typesetMath(host);
    } catch (e) {
      threw = String(e);
    }
    return { threw, katex: host.querySelectorAll('.katex').length, text: host.textContent };
  });
  check('when KaTeX fails to load, nothing throws and the TeX stays', r.threw === '' && r.katex === 0 && r.text === 'Inline E=mc^2 here.', JSON.stringify(r));
  await broken.close();
}

// --- how it looks in the panel ---------------------------------------------------------------------
{
  await page.setViewport({ width: 480, height: 900, deviceScaleFactor: 2 });
  const wide = '\n\nA long one:\n\n$$\\mathcal{L}(\\theta, \\phi; x) = \\mathbb{E}_{q_\\phi(z \\mid x)}\\big[\\log p_\\theta(x \\mid z)\\big] - \\beta\\, D_{\\mathrm{KL}}\\big(q_\\phi(z \\mid x) \\,\\|\\, p(z)\\big) + \\lambda \\sum_{i=1}^{n} \\lVert w_i \\rVert_2^2$$\n\n| Model | Params | EN-DE | EN-FR | FLOPs | Layers | Heads | Width | Dropout | Steps |\n|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|\n| Transformer | 65M | 27.3 | 38.1 | 3.3e18 | 6 | 8 | 512 | 0.1 | 100K |\n';
  const m = await page.evaluate(async (sample, extra) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/reader/ask-md.css';
    await new Promise((resolve, reject) => { link.onload = resolve; link.onerror = reject; document.head.appendChild(link); });
    const stage = document.createElement('div');
    stage.id = 'md-stage';
    stage.style.cssText = 'position:absolute;left:0;top:0;z-index:99999;padding:16px;background:var(--surface)';
    const make = (src, id) => {
      const body = document.createElement('div');
      body.className = 'md-body';
      body.id = id;
      body.style.width = '400px';
      body.appendChild(window.md.renderMarkdown(src));
      return stage.appendChild(body);
    };
    const body = make(sample, 'md-sample');
    const over = make(extra, 'md-wide');
    over.style.cssText += ';position:absolute;left:0;top:0;visibility:hidden';
    document.documentElement.style.overflow = document.body.style.overflow = 'visible';
    document.body.appendChild(stage);
    await window.md.typesetMath(stage);
    await document.fonts.ready;
    const css = (sel, prop) => getComputedStyle(stage.querySelector(sel))[prop];
    const eq = over.querySelector('.md-math[data-display]');
    const tbl = over.querySelector('.md-table');
    return {
      height: Math.floor(stage.getBoundingClientRect().height),
      fits: body.scrollWidth <= body.clientWidth,
      font: css('#md-sample', 'fontSize'),
      displayOverflow: css('#md-sample .md-math[data-display]', 'overflowX'),
      displayBlock: css('#md-sample .md-math[data-display]', 'display'),
      preOverflow: css('#md-sample pre', 'overflowX'),
      preScrolls: body.querySelector('pre').scrollWidth > body.querySelector('pre').clientWidth,
      tableOverflow: css('#md-sample .md-table', 'overflowX'),
      typeset: body.querySelectorAll('.md-math.md-math-done').length,
      wideFits: over.scrollWidth <= over.clientWidth,
      wideEqScrolls: eq.scrollWidth > eq.clientWidth && getComputedStyle(eq).overflowY === 'hidden',
      wideTableScrolls: tbl.scrollWidth > tbl.clientWidth,
    };
  }, SAMPLE, wide);
  check('ask-md.css applies: 13.5px text, scrolling code, tables and display math', m.font === '13.5px' && m.displayOverflow === 'auto' && m.displayBlock === 'block' && m.preOverflow === 'auto' && m.tableOverflow === 'auto', JSON.stringify(m));
  check('all 15 formulas of the sample are typeset', m.typeset === 15, String(m.typeset));
  check('the sample fits a 400px column; long code scrolls inside its block', m.fits && m.preScrolls);
  check('an over-wide equation and table scroll sideways instead of widening the answer', m.wideFits && m.wideEqScrolls && m.wideTableScrolls, JSON.stringify(m));

  await page.setViewport({ width: 480, height: m.height + 8, deviceScaleFactor: 2 });
  for (const scheme of ['light', 'dark']) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await new Promise((r) => setTimeout(r, 150));
    const file = path.join(OUT, `mdlite-${scheme}.png`);
    await page.screenshot({ path: file, clip: { x: 0, y: 0, width: 432, height: m.height } });
    console.log(`screenshot: ${file}`);
    const colors = await page.evaluate(() => {
      const body = document.querySelector('#md-sample');
      return { text: getComputedStyle(body).color, katex: getComputedStyle(body.querySelector('.katex')).color };
    });
    check(`${scheme}: KaTeX output takes the text color`, colors.text === colors.katex, JSON.stringify(colors));
  }
}

check('no console errors from the renderer, KaTeX or the stylesheet', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close();
process.exit(failures ? 1 : 0);
