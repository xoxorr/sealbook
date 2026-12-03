import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { buildRequest, parseResponse, verifyReceipt } from '../src/core/tsa.js';
import { parse, oidString } from '../src/core/asn1.js';
import { tmpHome, BIN } from './helpers.js';

const hasOpenssl = spawnSync('openssl', ['ts', '-help']).status === 0;
const servers = [];
after(() => servers.forEach((s) => s.close()));

// A throwaway local Time-Stamp Authority made with the openssl CLI (no network).
function makeTSA() {
  const d = tmpHome();
  const run = (...a) => { const r = spawnSync('openssl', a, { cwd: d, encoding: 'utf8' }); if (r.status !== 0) throw new Error(a.join(' ') + '\n' + r.stderr); };
  fs.writeFileSync(path.join(d, 'tsa.cnf'), `[ req ]
distinguished_name = dn
[ dn ]
[ ca_ext ]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
[ tsa_ext ]
basicConstraints = CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,timeStamping
[ tsa ]
default_tsa = tsa_config
[ tsa_config ]
dir = .
serial = ./serial
signer_cert = ./tsa.crt
signer_key = ./tsa.key
signer_digest = sha256
default_policy = 1.2.3.4.1
digests = sha256
accuracy = secs:1
ordering = no
tsa_name = no
ess_cert_id_chain = no
ess_cert_id_alg = sha256
`);
  fs.writeFileSync(path.join(d, 'serial'), '01\n');
  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Test Root', '-days', '2', '-config', 'tsa.cnf', '-extensions', 'ca_ext');
  run('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'tsa.key', '-out', 'tsa.csr', '-subj', '/CN=Test TSA', '-config', 'tsa.cnf');
  run('x509', '-req', '-in', 'tsa.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'tsa.crt', '-days', '2', '-extfile', 'tsa.cnf', '-extensions', 'tsa_ext');
  const reply = (der) => {
    fs.writeFileSync(path.join(d, 'q.tsq'), der);
    run('ts', '-reply', '-queryfile', 'q.tsq', '-config', 'tsa.cnf', '-section', 'tsa_config', '-out', 'r.tsr');
    return fs.readFileSync(path.join(d, 'r.tsr'));
  };
  return { dir: d, reply, ca: path.join(d, 'ca.crt') };
}

test('request is valid DER that openssl understands', { skip: !hasOpenssl }, () => {
  const { der } = buildRequest('ab'.repeat(32), Buffer.from('0102030405060708', 'hex'));
  const n = parse(der);
  assert.equal(oidString(n.children[1].children[0].children[0]), '2.16.840.1.101.3.4.2.1');
  const f = path.join(tmpHome(), 'q.tsq');
  fs.writeFileSync(f, der);
  const r = spawnSync('openssl', ['ts', '-query', '-in', f, '-text'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Hash Algorithm: sha256/);
  assert.match(r.stdout, /Nonce: 0x0102030405060708/);
});

test('reply from a real TSA implementation parses and verifies (signature, digest, nonce, chain)', { skip: !hasOpenssl }, () => {
  const tsa = makeTSA();
  const hash = 'cd'.repeat(32);
  const { der, nonce } = buildRequest(hash);
  const p = parseResponse(tsa.reply(der));
  assert.equal(p.granted, true);
  assert.equal(p.hashedMessage, hash);
  assert.match(p.genTime, /^\d{4}-\d\d-\d\dT/);
  const v = verifyReceipt(p, { hashHex: hash, nonce, caPem: fs.readFileSync(tsa.ca, 'utf8') });
  assert.equal(v.ok, true, JSON.stringify(v.checks));
  assert.equal(v.checks.timeStampingEKU, true);
  // a receipt for another hash must not validate this one
  assert.equal(verifyReceipt(p, { hashHex: 'ee'.repeat(32), nonce }).ok, false);
  // tampering with the token breaks the signature
  const bad = Buffer.from(p.token);
  bad[bad.length - 5] ^= 0xff;
  let broke = false;
  try { broke = !verifyReceipt(parseResponse(bad), { hashHex: hash }).ok; } catch { broke = true; }
  assert.ok(broke);
});

test('sealbook anchor --tsa end to end with a local TSA server, then verify', { skip: !hasOpenssl }, async () => {
  const tsa = makeTSA();
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { const out = tsa.reply(Buffer.concat(chunks)); res.writeHead(200, { 'content-type': 'application/timestamp-reply' }); res.end(out); });
  });
  servers.push(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const home = tmpHome();
  spawnSync(process.execPath, [BIN, 'init', '--home', home]);
  const url = `http://127.0.0.1:${srv.address().port}/tsa`;
  const r = await runAsync(process.execPath, [BIN, 'anchor', '--home', home, '--tsa', url]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /외부 시각 인증: \d{4}-/);
  const saved = path.join(home, 'anchors', 'anchor-0.json');
  assert.ok(fs.existsSync(saved));
  const v = await runAsync(process.execPath, [BIN, 'verify', '--home', home, '--anchor', saved, '--tsa-ca', tsa.ca]);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, /외부 시각 인증 #0: 확인/);
  // openssl agrees with the stored receipt
  const o = spawnSync('openssl', ['ts', '-verify', '-digest', JSON.parse(fs.readFileSync(saved, 'utf8')).hash, '-in', path.join(home, 'anchors', 'anchor-0.tsr'), '-CAfile', tsa.ca], { encoding: 'utf8' });
  assert.match(o.stdout + o.stderr, /Verification: OK/);
});

function runAsync(cmd, args) {
  return import('node:child_process').then(({ spawn }) => new Promise((resolve) => {
    const p = spawn(cmd, args);
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('exit', (code) => resolve({ code, stdout, stderr }));
  }));
}
