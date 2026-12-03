import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paths } from '../core/config.js';
import { openBrowser } from './server.js';

const BIN = fileURLToPath(new URL('../../bin/sealbook.js', import.meta.url));
export const viewerStateFile = (home) => path.join(paths(home).state, 'viewer.json');

function ping(st) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: st.port, path: '/api/ping?t=' + st.token, timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/** The URL of the running viewer for this home, or null. */
export async function runningViewer(home) {
  try {
    const st = JSON.parse(fs.readFileSync(viewerStateFile(home), 'utf8'));
    return (await ping(st)) ? st.url : null;
  } catch { return null; }
}

/**
 * Make sure one background viewer runs for this SealBook home (start it if needed) and return its URL.
 * Used by `sealbook view`, the desktop/tray apps and the agent's `sealbook_query {op:"view"}`.
 */
export async function ensureViewer(home, { open = true, idleMinutes = 60 } = {}) {
  let url = await runningViewer(home);
  if (!url) {
    fs.mkdirSync(paths(home).state, { recursive: true });
    const child = spawn(process.execPath, [BIN, 'view', '--serve', '--home', home, '--idle', String(idleMinutes)], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    for (let i = 0; i < 100 && !url; i++) {
      await new Promise((r) => setTimeout(r, 100));
      url = await runningViewer(home);
    }
    if (!url) throw new Error('화면 서버를 시작하지 못했다');
  }
  if (open) openBrowser(url);
  return url;
}
