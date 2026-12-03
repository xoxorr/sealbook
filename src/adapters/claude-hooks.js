import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadKey, paths } from '../core/config.js';
import { ChainStore } from '../core/store.js';
import { RecordBuilder, extractResources } from '../core/pipeline.js';
import { withFileLock } from '../core/lock.js';
import { storeOptions } from '../core/signing.js';

/**
 * Second input source: Claude Code hooks. Records UserPromptSubmit / PreToolUse / PostToolUse
 * (and session start/stop) into the same chain, so Bash commands and file edits that never go
 * through MCP are covered too. Never blocks the agent: always exits 0 and prints nothing to stdout.
 */
const TYPES = {
  UserPromptSubmit: 'hook.prompt', PreToolUse: 'hook.pre', PostToolUse: 'hook.post',
  SessionStart: 'hook.session_start', SessionEnd: 'hook.session_end', Stop: 'hook.stop', SubagentStop: 'hook.subagent_stop',
  Notification: 'hook.notification', PreCompact: 'hook.pre_compact',
};

export async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

export function recordHookEvent(home, input, opts = {}) {
  const p = paths(home);
  fs.mkdirSync(p.state, { recursive: true });
  const session = 'cc-' + String(input.session_id || 'unknown');
  // parallel tool calls fire hooks concurrently: serialize per Claude Code session
  return withFileLock(path.join(p.state, 'hook-' + session.replace(/[^\w.-]/g, '_') + '.lock'), () => recordLocked(home, input, opts));
}

function recordLocked(home, input, { t = Date.now() } = {}) {
  const p = paths(home);
  const cfg = loadConfig(home);
  const key = loadKey(home);
  const type = TYPES[input.hook_event_name] || 'hook.other';
  const session = 'cc-' + String(input.session_id || 'unknown');
  const stateFile = path.join(p.state, 'hook-' + session.replace(/[^\w.-]/g, '_') + '.json');
  let st = { prompt: null, last: null, pre: {}, preT: {} };
  try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  st.preT = st.preT || {};
  const links = {};
  const evt = { src: 'hook', session, type, t, links };
  const toolKey = input.tool_use_id || 'tool:' + input.tool_name;
  if (type === 'hook.prompt') {
    evt.body = { prompt: input.prompt, cwd: input.cwd };
  } else if (type === 'hook.pre') {
    evt.tool = input.tool_name;
    evt.body = { tool_input: input.tool_input, cwd: input.cwd };
    const res = extractResources(input.tool_input, input.tool_name);
    if (res.length) evt.resources = res;
    if (st.prompt) links.prompt = st.prompt;
    if (st.last) links.follows = st.last;
  } else if (type === 'hook.post') {
    evt.tool = input.tool_name;
    evt.body = { tool_response: input.tool_response };
    if (st.pre[toolKey]) links.parent = st.pre[toolKey];
  } else {
    const { session_id, transcript_path, hook_event_name, ...rest } = input;
    evt.body = rest;
  }
  if (!Object.keys(links).length) delete evt.links;
  const builder = new RecordBuilder({ cfg, key, home });
  const rec = builder.lifecycle(evt);
  if (type === 'hook.post') {
    const r = input.tool_response;
    rec.status = r && typeof r === 'object' && (r.is_error || r.isError || r.interrupted) ? 'tool_error' : 'ok';
    if (st.preT[toolKey]) rec.dur_ms = Math.max(0, t - st.preT[toolKey]);
  }
  const store = new ChainStore(p.log, storeOptions(cfg, home, { fsync: 'never' })).open();
  const [sealed] = store.append([rec]);
  store.close();
  if (type === 'hook.prompt') st.prompt = sealed.id;
  if (type === 'hook.pre') {
    st.last = sealed.id;
    st.pre[toolKey] = sealed.id;
    st.preT[toolKey] = t;
    const keys = Object.keys(st.pre);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) { delete st.pre[k]; delete st.preT[k]; }
  }
  if (type === 'hook.post') { delete st.pre[toolKey]; delete st.preT[toolKey]; }
  fs.writeFileSync(stateFile, JSON.stringify(st));
  return sealed;
}

export async function hook(home) {
  try {
    const raw = await readStdin();
    if (raw.trim()) recordHookEvent(home, JSON.parse(raw));
  } catch (e) {
    process.stderr.write(`sealbook hook: ${e.message}\n`);
  }
  return 0;
}
