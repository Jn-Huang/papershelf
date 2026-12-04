// What "Ask Claude" reads: a paper turned into text for a language model
// (lib/papertext.js). Runs the module in a real extension page, on arXiv's HTML pages
// and on PDFs, and writes every result to .out/papertext/ so it can be read by eye.
//
// arxiv.org is asked for each page at most once, ever: pages and PDFs are kept in
// .out/papertext/cache/ and the extension page's own requests are answered from there.
// PAPERTEXT_LIVE=1 lets the page ask arxiv.org itself, for one paper, to check the real
// request (cross-origin, no cookies) end to end.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { launch, watch, sleep, EXT, OUT } from './harness.mjs';

const EXT_ID = 'kcajdahfdkanakhimcoclllbdkmmdfgf';
const LIVE = process.env.PAPERTEXT_LIVE === '1';
const DIR = path.join(OUT, 'papertext');
const CACHE = path.join(DIR, 'cache');
const FIXTURES = path.join(OUT, 'fixtures');
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(FIXTURES, { recursive: true });

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}

// --- downloads, one at a time and only once -----------------------------------------------------
let lastFetch = 0;
async function politeFetch(url) {
  const wait = lastFetch + 3000 - Date.now();
  if (wait > 0) await sleep(wait);
  lastFetch = Date.now();
  console.log(`fetching ${url}`);
  return fetch(url, { headers: { 'user-agent': 'papershelf-tests (one request per page, cached)' } });
}

/** arXiv's HTML page of a paper, or null when it has none. */
async function arxivHtml(id) {
  const file = path.join(CACHE, `${id.replace('/', '_')}.html`);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  const res = await politeFetch(`https://arxiv.org/html/${id}`);
  if (!res.ok) return null;
  const html = await res.text();
  fs.writeFileSync(file, html);
  return html;
}

/** Path of the paper's PDF, downloaded on first use. */
async function arxivPdf(id) {
  const fixture = { '1706.03762': 'a.pdf', '1810.04805': 'b.pdf' }[id];
  const file = fixture ? path.join(FIXTURES, fixture) : path.join(CACHE, `${id}.pdf`);
  if (!fs.existsSync(file)) {
    const res = await politeFetch(`https://arxiv.org/pdf/${id}`);
    if (!res.ok) throw new Error(`no PDF for ${id}: HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return file;
}

// PDFs reach the page over a local server, the way the test for the reader does it.
const served = new Map(); // name -> file
const server = http.createServer((req, res) => {
  const file = served.get(decodeURIComponent(req.url.slice(1)));
  if (!file) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': 'application/pdf', 'access-control-allow-origin': '*' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const pdfUrl = (file) => {
  const name = path.basename(file);
  served.set(name, file);
  return `http://127.0.0.1:${server.address().port}/${encodeURIComponent(name)}`;
};

// --- the extension page ---------------------------------------------------------------------------
const browser = await launch();
const extId = await browser.installExtension(EXT);
await sleep(800);
const page = watch(await browser.newPage(), 'reader');
await page.goto(`chrome-extension://${EXT_ID}/reader/reader.html`, { waitUntil: 'domcontentloaded' });
check('the extension runs under its fixed id', extId === EXT_ID, extId);
const exported = await page.evaluate(async () => {
  window.pt = await import('/lib/papertext.js');
  return Object.keys(window.pt).sort().join(',');
});
check('the module loads in the reader page and exports its functions', ['arxivHtmlToMarkdown', 'paperText', 'pdfBytesToText'].every((n) => exported.split(',').includes(n)), exported);
// pdf.js and the storage layer must not ride along with the import: no static imports.
const source = fs.readFileSync(path.join(EXT, 'lib/papertext.js'), 'utf8');
check('importing it loads nothing else', !/^\s*import\s*[^(\s]/m.test(source) && /await import\('\.\/pdf\.js'\)/.test(source) && /await import\('\.\/platform\.js'\)/.test(source));

// What arxiv.org answers to the page: from the cache, "not found", or a dead network.
const arxivAnswers = new Map(); // id -> html | 404 | 'offline'
const arxivAsked = [];
await page.setRequestInterception(true);
page.on('request', (req) => {
  const m = req.url().match(/^https:\/\/arxiv\.org\/html\/(.+)$/);
  if (!m) { req.continue(); return; }
  const id = decodeURIComponent(m[1]);
  arxivAsked.push(id);
  if (LIVE && id === '1706.03762') { req.continue(); return; }
  const answer = arxivAnswers.has(id) ? arxivAnswers.get(id) : 404;
  if (answer === 'offline') req.abort('internetdisconnected');
  else if (answer === 404) req.respond({ status: 404, contentType: 'text/html', headers: { 'access-control-allow-origin': '*' }, body: '<html><body>No HTML for this paper</body></html>' });
  else req.respond({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'access-control-allow-origin': '*' }, body: answer });
});

const toMarkdown = (html) => page.evaluate((h) => window.pt.arxivHtmlToMarkdown(window.pt.parseArxivHtml(h)), html);
const pdfText = (file) => page.evaluate(async (url) => window.pt.pdfBytesToText(await (await fetch(url)).arrayBuffer()), pdfUrl(file));

// --- checks shared by every converted page --------------------------------------------------------
const FURNITURE = [
  'Report issue', 'Report Issue', 'Back to Abstract', 'Download PDF', 'Why HTML?', 'Skip to main content', 'Generated by',
  'LaTeXML', 'Instructions for reporting errors', 'Submit in GitHub', 'Refer to caption', 'Toggle navigation', 'arXiv.org perpetual',
];
const HTML_TAG = /<\/?(?:span|div|p|a|table|tbody|thead|tr|td|th|math|mrow|mi|mo|mn|msub|msup|mfrac|semantics|annotation|cite|section|figure|figcaption|img|br|sup|sub|em|ul|ol|li|h[1-6]|svg|path|foreignObject|nav|article|button|blockquote|object)(?:\s[^<>]*)?\/?>/i;
const outsideCode = (md) => md.split(/^(?:```|~~~~)$/m).filter((_, i) => i % 2 === 0).join('\n');
const count = (text, re) => (text.match(re) || []).length;

/** Do the headings occur, each on a line of its own, in this order? Returns the first that does not. */
function firstMissingHeading(md, headings) {
  let at = 0;
  for (const h of headings) {
    const i = md.indexOf(`\n${h}\n`, at);
    if (i === -1) return h;
    at = i + h.length;
  }
  return null;
}

/**
 * Share of the page's prose found again in the Markdown: runs of six plain words from
 * the paragraphs of the HTML, looked up with spacing and emphasis marks ignored.
 */
function proseCoverage(html, md) {
  const squash = (s) => s.replace(/[*_\\`]/g, '').replace(/\s+/g, ' ');
  const hay = squash(md);
  const article = html.slice(html.indexOf('<article'), html.lastIndexOf('</article>'));
  const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;|&#160;/g, ' ').replace(/&quot;/g, '"');
  let seen = 0;
  let found = 0;
  const missing = [];
  for (const m of article.matchAll(/<p [^>]*class="ltx_p[^"]*"[^>]*>([\s\S]*?)<\/p>/g)) {
    const text = decode(m[1].replace(/<math[\s\S]*?<\/math>/g, ' 0 ').replace(/<span[^>]*class="ltx_note[\s\S]*$/, ' 0 ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
    const words = text.split(' ');
    for (let i = 0; i + 6 <= words.length; i += 9) {
      const run = words.slice(i, i + 6);
      if (!run.every((w) => /^[A-Za-z][A-Za-z,.;:'’-]*$/.test(w))) continue;
      seen++;
      if (hay.includes(squash(run.join(' ')))) found++;
      else if (missing.length < 3) missing.push(run.join(' '));
    }
  }
  return { seen, share: seen ? found / seen : 0, missing };
}

/** Paragraphs of some length that occur twice. */
function repeated(md) {
  const seen = new Set();
  const twice = [];
  for (const block of outsideCode(md).split('\n\n')) {
    if (block.length < 200 || block.startsWith('|')) continue;
    if (seen.has(block)) twice.push(block.slice(0, 60));
    seen.add(block);
  }
  return twice;
}

// --- arXiv HTML -> Markdown -------------------------------------------------------------------------
const PAPERS = [
  {
    id: '1706.03762',
    title: '# Attention Is All You Need',
    headings: ['## Abstract', '## 1 Introduction', '## 2 Background', '## 3 Model Architecture', '### 3.1 Encoder and Decoder Stacks', '### 3.2 Attention',
      '#### 3.2.1 Scaled Dot-Product Attention', '#### 3.2.2 Multi-Head Attention', '### 3.5 Positional Encoding', '## 4 Why Self-Attention', '## 5 Training',
      '### 5.3 Optimizer', '## 6 Results', '### 6.2 Model Variations', '## 7 Conclusion', '## References', '## Attention Visualizations'],
    refs: 40,
    unique: true,
  },
  {
    id: '1810.04805',
    title: '# BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding',
    headings: ['## Abstract', '## 1 Introduction', '## 2 Related Work', '### 2.1 Unsupervised Feature-based Approaches', '## 3 BERT', '### 3.1 Pre-training BERT',
      '## 4 Experiments', '### 4.1 GLUE', '## 5 Ablation Studies', '## 6 Conclusion', '## References', '## Appendix A Additional Details for BERT',
      '### A.2 Pre-training Procedure', '## Appendix B Detailed Experimental Setup', '## Appendix C Additional Ablation Studies'],
    refs: 56,
    unique: true,
  },
  {
    id: '2005.14165',
    title: '# Language Models are Few-Shot Learners',
    headings: ['## Abstract', '## 1 Introduction', '## 2 Approach', '### 2.1 Model and Architectures', '## 3 Results', '#### 3.1.1 Language Modeling', '### 3.3 Translation',
      '#### 3.9.4 News Article Generation', '## 4 Measuring and Preventing Memorization Of Benchmarks', '## 5 Limitations', '## 6 Broader Impacts', '#### 6.2.1 Gender',
      '## 8 Conclusion', '## Appendix A Details of Common Crawl Filtering', '## Appendix G Details of Task Phrasing and Specifications',
      '## Appendix H Results on All Tasks for All Model Sizes', '## References'],
    refs: 144,
  },
  {
    id: '2006.11239',
    title: '# Denoising Diffusion Probabilistic Models',
    headings: ['## Abstract', '## 1 Introduction', '## 2 Background', '## 3 Diffusion models and denoising autoencoders', '### 3.2 Reverse process and $L_{1:T-1}$',
      '### 3.4 Simplified training objective', '## 4 Experiments', '### 4.3 Progressive coding', '## 5 Related Work', '## 6 Conclusion', '## References',
      '## Appendix A Extended derivations', '## Appendix B Experimental details'],
    refs: 72,
    unique: true,
  },
  {
    id: '1502.03167',
    title: '# Batch Normalization: Accelerating Deep Network Training by Reducing Internal Covariate Shift',
    headings: ['## Abstract', '## 1 Introduction', '## 2 Towards Reducing Internal Covariate Shift', '## 3 Normalization via Mini-Batch Statistics',
      '### 3.1 Training and Inference with Batch-Normalized Networks', '## 4 Experiments', '#### 4.2.1 Accelerating BN Networks', '## 5 Conclusion', '## References'],
    refs: 24,
    unique: true,
  },
  {
    id: '2310.06825',
    title: '# Mistral 7B',
    headings: ['## Abstract', '## 1 Introduction', '## 2 Architectural details', '## 3 Results', '## 4 Instruction Finetuning',
      '### 5.1 System prompt to enforce guardrails', '## 6 Conclusion', '## References'],
    refs: 29,
    tex: 3, // few formulas, most of them a single letter
    unique: true,
  },
  {
    id: '2501.12948',
    title: '# DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via Reinforcement Learning',
    headings: ['## Abstract', '## 1 Introduction', '## 2 DeepSeek-R1-Zero', '### 2.1 Group Relative Policy Optimization', '## 3 DeepSeek-R1', '#### 3.2.1 Training Details of the First RL Stage',
      '## 4 Experiment', '## 6 Conclusion, Limitation, and Future Work', '## Appendix A Background', '## Appendix B Training Details', '#### B.3.1 RL Data'],
    refs: 90,
  },
];

const sizes = [];
const markdown = {};
for (const paper of PAPERS) {
  const { id } = paper;
  console.log(`\n--- arXiv ${id}`);
  const html = await arxivHtml(id);
  check(`${id}: arXiv has an HTML page`, !!html);
  if (!html) continue;
  arxivAnswers.set(id, html);
  const md = await toMarkdown(html);
  markdown[id] = md;
  fs.writeFileSync(path.join(DIR, `${id}.md`), md);
  const prose = outsideCode(md);

  check(`${id}: opens with the title`, md.startsWith(`${paper.title}\n`), md.slice(0, 80).replace(/\n/g, ' | '));
  check(`${id}: has the authors on one line`, /^Authors: \S.*$/m.test(md));
  const abstract = md.match(/\n## Abstract\n\n([^\n]+)/);
  check(`${id}: has an abstract`, !!abstract && abstract[1].length > 300);
  const lost = firstMissingHeading(md, paper.headings);
  check(`${id}: section headings, numbered, in order`, !lost, lost ? `missing or out of place: ${lost}` : `${count(md, /^#{2,6} /gm)} headings`);
  check(`${id}: formulas are LaTeX between dollar signs`, count(md, /\$[^$\n]*\\[a-zA-Z]+[^$\n]*\$/g) >= (paper.tex || 10), `${count(md, /\$[^$\n]+\$/g)} formulas, ${count(md, /\$[^$\n]*\\[a-zA-Z]+[^$\n]*\$/g)} with LaTeX commands`);
  check(`${id}: no MathML or image text`, !/[\u2061\u2062]|Refer to caption/.test(md));
  const refs = md.slice(md.indexOf('\n## References\n'));
  check(`${id}: a reference list, one entry per line`, md.includes('\n## References\n') && count(refs, /^- \[[^\]]+\] \S/gm) >= paper.refs, `${count(refs, /^- \[/gm)} entries`);
  const furniture = FURNITURE.filter((s) => prose.includes(s));
  check(`${id}: none of arXiv's page furniture`, !furniture.length, furniture.join(', '));
  const tag = prose.match(HTML_TAG);
  check(`${id}: no HTML tags left`, !tag, tag ? tag[0] : '');
  check(`${id}: white space is tidy`, !/\n{3,}/.test(md) && !/[ \t]+$/m.test(md) && md === md.trim() && !/[\u0001\u0002\u00a0]/.test(md));
  const cover = proseCoverage(html, md);
  check(`${id}: the prose of the page is all there`, cover.seen > 50 && cover.share >= 0.985, `${(cover.share * 100).toFixed(1)}% of ${cover.seen} samples${cover.missing.length ? `; e.g. missing "${cover.missing[0]}"` : ''}`);
  if (paper.unique) {
    const twice = repeated(md);
    check(`${id}: nothing is said twice`, !twice.length, twice.join(' / '));
  }

  const pdf = await pdfText(await arxivPdf(id));
  fs.writeFileSync(path.join(DIR, `${id}.pdf.txt`), pdf.text);
  const ratio = md.length / pdf.text.length;
  check(`${id}: about as long as the text of the PDF`, ratio > 0.6 && ratio < 1.7, `${md.length} vs ${pdf.text.length} characters (x${ratio.toFixed(2)}), ${pdf.pages} pages`);
  sizes.push({ id, html: html.length, md: md.length, pdf: pdf.text.length, pages: pdf.pages });
}

// --- one paper in detail ------------------------------------------------------------------------------
{
  const md = markdown['1706.03762'] || '';
  console.log('\n--- 1706.03762 in detail');
  const eq1 = md.split('\n').find((l) => l.includes('\\mathrm{Attention}(Q,K,V)')) || '';
  check('the attention formula is LaTeX with its number', /^\$\$.*\\mathrm\{softmax\}\(\\frac\{QK\^\{T\}\}\{\\sqrt\{d_\{k\}\}\}\)V\$\$ \(1\)$/.test(eq1), eq1);
  check('aligned rows stay rows of one formula', /\$\$\\begin\{aligned\}\n\\mathrm\{MultiHead\}\(Q,K,V\) &=.*\\\\\n\\text\{where\}~\\mathrm\{head_\{i\}\} &=.*\n\\end\{aligned\}\$\$/.test(md));
  check('inline formulas sit in the sentence', md.includes('queries and keys of dimension $d_{k}$, and values of dimension $d_{v}$'));
  check('Table 2 has its caption above it', /\nTable 2: The Transformer achieves better BLEU scores[^\n]*\n\n\| Model \| BLEU EN-DE \| BLEU EN-FR \| Training Cost \(FLOPs\) EN-DE \| Training Cost \(FLOPs\) EN-FR \|\n\| --- \|/.test(md));
  check('Table 2 has its numbers', md.includes('| Transformer (big) | **28.4** | **41.8** | $2.3\\cdot 10^{19}$ |') && md.includes('| ByteNet [18] | 23.75 |'));
  check('every table row has as many cells as its header', md.split('\n\n').filter((b) => b.startsWith('| ')).every((b) => new Set(b.split('\n').map((l) => count(l, /(?<!\\)\|/g))).size === 1));
  check('figures are a caption in brackets', md.includes('\n[Figure 1: The Transformer - model architecture.]\n') && !/!\[|\.png|\.svg/.test(md));
  check('lists are lists', md.includes('\n- In "encoder-decoder attention" layers, the queries come from the previous decoder layer'));
  check('citations and cross-references read as on the page', md.includes('long short-term memory [13] and gated recurrent [7] neural networks') && md.includes('as depicted in Figure 2.'));
  check('a footnote is said once, where it is referred to', count(md, /To illustrate why the dot products get large/g) === 1 && md.includes('extremely small gradients (footnote: To illustrate why the dot products get large'));
  check('the reference list has Bahdanau', md.includes('\n- [2] Dzmitry Bahdanau, Kyunghyun Cho, and Yoshua Bengio. Neural machine translation by jointly learning to align and translate.'));
  check('affiliations follow the names', md.includes('Authors: Ashish Vaswani, Google Brain, avaswani@google.com; Noam Shazeer, Google Brain'));
  check('the title comes before the notice printed above it', md.indexOf('# Attention Is All You Need') < md.indexOf('Provided proper attribution is provided'));
}

// --- what the other papers are in the list for --------------------------------------------------------
{
  console.log('\n--- constructs');
  const bert = markdown['1810.04805'] || '';
  check('BERT: two header rows become one', bert.includes('| System | Dev EM | Dev F1 | Test EM | Test F1 |') && bert.includes('| System | MNLI-(m/mm) 392k | QQP 363k |'));
  check('BERT: author-year citations and labels', bert.includes('Vaswani et al. (2017)') && bert.includes('\n- [Vaswani et al. (2017)] Ashish Vaswani, Noam Shazeer'));
  check('BERT: footnotes with links', bert.includes('(footnote: https://github.com/tensorflow/tensor2tensor)'));
  check('BERT: text that stands in for a formula is marked as text', bert.includes('\\text{Input} &=\\text{\\tt{[CLS] the man went to [MASK] store [SEP]}}'));

  const gpt3 = markdown['2005.14165'] || '';
  const tables = gpt3.split('\n\n').filter((b) => /^\| .*\n\| --- /.test(b));
  check('GPT-3: the table of contents is left out', !/\nContents\n/.test(gpt3) && count(gpt3, /^## 1 Introduction$/gm) === 1);
  check('GPT-3: its many tables are tables', tables.length >= 60, `${tables.length} tables`);
  check('GPT-3: the widest table keeps its 30 columns', gpt3.includes('| Name | Metric | Split | Fine-tune SOTA | K | Zero-Shot Small |') && tables.some((t) => count(t.split('\n')[0], /\|/g) === 31));
  check('GPT-3: table captions', gpt3.includes('\nTable 2.1: Sizes, architectures, and learning hyper-parameters') && gpt3.includes('\nTable H.1: Scores for every task, setting and model'));
  check('GPT-3: figure numbers as printed', gpt3.includes('\n[Figure 1.2: Larger models make increasingly efficient use of in-context information.'));

  const ddpm = markdown['2006.11239'] || '';
  const numbers = Array.from({ length: 26 }, (_, i) => i + 1).filter((n) => !ddpm.includes(`$$ (${n})\n`) && !ddpm.includes(`\\tag{${n}}`));
  check('DDPM: all 26 numbered formulas keep their number', !numbers.length, numbers.length ? `missing ${numbers.join(', ')}` : '');
  check('DDPM: a derivation is one aligned block', /\$\$\\begin\{aligned\}\nL &=\\mathbb\{E\}_\{q\}.* \\tag\{17\} \\\\\n&=.* \\tag\{18\} \\\\\n/.test(ddpm));
  check('DDPM: formula sources, not glyphs', ddpm.includes('p_{\\theta}(\\mathbf{x}_{0:T}) \\coloneqq p(\\mathbf{x}_{T})\\prod_{t=1}^{T}p_{\\theta}(\\mathbf{x}_{t-1}|\\mathbf{x}_{t})') && !ddpm.includes('𝐱'));
  check('DDPM: algorithms are captioned code blocks', /\nAlgorithm 1: Training\n\n```\n1: repeat\n2: \$\\mathbf\{x\}_\{0\}\\sim q\(\\mathbf\{x\}_\{0\}\)\$\n/.test(ddpm) && ddpm.includes('\nAlgorithm 2: Sampling\n\n```\n'));
  check('DDPM: formulas in table cells spell out their bars', ddpm.includes('| $\\Vert \\tilde{\\boldsymbol{\\mu}}-\\tilde{\\boldsymbol{\\mu}}_{\\theta}\\Vert ^{2}$ |'));
  check('DDPM: labels of a drawn figure follow its caption', /\[Figure 5: Unconditional CIFAR10 test set rate-distortion vs\. time\.[^\n]*\] \(labels in the figure: [^\n]*Rate \(bits\/dim\)/.test(ddpm));

  const bn = markdown['1502.03167'] || '';
  check('Batch Norm: an algorithm with a formula inside', /\nAlgorithm 1: Batch Normalizing Transform, applied to activation \$x\$ over a mini-batch\.\n\n```\n[^`]*\\mu_\{\\mathcal\{B\}\} &\\leftarrow\\frac\{1\}\{m\}\\sum_\{i=1\}\^\{m\}x_\{i\}[^`]*\n```\n/.test(bn));

  const mistral = markdown['2310.06825'] || '';
  check('Mistral: reference labels match the citations in the text', mistral.includes('(Llama 2, [26])') && mistral.includes('\n- [26] '));
  check('Mistral: a table inside a header cell is just its words', mistral.includes('| **Model** | **Chatbot Arena ELO Rating** | **MT Bench** |'));
  check('Mistral: bold marks the best numbers', mistral.includes('| Mistral 7B | Pretrained | **60.1%** |'));

  const r1 = markdown['2501.12948'] || '';
  check('DeepSeek-R1: prompts are code blocks with their caption', r1.includes('\nListing 1: Prompt for producing a human-readable solution.\n\n```\n## Question\n{question}\n'));
  check('DeepSeek-R1: keywords', r1.includes('\n**keywords:** Large Language Model, Reasoning, Reinforcement Learning\n'));
}

// --- constructs the live pages do not have, on a page made for the purpose ---------------------------
{
  console.log('\n--- a made-up page');
  const made = `<html><head><title>x</title></head><body><nav class="ltx_page_navbar"><a>Back to Abstract</a></nav>
<div class="ltx_page_main"><div class="ltx_page_content"><article class="ltx_document">
<h1 class="ltx_title ltx_title_document">A   Made-up
Paper<span class="ltx_note ltx_role_thanks"><sup class="ltx_note_mark">*</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">*</sup><span class="ltx_note_type">thanks: </span>Funded by nobody.</span></span></span></h1>
<div class="ltx_authors"><span class="ltx_creator ltx_role_author"><span class="ltx_personname">Ada Lovelace<sup class="ltx_sup">1</sup><br class="ltx_break">London</span></span></div>
<div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6><p class="ltx_p">Short.</p></div>
<nav class="ltx_TOC"><ol class="ltx_toclist"><li class="ltx_tocentry"><a href="#S1">1 First</a></li></ol></nav>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>First</h2>
<div class="ltx_para"><p class="ltx_p">Costs $5 | or more<span class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">1</sup><span class="ltx_tag ltx_tag_note">1</span>A note with <math alttext="x^2" display="inline"><semantics><msup><mi>x</mi><mn>2</mn></msup><annotation encoding="application/x-tex">x^{2}</annotation></semantics></math>.</span></span></span>, see <a href="https://example.org/code" class="ltx_ref ltx_href">our code</a> and <a href="https://example.org/" class="ltx_ref ltx_url">https://example.org/</a><span class="ltx_note ltx_role_footnotemark"><sup class="ltx_note_mark">1</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">1</sup><span class="ltx_note_type">footnotemark: </span><span class="ltx_tag ltx_tag_note">1</span></span></span></span>.</p>
<table class="ltx_equation ltx_eqn_table"><tbody><tr class="ltx_equation ltx_eqn_row"><td class="ltx_eqn_cell ltx_eqn_center_padleft"></td><td class="ltx_eqn_cell ltx_align_center"><math alttext="a=%
b" display="block"><mi>a</mi></math></td><td class="ltx_eqn_cell ltx_eqn_center_padright"></td><td rowspan="1" class="ltx_eqn_cell ltx_eqn_eqno"><span class="ltx_tag ltx_tag_equation">(7)</span></td></tr></tbody></table>
<p class="ltx_p">Then <math alttext="\\displaystyle y" display="inline"><mi>y</mi></math> and <math display="inline"><mi>z</mi><mo>+</mo><mn>1</mn></math>.</p></div>
<div class="ltx_para"><p class="ltx_p">## Question<br class="ltx_break">see <a href="https://github.com/x/bert" class="ltx_ref ltx_href">bert</a>, <a href="https://doi.org/10.1109/5.726791" class="ltx_ref ltx_href">doi:10.1109/5.726791</a>, <a href="#S1" class="ltx_ref"><span class="ltx_text ltx_ref_tag">1</span></a></p></div>
<div class="ltx_theorem ltx_theorem_lemma"><h6 class="ltx_title ltx_runin ltx_title_theorem"><span class="ltx_tag ltx_tag_theorem"><span class="ltx_text ltx_font_bold">Lemma 2</span></span><span class="ltx_text ltx_font_bold">.</span></h6><div class="ltx_para"><p class="ltx_p"><span class="ltx_text ltx_font_italic">All <em class="ltx_emph">good</em> things.</span></p></div></div>
<ol class="ltx_enumerate"><li class="ltx_item"><span class="ltx_tag ltx_tag_item">1.</span><div class="ltx_para"><p class="ltx_p">One</p></div>
<ul class="ltx_itemize"><li class="ltx_item"><span class="ltx_tag ltx_tag_item">•</span><div class="ltx_para"><p class="ltx_p">inner</p></div></li></ul></li>
<li class="ltx_item"><span class="ltx_tag ltx_tag_item">2.</span><div class="ltx_para"><p class="ltx_p">Two</p></div></li></ol>
<dl class="ltx_description"><dt class="ltx_item"><span class="ltx_tag ltx_tag_item">Term</span></dt><dd class="ltx_item"><div class="ltx_para"><p class="ltx_p">its meaning</p></div></dd></dl>
<figure class="ltx_table"><table class="ltx_tabular"><tbody><tr class="ltx_tr"><th class="ltx_td ltx_th" rowspan="2">Name</th><td class="ltx_td" colspan="2">Score</td><td class="ltx_td"></td></tr>
<tr class="ltx_tr"><td class="ltx_td">a|b</td><td class="ltx_td"><math alttext="|x|" display="inline"><mi>x</mi></math></td><td class="ltx_td"></td></tr>
<tr class="ltx_tr"><td class="ltx_td ltx_border_t">row</td><td class="ltx_td ltx_border_t"><span class="ltx_text ltx_font_bold">1</span></td><td class="ltx_td ltx_border_t">2<br class="ltx_break">3</td><td class="ltx_td ltx_border_t"></td></tr></tbody></table>
<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_table">Table 1: </span>Below its table.</figcaption></figure>
<figure class="ltx_figure"><img src="x.png" alt="Refer to caption" class="ltx_graphics"><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>A picture.</figcaption></figure>
<figure class="ltx_table"><img src="t.png" alt="Refer to caption" class="ltx_graphics"><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_table">Table 2: </span>A table that is an image.</figcaption></figure>
<div class="ltx_listing ltx_lstlisting"><div class="ltx_listing_data"><a href="data:text/plain;base64,eA==">⬇</a></div>
<div class="ltx_listingline"><span class="ltx_text ltx_lst_keyword">def</span><span class="ltx_text ltx_lst_space"> </span>f():</div>
<div class="ltx_listingline"><span class="ltx_text ltx_lst_space">    </span>return<span class="ltx_text ltx_lst_space"> </span>1</div></div>
<button class="sr-only">Report issue for preceding element</button>
</section>
<section id="bib" class="ltx_bibliography"><h2 class="ltx_title ltx_title_bibliography">References</h2><ul class="ltx_biblist">
<li class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[1]</span><span class="ltx_bibblock">A. Author.</span><span class="ltx_bibblock">A title.</span></li></ul></section>
</article></div></div><footer><div class="ltx_page_logo">Generated by LaTeXML</div></footer></body></html>`;
  const md = await toMarkdown(made);
  fs.writeFileSync(path.join(DIR, 'made-up.md'), md);
  const has = (name, s) => check(`made-up page: ${name}`, md.includes(s), md.includes(s) ? '' : `wanted ${JSON.stringify(s)}`);
  has('title on one line, its note under it', '# A Made-up Paper\n\nNote on the title: Funded by nobody.\n');
  has('author with line breaks', '\nAuthors: Ada Lovelace^1, London\n');
  has('a dollar sign and a bar in text', 'Costs \\$5 | or more (footnote: A note with $x^{2}$.), see ');
  has('links: text with its address, a bare address once', 'see [our code](https://example.org/code) and https://example.org/.');
  check('made-up page: a footnote mark that repeats a note adds nothing', count(md, /footnote/g) === 1);
  has('numbered formula, the line-wrap comment sign gone', '\n$$a=b$$ (7)\n');
  has('formula without a source falls back to its characters', 'Then $y$ and $z+1$.');
  has('a line of the paper that looks like a heading is not one', '\n\\## Question\nsee ');
  has('a link keeps its address unless the text already is it', 'see [bert](https://github.com/x/bert), doi:10.1109/5.726791, 1\n');
  has('theorem title runs into its text', '\n**Lemma 2.** All *good* things.\n');
  has('nested lists', '\n1. One\n   - inner\n2. Two\n');
  has('description list', '\n- **Term** its meaning\n');
  has('caption above the table even when it is printed below', '\nTable 1: Below its table.\n\n| Name | Score a\\|b | Score $\\vert x\\vert $ |\n| --- | --- | --- |\n| row | **1** | 2 3 |\n');
  has('figure', '\n[Figure 1: A picture.]\n');
  has('a table that is only an image says so by its brackets', '\n[Table 2: A table that is an image.]\n');
  has('listing keeps its indentation', '\n```\ndef f():\n    return 1\n```\n');
  has('references', '\n## References\n\n- [1] A. Author. A title.');
  check('made-up page: table of contents, buttons, download links and footer are gone', !/1 First\n.*1 First|Report issue|⬇|LaTeXML|Back to Abstract/s.test(md) && count(md, /First/g) === 1);
  check('made-up page: not a paper, no text', (await toMarkdown('<html><body><p>Hello</p></body></html>')) === '');
}

// --- PDF -> text -----------------------------------------------------------------------------------------
for (const [name, pages, phrases, words] of [
  ['a.pdf', 15,
    ['Attention Is All You Need', 'Scaled Dot-Product Attention', 'Figure 1: The Transformer - model architecture.', '[2] Dzmitry Bahdanau, Kyunghyun Cho, and Yoshua Bengio.', 'arXiv:1706.03762v7 [cs.CL] 2 Aug 2023'],
    ['transduction', 'convolutional', 'parallelization', 'dependencies', 'representations', 'encoder-decoder', 'self-attention', 'sequence-aligned', 'attention-weighted', 'English-to-German', 'state-of-the-art']],
  ['b.pdf', 16,
    ['BERT: Pre-training of Deep Bidirectional Transformers for', 'Task #1: Masked LM', 'Next Sentence Prediction', 'arXiv:1810.04805v2 [cs.CL] 24 May 2019'],
    ['bidirectional', 'representations', 'pre-training', 'fine-tuning', 'left-to-right', 'state-of-the-art', 'unidirectional', 'architectures', 'downstream', 'pre-trained', 'outperforming']],
]) {
  console.log(`\n--- ${name}`);
  const file = path.join(FIXTURES, name);
  if (!fs.existsSync(file)) await arxivPdf(name === 'a.pdf' ? '1706.03762' : '1810.04805');
  const res = await pdfText(file);
  fs.writeFileSync(path.join(DIR, `${name}.txt`), res.text);
  const { text } = res;
  check(`${name}: page count`, res.pages === pages && res.truncated === false, `${res.pages} pages, ${text.length} characters`);
  const markers = [...text.matchAll(/^--- Page (\d+) ---$/gm)].map((m) => Number(m[1]));
  check(`${name}: a marker for every page, in order`, markers.join() === Array.from({ length: pages }, (_, i) => i + 1).join() && text.startsWith('--- Page 1 ---\n'));
  const lostPhrases = phrases.filter((p) => !text.includes(p));
  check(`${name}: known phrases`, !lostPhrases.length, lostPhrases.join(' / '));
  const lostWords = words.filter((w) => !new RegExp(`(?<![\\p{L}-])${w}(?![\\p{L}])`, 'iu').test(text));
  check(`${name}: words broken at a line end are whole again`, !lostWords.length, lostWords.join(', '));
  const cut = text.match(/\p{Ll}{2}-\n\p{Ll}{2}/gu) || [];
  const loose = text.match(/\p{Ll}{3}- \p{Ll}{3}/gu) || [];
  check(`${name}: no hyphen put into a word that has none`, !/outper-forming|trans-form|represen-tation|atten-tion|architec-ture/i.test(text));
  check(`${name}: no hyphen left hanging at a line end`, cut.length === 0 && loose.length <= 2, `${cut.length} at line ends, ${loose.length} followed by a space ${loose.slice(0, 3).join(' ')}`);
  const paras = text.split('\n\n');
  const longest = Math.max(...text.split('\n').map((l) => l.length));
  check(`${name}: lines are joined into paragraphs, paragraphs are apart`, paras.length > pages * 6 && longest > 600 && longest < 6000, `${paras.length} blocks, longest line ${longest}`);
  check(`${name}: white space is tidy`, !/\n{3,}/.test(text) && !/[ \t]+$/m.test(text) && !/ {2,}/.test(text));
  if (name === 'a.pdf') {
    check('a.pdf: a heading, its paragraph and the next one', text.includes('--- Page 2 ---\n1 Introduction\n\nRecurrent neural networks, long short-term memory [13] and gated recurrent [7] neural networks in particular, have been firmly established as state of the art approaches in sequence modeling and')
      && text.includes('encoder-decoder architectures [38, 24, 15].\n\nRecurrent models typically factor computation along the symbol positions'));
    check('a.pdf: a formula with a fraction stays on its line', text.includes('\nAttention(Q, K, V ) = softmax( QKT √dk )V (1)\n'));
    check('a.pdf: table rows stay rows', text.includes('\nGNMT + RL [38] 24.6 39.92 2.3 · 1019 1.4 · 1020\nConvS2S [9] 25.16 40.46 9.6 · 1018 1.5 · 1020\n'));
    check('a.pdf: one reference, one paragraph', text.includes('\n\n[6] Francois Chollet. Xception: Deep learning with depthwise separable convolutions. arXiv preprint arXiv:1610.02357, 2016.\n\n[7] Junyoung Chung'));
    check('a.pdf: a web address broken at a line end is whole', text.includes('https://github.com/tensorflow/tensor2tensor.'));
    check('a.pdf: the words of a figure are one line, not one each', text.includes('It is in this spirit that a majority of American governments have passed new laws since 2009'));
  } else {
    check('b.pdf: two columns read one after the other', text.includes('There are two existing strategies for applying pre-trained language representations to downstream tasks: feature-based and fine-tuning.')
      && text.indexOf('1 Introduction') < text.indexOf('We argue that current techniques restrict') && text.indexOf('We argue that current techniques restrict') < text.indexOf('2 Related Work'));
    check('b.pdf: a paragraph carries on in the next column', text.includes('improvements over embeddings learned from scratch (Turian et al., 2010).'));
    check('b.pdf: headings stand alone', text.includes('\n\n2.1 Unsupervised Feature-based Approaches\n\nLearning widely applicable representations of words'));
  }
}

// A paper too long to hand over whole stops at the end of a page and says what is missing.
{
  console.log('\n--- limits');
  const limited = (opts) => page.evaluate(async (url, o) => window.pt.pdfBytesToText(await (await fetch(url)).arrayBuffer(), o), pdfUrl(path.join(FIXTURES, 'a.pdf')), opts);
  let r = await limited({ maxChars: 10000 });
  let shown = [...r.text.matchAll(/^--- Page (\d+) ---$/gm)].length;
  check('a PDF over the size limit is cut between pages', r.truncated && r.pages === 15 && shown >= 2 && shown < 15 && r.text.length <= 10200
    && r.text.endsWith(`\n\n[Pages ${shown + 1}–15 were omitted here: the paper is too long to include in full.]`), `${shown} pages, ${r.text.length} characters; ends ${JSON.stringify(r.text.slice(-90))}`);
  r = await limited({ maxPages: 14 });
  shown = [...r.text.matchAll(/^--- Page (\d+) ---$/gm)].length;
  check('a PDF over the page limit stops there', r.truncated && shown === 14 && r.text.endsWith('\n\n[Page 15 was omitted here: the paper is too long to include in full.]'));
  r = await limited({ maxChars: 500 });
  check('even one page too many is cut, at a line end', r.truncated && r.text.length < 700 && r.text.startsWith('--- Page 1 ---\n') && /\n\n\[Pages 2–15 were omitted/.test(r.text));
}

// --- paperText: which source, and what happens when one fails -----------------------------------------
{
  console.log('\n--- paperText');
  console.log('(the two "Failed to load resource" lines below are the test: arXiv answering 404, and a dead network)');
  const aUrl = pdfUrl(path.join(FIXTURES, 'a.pdf'));
  /** Runs paperText in the page; `how` says where PDF bytes come from. */
  const run = (paper, how = {}) => page.evaluate(async (p, opts) => {
    const options = {};
    let reads = 0;
    if (opts.pdf) options.readPdf = async () => { reads++; return (await fetch(opts.pdf)).arrayBuffer(); };
    let ctl;
    if (opts.abort) { ctl = new AbortController(); options.signal = ctl.signal; if (opts.abort === 'before') ctl.abort(); }
    try {
      const r = await window.pt.paperText(p, options);
      return { ...r, text: undefined, head: r.text.slice(0, 60), tail: r.text.slice(-160), length: r.text.length, reads };
    } catch (e) {
      return { error: e.name, message: e.message, reads };
    }
  }, paper, how);

  arxivAsked.length = 0;
  let r = await run({ id: 'p1', title: 'Attention Is All You Need', arxivId: '1706.03762', pages: 15, fileName: 'a.pdf' }, { pdf: aUrl });
  check('an arXiv paper is read from arXiv\'s HTML', r.source === 'arxiv-html' && r.head.startsWith('# Attention Is All You Need') && r.reads === 0, JSON.stringify({ source: r.source, chars: r.chars, error: r.error, message: r.message }));
  // (Asked live, the page may be a newer rendition than the cached one: sizes may differ a little.)
  const cached = (markdown['1706.03762'] || '').length;
  check('it reports its size', r.chars === r.length && (LIVE ? Math.abs(r.chars - cached) < cached * 0.05 : r.chars === cached) && r.truncated === false && r.pages === 15, `${r.chars} characters${LIVE ? ', fetched from arxiv.org by the page' : ''}`);
  check('the page asked arxiv.org once', arxivAsked.join() === '1706.03762', arxivAsked.join());

  r = await run({ id: 'p2', title: 'No such paper', arxivId: '0000.00000', fileName: 'a.pdf' }, { pdf: aUrl });
  check('no HTML on arXiv (404): the PDF is read instead', r.source === 'pdf' && r.pages === 15 && r.head.startsWith('--- Page 1 ---') && r.reads === 1 && r.chars === r.length, JSON.stringify({ source: r.source, error: r.error, message: r.message }));

  arxivAnswers.set('9999.99999', 'offline');
  r = await run({ id: 'p3', title: 'Offline', arxivId: '9999.99999', fileName: 'a.pdf' }, { pdf: aUrl });
  check('arxiv.org unreachable: the PDF is read instead', r.source === 'pdf' && r.pages === 15 && r.reads === 1, JSON.stringify({ source: r.source, error: r.error, message: r.message }));

  arxivAnswers.set('1111.11111', '<html><body><article class="ltx_document"><h1 class="ltx_title ltx_title_document">Stub</h1><p class="ltx_p">See pages 1-last of main.pdf</p></article></body></html>');
  r = await run({ id: 'p4', title: 'Stub', arxivId: '1111.11111', fileName: 'a.pdf' }, { pdf: aUrl });
  check('an HTML page that is only a stub: the PDF is read instead', r.source === 'pdf' && r.reads === 1);

  r = await run({ id: 'p5', title: 'Attention Is All You Need', arxivId: '1706.03762', pages: 400, fileName: 'a.pdf' }, { pdf: aUrl });
  check('HTML far too short for the paper\'s page count: the PDF is read instead', r.source === 'pdf' && r.reads === 1);
  check('asking again about the same paper does not ask arxiv.org again', arxivAsked.filter((id) => id === '1706.03762').length === 1, arxivAsked.join(' '));

  r = await run({ id: 'p6', title: 'No arXiv id', arxivId: '', fileName: 'a.pdf' }, { pdf: aUrl });
  check('a paper that is not on arXiv is read from its PDF', r.source === 'pdf' && r.tail.includes('The heads clearly learned to perform different tasks.'));

  // Without the seam the bytes come from the papers folder, which this fresh profile lacks.
  r = await run({ id: 'p7', title: 'No such paper', arxivId: '0000.00000', fileName: 'nope.pdf', fileLoc: 'folder' });
  check('the PDF path\'s own error comes through, not a network error', r.error === 'NeedsAccessError', `${r.error}: ${r.message}`);
  r = await run({ id: 'p8', title: 'Staged but gone', arxivId: '0000.00000', fileName: 'nope.pdf', fileLoc: 'staged' });
  check('a missing file is reported as such', r.error === 'MissingFileError', `${r.error}: ${r.message}`);

  r = await run({ id: 'p9', title: 'Given up', arxivId: '1706.03762', fileName: 'a.pdf' }, { pdf: aUrl, abort: 'before' });
  check('a cancelled request stays cancelled: no fallback to the PDF', r.error === 'AbortError' && r.reads === 0, `${r.error}: ${r.message}`);

  // The stub that arXiv really serves for the Adam paper.
  const adamHtml = await arxivHtml('1412.6980');
  if (adamHtml) {
    arxivAnswers.set('1412.6980', adamHtml);
    const stub = await toMarkdown(adamHtml);
    fs.writeFileSync(path.join(DIR, '1412.6980.md'), stub);
    const adamPdf = await arxivPdf('1412.6980');
    r = await run({ id: 'p10', title: 'Adam', arxivId: '1412.6980', fileName: 'adam.pdf' }, { pdf: pdfUrl(adamPdf) });
    check('1412.6980: arXiv\'s HTML is a one-line stub, so the PDF is used', stub.length < 2000 && r.source === 'pdf' && r.pages === 15, `HTML gives ${stub.length} characters; PDF ${r.pages} pages, ${r.chars} characters`);
    const adam = await pdfText(adamPdf);
    fs.writeFileSync(path.join(DIR, '1412.6980.pdf.txt'), adam.text);
    check('1412.6980: the algorithm is in the PDF text', adam.text.includes('Adam: A Method for Stochastic Optimization'.toUpperCase()) || /Algorithm 1: Adam/.test(adam.text), adam.text.slice(15, 75).replace(/\n/g, ' | '));
    sizes.push({ id: '1412.6980', html: adamHtml.length, md: stub.length, pdf: adam.text.length, pages: adam.pages });
  }

  // A paper too long to hand over whole: cut where a section ends, and say so.
  const section = (n) => `<section class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">${n} </span>Part ${n}</h2>${`<div class="ltx_para"><p class="ltx_p">${`Sentence ${n} of a very long paper. `.repeat(40)}</p></div>`.repeat(4)}</section>`;
  arxivAnswers.set('2222.22222', `<html><body><article class="ltx_document"><h1 class="ltx_title ltx_title_document">Long</h1>${Array.from({ length: 420 }, (_, i) => section(i + 1)).join('')}</article></body></html>`);
  r = await run({ id: 'p11', title: 'Long', arxivId: '2222.22222' });
  check('a very long paper is cut at a section boundary and says so', r.source === 'arxiv-html' && r.truncated === true && r.chars <= 1_500_200 && r.chars > 1_400_000
    && /Sentence (\d+) of a very long paper\.\n\n\[The rest of the paper was omitted here[^\n]*\]$/.test(r.tail), `${r.chars} characters; ends: ${JSON.stringify((r.tail || '').slice(-110))}`);
}

// --- summary ----------------------------------------------------------------------------------------------
console.log('\nsizes in characters');
console.log('  paper         HTML page   Markdown   PDF text   pages');
for (const s of sizes) console.log(`  ${s.id.padEnd(12)} ${String(s.html).padStart(10)} ${String(s.md).padStart(10)} ${String(s.pdf).padStart(10)} ${String(s.pages).padStart(7)}`);
console.log(`\nconverted texts: ${DIR}`);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
server.close();
await browser.close();
process.exit(failures ? 1 : 0);
