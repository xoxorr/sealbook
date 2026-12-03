import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readStdin } from './hooks.js';

/**
 * Claude Code PreToolUse guard: blocks tool calls that would modify sealbook's files
 * (log, key, config) or strip the append-only flag. Exit code 2 = block, reason on stderr.
 * This is the "can't easily" layer; the hash chain is the "will be caught" layer.
 * String matching can be evaded by an agent that obfuscates paths; OS append-only flags close that gap.
 */
export function guardDecision(home, input) {
  const tool = input.tool_name || '';
  const ti = input.tool_input || { command: input.command, file_path: input.file_path };
  let real = home;
  try { real = fs.realpathSync(home); } catch {}
  const needles = new Set([home, real, home.replace(os.homedir(), '~'), '.sealbook', 'SEALBOOK_HOME']);
  const text = JSON.stringify(ti);
  const cmd = typeof ti.command === 'string' ? ti.command : '';
  if (/\bchflags\b[^\n]*\bno(u|s)?appnd\b|\bchattr\b[^\n]*\s-[a-z]*a/.test(cmd)) {
    return { block: true, reason: 'sealbook: append-only 보호를 푸는 명령은 막혀 있다' };
  }
  const hit = [...needles].some((n) => n && text.includes(n));
  if (!hit) return { block: false };
  const readOnly = /^(Read|Grep|Glob|LS|read_file|read_many_files|glob|search_file_content|list_directory)$/.test(tool) || (!tool && !ti.command && input.hook_event_name === 'beforeReadFile');
  const targetsKey = text.includes(path.join(home, 'key')) || text.includes(path.join(real, 'key')) || /\.sealbook\/key\b/.test(text);
  if (readOnly && !targetsKey) return { block: false };
  return { block: true, reason: `sealbook: 기록 저장소(${home})는 에이전트가 직접 ${readOnly ? '키를 읽을' : '고칠'} 수 없다. 조회는 sealbook_query 도구를 쓸 것` };
}

export async function guard(home) {
  let input = {};
  try { input = JSON.parse((await readStdin()) || '{}'); } catch { return 0; }
  const d = guardDecision(home, input);
  if (d.block) {
    // exit 2 + stderr blocks in Claude Code, Codex and Gemini CLI; the JSON form is what Cursor reads
    process.stdout.write(JSON.stringify({ permission: 'deny', decision: 'deny', reason: d.reason, user_message: d.reason, agent_message: d.reason }));
    process.stderr.write(d.reason + '\n');
    return 2;
  }
  return 0;
}
