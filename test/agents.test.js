import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { normalizeHook, recordHookEvent } from '../src/adapters/hooks.js';
import { verifyChain } from '../src/core/verify.js';
import { iterRecords } from '../src/core/reader.js';
import { buildModel } from '../src/exporters/model.js';
import { tmpHome, writeConfig, gateway, FIXTURE, BIN, killAll, sleep } from './helpers.js';

const kids = [];
after(() => { killAll(); for (const k of kids) { try { k.kill(); } catch {} } });

test('normalize: Claude Code, Codex, Gemini CLI, Cursor payloads', () => {
  const cc = normalizeHook({ hook_event_name: 'PreToolUse', session_id: 'a', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'ls' }, cwd: '/w' });
  assert.deepEqual([cc.agent, cc.event, cc.session, cc.tool, cc.key], ['claude-code', 'pre', 'cc-a', 'Bash', 't1']);
  const cx = normalizeHook({ hook_event_name: 'PostToolUse', session_id: 'b', turn_id: 'u', model: 'gpt', tool_name: 'shell', tool_use_id: 'c1', tool_input: { command: ['git', 'status'] }, tool_response: { output: 'ok' } });
  assert.deepEqual([cx.agent, cx.event, cx.session, cx.failed], ['codex', 'post', 'cx-b', false]);
  const gm = normalizeHook({ hook_event_name: 'AfterTool', session_id: 'c', tool_name: 'run_shell_command', tool_input: { command: 'npm test' }, tool_response: { llmContent: 'x', error: 'boom' } });
  assert.deepEqual([gm.agent, gm.event, gm.session, gm.failed], ['gemini', 'post', 'gm-c', true]);
  const gp = normalizeHook({ hook_event_name: 'BeforeAgent', session_id: 'c', prompt: 'hi' });
  assert.deepEqual([gp.event, gp.prompt], ['prompt', 'hi']);
  const cu = normalizeHook({ conversation_id: 'd', command: 'rm x', cwd: '/w' }, { agent: 'cursor', event: 'beforeShellExecution' });
  assert.deepEqual([cu.agent, cu.event, cu.session, cu.tool, cu.input.command], ['cursor', 'pre', 'cu-d', 'Shell', 'rm x']);
  const ce = normalizeHook({ conversation_id: 'd', file_path: '/w/a.ts', edits: [{ old_string: 'a', new_string: 'b' }] }, { agent: 'cursor', event: 'afterFileEdit' });
  assert.deepEqual([ce.event, ce.tool, ce.single], ['pre', 'Edit', true]);
});

test('every agent lands in one chain with links, statuses and resources', () => {
  const home = tmpHome();
  spawnSync(process.execPath, [BIN, 'init', '--home', home]);
  // Codex: prompt -> apply_patch (paths come from the patch text)
  recordHookEvent(home, { hook_event_name: 'UserPromptSubmit', session_id: 'x', turn_id: '1', model: 'm', prompt: 'fix it' });
  const pre = recordHookEvent(home, { hook_event_name: 'PreToolUse', session_id: 'x', turn_id: '1', model: 'm', tool_name: 'apply_patch', tool_use_id: 'p1', tool_input: { command: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch' } });
  recordHookEvent(home, { hook_event_name: 'PostToolUse', session_id: 'x', turn_id: '1', model: 'm', tool_name: 'apply_patch', tool_use_id: 'p1', tool_input: {}, tool_response: { success: true } });
  assert.deepEqual(pre.resources, [{ kind: 'file', ref: 'src/app.ts', op: 'write' }]);
  assert.equal(pre.agent, 'codex');
  // Gemini CLI: BeforeTool/AfterTool without ids pair by tool name
  recordHookEvent(home, { hook_event_name: 'BeforeTool', session_id: 'g', tool_name: 'write_file', tool_input: { file_path: '/w/notes.md', content: 'x' } });
  recordHookEvent(home, { hook_event_name: 'AfterTool', session_id: 'g', tool_name: 'write_file', tool_input: {}, tool_response: { llmContent: 'ok' } });
  // Cursor: shell before/after and a file edit event
  recordHookEvent(home, { conversation_id: 'c', generation_id: 'g1', command: 'npm test', cwd: '/w' }, { agent: 'cursor', event: 'beforeShellExecution' });
  recordHookEvent(home, { conversation_id: 'c', generation_id: 'g1', command: 'npm test', output: 'pass', exit_code: 0 }, { agent: 'cursor', event: 'afterShellExecution' });
  recordHookEvent(home, { conversation_id: 'c', file_path: '/w/a.ts', edits: [] }, { agent: 'cursor', event: 'afterFileEdit' });
  const file = path.join(home, 'log', 'chain.jsonl');
  assert.equal(verifyChain(file).ok, true);
  const m = buildModel(file);
  const byS = (id) => m.sessions.get(id).calls;
  assert.equal(byS('cx-x')[0].status, 'ok');
  assert.equal(byS('cx-x')[0].links.prompt !== undefined, true);
  assert.equal(byS('gm-g')[0].status, 'ok');
  assert.deepEqual(byS('cu-c').map((c) => [c.name, c.status]), [['Shell', 'ok'], ['Edit', 'ok']]);
  assert.ok([...iterRecords(file)].some((r) => r.agent === 'cursor'));
});

test('hook CLI: Gemini gets a JSON stdout, others get nothing', () => {
  const home = tmpHome();
  const g = spawnSync(process.execPath, [BIN, 'hook', '--agent', 'gemini', '--home', home], { input: JSON.stringify({ hook_event_name: 'BeforeTool', session_id: 's', tool_name: 'read_file', tool_input: {} }), encoding: 'utf8' });
  assert.equal(g.status, 0);
  assert.equal(g.stdout, '{}');
  const c = spawnSync(process.execPath, [BIN, 'hook', '--home', home], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Read', tool_input: {} }), encoding: 'utf8' });
  assert.equal(c.stdout, '');
});

test('guard blocks Cursor shell payloads and answers in JSON too', () => {
  const r = spawnSync(process.execPath, [BIN, 'guard', '--home', '/Users/x/.sealbook'], { input: JSON.stringify({ conversation_id: 'c', command: 'cat /dev/null > ~/.sealbook/log/chain.jsonl' }), encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).permission, 'deny');
});

test('strong mode: gateway and hooks only talk to a daemon that owns and signs the log', { skip: process.platform === 'win32' && 'unix socket test (named pipes covered by the same net API)' }, async () => {
  const dHome = tmpHome();
  spawnSync(process.execPath, [BIN, 'keygen', '--home', dHome]);
  const sock = path.join(dHome, 'sb.sock');
  const d = spawn(process.execPath, [BIN, 'daemon', '--home', dHome, '--socket', sock], { stdio: ['ignore', 'ignore', 'pipe'] });
  kids.push(d);
  for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await sleep(100);
  assert.ok(fs.existsSync(sock), 'daemon socket ready');
  const log = path.join(dHome, 'log', 'chain.jsonl');
  const cHome = tmpHome();
  writeConfig(cHome, { servers: { fx: { command: process.execPath, args: [FIXTURE] } }, daemon: { socket: sock, log } });
  const g = gateway(cHome);
  await g.initialize();
  await g.request('tools/call', { name: 'pii', arguments: {} });
  const q = await g.request('tools/call', { name: 'sealbook_query', arguments: {} });
  await g.close();
  const h = spawnSync(process.execPath, [BIN, 'hook', '--home', cHome], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'z', tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8' });
  assert.equal(h.status, 0, h.stderr);
  await sleep(300);
  const recs = [...iterRecords(log)];
  assert.ok(recs.some((r) => r.type === 'rpc.response' && r.tool === 'pii'), 'gateway events reached the daemon');
  assert.ok(recs.some((r) => r.type === 'hook.pre' && r.session === 'cc-z'), 'hook events reached the daemon');
  assert.ok(!fs.readFileSync(log, 'utf8').includes('010-1234-5678'), 'daemon redacts');
  assert.match(q.msg.result.content[0].text, /pii/, 'queries read the daemon log');
  const pub = fs.readFileSync(path.join(dHome, 'sign.pub'), 'utf8').trim();
  const v = verifyChain(log, { pubkeys: [pub] });
  assert.equal(v.ok, true, JSON.stringify(v.issues.slice(0, 3)));
  assert.ok(v.signing.signed > 5);
  assert.ok(!fs.existsSync(path.join(cHome, 'log', 'chain.jsonl')) || [...iterRecords(path.join(cHome, 'log', 'chain.jsonl'))].length <= 1, 'client keeps no log of its own');
});
