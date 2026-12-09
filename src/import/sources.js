import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Readers for agents' own session transcripts. Each yields normalized events in time order:
 *   { ts, kind: 'prompt'|'pre'|'post', tool?, input?, response?, failed?, key?, prompt?, cwd? }
 * Only formats checked against real files are included (Claude Code, Codex).
 */

function* jsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch {}
  }
}

function walk(dir, test, out = []) {
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of names) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, test, out);
    else if (test(d.name)) out.push(p);
  }
  return out;
}

// Text the agent itself injects into "user" turns (context, instructions, command echoes) is not a user request.
const INJECTED = /^\s*<(environment_context|user_instructions|permissions instructions|recommended_plugins|command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|user-prompt-submit-hook|ide_|turn_aborted)/i;

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c && (c.type === 'text' || c.type === 'input_text')).map((c) => c.text || '').join('\n');
};

/** Claude Code: ~/.claude/projects/<project>/<session-id>.jsonl */
export const claudeCode = {
  agent: 'claude-code',
  files(home = os.homedir()) {
    return walk(path.join(home, '.claude', 'projects'), (n) => n.endsWith('.jsonl'));
  },
  *events(file) {
    let session = path.basename(file, '.jsonl');
    for (const d of jsonl(file)) {
      if (d.sessionId) session = d.sessionId;
      const ts = d.timestamp;
      const msg = d.message;
      if (!msg || d.isMeta) continue;
      const base = { ts, cwd: d.cwd, session };
      if (d.type === 'user') {
        const content = msg.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c && c.type === 'tool_result') {
              const body = Array.isArray(c.content) ? textOf(c.content) : c.content;
              yield { ...base, kind: 'post', key: c.tool_use_id, response: body, failed: Boolean(c.is_error) };
            }
          }
        }
        const t = textOf(content);
        if (t && !INJECTED.test(t) && !(Array.isArray(content) && content.some((c) => c && c.type === 'tool_result'))) yield { ...base, kind: 'prompt', prompt: t };
      } else if (d.type === 'assistant' && Array.isArray(msg.content)) {
        for (const c of msg.content) {
          if (c && c.type === 'tool_use') yield { ...base, kind: 'pre', tool: c.name, input: c.input, key: c.id };
        }
        const said = msg.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n').trim();
        if (said && !msg.content.some((c) => c && c.type === 'tool_use')) yield { ...base, kind: 'reply', reply: said };
      }
    }
  },
};

/** Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl */
export const codex = {
  agent: 'codex',
  files(home = os.homedir()) {
    return walk(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions'), (n) => /^rollout-.*\.jsonl$/.test(n));
  },
  *events(file) {
    let session = path.basename(file, '.jsonl').replace(/^rollout-[\dT-]+?-(?=[0-9a-f]{8}-)/, '');
    let cwd;
    const tools = new Map();
    for (const d of jsonl(file)) {
      const p = d.payload || {};
      if (d.type === 'session_meta') { session = p.id || session; cwd = p.cwd; if (p.thread_source === 'subagent') return; continue; }
      if (d.type === 'turn_context' && p.cwd) cwd = p.cwd;
      if (d.type !== 'response_item') continue;
      const base = { ts: d.timestamp, cwd, session };
      if (p.type === 'message' && p.role === 'assistant' && (p.phase === 'final_answer' || !p.phase)) {
        const t = (Array.isArray(p.content) ? p.content : []).filter((c) => c && (c.type === 'output_text' || c.type === 'text')).map((c) => c.text).join('\n').trim();
        if (t) yield { ...base, kind: 'reply', reply: t };
      } else if (p.type === 'message' && p.role === 'user') {
        const t = textOf(p.content);
        if (t && !INJECTED.test(t)) yield { ...base, kind: 'prompt', prompt: t };
      } else if (p.type === 'function_call') {
        let input = p.arguments;
        try { input = JSON.parse(p.arguments); } catch {}
        if (input && typeof input === 'object' && input.cmd !== undefined && input.command === undefined) input = { command: input.cmd, ...input };
        tools.set(p.call_id, p.name);
        yield { ...base, kind: 'pre', tool: p.name, input, key: p.call_id };
      } else if (p.type === 'custom_tool_call') {
        tools.set(p.call_id, p.name);
        yield { ...base, kind: 'pre', tool: p.name, input: { command: p.input }, key: p.call_id };
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const out = typeof p.output === 'string' ? p.output : JSON.stringify(p.output);
        const code = /(?:Process exited with code|Exit code:)\s*(-?\d+)/.exec(out || '');
        yield { ...base, kind: 'post', tool: tools.get(p.call_id), key: p.call_id, response: out, failed: Boolean(code && code[1] !== '0') };
      }
    }
  },
};

export const SOURCES = { 'claude-code': claudeCode, codex };
