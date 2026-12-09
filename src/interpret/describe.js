// Plain-language reading of agent actions, for people who only ever see "the conversation".
// Rule-based and local: no model calls, nothing leaves the machine. Input is the already-masked action.

const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
const short = (s, n = 60) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const host = (u) => { try { return new URL(u).host; } catch { return short(u, 40); } };

// kind -> [icon, ko(target), en(target), ko plural(n, list), en plural(n, list)]
export const KINDS = {
  read: ['📖', (t) => `${t} 파일을 읽음`, (t) => `Read ${t}`, (n, l) => `파일 ${n}개를 읽음 (${l})`, (n, l) => `Read ${n} files (${l})`],
  write: ['📝', (t) => `${t} 파일을 새로 씀`, (t) => `Wrote ${t}`, (n, l) => `파일 ${n}개를 새로 씀 (${l})`, (n, l) => `Wrote ${n} files (${l})`],
  edit: ['✏️', (t) => `${t} 파일을 고침`, (t) => `Edited ${t}`, (n, l) => `파일 ${n}개를 고침 (${l})`, (n, l) => `Edited ${n} files (${l})`],
  search: ['🔎', (t) => `"${t}"를 찾아봄`, (t) => `Searched for "${t}"`, (n, l) => `${n}번 찾아봄 (${l})`, (n, l) => `Searched ${n} times (${l})`],
  list: ['🗂️', (t) => `${t || '폴더'} 목록을 확인함`, (t) => `Listed ${t || 'files'}`, (n) => `파일 목록을 ${n}번 확인함`, (n) => `Listed files ${n} times`],
  test: ['🧪', () => '테스트를 돌림', () => 'Ran the tests', (n) => `테스트를 ${n}번 돌림`, (n) => `Ran the tests ${n} times`],
  build: ['🏗️', () => '빌드함', () => 'Built the project', (n) => `${n}번 빌드함`, (n) => `Built ${n} times`],
  install: ['📦', (t) => `${t || '패키지'}를 설치함`, (t) => `Installed ${t || 'packages'}`, (n) => `설치를 ${n}번 함`, (n) => `Installed ${n} times`],
  commit: ['💾', (t) => `변경을 커밋함${t ? ` ("${t}")` : ''}`, (t) => `Committed${t ? ` ("${t}")` : ''}`, (n) => `${n}번 커밋함`, (n) => `Committed ${n} times`],
  push: ['☁️', () => '원격 저장소에 올림', () => 'Pushed to the remote', (n) => `원격 저장소에 ${n}번 올림`, (n) => `Pushed ${n} times`],
  git: ['🌿', (t) => `git으로 ${t || '상태'}를 확인함`, (t) => `Checked git ${t || 'status'}`, (n) => `git 확인을 ${n}번 함`, (n) => `Checked git ${n} times`],
  delete: ['🗑️', (t) => `${t || '파일'}을 지움`, (t) => `Deleted ${t || 'files'}`, (n) => `${n}번 지움`, (n) => `Deleted ${n} times`],
  fetch: ['🌐', (t) => `${t} 페이지를 열어 봄`, (t) => `Opened ${t}`, (n, l) => `웹 페이지 ${n}개를 열어 봄 (${l})`, (n, l) => `Opened ${n} web pages (${l})`],
  websearch: ['🔍', (t) => `웹에서 "${t}"를 검색함`, (t) => `Searched the web for "${t}"`, (n, l) => `웹 검색 ${n}번 (${l})`, (n, l) => `Searched the web ${n} times (${l})`],
  run: ['⌨️', (t) => `명령을 실행함: ${t}`, (t) => `Ran: ${t}`, (n) => `명령 ${n}개를 실행함`, (n) => `Ran ${n} commands`],
  agent: ['🤖', (t) => `하위 작업을 맡김: ${t}`, (t) => `Delegated: ${t}`, (n) => `하위 작업 ${n}개를 맡김`, (n) => `Delegated ${n} tasks`],
  plan: ['📋', () => '할 일 목록을 정리함', () => 'Updated the task list', (n) => `할 일 목록을 ${n}번 정리함`, (n) => `Updated the task list ${n} times`],
  ask: ['❓', () => '사용자에게 물어봄', () => 'Asked the user', (n) => `사용자에게 ${n}번 물어봄`, (n) => `Asked the user ${n} times`],
  image: ['🖼️', (t) => `${t || '이미지'}를 봄`, (t) => `Viewed ${t || 'an image'}`, (n) => `이미지 ${n}개를 봄`, (n) => `Viewed ${n} images`],
  mcp: ['🔧', (t) => `${t} 도구를 씀`, (t) => `Used the ${t} tool`, (n, l) => `도구를 ${n}번 씀 (${l})`, (n, l) => `Used tools ${n} times (${l})`],
};

function classifyCommand(cmd) {
  const c = cmd.trim();
  if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|e2e|test:\S+)\b|\bplaywright\s+test\b|\b(pytest|jest|vitest|go test|cargo test|mvn test|gradle test)\b|node\s+--test\b/.test(c)) return ['test'];
  if (/\b(npm|pnpm|yarn|bun)\s+run\s+build\b|\b(make|cargo build|go build|tsc|vite build|next build|gradle build|mvn package)\b/.test(c)) return ['build'];
  const inst = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b\s*(?:-g\s+)?([^\s&|;]*)|\bpip3?\s+install\s+([^\s&|;]+)|\bbrew\s+install\s+([^\s&|;]+)/.exec(c);
  if (inst) return ['install', inst[1] || inst[2] || inst[3] || ''];
  const commit = /\bgit\s+commit\b.*?\s-[a-zA-Z]*m\s+["']([^"']+)/.exec(c);
  if (commit) return ['commit', short(commit[1], 50)];
  if (/\bgit\s+commit\b/.test(c)) return ['commit', ''];
  if (/\bgit\s+push\b/.test(c)) return ['push'];
  const g = /\bgit\s+(status|diff|log|show|branch|fetch|pull|checkout|switch|stash|add)\b/.exec(c);
  if (g) return ['git', g[1]];
  const del = /^(?:sudo\s+)?(?:rm|del|Remove-Item)\s+(?:-\S+\s+)*([^\s&|;]+)/.exec(c);
  if (del) return ['delete', base(del[1])];
  const rd = /^(?:cat|head|tail|less|more|type|Get-Content|sed\s+-n\s+\S+)\s+(?:-\S+\s+)*["']?([^\s&|;"']+)/.exec(c);
  if (rd) return ['read', base(rd[1])];
  if (/^(ls|dir|tree|find|Get-ChildItem|pwd)\b/.test(c)) return ['list', ''];
  const sr = /^(?:grep|rg|ag|findstr|Select-String)\s+(?:-\S+\s+)*["']?([^"'\s]+)/.exec(c);
  if (sr) return ['search', short(sr[1], 30)];
  const url = /\b(?:curl|wget|Invoke-WebRequest|iwr)\b[^\n]*?(https?:\/\/\S+)/.exec(c);
  if (url) return ['fetch', host(url[1])];
  return ['run', short(c, 70)];
}

/** One action -> { icon, kind, target, ko, en } */
export function describe(call) {
  const name = String(call.name || '');
  const pre = String(call.preview || '');
  const files = (call.resources || []).map((r) => r.ref);
  const writes = (call.resources || []).filter((r) => r.op === 'write').map((r) => base(r.ref));
  const file = base(files[0] || pre);
  let kind; let target = '';
  if (/^(Read|read_file|read_many_files|view|NotebookRead|cat)$/i.test(name)) { kind = 'read'; target = file; }
  else if (/^(Write|write_file|create_file)$/i.test(name)) { kind = 'write'; target = file; }
  else if (/^(Edit|MultiEdit|NotebookEdit|replace|str_replace|edit_file|apply_patch)$/i.test(name)) { kind = 'edit'; target = writes.length ? writes.join(', ') : file; }
  else if (/^(Grep|search_file_content|search|grep)$/i.test(name)) { kind = 'search'; target = short(pre, 30); }
  else if (/^(Glob|LS|list_directory|glob|list_dir)$/i.test(name)) { kind = 'list'; target = short(pre, 30); }
  else if (/^(WebFetch|web_fetch|fetch|browse)$/i.test(name)) { kind = 'fetch'; target = host(pre); }
  else if (/^(WebSearch|web_search|google_web_search)$/i.test(name)) { kind = 'websearch'; target = short(pre, 40); }
  else if (/^(Task|Agent|spawn_agent|delegate)$/i.test(name)) { kind = 'agent'; target = short(pre, 50); }
  else if (/^(TodoWrite|update_plan|write_todos|todo)$/i.test(name)) { kind = 'plan'; }
  else if (/^(AskUserQuestion|request_user_input(_async)?|ask_user)$/i.test(name)) { kind = 'ask'; }
  else if (/^(view_image|ViewImage)$/i.test(name)) { kind = 'image'; target = file; }
  else if (/^(Bash|bash|shell|Shell|run_shell_command|run_terminal_cmd|exec|exec_command|local_shell|PowerShell|powershell|write_stdin)$/.test(name)) {
    [kind, target = ''] = classifyCommand(pre);
    if (name === 'apply_patch' || /^\*\*\* Begin Patch/.test(pre)) { kind = 'edit'; target = writes.join(', '); }
  } else { kind = 'mcp'; target = (call.server && call.server !== 'claude-code' ? call.server + '/' : '') + name; }
  const k = KINDS[kind];
  return { icon: k[0], kind, target, ko: k[1](target), en: k[2](target) };
}

/** Merge consecutive same-kind actions into one sentence ("Read 3 files (a, b, c)"). */
export function mergeSays(calls, lang = 'ko') {
  const out = [];
  for (const c of calls) {
    const say = c.say || describe(c);
    const status = !c.status ? 'none' : c.status === 'ok' ? 'ok' : 'err';
    const risky = (c.alerts || []).length > 0;
    const last = out[out.length - 1];
    if (last && !risky && !last.risky && last.kind === say.kind && last.status === status && say.kind !== 'run') { last.items.push(c); last.targets.push(say.target); continue; }
    out.push({ kind: say.kind, icon: say.icon, status, risky, alerts: c.alerts || [], items: [c], targets: [say.target], first: say });
  }
  return out.map((g) => {
    const k = KINDS[g.kind];
    const uniq = [...new Set(g.targets.filter(Boolean))];
    const list = uniq.slice(0, 3).join(', ') + (uniq.length > 3 ? ` +${uniq.length - 3}` : '');
    const text = g.items.length > 1 ? (lang === 'ko' ? k[3] : k[4])(g.items.length, list) : (lang === 'ko' ? g.first.ko : g.first.en);
    return { ...g, text };
  });
}
