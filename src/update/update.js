import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTree } from '../core/fsutil.js';
import { paths } from '../core/config.js';
import { TARGETS } from '../setup/setup.js';

/**
 * `sealbook update`: fetch a newer SealBook and swap every installed copy in one go —
 * the runtime the agent hooks use (~/.sealbook/runtime), the hooks of agents that are already connected,
 * the menu bar / tray app if installed, and the background recorder/viewer. The log, keys and config are not touched.
 * Only runs when the user asks (it contacts GitHub); nothing checks for updates in the background.
 */

const REPO = 'xoxorr/sealbook';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const currentVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** Minimal tar reader (ustar + pax path headers); strips the top-level folder. */
export function untar(buf, dest) {
  let pos = 0; let paxPath = null;
  while (pos + 512 <= buf.length) {
    const h = buf.subarray(pos, pos + 512);
    if (h.every((b) => b === 0)) break;
    const str = (o, n) => h.subarray(o, o + n).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(345, 155);
    let name = paxPath || (prefix ? prefix + '/' : '') + str(0, 100);
    const body = buf.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); paxPath = m ? m[1] : null; continue; }
    if (type === 'g') continue;
    paxPath = null;
    const rel = name.split('/').slice(1).join('/');
    if (!rel || rel.split('/').includes('..')) continue;
    const out = path.join(dest, rel);
    if (type === '5') fs.mkdirSync(out, { recursive: true });
    else if (type === '0' || type === '\0' || type === '7') { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, body); }
  }
}

async function fetchSource(from, ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealbook-update-'));
  let buf;
  if (from && fs.existsSync(from)) buf = fs.readFileSync(from);
  else {
    // a fresh URL every time: package caches (npx, proxies) must not hand back an old copy
    const url = (from || `https://github.com/${REPO}/archive/${ref}.tar.gz`) + `?t=${Date.now()}`;
    const r = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
    if (!r.ok) throw new Error(`다운로드 실패 (HTTP ${r.status}): ${url}`);
    buf = Buffer.from(await r.arrayBuffer());
  }
  untar(buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf, dir);
  if (!fs.existsSync(path.join(dir, 'bin', 'sealbook.js'))) throw new Error('받은 파일에 sealbook이 없다');
  return dir;
}

function wiredAgents(opts = {}) {
  const out = [];
  for (const [id, t] of Object.entries(TARGETS)) {
    if (!t.hooksFile) continue;
    for (const f of [t.hooksFile({}), t.hooksFile({ project: true })]) {
      try { if (/sealbook(\.js|-hook)/.test(fs.readFileSync(f, 'utf8'))) { out.push({ id, project: f === t.hooksFile({ project: true }) && f !== t.hooksFile({}) }); break; } } catch {}
    }
  }
  return out;
}

function stopPid(file) {
  try { const pid = JSON.parse(fs.readFileSync(file, 'utf8')).pid; if (pid) process.kill(pid); return true; } catch { return false; }
}

export async function runUpdate(home, { from = null, ref = 'master', log = (m) => process.stdout.write(m + '\n') } = {}) {
  const before = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'runtime', 'package.json'), 'utf8')).version; } catch { return null; } })();
  log(`새 버전을 받는 중 (${from || `github.com/${REPO}@${ref}`})…`);
  const src = await fetchSource(from, ref);
  try {
    const newVersion = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version;
    const bin = path.join(src, 'bin', 'sealbook.js');
    const run = (args) => spawnSync(process.execPath, [bin, ...args, '--home', home], { encoding: 'utf8', windowsHide: true });
    const agents = wiredAgents();
    if (agents.length) {
      for (const a of agents) {
        const r = run(['setup', a.id, '--apply', ...(a.project ? ['--project'] : [])]);
        log(r.status === 0 ? `  ✔ ${TARGETS[a.id].label} 훅과 실행 파일 사본을 새 버전으로 바꿨다` : `  ✗ ${TARGETS[a.id].label}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      }
    } else {
      const r = run(['setup', '--runtime-only']);
      log(r.status === 0 ? '  ✔ 실행 파일 사본을 새 버전으로 바꿨다 (연결된 에이전트는 없음)' : '  ✗ ' + (r.stderr || r.stdout).trim().slice(0, 200));
    }
    const macApp = path.join(os.homedir(), 'Applications', 'SealBook.app');
    const winApp = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SealBook');
    if ((process.platform === 'darwin' && fs.existsSync(macApp)) || (process.platform === 'win32' && fs.existsSync(path.join(winApp, 'tray.ps1')))) {
      if (process.platform === 'darwin') spawnSync('pkill', ['-f', path.join(macApp, 'Contents', 'MacOS', 'SealBook')]);
      const r = run(['install-app']);
      log(r.status === 0 ? '  ✔ 메뉴 막대·트레이 앱을 새 버전으로 바꿨다 (다시 열면 적용)' : '  ✗ 앱: ' + (r.stderr || r.stdout).trim().slice(0, 200));
      if (process.platform === 'darwin' && r.status === 0) spawnSync('open', ['-a', macApp, '--args', '--background']);
    }
    // background processes pick up the new code on their next start
    if (stopPid(path.join(paths(home).state, 'viewer.json'))) log('  ✔ 열려 있던 화면 서버를 껐다 (sealbook view로 다시 연다)');
    if (stopPid(path.join(paths(home).state, 'daemon.json'))) log('  ✔ 백그라운드 기록기를 껐다 (다음 훅이 새 버전으로 다시 띄운다)');
    log(`\n${before || '?'} → ${newVersion}  (기록·키·설정은 그대로)`);
    try {
      const cl = fs.readFileSync(path.join(src, 'CHANGELOG.md'), 'utf8');
      const top = cl.split(/\n(?=## )/).find((s) => s.startsWith('## '));
      if (top) log('\n' + top.trim().split('\n').slice(0, 12).join('\n'));
    } catch {}
    const npmGlobal = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ls', '-g', 'sealbook', '--depth=0'], { encoding: 'utf8', shell: process.platform === 'win32' });
    if (/sealbook@/.test(npmGlobal.stdout || '')) log(`\n참고: npm 전역 설치본도 있다. 명령창의 sealbook까지 바꾸려면: npm install -g https://github.com/${REPO}/archive/${ref}.tar.gz`);
    return { before, after: newVersion };
  } finally { removeTree(src); }
}
