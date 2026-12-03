import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { ChainStore } from '../src/core/store.js';
import { verifyChain } from '../src/core/verify.js';
import { makeAnchor, parseAnchors, anchorToTrailer } from '../src/core/anchor.js';
import { hashRecord, serializeRecord } from '../src/core/record.js';
import { canonicalize } from '../src/core/canonical.js';
import { tmpHome, ROOT } from './helpers.js';

function fresh(n = 10) {
  const file = path.join(tmpHome(), 'log', 'chain.jsonl');
  const s = new ChainStore(file).open();
  const recs = [];
  for (let i = 0; i < n; i++) recs.push({ type: 'rpc.request', id: 'r' + i, ts: new Date().toISOString(), src: 'test', session: 's1', body: { i, text: '기록 ' + i } });
  s.append(recs);
  s.close();
  return file;
}
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
const write = (f, ls) => fs.writeFileSync(f, ls.join('\n') + '\n');

test('canonical JSON follows RFC 8785 key order and number form', () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, 'x'], c: { z: 1.5e-7, y: 100 } }), '{"a":[true,null,"x"],"b":1,"c":{"y":100,"z":1.5e-7}}');
  assert.equal(canonicalize({ '€': 1, '\r': 2, ab: 3, a: 4 }), '{"\\r":2,"a":4,"ab":3,"€":1}');
});

test('clean chain verifies', () => {
  const f = fresh();
  const r = verifyChain(f);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.records, 11);
  assert.equal(r.head.seq, 10);
});

test('editing one record is detected (hash mismatch)', () => {
  const f = fresh();
  const ls = lines(f);
  ls[4] = ls[4].replace('기록 3', '기록 X');
  write(f, ls);
  const r = verifyChain(f);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'modified' && i.seq === 4));
});

test('editing a record and recomputing its hash breaks the next link', () => {
  const f = fresh();
  const ls = lines(f);
  const rec = JSON.parse(ls[4]);
  rec.body.text = 'forged';
  rec.hash = hashRecord(rec);
  ls[4] = serializeRecord(rec);
  write(f, ls);
  const r = verifyChain(f);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'broken-link' && i.seq === 5));
});

test('deleting a record is detected', () => {
  const f = fresh();
  const ls = lines(f);
  ls.splice(5, 1);
  write(f, ls);
  const r = verifyChain(f);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'deleted'));
});

test('swapping two records is detected', () => {
  const f = fresh();
  const ls = lines(f);
  [ls[3], ls[4]] = [ls[4], ls[3]];
  write(f, ls);
  const r = verifyChain(f);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'reordered' || i.kind === 'deleted'));
});

test('deleting the tail is only caught with an anchor', () => {
  const f = fresh();
  const anchor = makeAnchor(f);
  const ls = lines(f);
  write(f, ls.slice(0, -3));
  assert.equal(verifyChain(f).ok, true, 'truncation alone looks valid');
  const r = verifyChain(f, { anchors: [anchor] });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'anchor-missing'));
});

test('a fully rewritten, internally consistent file is caught by an anchor', () => {
  const f = fresh();
  const anchor = makeAnchor(f);
  const trailer = anchorToTrailer(anchor);
  // attacker rebuilds the whole chain with one edited record and fresh hashes
  const ls = lines(f).map((l) => JSON.parse(l));
  let prev = '0'.repeat(64);
  const forged = ls.map((r) => {
    if (r.seq === 4) r.body.text = 'forged';
    r.prev = prev;
    r.hash = hashRecord(r);
    prev = r.hash;
    return serializeRecord(r);
  });
  write(f, forged);
  assert.equal(verifyChain(f).ok, true, 'a perfect rewrite passes without anchors');
  const r = verifyChain(f, { anchors: parseAnchors(`commit abc\n\n    ${trailer}\n`) });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'anchor-mismatch'));
});

test('anchor of an untouched chain matches', () => {
  const f = fresh();
  const a = makeAnchor(f);
  const r = verifyChain(f, { anchors: [a] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.anchors, [{ seq: a.seq, ok: true }]);
});

test('torn final line (crash) is recovered without truncating and still verifies', () => {
  const f = fresh(3);
  fs.appendFileSync(f, '{"type":"rpc.request","id":"half');
  const r1 = verifyChain(f);
  assert.equal(r1.ok, true);
  assert.ok(r1.warnings.some((w) => w.kind === 'torn-tail'));
  const s = new ChainStore(f).open();
  s.append([{ type: 'rpc.request', id: 'after', ts: new Date().toISOString(), src: 'test' }]);
  s.close();
  const r2 = verifyChain(f);
  assert.equal(r2.ok, true, JSON.stringify(r2.issues));
  assert.ok(r2.warnings.some((w) => w.kind === 'torn-tail-recovered'));
  const last = lines(f).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  assert.equal(last.at(-2).type, 'recovery');
  assert.equal(last.at(-1).id, 'after');
});

test('garbage inserted in the middle is not excused by a later recovery record', () => {
  const f = fresh(4);
  const ls = lines(f);
  ls.splice(2, 0, 'not json at all');
  write(f, ls);
  const r = verifyChain(f);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.kind === 'unparseable'));
});

test('several processes appending concurrently keep one valid chain', async () => {
  const file = path.join(tmpHome(), 'log', 'chain.jsonl');
  new ChainStore(file).open().close();
  const script = `import {ChainStore} from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/store.js')).href)};
    const s = new ChainStore(process.env.SB_FILE).open();
    for (let i = 0; i < 50; i++) s.append([{type:'t', id: process.pid + '-' + i, ts: new Date().toISOString(), src:'w'}, {type:'t', id: process.pid + '-' + i + 'b', ts: new Date().toISOString(), src:'w'}]);
    s.close();`;
  const procs = [];
  for (let i = 0; i < 6; i++) procs.push(new Promise((res) => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit", env: { ...process.env, SB_FILE: file } }).on('exit', res)));
  const codes = await Promise.all(procs);
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  const r = verifyChain(file);
  assert.equal(r.ok, true, JSON.stringify(r.issues.slice(0, 3)));
  assert.equal(r.records, 1 + 6 * 50 * 2);
});

test('verify CLI exit codes', () => {
  const f = fresh();
  const ok = spawnSync(process.execPath, [path.join(ROOT, 'bin/sealbook.js'), 'verify', '--file', f]);
  assert.equal(ok.status, 0);
  const ls = lines(f); ls.splice(2, 1); write(f, ls);
  const bad = spawnSync(process.execPath, [path.join(ROOT, 'bin/sealbook.js'), 'verify', '--file', f]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout.toString(), /무결성 실패/);
});
