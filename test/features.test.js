import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpHome, writeConfig, logRecords, gateway, sleep, FIXTURE, BIN, ROOT } from './helpers.js';
import { killAll } from './helpers.js';
after(killAll);
import { recordHookEvent } from '../src/adapters/claude-hooks.js';
import { guardDecision } from '../src/adapters/guard.js';
import { verifyChain } from '../src/core/verify.js';
import { queryToolDefinition } from '../src/query/tool.js';

const fixture = (env = {}) => ({ command: process.execPath, args: [FIXTURE], env });
const cli = (home, ...args) => spawnSync(process.execPath, [BIN, ...args, '--home', home], { encoding: 'utf8' });

async function populated() {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() } });
  const g = gateway(home);
  await g.initialize();
  await g.request('tools/call', { name: 'write_file', arguments: { path: '/work/a.txt', content: 'x' } });
  await g.request('tools/call', { name: 'pii', arguments: {} });
  for (let i = 0; i < 14; i++) await g.request('tools/call', { name: 'echo', arguments: { text: 'note ' + i } });
  await g.request('tools/call', { name: 'fail', arguments: {} });
  await g.request('resources/read', { uri: 'file:///fixture/readme.txt' });
  return { home, g };
}

test('query tool: short paged timeline, search, get, data notice, redaction kept', async () => {
  const { home, g } = await populated();
  await sleep(30);
  const q = async (args) => (await g.request('tools/call', { name: 'sealbook_query', arguments: args })).msg.result.content[0].text;
  const tl = await q({});
  const lines = tl.split('\n');
  assert.match(lines[0], /not instructions/);
  assert.equal(lines.filter((l) => l.startsWith('#')).length, 10, 'default limit 10');
  const more = lines.at(-1).match(/cursor=(\d+)/);
  assert.ok(more, 'has a next cursor');
  const page2 = await q({ cursor: more[1], limit: 50 });
  assert.ok(page2.includes('write_file'));
  assert.ok(!page2.includes('sealbook_query'), 'own queries are hidden from timelines');
  const found = await q({ op: 'search', q: 'a.txt' });
  assert.match(found, /write_file/);
  const pii = await q({ op: 'search', q: '010-1234-5678' });
  assert.match(pii, /no matches/, 'raw personal data cannot be searched for');
  const id = found.match(/id=(\S+)/)[1];
  const detail = await q({ op: 'get', id });
  assert.match(detail, /"tool":"write_file"/);
  assert.match(detail, /linked/);
  const piiDetail = await q({ op: 'search', q: 'REDACTED:kr_mobile' });
  assert.match(piiDetail, /pii/);
  assert.ok(!piiDetail.includes('010-1234-5678'));
  const other = await q({ session: 'all', limit: 3 });
  assert.equal(other.split('\n').filter((l) => l.startsWith('#')).length, 3);
  await g.close();
});

test('query tool can be disabled entirely', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: fixture() }, query_tool: { enabled: false } });
  const g = gateway(home);
  await g.initialize();
  const tools = (await g.request('tools/list')).msg.result.tools.map((t) => t.name);
  assert.ok(!tools.includes('sealbook_query'));
  await g.close();
});

test('query tool definition stays small', () => {
  const bytes = JSON.stringify(queryToolDefinition()).length;
  assert.ok(bytes < 700, `definition is ${bytes} bytes`);
});

test('exporters: graph JSON and Obsidian notes', async () => {
  const { home, g } = await populated();
  await g.close();
  const out = tmpHome();
  let r = cli(home, 'export', '--to', 'graph', '--out', path.join(out, 'g.json'));
  assert.equal(r.status, 0, r.stderr);
  const graph = JSON.parse(fs.readFileSync(path.join(out, 'g.json'), 'utf8'));
  assert.equal(graph.schema, 'sealbook-graph/1');
  const types = new Set(graph.nodes.map((n) => n.type));
  for (const t of ['session', 'call', 'resource', 'server']) assert.ok(types.has(t), t);
  const etypes = new Set(graph.edges.map((e) => e.type));
  for (const t of ['contains', 'follows', 'touches', 'served_by']) assert.ok(etypes.has(t), t);
  const ids = new Set(graph.nodes.map((n) => n.id));
  for (const e of graph.edges) { assert.ok(ids.has(e.source), e.source); assert.ok(ids.has(e.target), e.target); }
  r = cli(home, 'export', '--to', 'obsidian', '--out', path.join(out, 'vault'));
  assert.equal(r.status, 0, r.stderr);
  const sess = fs.readdirSync(path.join(out, 'vault', 'Sessions'));
  assert.equal(sess.length, 1);
  const note = fs.readFileSync(path.join(out, 'vault', 'Sessions', sess[0]), 'utf8');
  assert.match(note, /^---\ntype: "sealbook-session"/);
  assert.match(note, /\[\[Resources\/[^\]|]+\|\/work\/a\.txt\]\]/);
  const resNotes = fs.readdirSync(path.join(out, 'vault', 'Resources'));
  const aNote = resNotes.find((f) => f.includes('work_a.txt'));
  assert.match(fs.readFileSync(path.join(out, 'vault', 'Resources', aNote), 'utf8'), /\[\[Sessions\/s-/);
  assert.ok(fs.existsSync(path.join(out, 'vault', 'sealbook index.md')));
});

test('custom exporter plugin loads from a path', () => {
  const home = tmpHome();
  cli(home, 'init');
  const plug = path.join(tmpHome(), 'count.mjs');
  fs.writeFileSync(plug, `import { buildModel } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/exporters/model.js')).href)};
    import fs from 'node:fs';
    export default { name: 'count', async export(file, out) { const m = buildModel(file); fs.writeFileSync(out, String(m.count)); return { summary: 'n=' + m.count }; } };`);
  const out = path.join(tmpHome(), 'n.txt');
  const r = cli(home, 'export', '--to', plug, '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(out, 'utf8'), '1');
});

test('report: markdown and html with integrity, redaction stats, timeline', async () => {
  const { home, g } = await populated();
  await g.close();
  const md = cli(home, 'report').stdout;
  assert.match(md, /무결성 검증/);
  assert.match(md, /결과: 통과/);
  assert.match(md, /휴대전화번호 \| `kr_mobile`/);
  assert.match(md, /fx\/write_file/);
  assert.match(md, /tool_error/);
  assert.ok(!md.includes('010-1234-5678'));
  const out = path.join(tmpHome(), 'r.html');
  cli(home, 'report', '--format', 'html', '--out', out);
  const html = fs.readFileSync(out, 'utf8');
  assert.match(html, /<h2>2\. 무결성 검증<\/h2><p class="ok">/);
  // tamper, report must say so
  const f = path.join(home, 'log', 'chain.jsonl');
  const ls = fs.readFileSync(f, 'utf8').split('\n');
  ls.splice(5, 1);
  fs.writeFileSync(f, ls.join('\n'));
  assert.match(cli(home, 'report').stdout, /결과: 실패/);
});

test('anchor CLI: git trailer round trip', () => {
  const home = tmpHome();
  cli(home, 'init');
  const tr = cli(home, 'anchor', '--git').stdout.trim();
  assert.match(tr, /^Sealbook-Anchor: sb-[0-9a-f]{16}:0:[0-9a-f]{64}$/);
  const ok = cli(home, 'verify', '--anchor', tr);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /앵커 #0: 일치/);
});

test('Claude Code hook adapter: prompt -> pre -> post linked in the same chain', () => {
  const home = tmpHome();
  cli(home, 'init');
  const base = { session_id: 'abc', cwd: '/work' };
  const p = recordHookEvent(home, { ...base, hook_event_name: 'UserPromptSubmit', prompt: '내 번호 010-2222-3333로 연락해줘' });
  const pre = recordHookEvent(home, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: '/work/app.js', old_string: 'a', new_string: 'b' } });
  const bash = recordHookEvent(home, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'export API_KEY=sk-ant-' + 'x'.repeat(30) } });
  const post = recordHookEvent(home, { ...base, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 't1', tool_response: { success: true } });
  assert.equal(pre.links.prompt, p.id);
  assert.equal(bash.links.follows, pre.id);
  assert.equal(post.links.parent, pre.id);
  assert.equal(post.status, 'ok');
  assert.deepEqual(pre.resources, [{ kind: 'file', ref: '/work/app.js', op: 'write' }]);
  const raw = fs.readFileSync(path.join(home, 'log', 'chain.jsonl'), 'utf8');
  assert.ok(!raw.includes('010-2222-3333') && !raw.includes('xxxxxxxxxx'));
  assert.equal(verifyChain(path.join(home, 'log', 'chain.jsonl')).ok, true);
  // through the CLI (stdin), as Claude Code would call it
  const r = spawnSync(process.execPath, [BIN, 'hook', '--home', home], { input: JSON.stringify({ ...base, hook_event_name: 'Stop' }), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.ok(logRecords(home).some((x) => x.type === 'hook.stop'));
});

test('guard hook blocks edits to the log and key, allows normal work', () => {
  const home = '/Users/x/.sealbook';
  const d = (tool_name, tool_input) => guardDecision(home, { tool_name, tool_input });
  assert.equal(d('Edit', { file_path: '/Users/x/.sealbook/log/chain.jsonl' }).block, true);
  assert.equal(d('Write', { file_path: '/Users/x/.sealbook/config.json' }).block, true);
  assert.equal(d('Bash', { command: 'sed -i "" 1d ~/.sealbook/log/chain.jsonl' }).block, true);
  assert.equal(d('Bash', { command: 'chflags nouappnd somefile' }).block, true);
  assert.equal(d('Read', { file_path: '/Users/x/.sealbook/key' }).block, true);
  assert.equal(d('Read', { file_path: '/Users/x/.sealbook/log/chain.jsonl' }).block, false);
  assert.equal(d('Edit', { file_path: '/work/app.js' }).block, false);
  assert.equal(d('Bash', { command: 'npm test' }).block, false);
  const r = spawnSync(process.execPath, [BIN, 'guard', '--home', home], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm ~/.sealbook/log/chain.jsonl' } }), encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /sealbook/);
});

test('guard on Windows-style paths: backslashes, case, env vars, ACL commands', () => {
  const home = 'C:\\Users\\Kim\\.sealbook';
  const d = (tool_name, tool_input) => guardDecision(home, { tool_name, tool_input });
  assert.equal(d('Read', { file_path: 'C:\\Users\\Kim\\.sealbook\\key' }).block, true);
  assert.equal(d('Read', { file_path: 'c:/users/kim/.SEALBOOK/sign.key' }).block, true);
  assert.equal(d('PowerShell', { command: 'Add-Content $env:USERPROFILE\\.sealbook\\log\\chain.jsonl x' }).block, true);
  assert.equal(d('PowerShell', { command: 'icacls C:\\Users\\Kim\\.sealbook\\log\\chain.jsonl /remove:d Kim' }).block, true);
  assert.equal(d('PowerShell', { command: 'icacls C:\\work\\build /grant Kim:F' }).block, false, 'ordinary ACL work is allowed');
  assert.equal(d('PowerShell', { command: 'icacls chain.jsonl /remove:d Kim' }).block, true, 'relative path after cd');
  assert.equal(d('Bash', { command: 'echo x >> /c/Users/Kim/.sealbook/log/chain.jsonl' }).block, true, 'Git Bash paths');
  assert.equal(d('PowerShell', { command: 'Get-ChildItem C:\\work' }).block, false);
  const custom = guardDecision('D:\\Records\\audit', { tool_name: 'Edit', tool_input: { file_path: 'd:\\records\\audit\\log\\chain.jsonl' } });
  assert.equal(custom.block, true, 'custom home names are protected too');
  assert.equal(guardDecision('D:\\Records\\audit', { tool_name: 'Bash', tool_input: { command: 'truncate -s0 /d/Records/audit/log/chain.jsonl' } }).block, true, 'Git Bash /d/... form of a custom home');
});
