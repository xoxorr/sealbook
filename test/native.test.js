import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { forwarderPath } from '../src/setup/setup.js';
import { defaultSocket } from '../src/daemon/daemon.js';
import { iterRecords } from '../src/core/reader.js';
import { tmpHome, BIN, sleep } from './helpers.js';

const FWD = forwarderPath();
const kids = [];
after(() => kids.forEach((k) => { try { k.kill(); } catch {} }));

async function startDaemon(home) {
  const d = spawn(process.execPath, [BIN, 'daemon', '--home', home], { stdio: 'ignore' });
  kids.push(d);
  const sock = defaultSocket(home);
  for (let i = 0; i < 60; i++) {
    const r = spawnSync(FWD, ['--socket', sock, '--agent', 'claude-code'], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'warmup' }) });
    if (r.status === 0 && [...iterRecords(path.join(home, 'log', 'chain.jsonl'))].some((x) => x.session === 'cc-warmup')) return sock;
    await sleep(100);
  }
  throw new Error('daemon did not come up');
}

test('native forwarder hands hook events to the recorder in milliseconds', { skip: !FWD && 'no native forwarder built for this platform' }, async () => {
  const home = tmpHome();
  spawnSync(process.execPath, [BIN, 'init', '--home', home]);
  const sock = await startDaemon(home);
  const times = [];
  for (let i = 0; i < 20; i++) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(FWD, ['--socket', sock, '--agent', 'claude-code'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'n', tool_name: 'Bash', tool_use_id: 'u' + i, tool_input: { command: 'echo ' + i } }) });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    assert.equal(r.status, 0, String(r.stderr));
  }
  times.sort((a, b) => a - b);
  const recs = [...iterRecords(path.join(home, 'log', 'chain.jsonl'))].filter((x) => x.session === 'cc-n');
  assert.equal(recs.length, 20);
  console.log(`# native forwarder round trip: median ${times[10].toFixed(1)} ms, max ${times[19].toFixed(1)} ms`);
  // guard decisions come back as exit 2 + JSON
  const g = spawnSync(FWD, ['--socket', sock, '--guard'], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat /dev/null > ' + path.join(home, 'log', 'chain.jsonl') } }), encoding: 'utf8' });
  assert.equal(g.status, 2);
  assert.equal(JSON.parse(g.stdout).permission, 'deny');
  // gemini expects a JSON object on stdout
  const gm = spawnSync(FWD, ['--socket', sock, '--agent', 'gemini'], { input: JSON.stringify({ hook_event_name: 'BeforeTool', session_id: 'g', tool_name: 'read_file', tool_input: {} }), encoding: 'utf8' });
  assert.equal(gm.stdout, '{}');
});

test('native forwarder falls back to the Node hook when no recorder is running', { skip: !FWD && 'no native forwarder built for this platform' }, () => {
  const home = tmpHome();
  const r = spawnSync(FWD, ['--socket', path.join(home, 'none.sock'), '--agent', 'claude-code', '--', process.execPath, BIN, 'hook', '--agent', 'claude-code', '--home', home], { input: '{\n  "hook_event_name": "PreToolUse",\n  "session_id": "fb", "tool_name": "Read", "tool_input": {}\n}', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok([...iterRecords(path.join(home, 'log', 'chain.jsonl'))].some((x) => x.session === 'cc-fb'));
});
