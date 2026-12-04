import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpHome, BIN, ROOT } from './helpers.js';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

test('sealbook update swaps the runtime copy and keeps hooks, log and keys', () => {
  const out = tmpHome();
  const pack = spawnSync(npm, ['pack', '--silent', '--pack-destination', out], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  assert.equal(pack.status, 0, pack.stderr);
  const tgz = path.join(out, pack.stdout.trim().split('\n').pop());
  const h = tmpHome();
  fs.mkdirSync(path.join(h, '.claude'));
  const env = { ...process.env, HOME: h, USERPROFILE: h };
  const home = path.join(h, '.sealbook');
  assert.equal(spawnSync(process.execPath, [BIN, 'setup', 'claude-code', '--apply', '--home', home], { env, encoding: 'utf8' }).status, 0);
  // pretend the hooks still run an old copy
  const rtPkg = path.join(home, 'runtime', 'package.json');
  fs.writeFileSync(rtPkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(rtPkg, 'utf8')), version: '0.0.9' }));
  const keyBefore = fs.readFileSync(path.join(home, 'key'), 'utf8');
  const logBefore = fs.readFileSync(path.join(home, 'log', 'chain.jsonl'), 'utf8');
  const v0 = spawnSync(process.execPath, [BIN, '--version', '--home', home], { env, encoding: 'utf8' });
  assert.match(v0.stdout, /사본: 0\.0\.9/);
  const r = spawnSync(process.execPath, [BIN, 'update', '--from', tgz, '--home', home], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Claude Code 훅과 실행 파일 사본을 새 버전으로 바꿨다/);
  assert.match(r.stdout, /0\.0\.9 → \d+\.\d+\.\d+/);
  const now = JSON.parse(fs.readFileSync(rtPkg, 'utf8')).version;
  assert.equal(now, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  assert.equal(fs.readFileSync(path.join(home, 'key'), 'utf8'), keyBefore, 'keys untouched');
  assert.ok(fs.readFileSync(path.join(home, 'log', 'chain.jsonl'), 'utf8').startsWith(logBefore), 'log only grows');
  assert.match(fs.readFileSync(path.join(h, '.claude', 'settings.json'), 'utf8'), /sealbook/, 'hooks still wired');
});

test('untar handles GitHub-style archives (top folder stripped, pax headers)', async () => {
  const { untar } = await import('../src/update/update.js');
  const hdr = (name, size, type = '0') => {
    const b = Buffer.alloc(512);
    b.write(name, 0); b.write(size.toString(8).padStart(11, '0') + '\0', 124); b.write(type, 156); b.write('ustar\0', 257);
    return b;
  };
  const body = (s) => { const d = Buffer.from(s); return Buffer.concat([d, Buffer.alloc(Math.ceil(d.length / 512) * 512 - d.length)]); };
  const pax = '30 path=repo-1/a/very/long.txt\n';
  const tar = Buffer.concat([hdr('pax_global_header', 10, 'g'), body('x'.repeat(10)), hdr('repo-1/', 0, '5'), hdr('PaxHeader', pax.length, 'x'), body(pax), hdr('repo-1/short', 5), body('hello'), hdr('repo-1/bin/x.js', 2), body('ok'), Buffer.alloc(1024)]);
  const dir = tmpHome();
  untar(tar, dir);
  assert.equal(fs.readFileSync(path.join(dir, 'a', 'very', 'long.txt'), 'utf8'), 'hello');
  assert.equal(fs.readFileSync(path.join(dir, 'bin', 'x.js'), 'utf8'), 'ok');
});
