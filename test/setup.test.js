import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpHome, BIN } from './helpers.js';

// Every test runs with a fake HOME: the real agent configs on this machine are never touched.
function fakeHome() {
  const h = tmpHome();
  for (const d of ['.claude', '.codex', '.gemini', '.cursor']) fs.mkdirSync(path.join(h, d));
  fs.writeFileSync(path.join(h, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { fs: { command: 'npx', args: ['-y', 'fs-server'] } } }));
  fs.writeFileSync(path.join(h, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] }] }, theme: 'dark' }));
  fs.writeFileSync(path.join(h, '.codex', 'config.toml'), 'model = "x"\n\n[features]\nweb = true\n');
  fs.writeFileSync(path.join(h, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: { search: { command: 'srv' } } }));
  return h;
}
const sb = (h, ...a) => spawnSync(process.execPath, [BIN, 'setup', ...a, '--home', path.join(h, '.sealbook')], { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: h, USERPROFILE: h } });
const J = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('setup: dry run changes nothing', () => {
  const h = fakeHome();
  const before = fs.readFileSync(path.join(h, '.claude', 'settings.json'), 'utf8');
  const r = sb(h, '--all');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /미리보기/);
  assert.equal(fs.readFileSync(path.join(h, '.claude', 'settings.json'), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(h, '.codex', 'hooks.json')));
});

test('setup --apply wires every agent, keeps user settings and backups; --remove undoes it', () => {
  const h = fakeHome();
  const r = sb(h, 'claude-code', 'codex', 'gemini', 'cursor', '--apply', '--wrap');
  assert.equal(r.status, 0, r.stderr);
  // Claude Code: own hook kept, ours added, guard first on PreToolUse
  const cc = J(path.join(h, '.claude', 'settings.json'));
  assert.equal(cc.theme, 'dark');
  assert.ok(JSON.stringify(cc).includes('my-own-hook'));
  assert.match(cc.hooks.PreToolUse[0].hooks[0].command, /sealbook\.js"? guard( --home .*)?$/);
  assert.ok(cc.hooks.UserPromptSubmit[0].hooks[0].command.includes('hook --agent claude-code'));
  assert.ok(fs.readdirSync(path.join(h, '.claude')).some((f) => f.startsWith('settings.json.bak-sealbook-')));
  // Codex: hooks.json + config.toml (mcp server + features.hooks)
  const cx = J(path.join(h, '.codex', 'hooks.json'));
  assert.ok(cx.hooks.PostToolUse[0].hooks[0].command.includes('--agent codex'));
  const toml = fs.readFileSync(path.join(h, '.codex', 'config.toml'), 'utf8');
  assert.match(toml, /\[mcp_servers\.sealbook\]/);
  assert.match(toml, /\[features\]\nhooks = true # sealbook\nweb = true/);
  // Gemini: hooks + MCP in the same settings.json, wrapped server moved into SealBook
  const gm = J(path.join(h, '.gemini', 'settings.json'));
  assert.ok(gm.hooks.BeforeTool.some((g) => g.hooks[0].command.includes('--agent gemini')));
  assert.deepEqual(Object.keys(gm.mcpServers), ['sealbook']);
  // Cursor: hooks.json (flat style) + mcp.json wrapped
  const cu = J(path.join(h, '.cursor', 'hooks.json'));
  assert.equal(cu.version, 1);
  assert.match(cu.hooks.preToolUse[0].command, /guard$/);
  assert.deepEqual(Object.keys(J(path.join(h, '.cursor', 'mcp.json')).mcpServers), ['sealbook']);
  const sbc = J(path.join(h, '.sealbook', 'config.json'));
  assert.deepEqual(Object.keys(sbc.servers).sort(), ['fs', 'search']);
  assert.equal(sbc.servers.fs._from, 'cursor');
  // runtime copy exists and works
  assert.ok(fs.existsSync(path.join(h, '.sealbook', 'runtime', 'bin', 'sealbook.js')));
  // second run is a no-op
  assert.match(sb(h, 'claude-code', '--apply').stdout, /바꿀 것이 없다/);
  // remove: our entries go away, wrapped servers come back
  const rm = sb(h, 'claude-code', 'codex', 'gemini', 'cursor', '--apply', '--remove');
  assert.equal(rm.status, 0, rm.stderr);
  const cc2 = J(path.join(h, '.claude', 'settings.json'));
  assert.ok(!JSON.stringify(cc2).includes('sealbook'));
  assert.ok(JSON.stringify(cc2).includes('my-own-hook'));
  assert.deepEqual(Object.keys(J(path.join(h, '.cursor', 'mcp.json')).mcpServers), ['fs']);
  assert.deepEqual(Object.keys(J(path.join(h, '.gemini', 'settings.json')).mcpServers), ['search']);
  assert.ok(!fs.readFileSync(path.join(h, '.codex', 'config.toml'), 'utf8').includes('sealbook'));
});

test('setup: wired hook command actually records', () => {
  const h = fakeHome();
  sb(h, 'gemini', '--apply', '--no-mcp');
  const gm = J(path.join(h, '.gemini', 'settings.json'));
  const cmd = gm.hooks.BeforeTool.find((g) => g.hooks[0].command.includes('--agent gemini')).hooks[0].command;
  const r = spawnSync(cmd, { shell: true, timeout: 30000, input: JSON.stringify({ hook_event_name: 'BeforeTool', session_id: 'q', tool_name: 'run_shell_command', tool_input: { command: 'ls' } }), encoding: 'utf8', env: { ...process.env, HOME: h, USERPROFILE: h } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '{}');
  const log = fs.readFileSync(path.join(h, '.sealbook', 'log', 'chain.jsonl'), 'utf8');
  assert.match(log, /"session":"gm-q"/);
});

test('setup works when the user folder has Korean letters and spaces (C:\\Users\\홍 길동)', () => {
  const h = path.join(tmpHome(), '홍 길동');
  fs.mkdirSync(path.join(h, '.claude'), { recursive: true });
  const r = sb(h, 'claude-code', '--apply');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(h, '.sealbook', 'runtime', 'bin', 'sealbook.js')));
  assert.match(r.stdout, /claude mcp add sealbook -s user -- /, 'prints a ready-to-paste MCP command');
  const again = sb(h, 'claude-code', '--apply');
  assert.equal(again.status, 0, 'runtime is replaced cleanly on a second run');
  const cmd = J(path.join(h, '.claude', 'settings.json')).hooks.UserPromptSubmit[0].hooks[0].command;
  const run = spawnSync(cmd, { shell: true, timeout: 30000, input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'kr', prompt: '안녕' }), encoding: 'utf8', env: { ...process.env, HOME: h, USERPROFILE: h } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(fs.readFileSync(path.join(h, '.sealbook', 'log', 'chain.jsonl'), 'utf8'), /"session":"cc-kr"/);
});

test('Windows hook commands never start with a quoted word (PowerShell reads that as a string)', async () => {
  const { programToken } = await import('../src/setup/setup.js');
  const exe = 'C:\\Program Files\\nodejs\\node.exe';
  assert.equal(programToken(exe, { platform: 'win32', pathNode: 'C:\\Program Files\\nodejs\\node.exe' }), 'node');
  assert.equal(programToken('C:\\nodejs\\node.exe', { platform: 'win32', pathNode: null }), 'C:\\nodejs\\node.exe');
  assert.equal(programToken(exe, { platform: 'win32', pathNode: 'C:\\other\\node.exe' }), '"' + exe + '"');
  assert.equal(programToken('/usr/local/bin/node', { platform: 'darwin' }), '/usr/local/bin/node');
});
