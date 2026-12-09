import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadKey, paths } from '../core/config.js';
import { ChainStore } from '../core/store.js';
import { RecordBuilder, extractResources } from '../core/pipeline.js';
import { withFileLock } from '../core/lock.js';
import { storeOptions } from '../core/signing.js';

/**
 * Hook adapter for coding agents: records prompts, tool calls (including shell commands and file edits
 * that never go through MCP) into the same chain. One normalizer per agent; all of them produce
 *   { agent, event: prompt|pre|post|session_start|session_end|stop|other, session, tool, input, response, key, cwd, prompt, failed }
 * Never blocks the agent: callers always exit 0 and print nothing.
 */

export const AGENTS = {
  'claude-code': { label: 'Claude Code', prefix: 'cc' },
  codex: { label: 'Codex', prefix: 'cx' },
  gemini: { label: 'Gemini CLI', prefix: 'gm' },
  cursor: { label: 'Cursor', prefix: 'cu' },
  generic: { label: 'Agent', prefix: 'ag' },
};

const CLAUDE_EVENTS = { UserPromptSubmit: 'prompt', PreToolUse: 'pre', PostToolUse: 'post', PostToolUseFailure: 'post', SessionStart: 'session_start', SessionEnd: 'session_end', Stop: 'stop', SubagentStop: 'stop' };
const GEMINI_EVENTS = { BeforeAgent: 'prompt', BeforeTool: 'pre', AfterTool: 'post', SessionStart: 'session_start', SessionEnd: 'session_end', AfterAgent: 'stop' };
const CURSOR_EVENTS = {
  beforeSubmitPrompt: 'prompt', preToolUse: 'pre', postToolUse: 'post', postToolUseFailure: 'post',
  beforeShellExecution: 'pre', afterShellExecution: 'post', beforeMCPExecution: 'pre', afterMCPExecution: 'post',
  beforeReadFile: 'pre', afterFileEdit: 'edit', sessionStart: 'session_start', sessionEnd: 'session_end', stop: 'stop',
};

/** Guess which agent sent a hook payload (an explicit --agent always wins). */
export function detectAgent(input, hint) {
  if (hint && AGENTS[hint]) return hint;
  const ev = input.hook_event_name || '';
  if (GEMINI_EVENTS[ev]) return 'gemini';
  if (input.conversation_id !== undefined || CURSOR_EVENTS[ev]) return 'cursor';
  if (input.turn_id !== undefined || (input.model !== undefined && CLAUDE_EVENTS[ev])) return 'codex';
  if (CLAUDE_EVENTS[ev]) return 'claude-code';
  return 'generic';
}

function cmdOf(input) {
  if (!input || typeof input !== 'object') return '';
  const c = input.command ?? input.cmd;
  return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : '';
}

export function normalizeHook(input, { agent: hint, event: evHint } = {}) {
  const agent = detectAgent(input, hint);
  const ev = evHint || input.hook_event_name || input.event || '';
  const map = agent === 'gemini' ? GEMINI_EVENTS : agent === 'cursor' ? CURSOR_EVENTS : CLAUDE_EVENTS;
  let event = map[ev] || 'other';
  const sid = input.session_id || input.conversation_id || input.sessionId || 'unknown';
  const n = { agent, rawEvent: ev, event, session: `${AGENTS[agent].prefix}-${sid}`, cwd: input.cwd || (Array.isArray(input.workspace_roots) ? input.workspace_roots[0] : undefined) };
  if (event === 'prompt') { n.prompt = input.prompt ?? input.text ?? ''; return n; }
  if (agent === 'cursor' && /ShellExecution$/.test(ev)) {
    n.tool = 'Shell';
    n.input = { command: input.command };
    n.key = 'shell:' + (input.generation_id || '') + ':' + input.command;
    if (event === 'post') n.response = { output: input.output ?? input.stdout, exit_code: input.exit_code ?? input.exitCode };
  } else if (agent === 'cursor' && ev === 'beforeReadFile') {
    n.tool = 'Read'; n.input = { file_path: input.file_path }; n.key = 'read:' + input.file_path; n.single = true;
  } else if (agent === 'cursor' && event === 'edit') {
    n.event = 'pre'; n.single = true; n.tool = 'Edit';
    n.input = { file_path: input.file_path, edits: input.edits };
    n.key = 'edit:' + input.file_path + ':' + Date.now();
  } else if (event === 'pre' || event === 'post') {
    n.tool = input.tool_name || input.toolName || (agent === 'cursor' && /MCP/.test(ev) ? 'mcp' : 'tool');
    n.input = input.tool_input ?? input.arguments ?? input.args;
    n.key = input.tool_use_id || input.toolUseId || 'tool:' + n.tool;
    if (event === 'post') {
      n.response = input.tool_response ?? input.tool_output ?? input.result ?? input.output;
      const r = n.response;
      n.failed = /Failure$/.test(ev) || Boolean(r && typeof r === 'object' && (r.is_error || r.isError || r.error || r.interrupted));
      if (input.duration_ms !== undefined) n.duration = Number(input.duration_ms);
    }
  } else {
    const { session_id, transcript_path, hook_event_name, conversation_id, ...rest } = input;
    n.body = rest;
    if (event === 'stop') {
      // the agent's final answer for this turn, so the viewer can show the conversation as people saw it
      n.reply = input.last_assistant_message ?? input.prompt_response ?? (transcript_path ? lastAssistantText(transcript_path) : null);
      if (n.reply && typeof n.reply !== 'string') n.reply = JSON.stringify(n.reply);
    }
  }
  return n;
}

/** Resources a tool touched, including file paths inside apply_patch / unified patches. */
function resourcesFor(n) {
  const res = extractResources(n.input, n.tool);
  const text = typeof n.input === 'string' ? n.input : cmdOf(n.input) || (n.input && typeof n.input.patch === 'string' ? n.input.patch : '');
  for (const m of String(text).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) res.push({ kind: 'file', ref: m[1].trim(), op: 'write' });
  return res;
}

const TYPE = { prompt: 'hook.prompt', pre: 'hook.pre', post: 'hook.post', session_start: 'hook.session_start', session_end: 'hook.session_end', stop: 'hook.stop', other: 'hook.other' };

export function recordHookEvent(home, input, opts = {}) {
  const p = paths(home);
  fs.mkdirSync(p.state, { recursive: true });
  const n = normalizeHook(input, opts);
  // parallel tool calls fire hooks concurrently: serialize per agent session
  return withFileLock(path.join(p.state, 'hook-' + n.session.replace(/[^\w.-]/g, '_') + '.lock'), () => recordLocked(home, n, opts));
}

function recordLocked(home, n, { t = Date.now(), store: shared = null } = {}) {
  const p = paths(home);
  const cfg = loadConfig(home);
  const key = loadKey(home);
  const stateFile = path.join(p.state, 'hook-' + n.session.replace(/[^\w.-]/g, '_') + '.json');
  let st = { prompt: null, last: null, pre: {}, preT: {} };
  try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  st.preT = st.preT || {};
  const links = {};
  const evt = { src: 'hook', session: n.session, type: TYPE[n.event] || 'hook.other', t, links };
  if (n.event === 'prompt') evt.body = { prompt: n.prompt, cwd: n.cwd };
  else if (n.event === 'pre') {
    evt.tool = n.tool;
    evt.body = { tool_input: n.input, cwd: n.cwd };
    const res = resourcesFor(n);
    if (res.length) evt.resources = res;
    if (st.prompt) links.prompt = st.prompt;
    if (st.last) links.follows = st.last;
  } else if (n.event === 'post') {
    evt.tool = n.tool;
    evt.body = { tool_response: n.response };
    if (st.pre[n.key]) links.parent = st.pre[n.key];
  } else if (n.event === 'stop' && n.reply) {
    evt.type = 'agent.reply';
    evt.body = { reply: String(n.reply).slice(0, 8000) };
    if (st.prompt) links.prompt = st.prompt;
  } else evt.body = n.body || {};
  if (!Object.keys(links).length) delete evt.links;
  const builder = new RecordBuilder({ cfg, key, home });
  const rec = builder.lifecycle(evt);
  rec.agent = n.agent;
  const out = [rec];
  if (n.event === 'post') {
    rec.status = n.failed ? 'tool_error' : 'ok';
    if (n.duration !== undefined) rec.dur_ms = n.duration;
    else if (st.preT[n.key]) rec.dur_ms = Math.max(0, t - st.preT[n.key]);
  }
  const store = shared || new ChainStore(p.log, storeOptions(cfg, home, { fsync: 'never' })).open();
  let sealed = store.append(out).filter((r) => r.id === rec.id);
  if (n.single && n.event === 'pre') {
    // events that only fire once (Cursor afterFileEdit / beforeReadFile): close the action right away
    const post = builder.lifecycle({ src: 'hook', session: n.session, type: 'hook.post', t, tool: n.tool, body: { tool_response: null }, links: { parent: rec.id } });
    post.agent = n.agent; post.status = 'ok';
    store.append([post]);
  }
  if (!shared) store.close();
  const s0 = sealed[0];
  if (n.event === 'prompt') st.prompt = s0.id;
  if (n.event === 'pre' && !n.single) {
    st.last = s0.id;
    st.pre[n.key] = s0.id;
    st.preT[n.key] = t;
    const keys = Object.keys(st.pre);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) { delete st.pre[k]; delete st.preT[k]; }
  } else if (n.event === 'pre') st.last = s0.id;
  if (n.event === 'post') { delete st.pre[n.key]; delete st.preT[n.key]; }
  fs.writeFileSync(stateFile, JSON.stringify(st));
  return s0;
}

export async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/** `sealbook hook [--agent claude-code|codex|gemini|cursor] [--event <name>]` — called by the agent. */
export async function hook(home, opts = {}) {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return 0;
    const input = JSON.parse(raw);
    const cfg = loadConfig(home);
    let recap = null;
    if (cfg.recap && cfg.recap.enabled && /^(SessionStart|sessionStart)$/.test(input.hook_event_name || opts.event || '')) {
      const { buildRecap } = await import('../recap/recap.js');
      const { logPath } = await import('../core/config.js');
      const agent = detectAgent(input, opts.agent);
      const session = `${AGENTS[agent].prefix}-${input.session_id || input.conversation_id || 'unknown'}`;
      recap = buildRecap(logPath(home), { cwd: cfg.recap.same_folder === false ? null : input.cwd, sessions: cfg.recap.sessions, maxTokens: cfg.recap.max_tokens, excludeSession: session, detect: cfg.detect });
    }
    if (recap && (opts.agent || detectAgent(input)) === 'claude-code') {
      // Claude Code adds SessionStart additionalContext to the new session's context
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: recap } }));
    }
    if (cfg.daemon && cfg.daemon.socket) {
      const { daemonRequest } = await import('../daemon/client.js');
      await daemonRequest(cfg.daemon.socket, { op: 'hook', input, agent: opts.agent, event: opts.event });
    } else recordHookEvent(home, input, { agent: opts.agent, event: opts.event });
  } catch (e) {
    // never print from a hook (it would show up in the agent's UI on every prompt): keep it in a log instead
    try {
      const f = path.join(paths(home).state, 'hook-errors.log');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, `${new Date().toISOString()} ${opts.agent || ''} ${opts.event || ''} ${String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')}\n`);
    } catch {}
  }
  if (opts.start_daemon) startDaemonIfDown(home);
  // Gemini CLI parses stdout as JSON: an empty object means "no decision".
  if (opts.agent === 'gemini') process.stdout.write('{}');
  return 0;
}

/** Used on the slow path (native forwarder could not reach a recorder): start one for the next events. */
function startDaemonIfDown(home) {
  // On Windows a detached child inherits the hook's stdout pipe and the agent would wait on it;
  // there the tray app (or `sealbook daemon`) starts the recorder instead.
  if (process.platform === 'win32') return;
  import('node:child_process').then(async ({ spawn }) => {
    const { defaultSocket } = await import('../daemon/daemon.js');
    const sock = defaultSocket(home);
    if (process.platform !== 'win32' && fs.existsSync(sock)) {
      const net = await import('node:net');
      const alive = await new Promise((r) => { const c = net.createConnection(sock); c.once('connect', () => { c.end(); r(true); }); c.once('error', () => r(false)); });
      if (alive) return;
    }
    const bin = new URL('../../bin/sealbook.js', import.meta.url);
    spawn(process.execPath, [fileURLToPath(bin), 'daemon', '--home', home], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }).catch(() => {});
}

/** Last assistant text in a Claude Code transcript (reads only the tail of the file). */
export function lastAssistantText(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      let d; try { d = JSON.parse(lines[i]); } catch { continue; }
      if (d.type === 'user' && d.message && typeof d.message.content === 'string' && !d.isMeta) break; // previous turn
      if (d.type !== 'assistant' || !d.message || !Array.isArray(d.message.content)) continue;
      const text = d.message.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n').trim();
      if (text) return text;
    }
  } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  return null;
}
