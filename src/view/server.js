import http from 'node:http';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { verifyChain } from '../core/verify.js';
import { buildModel } from '../exporters/model.js';
import { graphFromModel } from '../exporters/graph.js';
import { queryRecords } from '../query/query.js';
import { BUILTIN_RULES } from '../redact/rules.js';
import { appHtml } from './app.js';
import { AGENTS } from '../adapters/hooks.js';
import { buildExport } from './export.js';
import { projectResolver } from './projects.js';
import { describe } from '../interpret/describe.js';
import { buildChat } from '../interpret/chat.js';

const LABELS = Object.fromEntries(BUILTIN_RULES.map((r) => [r.id, r.label]));
LABELS.secret_field = '비밀값 필드';

/**
 * Read-only local viewer. Binds to 127.0.0.1 only, requires a random token on every request,
 * and rejects foreign Host headers (DNS rebinding). Nothing is sent anywhere.
 */
export function createViewer(file, { token = randomBytes(16).toString('hex'), onRequest = null, detect = {}, projects = [] } = {}) {
  const projectOf = projectResolver(projects);
  let cache = null;
  const load = () => {
    let st;
    try { st = fs.statSync(file); } catch { st = { size: 0, mtimeMs: 0 }; }
    const key = st.size + ':' + st.mtimeMs;
    if (cache && cache.key === key) return cache;
    const verify = verifyChain(file);
    const model = buildModel(file, { detect });
    cache = { key, verify, model };
    return cache;
  };

  const sessionList = (m) => [...m.sessions.values()]
    .filter((s) => s.calls.length || s.prompts.length)
    .map((s) => ({
      id: s.id, start: s.start, end: s.end, src: s.src,
      client: s.client ? `${s.client.title || s.client.name || ''} ${s.client.version || ''}`.trim() : s.agent ? `${(AGENTS[s.agent] || AGENTS.generic).label}${s.src === 'hook' ? ' (hooks)' : ''}` : null,
      calls: s.calls.length, prompts: s.prompts.length,
      failures: s.calls.filter((c) => c.status && c.status !== 'ok').length,
      unanswered: s.calls.filter((c) => !c.status).length,
      redactions: s.calls.reduce((n, c) => n + Object.values(c.redactions).reduce((a, b) => a + b, 0), 0),
      imported: s.calls.some((c) => c.src === 'import'),
      cwd: s.cwd || null,
      project: projectOf(s.cwd),
      high: s.calls.filter((c) => c.alerts.some((a) => a.severity === 'high')).length,
      medium: s.calls.filter((c) => c.alerts.length && !c.alerts.some((a) => a.severity === 'high')).length,
    }))
    .sort((a, b) => (b.end || '').localeCompare(a.end || ''));

  const sessionItems = (m, id) => {
    const s = m.sessions.get(id);
    if (!s) return null;
    const items = [
      ...s.prompts.map((p) => ({ kind: 'prompt', id: p.id, seq: p.seq, ts: p.ts, text: p.text || '', calls: p.calls })),
      ...s.calls.map((c) => ({
        kind: 'call', id: c.id, seq: c.seq, ts: c.ts, name: c.name, server: c.server, src: c.src, status: c.status, dur_ms: c.dur_ms,
        preview: c.preview, alerts: c.alerts, say: describe(c), resources: dedupe(c.resources), redactions: c.redactions, links: c.links, result: c.result, resultSeq: c.resultSeq,
      })),
      ...(s.replies || []).map((r) => ({ kind: 'reply', id: r.id, seq: r.seq, ts: r.ts, text: r.text })),
    ].sort((a, b) => a.seq - b.seq);
    return { session: id, items };
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const host = (req.headers.host || '').split(':')[0];
    if (host !== '127.0.0.1' && host !== 'localhost') return send(res, 403, 'text/plain', 'forbidden host');
    if (url.searchParams.get('t') !== token) return send(res, 403, 'text/plain', 'missing or wrong token');
    try {
      if (onRequest) onRequest();
      if (url.pathname === '/') return send(res, 200, 'text/html; charset=utf-8', appHtml(token));
      if (url.pathname === '/api/ping') return json(res, { ok: true, file });
      const { verify, model } = load();
      if (url.pathname === '/api/state') {
        return json(res, {
          file, chain: model.chain, records: verify.records, first: model.first, last: model.last,
          // records whose content changed: 'modified' = that record; 'broken-link' = the one before it was rewritten
          tampered: [...new Set(verify.issues.flatMap((i) => (i.kind === 'modified' ? [i.seq] : i.kind === 'broken-link' ? [i.seq - 1] : [])))],
          verify: { ok: verify.ok, head: verify.head, issues: verify.issues.slice(0, 20), warnings: verify.warnings.slice(0, 20) },
          sessions: sessionList(model),
          redactions: Object.entries(model.redactions).map(([k, n]) => ({ rule: k, label: LABELS[k] || k, n })).sort((a, b) => b.n - a.n),
          totals: { calls: model.calls.size, prompts: model.prompts.size, resources: model.resources.size },
          alerts: {
            high: model.alerts.filter((a) => a.severity === 'high').length,
            medium: model.alerts.filter((a) => a.severity === 'medium').length,
            byRule: Object.values(model.alerts.reduce((acc, a) => { (acc[a.id] = acc[a.id] || { id: a.id, ko: a.ko, en: a.en, severity: a.severity, n: 0 }).n++; return acc; }, {})).sort((x, y) => (x.severity === y.severity ? y.n - x.n : x.severity === 'high' ? -1 : 1)),
            recent: model.alerts.slice(-8).reverse(),
          },
        });
      }
      if (url.pathname === '/api/session') {
        const r = sessionItems(model, url.searchParams.get('id'));
        return r ? json(res, r) : json(res, { error: 'not found' }, 404);
      }
      if (url.pathname === '/api/graph') {
        const sid = url.searchParams.get('id');
        const m = sid ? buildModel(file, { session: sid, detect }) : model;
        return json(res, graphFromModel(m));
      }
      if (url.pathname === '/api/chat') {
        const c = buildChat(model, url.searchParams.get('id'), url.searchParams.get('lang') === 'en' ? 'en' : 'ko');
        return c ? json(res, c) : json(res, { error: 'not found' }, 404);
      }
      if (url.pathname === '/api/projects') {
        const by = new Map();
        for (const s of sessionList(model)) {
          const p = s.project;
          if (!by.has(p.id)) by.set(p.id, { ...p, sessions: [], last: null, calls: 0, high: 0 });
          const g = by.get(p.id);
          g.sessions.push(s); g.calls += s.calls; g.high += s.high;
          if (!g.last || s.end > g.last) g.last = s.end;
        }
        return json(res, [...by.values()].sort((a, b) => (a.id === 'computer') - (b.id === 'computer') || String(b.last).localeCompare(String(a.last))));
      }
      if (url.pathname === '/api/export') {
        const sel = url.searchParams.get('sessions');
        const out = await buildExport(file, url.searchParams.get('format') || 'chain', {
          sessions: sel ? new Set(sel.split(',').filter(Boolean)) : null,
          from: url.searchParams.get('from') || null, to: url.searchParams.get('to') || null, detect, lang: url.searchParams.get('lang') === 'en' ? 'en' : 'ko',
        });
        res.writeHead(200, { 'content-type': out.type, 'content-disposition': `attachment; filename="${out.name}"`, 'x-filename': out.name, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(out.data);
      }
      if (url.pathname === '/api/record') {
        const r = queryRecords(file, { op: 'get', id: url.searchParams.get('id') || '', max_chars: 20000 }, {});
        return json(res, { record: r.record, linked: r.children });
      }
      return send(res, 404, 'text/plain', 'not found');
    } catch (e) {
      return json(res, { error: String(e.message || e) }, 500);
    }
  };
  return { handler, token };
}

function dedupe(resources) {
  const seen = new Set();
  return resources.filter((r) => { const k = r.ref + '|' + r.op; if (seen.has(k)) return false; seen.add(k); return true; });
}

function send(res, code, type, body) {
  res.writeHead(code, {
    'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    // the page may only talk to this local server: no external scripts, fonts, images or requests
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}
function json(res, obj, code = 200) { send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj)); }

export function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url.replace(/&/g, '^&')] : [url];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref(); } catch {}
}

/**
 * Run the viewer server. With `stateFile`, the address is recorded so later `sealbook view`,
 * the desktop app and the agent tool reuse this one instance; with `idleMs` it exits when nobody looked for a while.
 */
export async function serveViewer(file, { port = 0, open = true, stateFile = null, idleMs = 0, detect = {}, projects = [], log = (m) => process.stdout.write(m + '\n') } = {}) {
  let lastSeen = Date.now();
  const { handler, token } = createViewer(file, { detect, projects, onRequest: () => { lastSeen = Date.now(); } });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/?t=${token}`;
  if (stateFile) {
    fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, port: server.address().port, token, url, file, started: new Date().toISOString() }), { mode: 0o600 });
    const cleanup = () => { try { const st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (st.pid === process.pid) fs.unlinkSync(stateFile); } catch {} };
    process.on('exit', cleanup);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
  }
  if (idleMs) setInterval(() => { if (Date.now() - lastSeen > idleMs) process.exit(0); }, Math.min(idleMs, 60000)).unref();
  log(`SealBook 뷰어: ${url}`);
  if (open) openBrowser(url);
  return { server, url, token };
}
