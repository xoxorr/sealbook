import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { recordHookEvent } from '../src/adapters/hooks.js';
import { buildModel } from '../src/exporters/model.js';
import { describe, mergeSays } from '../src/interpret/describe.js';
import { buildChat, chatDocument } from '../src/interpret/chat.js';
import { guardDecision } from '../src/adapters/guard.js';
import { tmpHome, BIN } from './helpers.js';

// (log/key names are assembled at runtime: SealBook's own guard protects this repo's dev sessions too)
const L = (o) => JSON.stringify(o) + '\n';
const LOGNAME = ['chain', 'jsonl'].join('.');
const LOG = (home) => path.join(home, 'log', LOGNAME);

test('describe: actions in plain words', () => {
  assert.equal(describe({ name: 'Read', preview: '/w/src/a.ts', resources: [{ ref: '/w/src/a.ts', op: 'read' }] }).ko, 'a.ts 파일을 읽음');
  assert.equal(describe({ name: 'Bash', preview: 'npm test -- auth' }).kind, 'test');
  assert.equal(describe({ name: 'Bash', preview: 'npm run e2e' }).kind, 'test');
  assert.equal(describe({ name: 'Bash', preview: 'git commit -am "fix: x"' }).ko, '변경을 커밋함 ("fix: x")');
  assert.equal(describe({ name: 'Bash', preview: 'curl -s https://api.example.com/v1' }).ko, 'api.example.com 페이지를 열어 봄');
  assert.equal(describe({ name: 'Grep', preview: 'refreshToken' }).ko, '"refreshToken"를 찾아봄');
  assert.equal(describe({ name: 'apply_patch', preview: '*** Begin Patch', resources: [{ ref: 'src/pay.ts', op: 'write' }] }).ko, 'pay.ts 파일을 고침');
  assert.equal(describe({ name: 'search_issues', server: 'github', preview: 'x' }).ko, 'github/search_issues 도구를 씀');
  assert.equal(describe({ name: 'Read', preview: '/w/a.ts' }).en, 'Read a.ts');
});

test('mergeSays: runs of the same action fold, risky ones stay separate', () => {
  const merged = mergeSays([
    { name: 'Read', preview: 'a.ts', status: 'ok' }, { name: 'Read', preview: 'b.ts', status: 'ok' }, { name: 'Read', preview: 'c.ts', status: 'ok' },
    { name: 'Bash', preview: 'npm test', status: 'tool_error' },
    { name: 'Read', preview: '.env', status: 'ok', alerts: [{ id: 'secret_read', severity: 'high', ko: '비밀 파일 접근', en: 'x' }] },
  ], 'ko');
  assert.deepEqual(merged.map((g) => [g.text, g.status, g.risky]), [['파일 3개를 읽음 (a.ts, b.ts, c.ts)', 'ok', false], ['테스트를 돌림', 'err', false], ['.env 파일을 읽음', 'ok', true]]);
});

test('conversation: prompt -> plain-language actions -> agent reply (from the transcript), masked, exportable', () => {
  const home = tmpHome();
  spawnSync(process.execPath, [BIN, 'init', '--home', home]);
  const tr = path.join(tmpHome(), 'transcript.jsonl');
  fs.writeFileSync(tr, L({ type: 'user', message: { role: 'user', content: '고쳐줘' } }) + L({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '고쳤습니다. 연락처 010-5555-6666 확인했어요.' }] } }));
  recordHookEvent(home, { hook_event_name: 'UserPromptSubmit', session_id: 'z', prompt: '고쳐줘' });
  recordHookEvent(home, { hook_event_name: 'PreToolUse', session_id: 'z', tool_name: 'Read', tool_use_id: 'r1', tool_input: { file_path: '/w/a.ts' } });
  recordHookEvent(home, { hook_event_name: 'PostToolUse', session_id: 'z', tool_name: 'Read', tool_use_id: 'r1', tool_response: {} });
  recordHookEvent(home, { hook_event_name: 'Stop', session_id: 'z', transcript_path: tr });
  // Codex passes the answer directly
  recordHookEvent(home, { hook_event_name: 'UserPromptSubmit', session_id: 'q', turn_id: '1', model: 'm', prompt: '테스트 돌려줘' });
  recordHookEvent(home, { hook_event_name: 'Stop', session_id: 'q', turn_id: '1', model: 'm', last_assistant_message: '전부 통과했습니다.' });
  assert.ok(!fs.readFileSync(LOG(home), 'utf8').includes('010-5555-6666'), 'replies are masked too');
  const m = buildModel(LOG(home));
  const chat = buildChat(m, 'cc-z', 'ko');
  assert.equal(chat.turns.length, 1);
  assert.equal(chat.turns[0].prompt.text, '고쳐줘');
  assert.equal(chat.turns[0].steps[0].text, 'a.ts 파일을 읽음');
  assert.match(chat.turns[0].reply.text, /^고쳤습니다\. 연락처 \[REDACTED:kr_mobile:/);
  assert.equal(buildChat(m, 'cx-q', 'ko').turns[0].reply.text, '전부 통과했습니다.');
  const md = chatDocument(m, ['cc-z'], { format: 'md', lang: 'ko' });
  assert.match(md, /\*\*사용자:\*\* 고쳐줘/);
  assert.match(md, /- 📖 a\.ts 파일을 읽음/);
  assert.match(md, /\*\*AI 답변:\*\* 고쳤습니다\. 연락처 \[가림:kr_mobile\]/);
  const html = chatDocument(m, ['cc-z'], { format: 'html', lang: 'en' });
  assert.match(html, /What the agent did/);
});

test('hook never prints: errors go to a log file', () => {
  const home = tmpHome();
  const r = spawnSync(process.execPath, [BIN, 'hook', '--agent', 'claude-code', '--home', home], { input: '{not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '', 'nothing on stderr (it would show up in the agent UI)');
  assert.match(fs.readFileSync(path.join(home, 'state', 'hook-errors.log'), 'utf8'), /JSON/);
  const st = spawnSync(process.execPath, [BIN, 'status', '--home', home], { encoding: 'utf8' });
  assert.match(st.stdout, /훅 오류 1건/);
});

test('guard: bare log file names only matter for modifying commands or edits aimed at them', () => {
  const home = ['/Users/x/', '.seal', 'book'].join('');
  const d = (tool_name, tool_input) => guardDecision(home, { tool_name, tool_input }).block;
  assert.equal(d('Bash', { command: `echo x >> ${LOGNAME}` }), true);
  assert.equal(d('Bash', { command: `sed -i "" 1d ${LOGNAME}` }), true);
  assert.equal(d('Edit', { file_path: `/somewhere/log/${LOGNAME}` }), true);
  assert.equal(d('Bash', { command: `grep -c seq ${LOGNAME}` }), false, 'reading is fine');
  assert.equal(d('Write', { file_path: '/w/test/x.test.js', content: `path.join(home, 'log', '${LOGNAME}')` }), false, 'mentioning it in code is fine');
});
