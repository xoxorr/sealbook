import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpHome, writeConfig, logRecords, logLines, gateway, direct, sleep, FIXTURE } from './helpers.js';
import { killAll } from './helpers.js';
after(killAll);
import { verifyChain } from '../src/core/verify.js';

const fixture = (env = {}) => ({ command: process.execPath, args: [FIXTURE], env });

async function both(env, fn) {
  // run the same scenario against the fixture directly and through the gateway
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture(env) }, query_tool: { enabled: false } });
  const d = direct(env); const g = gateway(home);
  await d.initialize(); await g.initialize();
  try { await fn(d, g, home); } finally { await d.close(); await g.close(); }
  return home;
}

test('single backend: results are byte-identical to talking to the server directly', async () => {
  await both({ FIXTURE_STYLE: 'spaced' }, async (d, g) => {
    const calls = [
      ['tools/list', undefined],
      ['tools/call', { name: 'echo', arguments: { text: '안녕 "quotes" \\   emoji 🙂' } }],
      ['tools/call', { name: 'pii', arguments: {} }],
      ['tools/call', { name: 'big', arguments: { kb: 256 } }],
      ['tools/call', { name: 'fail', arguments: {} }],
      ['tools/call', { name: 'nope', arguments: {} }],
      ['resources/list', undefined],
      ['resources/read', { uri: 'file:///fixture/readme.txt' }],
      ['prompts/get', { name: 'greet', arguments: { who: 'x' } }],
    ];
    for (const [i, [m, p]] of calls.entries()) {
      const a = await d.request(m, p, 'same-' + i);
      const b = await g.request(m, p, 'same-' + i);
      assert.equal(b.raw, a.raw, `byte mismatch for ${m}`);
    }
  });
});

test('query tool is appended without touching backend tool definitions', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() } });
  const d = direct(); const g = gateway(home);
  await d.initialize(); await g.initialize();
  const a = (await d.request('tools/list')).msg.result.tools;
  const b = (await g.request('tools/list')).msg.result.tools;
  assert.deepEqual(b.slice(0, -1), a);
  assert.equal(b.at(-1).name, 'sealbook_query');
  await d.close(); await g.close();
});

test('every call is recorded with request/response links and the chain verifies', async () => {
  const home = await both({}, async (d, g) => {
    await g.request('tools/call', { name: 'write_file', arguments: { path: '/tmp/x.txt', content: 'hi' } });
    await g.request('tools/call', { name: 'echo', arguments: { text: 'hello' } });
    await g.request('tools/call', { name: 'fail', arguments: {} });
  });
  await sleep(100);
  const recs = logRecords(home);
  const req = recs.find((r) => r.type === 'rpc.request' && r.tool === 'write_file');
  assert.ok(req, 'request recorded');
  assert.deepEqual(req.resources, [{ kind: 'file', ref: '/tmp/x.txt', op: 'write' }]);
  const resp = recs.find((r) => r.links && r.links.parent === req.id);
  assert.equal(resp.type, 'rpc.response');
  assert.equal(resp.status, 'ok');
  assert.ok(resp.dur_ms >= 0);
  const echo = recs.find((r) => r.type === 'rpc.request' && r.tool === 'echo');
  assert.equal(echo.links.follows, req.id);
  const failResp = recs.find((r) => r.type === 'rpc.response' && r.tool === 'fail');
  assert.equal(failResp.status, 'tool_error');
  assert.ok(recs.some((r) => r.type === 'session.start'));
  assert.ok(recs.some((r) => r.type === 'session.client' && r.body.client.name === 'test-client'));
  assert.ok(recs.some((r) => r.type === 'session.end'));
  assert.equal(verifyChain(path.join(home, 'log', 'chain.jsonl')).ok, true);
});

test('personal data reaches the agent unchanged but never the log file', async () => {
  const home = await both({}, async (d, g) => {
    const r = await g.request('tools/call', { name: 'pii', arguments: {} });
    assert.match(r.msg.result.content[0].text, /010-1234-5678/);
    await g.request('tools/call', { name: 'echo', arguments: { text: '내 번호는 010-9876-5432, token=abcd1234efgh' } });
  });
  await sleep(100);
  const raw = fs.readFileSync(path.join(home, 'log', 'chain.jsonl'), 'utf8');
  for (const s of ['010-1234-5678', '900101-1234568', 'hong@example.com', '4111-1111-1111-1111', '010-9876-5432', 'abcd1234efgh']) assert.ok(!raw.includes(s), 'leaked ' + s);
  const resp = logRecords(home).find((r) => r.type === 'rpc.response' && r.tool === 'pii');
  assert.deepEqual(Object.keys(resp.redactions).sort(), ['card', 'email', 'kr_mobile', 'kr_rrn']);
});

test('large results: only a redacted head and a keyed digest are stored', async () => {
  const home = await both({}, async (d, g) => {
    const r = await g.request('tools/call', { name: 'big', arguments: { kb: 200 } });
    assert.ok(r.raw.length > 200 * 1024);
  });
  await sleep(100);
  const resp = logRecords(home).find((r) => r.type === 'rpc.response' && r.tool === 'big');
  assert.equal(resp.body, undefined);
  assert.equal(resp.body_ref.truncated, true);
  assert.ok(resp.body_ref.bytes > 200 * 1024);
  assert.ok(resp.body_ref.head.length <= 1024);
  assert.ok(!resp.body_ref.head.includes('010-1234-5678'));
  assert.match(resp.raw_mac, /^[0-9a-f]{32}$/);
  const line = logLines(home).find((l) => l.includes(resp.id) && l.includes('body_ref'));
  assert.ok(line.length < 4096, 'record stays small');
});

test('multiple backends: merged tool list, collision prefixing, routing', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { a: fixture({ FIXTURE_NAME: 'alpha' }), b: fixture({ FIXTURE_NAME: 'beta', FIXTURE_PAGED: '1' }) } });
  const g = gateway(home);
  const init = await g.initialize();
  assert.equal(init.msg.result.serverInfo.name, 'sealbook');
  const tools = (await g.request('tools/list')).msg.result.tools.map((t) => t.name);
  assert.ok(tools.includes('a__echo') && tools.includes('b__echo'), tools.join());
  assert.ok(tools.includes('alpha_only') && tools.includes('beta_only'));
  assert.ok(tools.includes('sealbook_query'));
  assert.equal(new Set(tools).size, tools.length);
  const r1 = await g.request('tools/call', { name: 'b__echo', arguments: { text: 'via b' } });
  assert.equal(r1.msg.result.content[0].text, 'via b');
  const r2 = await g.request('tools/call', { name: 'beta_only', arguments: {} });
  assert.equal(r2.msg.result.content[0].text, 'only on beta');
  const r3 = await g.request('resources/read', { uri: 'file:///beta/readme.txt' });
  assert.match(r3.msg.result.contents[0].text, /from beta/);
  const r4 = await g.request('resources/read', { uri: 'alpha://items/7' });
  assert.match(r4.msg.result.contents[0].text, /from alpha/);
  const r5 = await g.request('prompts/get', { name: 'b__greet', arguments: { who: 'k' } });
  assert.match(r5.msg.result.messages[0].content.text, /from beta/);
  const r6 = await g.request('tools/call', { name: 'missing', arguments: {} });
  assert.equal(r6.msg.error.code, -32602);
  await g.close();
  await sleep(50);
  const req = logRecords(home).find((r) => r.type === 'rpc.request' && r.tool === 'b__echo');
  assert.equal(req.server, 'b', 'recorded what the agent sent, routed to b');
});

test('server-to-client requests are routed back to the right backend', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { a: fixture({ FIXTURE_NAME: 'alpha' }), b: fixture({ FIXTURE_NAME: 'beta' }) } });
  const g = gateway(home, [], {}, { onRequest: (m) => (m.method === 'roots/list' ? { roots: [{ uri: 'file:///work', name: 'work' }] } : {}) });
  await g.initialize();
  const r = await g.request('tools/call', { name: 'b__ask_client', arguments: {} });
  assert.match(r.msg.result.content[0].text, /file:\/\/\/work/);
  await g.close();
  await sleep(50);
  const recs = logRecords(home);
  const s2c = recs.find((x) => x.type === 'rpc.request' && x.method === 'roots/list');
  const call = recs.find((x) => x.type === 'rpc.request' && x.tool === 'b__ask_client');
  assert.equal(s2c.links.cause, call.id, 'server request linked to the tool call that caused it');
  assert.ok(recs.some((x) => x.type === 'rpc.response' && x.links && x.links.parent === s2c.id));
});

test('100 concurrent calls: every answer reaches the right caller, every pair is recorded', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() } });
  const g = gateway(home);
  await g.initialize();
  const jobs = [];
  for (let i = 0; i < 100; i++) jobs.push(g.request('tools/call', { name: i % 2 ? 'slow' : 'echo', arguments: i % 2 ? { ms: (i * 7) % 40 } : { text: 'n' + i } }));
  const res = await Promise.all(jobs);
  res.forEach((r, i) => { if (i % 2 === 0) assert.equal(r.msg.result.content[0].text, 'n' + i); else assert.match(r.msg.result.content[0].text, /^slept/); });
  await g.close();
  await sleep(50);
  const recs = logRecords(home);
  const reqs = recs.filter((r) => r.type === 'rpc.request' && r.method === 'tools/call');
  const resps = recs.filter((r) => r.type === 'rpc.response' && r.method === 'tools/call');
  assert.equal(reqs.length, 100);
  assert.equal(resps.length, 100);
  const ids = new Set(reqs.map((r) => r.id));
  for (const r of resps) assert.ok(ids.has(r.links.parent));
  assert.equal(verifyChain(path.join(home, 'log', 'chain.jsonl')).ok, true);
});

test('two gateways writing the same log keep one valid chain', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() } });
  const gs = [gateway(home), gateway(home)];
  await Promise.all(gs.map((g) => g.initialize()));
  const answers = await Promise.all(gs.flatMap((g) => Array.from({ length: 40 }, (_, i) => g.request('tools/call', { name: 'echo', arguments: { text: 'x' + i } }))));
  assert.ok(answers.every((a) => a.msg && a.msg.result), 'both gateways answered every call: ' + gs.map((g) => g.stderr).join('|'));
  await Promise.all(gs.map((g) => g.close()));
  const r = verifyChain(path.join(home, 'log', 'chain.jsonl'));
  assert.equal(r.ok, true, JSON.stringify(r.issues.slice(0, 3)));
  const reqs = logRecords(home).filter((x) => x.type === 'rpc.request' && x.method === 'tools/call');
  assert.equal(reqs.length, 80);
  assert.equal(new Set(reqs.map((x) => x.session)).size, 2);
});

test('streamable HTTP backend (JSON and SSE responses) is transparent', async () => {
  for (const sse of ['0', '1']) {
    const srv = spawn(process.execPath, [FIXTURE, '--http', '0'], { env: { ...process.env, FIXTURE_SSE: sse, FIXTURE_STYLE: 'spaced' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise((res) => srv.stdout.once('data', (c) => res(JSON.parse(String(c)).port)));
    const home = tmpHome();
    writeConfig(home, { servers: { web: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } }, query_tool: { enabled: false } });
    const g = gateway(home);
    await g.initialize();
    const d = direct({ FIXTURE_STYLE: 'spaced' });
    await d.initialize();
    for (const [m, p] of [['tools/list'], ['tools/call', { name: 'pii', arguments: {} }], ['tools/call', { name: 'big', arguments: { kb: 64 } }]]) {
      const a = await d.request(m, p, 7);
      const b = await g.request(m, p, 7);
      assert.equal(b.raw, a.raw, `sse=${sse} ${m}`);
    }
    await g.close(); await d.close();
    srv.kill();
    await sleep(50);
    const recs = logRecords(home);
    assert.ok(recs.some((r) => r.type === 'rpc.response' && r.tool === 'pii' && r.server === 'web'));
  }
});

test('gateway killed with SIGKILL: log stays verifiable and the next run documents any torn line', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() } });
  const g = gateway(home);
  await g.initialize();
  const jobs = Array.from({ length: 30 }, (_, i) => g.request('tools/call', { name: 'big', arguments: { kb: 8 + i } }));
  await Promise.all(jobs.slice(0, 10));
  g.proc.kill('SIGKILL');
  await g.exited;
  const file = path.join(home, 'log', 'chain.jsonl');
  const before = verifyChain(file);
  assert.equal(before.ok, true, JSON.stringify(before.issues));
  // simulate the worst case: a crash in the middle of writing a line
  fs.appendFileSync(file, '{"type":"rpc.resp');
  const g2 = gateway(home);
  await g2.initialize();
  await g2.request('tools/call', { name: 'echo', arguments: { text: 'after crash' } });
  await g2.close();
  const after = verifyChain(file);
  assert.equal(after.ok, true, JSON.stringify(after.issues));
  assert.ok(after.warnings.some((w) => w.kind === 'torn-tail-recovered'));
});

test('sync durability: a response the agent received is already on disk', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() }, durability: 'sync' });
  const g = gateway(home);
  await g.initialize();
  await g.request('tools/call', { name: 'echo', arguments: { text: 'durable-marker' } });
  g.proc.kill('SIGKILL');
  await g.exited;
  const recs = logRecords(home);
  assert.ok(recs.some((r) => r.type === 'rpc.response' && r.tool === 'echo'), 'response record persisted before delivery');
});

test('backend that crashes: in-flight calls get an error instead of hanging', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: { command: process.execPath, args: ['-e', `
    process.stdin.setEncoding('utf8'); let b='';
    process.stdin.on('data', c => { b += c; let i; while ((i = b.indexOf('\\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
      if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:m.id, result:{protocolVersion:'2025-06-18', capabilities:{tools:{}}, serverInfo:{name:'crashy', version:'0'}}})+'\\n');
      else if (m.method === 'tools/call') process.exit(3); } });`] } } });
  const g = gateway(home);
  await g.initialize();
  const r = await g.request('tools/call', { name: 'boom', arguments: {} });
  assert.equal(r.msg.error.code, -32000);
  await g.close();
  assert.ok(logRecords(home).some((x) => x.type === 'backend.exit'));
});

test('Windows command-line quoting keeps spaces and quotes intact', async () => {
  const { winQuote } = await import('../src/gateway/transport.js');
  assert.equal(winQuote('plain'), 'plain');
  assert.equal(winQuote('C:\\Program Files\\x\\server.js'), '"C:\\Program Files\\x\\server.js"');
  assert.equal(winQuote('a "b"'), '"a \\"b\\""');
  assert.equal(winQuote('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(winQuote(''), '""');
});
