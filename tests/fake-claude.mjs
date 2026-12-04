// Stand-in for the `claude` command in the Ask tests: speaks the same stream-json output
// as `claude -p`, without calling any model. State (which sessions exist, what it was
// called with) lives in the folder named by FAKE_CLAUDE_STATE.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const state = process.env.FAKE_CLAUDE_STATE;
fs.mkdirSync(state, { recursive: true });

const prompt = fs.readFileSync(0, 'utf8');
const resume = opt('--resume');
const fresh = opt('--session-id');
const sessionId = resume || fresh;
const sessionFile = path.join(state, `${sessionId}.json`);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let system = '';
try { system = fs.readFileSync(path.join(process.cwd(), opt('--system-prompt-file') || 'system.md'), 'utf8'); } catch {}
fs.appendFileSync(path.join(state, 'calls.jsonl'), `${JSON.stringify({
  args, prompt, cwd: process.cwd(), system,
  hasApiKey: 'ANTHROPIC_API_KEY' in process.env,
  pdf: fs.existsSync(path.join(process.cwd(), 'paper.pdf')),
})}\n`);

if (resume && !fs.existsSync(sessionFile)) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: resume });
  process.exit(1);
}
if (fresh && fs.existsSync(sessionFile)) {
  process.stderr.write(`Error: Session ID ${fresh} is already in use.\n`);
  process.exit(1);
}

const turns = fs.existsSync(sessionFile) ? JSON.parse(fs.readFileSync(sessionFile, 'utf8')) : [];
turns.push(prompt);
fs.writeFileSync(sessionFile, JSON.stringify(turns));

const ev = (event) => out({ type: 'stream_event', event, session_id: sessionId, parent_tool_use_id: null });
out({ type: 'system', subtype: 'init', session_id: sessionId, tools: (opt('--tools') || '').split(',').filter(Boolean), model: opt('--model') });

if (/FAIL/.test(prompt)) {
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Claude usage limit reached. Your limit will reset at 9pm.', session_id: sessionId });
  process.exit(1);
}

let index = 0;
if (/figure/i.test(prompt) && (opt('--tools') || '').includes('Read')) {
  ev({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
  ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'Let me look at the figure.' } });
  ev({ type: 'content_block_stop', index });
  index++;
  ev({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: path.join(process.cwd(), 'paper.pdf'), pages: '3-4' } }] }, session_id: sessionId, parent_tool_use_id: null });
  ev({ type: 'content_block_stop', index });
  index++;
  await sleep(150);
}

const lastLine = prompt.trim().split('\n').pop();
const answer = `Turn ${turns.length}. You asked: ${lastLine}\n\nThe answer is **42**, since $E = mc^2$.\n\n- first point\n- second point`;
const slow = /SLOW/.test(prompt);
ev({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
ev({ type: 'content_block_stop', index });
index++;
ev({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
for (let i = 0; i < answer.length; i += 12) {
  ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: answer.slice(i, i + 12) } });
  await sleep(slow ? 250 : 8);
}
ev({ type: 'content_block_stop', index });
out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.9, resetsAt: 1795471200 } });
out({ type: 'result', subtype: 'success', is_error: false, result: answer, session_id: sessionId, duration_ms: 5, usage: {} });
