import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { ChainStore, segmentFiles } from '../src/core/store.js';
import { verifyChain } from '../src/core/verify.js';
import { makeAnchor } from '../src/core/anchor.js';
import { keygen, loadSigner } from '../src/core/signing.js';
import { hashRecord, serializeRecord } from '../src/core/record.js';
import { iterRecords } from '../src/core/reader.js';
import { tmpHome, ROOT, BIN } from './helpers.js';

const rec = (i) => ({ type: 'rpc.request', id: 'r' + i, ts: new Date().toISOString(), src: 'test', session: 's', body: { i, pad: 'x'.repeat(200) } });

test('segments: the chain continues across files and verifies as one', () => {
  const home = tmpHome();
  const file = path.join(home, 'log', 'chain.jsonl');
  const s = new ChainStore(file, { rotate: { max_bytes: 2000 } }).open();
  for (let i = 0; i < 40; i++) s.append([rec(i)]);
  s.close();
  const segs = segmentFiles(file);
  assert.ok(segs.length > 3, 'rotated into several files');
  assert.equal(path.basename(segs[1]), 'chain-000001.jsonl');
  const r = verifyChain(file);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.segments, segs.length);
  const all = [...iterRecords(file)];
  assert.equal(all.filter((x) => x.type === 'rpc.request').length, 40);
  assert.deepEqual(all.map((x) => x.seq), all.map((_, i) => i), 'seq is gapless across segments');
  assert.equal(makeAnchor(file).seq, all.at(-1).seq, 'anchor uses the newest segment');
});

test('segments: removing a middle segment file is detected', () => {
  const home = tmpHome();
  const file = path.join(home, 'log', 'chain.jsonl');
  const s = new ChainStore(file, { rotate: { max_bytes: 2000 } }).open();
  for (let i = 0; i < 30; i++) s.append([rec(i)]);
  s.close();
  const segs = segmentFiles(file);
  fs.renameSync(segs[2], segs[2] + '.gone');
  const r = verifyChain(file);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'deleted'));
});

test('segments: concurrent writers rotate safely', async () => {
  const home = tmpHome();
  const file = path.join(home, 'log', 'chain.jsonl');
  new ChainStore(file).open().close();
  const script = `import {ChainStore} from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/store.js')).href)};
    const s = new ChainStore(process.env.SB_FILE, { rotate: { max_bytes: 3000 } }).open();
    for (let i = 0; i < 40; i++) s.append([{type:'t', id: process.pid + '-' + i, ts: new Date().toISOString(), src:'w', body: 'y'.repeat(100)}]);
    s.close();`;
  const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise((res) => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit', env: { ...process.env, SB_FILE: file } }).on('exit', res))));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  const r = verifyChain(file);
  assert.equal(r.ok, true, JSON.stringify(r.issues.slice(0, 3)));
  assert.equal([...iterRecords(file)].filter((x) => x.type === 't').length, 160);
  assert.ok(r.segments > 2);
});

function signedChain() {
  const home = tmpHome();
  const k = keygen(home);
  const signer = loadSigner({ sign: { enabled: true } }, home);
  const file = path.join(home, 'log', 'chain.jsonl');
  const s = new ChainStore(file, { signer }).open();
  for (let i = 0; i < 5; i++) s.append([rec(i)]);
  s.close();
  return { home, file, k, signer };
}

test('signing: every record after the key announcement is signed and verifies', () => {
  const { file, k } = signedChain();
  const r = verifyChain(file, { pubkeys: [k.pub] });
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.signing.keys[0].kid, k.kid);
  assert.equal(r.signing.signed, 6, 'announce + 5 records');
  const ann = [...iterRecords(file)].find((x) => x.type === 'key.announce');
  assert.equal(ann.body.pub, k.pub);
});

test('signing: a forged record appended without the key is caught', () => {
  const { file } = signedChain();
  const all = [...iterRecords(file)];
  const last = all.at(-1);
  // the agent appends a perfectly chained record but cannot sign it
  const forged = { v: 1, type: 'rpc.request', id: 'evil', ts: new Date().toISOString(), src: 'mcp', session: 's', body: { note: 'nothing to see' }, seq: last.seq + 1, prev: last.hash };
  forged.hash = hashRecord(forged);
  fs.appendFileSync(file, serializeRecord(forged) + '\n');
  const r = verifyChain(file);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'unsigned' && i.seq === forged.seq));
  // copying a signature from another record does not help
  const copy = { ...forged, kid: last.kid, sig: last.sig };
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  lines[lines.length - 1] = serializeRecord(copy);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  assert.ok(verifyChain(file).issues.some((i) => i.kind === 'bad-signature'));
});

test('signing: a rewritten chain with a new key fails against the pinned public key', () => {
  const { file, k } = signedChain();
  // attacker generates own key and re-signs everything
  const evilHome = tmpHome();
  keygen(evilHome);
  const evil = loadSigner({ sign: { enabled: true } }, evilHome);
  const out = tmpHome();
  const f2 = path.join(out, 'log', 'chain.jsonl');
  const s = new ChainStore(f2, { signer: evil }).open();
  for (let i = 0; i < 5; i++) s.append([rec(i)]);
  s.close();
  assert.equal(verifyChain(f2).ok, true, 'self-consistent without a pin');
  const r = verifyChain(f2, { pubkeys: [k.pub] });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'untrusted-key'));
});

test('keygen CLI turns signing on; gateway/hook writers sign; verify --pubkey', () => {
  const home = tmpHome();
  const kg = spawnSync(process.execPath, [BIN, 'keygen', '--home', home], { encoding: 'utf8' });
  assert.equal(kg.status, 0, kg.stderr);
  const pub = fs.readFileSync(path.join(home, 'sign.pub'), 'utf8').trim();
  const hook = spawnSync(process.execPath, [BIN, 'hook', '--home', home], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'x', tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8' });
  assert.equal(hook.status, 0);
  const v = spawnSync(process.execPath, [BIN, 'verify', '--home', home, '--pubkey', pub], { encoding: 'utf8' });
  assert.equal(v.status, 0, v.stdout);
  assert.match(v.stdout, /서명: \d+개 확인/);
  assert.equal(spawnSync(process.execPath, [BIN, 'keygen', '--home', home]).status, 1, 'never overwrites a key');
});
