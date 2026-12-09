import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyTree, removeTree } from '../core/fsutil.js';
import { loadConfig, paths } from '../core/config.js';
import { defaultSocket } from '../daemon/daemon.js';

/**
 * `sealbook setup <agent>`: connect an agent to SealBook.
 *  - hooks: record prompts and built-in tool calls (shell, file edits) + guard the log
 *  - mcp:   add SealBook as an MCP server; with --wrap, move the agent's MCP servers behind it
 * Dry run by default (prints the plan). --apply writes, keeping a .bak-sealbook-<time> copy of every file it changes.
 * --remove takes SealBook out again (and moves wrapped servers back).
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MARK = 'sealbook';

/** Copy the runtime into ~/.sealbook/runtime so hook commands survive npx cache cleanups and upgrades. */
export function installRuntime(home) {
  const dest = path.join(home, 'runtime');
  const tmp = dest + '.tmp-' + process.pid;
  removeTree(tmp);
  fs.mkdirSync(tmp, { recursive: true });
  for (const x of ['bin', 'src', 'package.json']) copyTree(path.join(ROOT, x), path.join(tmp, x));
  if (fs.existsSync(path.join(ROOT, 'native', 'bin'))) copyTree(path.join(ROOT, 'native', 'bin'), path.join(tmp, 'native', 'bin'));
  removeTree(dest);
  fs.renameSync(tmp, dest);
  return path.join(dest, 'bin', 'sealbook.js');
}

// Windows: plain "C:\path with space" (cmd.exe style); elsewhere JSON-style quoting is fine for sh
const q = (s) => (process.platform === 'win32'
  ? (/[\s"&|<>^()%!,;=]/.test(s) ? '"' + String(s).replace(/"/g, '\\"') + '"' : s)
  : (/[\s"'$`\\]/.test(s) ? JSON.stringify(s) : s));

/** Prebuilt native forwarder for this platform, if the package ships one (see native/sealbook-hook). */
export function forwarderPath(root = ROOT) {
  const exe = process.platform === 'win32' ? 'sealbook-hook.exe' : 'sealbook-hook';
  const f = path.join(root, 'native', 'bin', `${process.platform}-${process.arch}`, exe);
  return fs.existsSync(f) ? f : null;
}

/**
 * First word of a hook command. Agents run hooks through different shells (Git Bash, cmd, and on some Windows
 * machines PowerShell). PowerShell reads a command line that *starts* with a quoted path as a plain string and fails
 * ("A hook gave no usable answer"), so the first word must never be quoted:
 *   1. `node` when the same Node is found on PATH, 2. the bare path when it has no spaces, 3. quoted (bash/cmd only).
 */
export function programToken(exe, { platform = process.platform, pathNode = undefined } = {}) {
  if (platform !== 'win32') return q(exe);
  const onPath = pathNode !== undefined ? pathNode : (() => {
    try {
      const r = spawnSync('where', ['node'], { encoding: 'utf8', windowsHide: true });
      return (r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || null;
    } catch { return null; }
  })();
  if (onPath && path.win32.resolve(onPath).toLowerCase() === path.win32.resolve(exe).toLowerCase()) return 'node';
  if (!/[\s"&|<>^()%!,;=']/.test(exe)) return exe;
  return '"' + exe + '"';
}

function commands(home, script, opts = {}) {
  // --no-warnings: hooks must stay silent in the agent's UI
  const base = `${programToken(process.execPath, opts)} --no-warnings ${q(script)}`;
  const h = home === path.join(os.homedir(), '.sealbook') ? '' : ` --home ${q(home)}`;
  const fwd = opts.native === false ? null : forwarderPath(path.resolve(path.dirname(script), '..'));
  if (fwd) {
    // fast path: native forwarder -> running recorder; slow path (recorder down): the Node hook, which also starts one
    const { defaultSocket } = opts;
    const sock = q(defaultSocket(home));
    const fw = programToken(fwd, { ...opts, pathNode: null });
    return {
      hook: (agent, event) => (event === 'SessionStart'
        // once per session and may need to print a recap: the plain Node hook is fine here
        ? `${base} hook --agent ${agent}${event ? ' --event ' + event : ''}${h}`
        : `${fw} --socket ${sock} --agent ${agent}${event ? ' --event ' + event : ''} -- ${base} hook --agent ${agent}${event ? ' --event ' + event : ''} --start-daemon${h}`),
      guard: `${fw} --socket ${sock} --guard -- ${base} guard${h}`,
      mcp: { command: process.execPath, args: [script, 'serve', ...(h ? ['--home', home] : [])] },
      native: true,
    };
  }
  return {
    hook: (agent, event) => `${base} hook --agent ${agent}${event ? ' --event ' + event : ''}${h}`,
    guard: `${base} guard${h}`,
    mcp: { command: process.execPath, args: [script, 'serve', ...(h ? ['--home', home] : [])] },
  };
}

const HOME = () => os.homedir();
const isOurs = (cmd) => typeof cmd === 'string' && (/sealbook(\.js)?["']?\s+(hook|guard)\b/.test(cmd) || /sealbook-hook(\.exe)?["']?\s/.test(cmd));

/** Agents SealBook knows how to wire up. */
export const TARGETS = {
  'claude-code': {
    label: 'Claude Code',
    detect: () => fs.existsSync(path.join(HOME(), '.claude')),
    hooksFile: (o) => (o.project ? path.join(process.cwd(), '.claude', 'settings.json') : path.join(HOME(), '.claude', 'settings.json')),
    events: { PreToolUse: '*', PostToolUse: '*', UserPromptSubmit: null, SessionStart: null, Stop: null },
    guardEvent: 'PreToolUse', guardMatcher: 'Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|Read',
    mcpNote: 'claude mcp add sealbook -s user -- <node> <sealbook.js> serve',
  },
  codex: {
    label: 'Codex',
    detect: () => fs.existsSync(path.join(HOME(), '.codex')),
    hooksFile: (o) => (o.project ? path.join(process.cwd(), '.codex', 'hooks.json') : path.join(HOME(), '.codex', 'hooks.json')),
    events: { PreToolUse: '*', PostToolUse: '*', UserPromptSubmit: null, SessionStart: null, Stop: null },
    guardEvent: 'PreToolUse', guardMatcher: '*',
    toml: () => path.join(HOME(), '.codex', 'config.toml'),
  },
  gemini: {
    label: 'Gemini CLI',
    detect: () => fs.existsSync(path.join(HOME(), '.gemini')),
    hooksFile: (o) => (o.project ? path.join(process.cwd(), '.gemini', 'settings.json') : path.join(HOME(), '.gemini', 'settings.json')),
    events: { BeforeTool: '.*', AfterTool: '.*', BeforeAgent: null, SessionStart: null, SessionEnd: null },
    guardEvent: 'BeforeTool', guardMatcher: 'run_shell_command|write_file|replace|read_file',
    mcpFile: (o) => (o.project ? path.join(process.cwd(), '.gemini', 'settings.json') : path.join(HOME(), '.gemini', 'settings.json')),
    mcpKey: 'mcpServers',
  },
  cursor: {
    label: 'Cursor',
    experimental: 'hooks file format is not confirmed from Cursor\'s public docs; MCP part is standard',
    detect: () => fs.existsSync(path.join(HOME(), '.cursor')),
    hooksFile: (o) => (o.project ? path.join(process.cwd(), '.cursor', 'hooks.json') : path.join(HOME(), '.cursor', 'hooks.json')),
    events: { beforeSubmitPrompt: null, preToolUse: null, postToolUse: null, postToolUseFailure: null, stop: null },
    guardEvent: 'preToolUse',
    cursorStyle: true,
    mcpFile: (o) => (o.project ? path.join(process.cwd(), '.cursor', 'mcp.json') : path.join(HOME(), '.cursor', 'mcp.json')),
    mcpKey: 'mcpServers',
  },
  'claude-desktop': {
    label: 'Claude Desktop',
    detect: () => fs.existsSync(path.dirname(TARGETS['claude-desktop'].mcpFile({}))),
    mcpFile: () => (process.platform === 'darwin'
      ? path.join(HOME(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(HOME(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
        : path.join(HOME(), '.config', 'Claude', 'claude_desktop_config.json')),
    mcpKey: 'mcpServers',
  },
  vscode: {
    label: 'VS Code (workspace)',
    detect: () => fs.existsSync(path.join(process.cwd(), '.vscode')),
    mcpFile: () => path.join(process.cwd(), '.vscode', 'mcp.json'),
    mcpKey: 'servers',
  },
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`${file} 를 JSON으로 읽지 못했다 (주석이 있으면 직접 고쳐야 한다): ${e.message}`);
  }
}

/** Claude Code / Codex / Gemini share the { Event: [{ matcher, hooks: [{type, command}] }] } shape. */
function withHooks(json, t, cmds, agent, remove) {
  const out = JSON.parse(JSON.stringify(json));
  if (t.cursorStyle) {
    out.version = out.version || 1;
    out.hooks = out.hooks || {};
    for (const ev of Object.keys(out.hooks)) out.hooks[ev] = (out.hooks[ev] || []).filter((h) => !isOurs(h.command));
    if (!remove) {
      for (const ev of Object.keys(t.events)) (out.hooks[ev] = out.hooks[ev] || []).push({ command: cmds.hook(agent, ev) });
      out.hooks[t.guardEvent].unshift({ command: cmds.guard });
    }
    for (const ev of Object.keys(out.hooks)) if (!out.hooks[ev].length) delete out.hooks[ev];
    return out;
  }
  out.hooks = out.hooks || {};
  for (const ev of Object.keys(out.hooks)) {
    out.hooks[ev] = (out.hooks[ev] || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h.command)) })).filter((g) => g.hooks.length);
    if (!out.hooks[ev].length) delete out.hooks[ev];
  }
  if (!remove) {
    for (const [ev, matcher] of Object.entries(t.events)) {
      (out.hooks[ev] = out.hooks[ev] || []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmds.hook(agent), ...(agent === 'gemini' ? { name: MARK } : {}) }] });
    }
    out.hooks[t.guardEvent].unshift({ matcher: t.guardMatcher, hooks: [{ type: 'command', command: cmds.guard, ...(agent === 'gemini' ? { name: MARK + '-guard' } : {}) }] });
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

function withMcp(json, t, cmds, { wrap, remove }, sbCfg, agent) {
  const out = JSON.parse(JSON.stringify(json));
  const key = t.mcpKey;
  out[key] = out[key] || {};
  const moved = {};
  if (remove) {
    delete out[key][MARK];
    for (const [name, spec] of Object.entries(sbCfg.servers || {})) {
      if (spec && spec._from === agent) { const { _from, ...rest } = spec; out[key][name] = rest; moved[name] = true; }
    }
  } else {
    if (wrap) {
      for (const [name, spec] of Object.entries(out[key])) {
        if (name === MARK) continue;
        moved[name] = { ...spec, _from: agent };
        delete out[key][name];
      }
    }
    out[key][MARK] = key === 'servers' ? { type: 'stdio', ...cmds.mcp } : { ...cmds.mcp };
  }
  if (!Object.keys(out[key]).length) delete out[key];
  return { json: out, moved };
}

function tomlWithCodex(text, cmds, remove) {
  let s = text || '';
  // drop our previous block
  s = s.replace(/\n?# >>> sealbook[\s\S]*?# <<< sealbook\n?/g, '\n');
  if (!remove) {
    const featuresOn = /^\s*\[features\][^[]*^\s*hooks\s*=\s*true/m.test(s);
    let block = '# >>> sealbook (added by `sealbook setup codex`)\n';
    block += `[mcp_servers.sealbook]\ncommand = ${JSON.stringify(cmds.mcp.command)}\nargs = ${JSON.stringify(cmds.mcp.args)}\n`;
    block += '# <<< sealbook\n';
    if (!featuresOn) {
      if (/^\s*\[features\]\s*$/m.test(s)) s = s.replace(/^(\s*\[features\]\s*)$/m, '$1\nhooks = true # sealbook');
      else block = block.replace('# <<< sealbook\n', '[features]\nhooks = true\n# <<< sealbook\n');
    }
    s = s.replace(/\s*$/, '\n\n') + block;
  } else s = s.replace(/^hooks = true # sealbook\n/m, '');
  return s.replace(/\n{3,}/g, '\n\n');
}

function backupAndWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = null;
  if (fs.existsSync(file)) {
    backup = `${file}.bak-sealbook-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, backup);
  }
  const tmp = file + '.tmp-sealbook';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
  return backup;
}

/** Build (and with apply, perform) the change plan for one agent. */
export function setupAgent(home, agent, opts = {}) {
  const t = TARGETS[agent];
  if (!t) throw new Error(`모르는 에이전트: ${agent} (가능: ${Object.keys(TARGETS).join(', ')})`);
  const script = opts.apply && !opts.remove && !opts.script ? installRuntime(home) : (opts.script || path.join(home, 'runtime', 'bin', 'sealbook.js'));
  const cmds = commands(home, script, { native: opts.native, defaultSocket });
  const changes = [];
  const sbCfgFile = paths(home).config;
  const sbCfg = fs.existsSync(sbCfgFile) ? JSON.parse(fs.readFileSync(sbCfgFile, 'utf8')) : {};
  if (t.hooksFile && opts.hooks !== false) {
    const f = t.hooksFile(opts);
    const before = readJson(f);
    changes.push({ file: f, what: opts.remove ? 'SealBook 훅 제거' : '훅 추가 (기록 + 기록 보호)', before, after: withHooks(before, t, cmds, agent, opts.remove), kind: 'json' });
  }
  if (t.mcpFile && opts.mcp !== false) {
    const f = t.mcpFile(opts);
    const before = readJson(f);
    const { json, moved } = withMcp(f === (t.hooksFile && t.hooksFile(opts)) ? changes.find((c) => c.file === f)?.after || before : before, t, cmds, opts, sbCfg, agent);
    const existing = changes.find((c) => c.file === f);
    if (existing) existing.after = json; else changes.push({ file: f, what: opts.remove ? 'SealBook MCP 제거' : opts.wrap ? 'MCP 서버를 SealBook 뒤로 옮김' : 'SealBook MCP 추가', before, after: json, kind: 'json' });
    const names = Object.keys(moved);
    if (names.length) {
      const next = { ...sbCfg, servers: { ...(sbCfg.servers || {}) } };
      for (const n of names) { if (opts.remove) delete next.servers[n]; else next.servers[n] = moved[n]; }
      changes.push({ file: sbCfgFile, what: opts.remove ? `SealBook 설정에서 ${names.join(', ')} 되돌림` : `SealBook 설정에 ${names.join(', ')} 추가`, before: sbCfg, after: next, kind: 'json' });
    }
  }
  if (t.toml && opts.mcp !== false) {
    const f = t.toml();
    const before = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    changes.push({ file: f, what: opts.remove ? 'SealBook MCP·훅 기능 제거' : 'SealBook MCP 추가 + 훅 기능 켜기', before, after: tomlWithCodex(before, cmds, opts.remove), kind: 'text' });
  }
  const real = changes.filter((c) => JSON.stringify(c.before) !== JSON.stringify(c.after));
  const done = [];
  if (opts.apply) {
    for (const c of real) {
      const content = c.kind === 'json' ? JSON.stringify(c.after, null, 2) + '\n' : c.after;
      done.push({ file: c.file, backup: backupAndWrite(c.file, content) });
    }
  }
  const mcpNote = t.mcpNote ? `claude mcp add sealbook -s user -- ${[cmds.mcp.command, ...cmds.mcp.args].map(q).join(' ')}` : null;
  return { agent, label: t.label, experimental: t.experimental, mcpNote, changes: real, done };
}

export function detectAgents() {
  return Object.entries(TARGETS).filter(([, t]) => { try { return t.detect(); } catch { return false; } }).map(([k]) => k);
}

export function renderPlan(r, opts) {
  const L = [`■ ${r.label}${r.experimental ? ' (시험판: ' + r.experimental + ')' : ''}`];
  if (!r.changes.length) L.push('  바꿀 것이 없다 (이미 연결돼 있음)');
  for (const c of r.changes) {
    L.push(`  ${opts.apply ? '✔' : '·'} ${c.what}: ${c.file}`);
    if (!opts.apply && c.kind === 'json') {
      const added = JSON.stringify(c.after, null, 2).split('\n').filter((l) => /sealbook/.test(l)).slice(0, 6);
      for (const l of added) L.push('      + ' + l.trim());
    }
  }
  for (const d of r.done) if (d.backup) L.push(`    백업: ${d.backup}`);
  if (r.mcpNote && !opts.remove) L.push(`  · MCP는 이 명령으로 직접 추가: ${r.mcpNote}`);
  return L.join('\n');
}
