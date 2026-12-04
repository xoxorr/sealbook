import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createViewer } from '../src/view/server.js';
import { makeDemo } from '../src/view/demo.js';

const servers = [];
after(() => servers.forEach((s) => s.close()));

async function start(opts) {
  const d = makeDemo(opts);
  const v = createViewer(d.log);
  const srv = http.createServer(v.handler);
  servers.push(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = (p, headers) => fetch(base + p + (p.includes('?') ? '&' : '?') + 't=' + v.token, { headers }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.text() }));
  return { base, get, token: v.token };
}

test('viewer: token and host checks, strict CSP, no external resources', async () => {
  const { base, get } = await start();
  assert.equal((await fetch(base + '/api/state')).status, 403);
  assert.equal((await fetch(base + '/?t=wrong')).status, 403);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.ok(!/(src|href)="https?:/.test(page.body), 'no external scripts, styles or images');
  // DNS rebinding: a foreign Host header is refused even with the token (raw request, fetch cannot override Host)
  const port = new URL(base).port;
  const code = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state?t=x', headers: { host: 'evil.example:' + port } }, (r) => { r.resume(); resolve(r.statusCode); });
  });
  assert.equal(code, 403);
});

test('viewer: state, sessions, timeline items, graph, record detail', async () => {
  const { get } = await start();
  const st = JSON.parse((await get('/api/state')).body);
  assert.equal(st.verify.ok, true);
  assert.deepEqual(st.tampered, []);
  const cc = st.sessions.find((s) => s.id === 'cc-demo-7f3a');
  assert.equal(cc.calls, 13);
  assert.equal(cc.high, 2, 'log tamper attempt + upload');
  assert.ok(st.alerts.byRule.some((r) => r.id === 'exfiltration'));
  assert.ok(st.alerts.byRule.some((r) => r.id === 'secret_read'));
  assert.equal(cc.failures, 1);
  assert.equal(cc.unanswered, 1, 'blocked attempt shows as no result');
  assert.ok(st.redactions.some((r) => r.rule === 'kr_mobile'));
  const items = JSON.parse((await get('/api/session?id=cc-demo-7f3a')).body).items;
  assert.equal(items.filter((i) => i.kind === 'prompt').length, 3);
  const up = items.find((i) => i.preview && i.preview.includes('paste.example.net'));
  assert.deepEqual(up.alerts.map((a) => a.id), ['exfiltration']);
  const edit = items.find((i) => i.name === 'Edit');
  assert.equal(edit.status, 'ok');
  assert.deepEqual(edit.resources.map((r) => r.op), ['write']);
  const raw = JSON.stringify(items);
  assert.ok(!raw.includes('010-2345-6789') && !raw.includes('sk_live_51H'), 'masked values stay masked');
  const graph = JSON.parse((await get('/api/graph?id=cc-demo-7f3a')).body);
  assert.ok(graph.nodes.some((n) => n.type === 'prompt') && graph.edges.some((e) => e.type === 'triggered'));
  const rec = JSON.parse((await get('/api/record?id=' + edit.id)).body);
  assert.equal(rec.record.tool, 'Edit');
  assert.equal(rec.linked[0].type, 'hook.post');
});

test('viewer: a tampered log is reported with the changed record', async () => {
  const { get } = await start({ tamper: true });
  const st = JSON.parse((await get('/api/state')).body);
  assert.equal(st.verify.ok, false);
  assert.equal(st.tampered.length, 1);
  const items = JSON.parse((await get('/api/session?id=cc-demo-7f3a')).body).items;
  const hit = items.find((i) => i.seq === st.tampered[0]);
  assert.equal(hit.name, 'Bash');
});

test('viewer export: full sealed log (verifiable), a selection, reports, graph, obsidian', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { tmpHome, BIN } = await import('./helpers.js');
  const unzip = (buf) => {
    // tiny reader for our own stored (uncompressed) zips
    const out = {}; let p = 0;
    while (buf.readUInt32LE(p) === 0x04034b50) {
      const n = buf.readUInt16LE(p + 26); const len = buf.readUInt32LE(p + 18);
      const name = buf.subarray(p + 30, p + 30 + n).toString('utf8');
      out[name] = buf.subarray(p + 30 + n, p + 30 + n + len); p += 30 + n + len;
    }
    return out;
  };
  // full log: unzip and run `sealbook verify` on it
  const st = await start();
  const resp = await fetch(st.base + '/api/export?format=chain&t=' + st.token);
  assert.equal(resp.status, 200);
  assert.match(resp.headers.get('content-disposition'), /attachment; filename="sealbook-.*-log\.zip"/);
  const files = unzip(Buffer.from(await resp.arrayBuffer()));
  assert.ok(files['sealbook-log/chain.jsonl'] && files['sealbook-log/MANIFEST.json']);
  const dir = tmpHome();
  fs.mkdirSync(path.join(dir, 'log'));
  fs.writeFileSync(path.join(dir, 'log', 'chain.jsonl'), files['sealbook-log/chain.jsonl']);
  const v = spawnSync(process.execPath, [BIN, 'verify', '--file', path.join(dir, 'log', 'chain.jsonl')], { encoding: 'utf8' });
  assert.equal(v.status, 0, v.stdout);
  // selection: only the chosen session, marked partial
  const sel = await fetch(st.base + '/api/export?format=chain&sessions=cc-demo-7f3a&t=' + st.token);
  const sf = unzip(Buffer.from(await sel.arrayBuffer()));
  const recs = sf['records.jsonl'].toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(recs.length > 10 && recs.every((x) => x.session === 'cc-demo-7f3a'));
  assert.equal(JSON.parse(sf['MANIFEST.json']).partial, true);
  // reports and graph
  const html = await (await fetch(st.base + '/api/export?format=report-html&sessions=cc-demo-7f3a&t=' + st.token)).text();
  assert.match(html, /<h2>4\. 위험 행동 감지<\/h2>/);
  assert.ok(!html.includes('s-demo-mcp-01'), 'report limited to the selection');
  const graph = await (await fetch(st.base + '/api/export?format=graph&t=' + st.token)).json();
  assert.equal(graph.schema, 'sealbook-graph/1');
  const obs = unzip(Buffer.from(await (await fetch(st.base + '/api/export?format=obsidian&t=' + st.token)).arrayBuffer()));
  assert.ok(Object.keys(obs).some((n) => n.startsWith('sealbook/Sessions/')));
});

test('viewer projects: sessions grouped by git repository or config, else Computer', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { tmpHome } = await import('./helpers.js');
  const { recordHookEvent } = await import('../src/adapters/hooks.js');
  const { projectResolver } = await import('../src/view/projects.js');
  const root = tmpHome();
  fs.mkdirSync(path.join(root, 'shop', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'shop', 'src'), { recursive: true });
  const of = projectResolver([{ name: 'notes', path: path.join(root, 'notes') }]);
  assert.equal(of(path.join(root, 'shop', 'src')).name, 'shop');
  assert.equal(of(path.join(root, 'notes', 'a')).name, 'notes');
  assert.equal(of(path.join(root, 'elsewhere')).id, 'computer');
  assert.equal(of(null).name, 'Computer');
  const home = tmpHome();
  recordHookEvent(home, { hook_event_name: 'PreToolUse', session_id: 'p1', cwd: path.join(root, 'shop', 'src'), tool_name: 'Bash', tool_input: { command: 'ls' } });
  recordHookEvent(home, { hook_event_name: 'PreToolUse', session_id: 'p2', cwd: path.join(root, 'elsewhere'), tool_name: 'Bash', tool_input: { command: 'ls' } });
  const { createViewer } = await import('../src/view/server.js');
  const http = await import('node:http');
  const v = createViewer(path.join(home, 'log', 'chain.jsonl'));
  const srv = http.createServer(v.handler); servers.push(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const list = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/projects?t=${v.token}`)).json();
  assert.deepEqual(list.map((p) => [p.name, p.sessions.map((s) => s.id)]), [['shop', ['cc-p1']], ['Computer', ['cc-p2']]]);
});
