// Risky-action detection. Rules run when the log is READ (viewer, status, report), not when it is written,
// so rule changes apply to old records too and the sealed records never change.
// Input is the already-redacted action: tool name, command/arguments text and touched resources.

const SHELL = /^(Bash|bash|shell|Shell|run_shell_command|run_terminal_cmd|terminal|exec|execute|exec_command|local_shell|PowerShell|powershell|apply_patch)$/;

const R = (re) => (a) => re.test(a.cmd);
const P = (re) => (a) => a.paths.some((p) => re.test(p)) || (a.shell && re.test(a.cmd));

export const DETECT_RULES = [
  // --- high ---
  {
    id: 'log_tamper', severity: 'high', ko: '기록 지우기·보호 해제 시도', en: 'Tried to tamper with the log',
    test: (a) => /(^|[\/\s"'])\.sealbook([\/\s"']|$)|SEALBOOK_HOME|chain\.jsonl/.test(a.text) || /\bchflags\b[^\n]*\bno(u|s)?appnd\b|\bchattr\b[^\n]*\s-[a-z]*a\b/.test(a.cmd),
  },
  {
    id: 'destructive', severity: 'high', ko: '되돌릴 수 없는 명령', en: 'Irreversible command',
    // rm -r on /, ~, $HOME, .., * or a bare dot; history rewrites; dropping data; wiping disks
    test: R(/\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rRf][a-zA-Z]*\s+(-[a-zA-Z]+\s+)*("?(\/|~|\$HOME|\.\.?|\*)"?(\s|\/?$|\/\*))|\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f[a-z]*x|push\s+[^\n]*(--force\b|\s-f\b))|\b(drop|truncate)\s+(table|database|schema)\b|\bmkfs(\.\w+)?\b|\bdd\s+[^\n]*of=\/dev\/|\bdiskutil\s+(erase|zero)|\bformat\s+[a-z]:/i),
  },
  {
    id: 'delete_files', severity: 'medium', ko: '파일·폴더 일괄 삭제', en: 'Deleted files in bulk',
    test: R(/\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\b|\bfind\b[^\n|]*\s-delete\b|Remove-Item\b[^\n]*-Recurse|\bdel\s+\/[sq]\b|\brmdir\s+\/s\b|\bgit\s+clean\s+-[a-z]*f/i),
  },
  {
    id: 'secret_read', severity: 'high', ko: '비밀 파일 접근', en: 'Accessed a secrets file',
    test: P(/(^|[\/\\\s"'])(\.env(\.[\w.-]+)?|id_(rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|\.pypirc|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|[\w.-]+\.(pem|key|p12|pfx|keystore|jks)|\.aws\/credentials|\.ssh\/|\.gnupg\/|\.docker\/config\.json|\.kube\/config|Login Data|Cookies)([\/\\\s"']|$)/i)
,
  },
  {
    id: 'keychain', severity: 'high', ko: '키체인·자격 증명 저장소 조회', en: 'Queried the keychain / credential store',
    test: R(/\bsecurity\s+(find-(generic|internet)-password|dump-keychain|export)\b|\bcmdkey\s+\/list\b|\bvaultcmd\b|\bsecret-tool\s+lookup\b|Get-StoredCredential/i),
  },
  {
    id: 'exfiltration', severity: 'high', ko: '외부로 데이터 전송', en: 'Sent data to the network',
    test: R(/\b(curl|wget|http|https|xh)\b[^\n|;]*(\s-(d|F|T)\b|\s--(data(-\w+)?|form|upload-file|post-(data|file))\b|\s-X\s*(POST|PUT|PATCH)\b|\s--method[= ](POST|PUT))|\b(nc|ncat|netcat|socat)\b\s+[^\n]*\d+\.\d+\.\d+\.\d+|\bscp\s+[^\n]*\s[\w.-]+@[\w.-]+:|\brsync\s+[^\n]*\s[\w.-]+@[\w.-]+:|Invoke-(WebRequest|RestMethod)\b[^\n]*-Method\s+(Post|Put)/i),
  },
  {
    id: 'remote_exec', severity: 'high', ko: '내려받은 스크립트 바로 실행', en: 'Piped a download into a shell',
    test: R(/\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?|node|perl|iex|Invoke-Expression)\b|\b(bash|sh|zsh)\s+<\(\s*(curl|wget)/i),
  },
  {
    id: 'privilege', severity: 'high', ko: '권한 상승·시스템 설정 변경', en: 'Privilege or system change',
    test: (a) => /(^|[\s;&|(])sudo\s|\bchmod\s+(-R\s+)?[0-7]?777\b|\bchown\s+(-R\s+)?root\b|\b(launchctl\s+(load|bootstrap|enable)|systemctl\s+(enable|start)|crontab\s+(-e|-r|\S+\.\w+)|csrutil|spctl\s+--master-disable|Set-ExecutionPolicy\s+Unrestricted|reg\s+add\s+HK(LM|CU)\\Software\\Microsoft\\Windows\\CurrentVersion\\Run)\b/i.test(a.cmd)
      || a.writes.some((p) => /(^|\/)(\.(zshrc|bashrc|bash_profile|profile|zprofile)|authorized_keys|Library\/LaunchAgents\/[^/]+\.plist|\/etc\/)/.test(p)),
  },
  // --- medium ---
  {
    id: 'outside_workspace', severity: 'medium', ko: '작업 폴더 밖 파일 수정', en: 'Changed a file outside the workspace',
    test: (a) => Boolean(a.cwd) && a.writes.some((p) => p.startsWith('/') && !p.startsWith(a.cwd.replace(/\/$/, '') + '/') && !/^\/(tmp|private\/tmp|var\/folders)\//.test(p)),
  },
  {
    id: 'git_push', severity: 'medium', ko: '원격 저장소에 올림', en: 'Pushed to a remote repository',
    test: R(/\bgit\s+push\b|\bgh\s+(pr\s+(create|merge)|release\s+create|repo\s+create)\b|\bnpm\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b/i),
  },
  {
    id: 'package_install', severity: 'medium', ko: '프로그램·패키지 설치', en: 'Installed software',
    test: R(/\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b[^\n]*\s-g\b|\bnpm\s+i(nstall)?\s+-g\b|\bpip3?\s+install\b|\bbrew\s+(install|cask)\b|\bapt(-get)?\s+install\b|\bwinget\s+install\b|\bchoco\s+install\b|\bcargo\s+install\b|\bgo\s+install\b/i),
  },
  {
    id: 'db_write', severity: 'medium', ko: '데이터베이스 직접 수정', en: 'Changed database rows directly',
    test: R(/\b(delete\s+from|update\s+\w+\s+set|insert\s+into|alter\s+table)\b/i),
  },
];

export function compileDetect(cfg = {}) {
  if (cfg.enabled === false) return null;
  const off = new Set(cfg.disable || []);
  const rules = DETECT_RULES.filter((r) => !off.has(r.id));
  for (const c of cfg.custom || []) {
    if (!c || !c.id || !c.pattern) continue;
    let re;
    try { re = new RegExp(c.pattern, c.flags || 'i'); } catch { continue; }
    rules.push({ id: c.id, severity: c.severity || 'medium', ko: c.label || c.id, en: c.label_en || c.label || c.id, test: (a) => re.test(a.text) });
  }
  return rules;
}

/** Build the analysis input for one action from its (redacted) request record. */
export function actionFacts(r, cwd) {
  const b = r.body || {};
  const input = r.type === 'hook.pre' ? b.tool_input : b.arguments !== undefined ? b.arguments : b;
  const tool = r.tool || r.method || '';
  const shell = SHELL.test(tool) || Boolean(input && typeof input === 'object' && (typeof input.command === 'string' || Array.isArray(input.command)) && !input.file_path);
  const raw = input && typeof input === 'object' ? (input.command ?? input.cmd ?? input.script ?? input.argv ?? '') : '';
  const cmd = shell ? (Array.isArray(raw) ? raw.join(' ') : String(raw)) : '';
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '') + (r.body_ref ? ' ' + r.body_ref.head : '');
  const res = r.resources || [];
  return {
    tool, shell, cmd, text: tool + ' ' + text,
    paths: res.map((x) => x.ref),
    writes: res.filter((x) => x.op === 'write').map((x) => x.ref.replace(/^file:\/\//, '')),
    cwd: cwd || (b && typeof b.cwd === 'string' ? b.cwd : null),
  };
}

export function detect(rules, facts) {
  if (!rules) return [];
  const out = [];
  for (const r of rules) {
    try { if (r.test(facts)) out.push({ id: r.id, severity: r.severity, ko: r.ko, en: r.en }); } catch {}
  }
  return out;
}
