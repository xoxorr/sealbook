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
const readOnlyTool = (tool) => /^(Read|Grep|Glob|LS|read_file|read_many_files|glob|search_file_content|list_directory)$/.test(tool || '');

export function guardDecision(home, input) {
  const tool = input.tool_name || '';
  const ti = input.tool_input || { command: input.command, file_path: input.file_path };
  let real = home;
  try { real = fs.realpathSync(home); } catch {}
  // compare paths case-insensitively with forward slashes (Windows backslashes, JSON-escaped or not)
  const norm = (s) => String(s).replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase();
  const rel = path.relative(os.homedir(), home);
  // Git Bash / MSYS write C:\Users\x as /c/Users/x
  const msys = (p) => String(p).replace(/^([A-Za-z]):[\\/]/, (m, d) => '/' + d.toLowerCase() + '/');
  const needles = new Set([home, real, msys(home), msys(real), home.replace(os.homedir(), '~'), '~/' + rel, '$home/' + rel, '%userprofile%/' + rel, '$env:userprofile/' + rel, '.sealbook', 'sealbook_home'].map(norm));
  const text = norm(JSON.stringify(ti));
  const cmd = typeof ti.command === 'string' ? ti.command : '';
  // Also catch relative use after a `cd` into the log folder. File names alone are not enough (tests and docs mention
  // them all the time), so this only fires for a modifying command or an edit aimed at such a file.
  const LOGNAME = /\bchain(-\d{6})?\.jsonl\b|\bsign\.key\b/;
  const targetName = String(ti.file_path || ti.path || ti.notebook_path || '').replace(/\\/g, '/').split('/').pop();
  const relHit = (LOGNAME.test(cmd) && /(>>?|\b(rm|del|mv|cp|truncate|dd|tee|chmod|chown|chflags|chattr|icacls|attrib|takeown|Set-Acl|Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Move-Item|Rename-Item)\b|\bsed\b[^|\n]*\s-i|\bperl\b[^|\n]*\s-[a-z]*i)/i.test(cmd))
    || (!readOnlyTool(tool) && LOGNAME.test(targetName));
  const hit = [...needles].some((n) => n && text.includes(n)) || relHit;
  // removing the append-only flag is blocked outright (rare and only meaningful for protected files);
  // ACL changes are everyday Windows admin work, so they are blocked only when they point at SealBook's files
  if (/\bchflags\b[^\n]*\bno(u|s)?appnd\b|\bchattr\b[^\n]*\s-[a-z]*a/i.test(cmd)
    || (hit && /\bicacls\b|\bSet-Acl\b|\btakeown\b|\battrib\b/i.test(cmd))) {
    return { block: true, reason: 'sealbook: 기록 보호(append-only·권한)를 푸는 명령은 막혀 있다' };
  }
  if (!hit) return { block: false };
  const readOnly = /^(Read|Grep|Glob|LS|read_file|read_many_files|glob|search_file_content|list_directory)$/.test(tool) || (!tool && !ti.command && input.hook_event_name === 'beforeReadFile');
  const targetsKey = [path.join(home, 'key'), path.join(real, 'key'), path.join(home, 'sign.key')].some((k) => text.includes(norm(k))) || /\.sealbook\/(sign\.)?key\b/.test(text);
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
