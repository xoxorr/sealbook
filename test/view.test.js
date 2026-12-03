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
