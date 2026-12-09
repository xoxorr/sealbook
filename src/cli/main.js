import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEFAULTS, createExclusive, loadConfig, loadKey, logPath, paths, resolveHome } from '../core/config.js';
import { ChainStore } from '../core/store.js';
import { verifyChain } from '../core/verify.js';
import { makeAnchor, anchorToTrailer, parseAnchors } from '../core/anchor.js';
import { getNotary } from '../core/notary.js';
import { pruneBlobs } from '../core/blobs.js';
import { VERSION } from '../core/record.js';

const HELP = `sealbook ${VERSION} — AI 에이전트의 도구 호출을 위변조 불가능하게 남기는 로컬 기록기

사용법: sealbook <명령> [옵션]

  init                     설정·키·기록 파일을 만든다 (~/.sealbook, --home으로 바꿈)
  serve [-- <명령> ...]    MCP 관문을 stdio로 실행한다. "-- npx some-mcp" 로 서버 하나를 바로 감쌀 수 있다
  verify [--anchor <앵커>] 해시 체인을 검증한다 (앵커 파일·git log 출력·한 줄 문자열)
  anchor [--git] [--out f] 마지막 해시만 내보낸다 (내용은 안 나감)
  view [--demo]            브라우저로 보는 화면 (이 컴퓨터 안에서만 열림, --demo는 예시 기록)
  status [--json]          봉인 상태 한 줄 (데스크톱 앱이 쓴다)
  import [에이전트...] [--apply] [--since 날짜]   에이전트가 남긴 지난 세션 가져오기 (Claude Code·Codex)
  recap [--enable|--disable] [--sessions N] [--max-tokens N]   새 세션에 지난 세션 요약 넣기 (기본 꺼짐)
  setup <에이전트|--all> [--apply] [--wrap]   Claude Code·Codex·Gemini CLI·Cursor·Claude Desktop·VS Code 연결
  daemon [--socket 경로]   별도 계정 기록기 (강한 모드)
  keygen                   기록 서명 키 만들기 (Ed25519)
  install-app [--autostart] [--uninstall]   더블클릭 앱 + 메뉴 막대(맥)·작업 표시줄(윈도우) 봉인 표시 설치
  timeline | search <q> | show <id|#seq>   사람이 보는 조회 (--session all|<id>, --limit n, --since 날짜)
  report [--format md|html] [--out f] [--anchor a]   사고 분석용 보고서
  export --to graph|obsidian|<플러그인.js> --out <경로>   내보내기
  protect [--apply]        기록 파일 OS 보호(append-only) 안내·적용
  guard                    Claude Code PreToolUse 훅: 기록 경로를 건드리는 도구 호출을 막는다
  hook                     Claude Code 훅 어댑터: 훅 이벤트를 같은 체인에 기록한다
  prune                    보관 기간이 지난 큰 본문(blob)을 지운다
  tokens                   조회 도구가 도구 목록에 더하는 크기를 보여 준다
  update [--ref 태그]      새 버전으로 바꾸기 (훅 사본·앱·기록기까지, 기록과 키는 그대로)
  --version                설치된 버전

공통 옵션: --home <폴더> (기본 ~/.sealbook, 환경변수 SEALBOOK_HOME), --config <파일>
`;

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opts.passthrough = argv.slice(i + 1); break; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      const key = k.replace(/-/g, '_');
      if (v !== undefined) push(opts, key, v);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) push(opts, key, argv[++i]);
      else opts[key] = true;
    } else opts._.push(a);
  }
  return opts;
}
function push(o, k, v) { if (k === 'anchor') (o.anchor = o.anchor || []).push(v); else o[k] = v; }

export function ensureInit(home, { quiet = false } = {}) {
  const p = paths(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  let created = false;
  if (!fs.existsSync(p.config)) {
    const starter = { servers: {}, ...pick(DEFAULTS, ['naming', 'query_tool', 'durability', 'payload', 'redact']) };
    created = createExclusive(p.config, JSON.stringify(starter, null, 2) + '\n');
  }
  loadKey(home);
  new ChainStore(p.log).open().close();
  fs.mkdirSync(p.state, { recursive: true });
  if (!quiet && created) process.stderr.write(`sealbook: ${home} 에 설정과 키를 만들었다\n`);
  return p;
}
function pick(o, ks) { return Object.fromEntries(ks.map((k) => [k, o[k]])); }

export function sessionId() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `s-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}-${randomBytes(2).toString('hex')}`;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const opts = parseArgs(rest);
  const home = resolveHome(opts.home);
  const p = { ...paths(home) };
  p.log = logPath(home);
  switch (cmd) {
    case undefined: case 'help': case '--help': case '-h':
      process.stdout.write(HELP); return 0;
    case '--version': case 'version': {
      let rt = null;
      try { rt = JSON.parse(fs.readFileSync(path.join(home, 'runtime', 'package.json'), 'utf8')).version; } catch {}
      process.stdout.write(VERSION + (rt && rt !== VERSION ? `  (에이전트 훅이 쓰는 사본: ${rt} — 맞추려면 sealbook update)` : '') + '\n');
      return 0;
    }
    case 'init': {
      ensureInit(home, { quiet: true });
      const head = new ChainStore(p.log).open().head();
      process.stdout.write([
        `sealbook 준비 완료: ${home}`,
        `  설정: ${p.config}`,
        `  키:   ${p.key} (권한 600, 이 컴퓨터 밖으로 내보내지 말 것)`,
        `  기록: ${p.log} (체인 ${head.chain})`,
        '',
        '다음 단계:',
        `  1) ${p.config} 의 "servers"에 감쌀 MCP 서버를 적는다 (Claude Code의 mcpServers와 같은 모양)`,
        '  2) 에이전트에는 sealbook 하나만 연결한다:  sealbook serve',
        '  3) 기록 파일 보호:  sealbook protect',
        '',
      ].join('\n'));
      return 0;
    }
    case 'serve': {
      const { serve } = await import('./serve.js');
      return serve(home, opts);
    }
    case 'keygen': {
      const { keygen } = await import('../core/signing.js');
      ensureInit(home, { quiet: true });
      const k = keygen(home);
      const cfgFile = p.config;
      const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      c.sign = { ...(c.sign || {}), enabled: true };
      fs.writeFileSync(cfgFile, JSON.stringify(c, null, 2) + '\n');
      process.stdout.write([
        `서명 키를 만들고 켰다 (Ed25519, 키 ID ${k.kid})`,
        `  비밀 키: ${k.keyFile} (권한 600, 기록기만 읽어야 한다)`,
        `  공개 키: ${k.pubFile}`,
        `  공개 키 값: ${k.pub}`,
        '이 공개 키 값을 에이전트가 못 고치는 곳(다른 컴퓨터, 저장소 README 등)에 적어 두고, 검증할 때 고정한다:',
        '  sealbook verify --pubkey "<공개 키 값>"',
        '에이전트가 비밀 키를 읽지 못하게 하려면 기록기를 다른 OS 사용자로 돌린다: docs/ARCHITECTURE.md "별도 계정 기록기"',
        '',
      ].join('\n'));
      return 0;
    }
    case 'verify': {
      const anchors = (opts.anchor || []).flatMap((a) => parseAnchors(a));
      if ((opts.anchor || []).length && !anchors.length) { process.stderr.write('앵커를 읽지 못했다\n'); return 2; }
      const file = opts.file || p.log;
      const t0 = Date.now();
      const { readPubkeys } = await import('../core/signing.js');
      const pubkeys = opts.pubkey ? readPubkeys([].concat(opts.pubkey)) : null;
      const r = verifyChain(file, { anchors, pubkeys });
      if (opts.json) { process.stdout.write(JSON.stringify(r, null, 2) + '\n'); return r.ok ? 0 : 1; }
      process.stdout.write(`${r.ok ? '✅ 무결성 확인' : '❌ 무결성 실패'} — 기록 ${r.records}개, 체인 ${r.chain || '?'} (${Date.now() - t0}ms)\n`);
      if (r.head) process.stdout.write(`   마지막: #${r.head.seq} ${r.head.hash}\n`);
      for (const a of r.anchors) process.stdout.write(`   앵커 #${a.seq}: ${a.ok ? '일치' : '불일치'}\n`);
      let tsaBad = false;
      for (const a of anchors.filter((x) => x.tsa)) {
        const { parseResponse, verifyReceipt } = await import('../core/tsa.js');
        const caPem = opts.tsa_ca ? fs.readFileSync(opts.tsa_ca, 'utf8') : undefined;
        let v;
        try { v = verifyReceipt(parseResponse(Buffer.from(a.tsa.tsr, 'base64')), { hashHex: a.hash, nonce: a.tsa.nonce, caPem }); } catch (e) { v = { ok: false, checks: { error: e.message } }; }
        tsaBad = tsaBad || !v.ok;
        process.stdout.write(`   외부 시각 인증 #${a.seq}: ${v.ok ? '확인' : '실패'} — ${v.genTime || '?'} 이전에 이 기록이 있었다 (${v.tsa || a.tsa.url})${caPem ? '' : ' · TSA 루트 인증서로 확인하려면 --tsa-ca'}\n`);
      }
      if (tsaBad) { r.ok = false; }
      if (r.segments > 1) process.stdout.write(`   구간 파일 ${r.segments}개\n`);
      if (r.signing.keys.length) process.stdout.write(`   서명: ${r.signing.signed}개 확인 (키 ${r.signing.keys.map((k) => k.kid).join(', ')})${pubkeys ? ' · 고정한 공개 키로 검증' : ' · 공개 키를 고정하지 않음(--pubkey)'}\n`);
      if (!anchors.length) process.stdout.write('   (앵커 없이 검증: 파일을 통째로 다시 만든 경우는 앵커가 있어야 잡힌다)\n');
      for (const i of r.issues) process.stdout.write(`   - [${i.kind}] ${i.line ? i.line + '번째 줄: ' : ''}${i.message}\n`);
      for (const w of r.warnings) process.stdout.write(`   ! [${w.kind}] ${w.message}\n`);
      return r.ok ? 0 : 1;
    }
    case 'anchor': {
      const a = makeAnchor(opts.file || p.log);
      const ncfg = opts.tsa ? { type: 'rfc3161', url: opts.tsa } : loadConfig(home, opts.config).notary;
      if (opts.tsa || opts.notarize) {
        // only the 32-byte chain hash leaves this machine
        const r = await getNotary(ncfg).stamp(a, ncfg);
        a.tsa = { url: r.url, genTime: r.genTime, serial: r.serial, nonce: r.nonce, tsr: r.tsr, tsa: r.verified.tsa };
        const dir = path.join(home, 'anchors');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `anchor-${a.seq}.json`), JSON.stringify(a) + '\n');
        fs.writeFileSync(path.join(dir, `anchor-${a.seq}.tsr`), Buffer.from(r.tsr, 'base64'));
        process.stderr.write(`외부 시각 인증: ${r.genTime} (${r.verified.tsa || r.url}) · 저장: ${path.join(dir, `anchor-${a.seq}.json`)}\n`);
        process.stderr.write(`openssl로도 확인할 수 있다: openssl ts -verify -digest ${a.hash} -in ${path.join(dir, `anchor-${a.seq}.tsr`)} -CAfile <TSA 루트 인증서>\n`);
      }
      const line = opts.git ? anchorToTrailer(a) : JSON.stringify(a);
      if (opts.out) fs.appendFileSync(opts.out, line + '\n');
      process.stdout.write(line + '\n');
      return 0;
    }
    case 'view': {
      const { serveViewer } = await import('../view/server.js');
      if (opts.demo) {
        const { makeDemo } = await import('../view/demo.js');
        const d = makeDemo({ tamper: Boolean(opts.tamper), lang: opts.lang === 'en' ? 'en' : 'ko' });
        process.stdout.write(`예시 기록을 만들었다: ${d.home} (실제 기록과 섞이지 않음, 끝내려면 Ctrl+C)\n`);
        await serveViewer(d.log, { port: Number(opts.port) || 0, open: !opts.no_open, projects: [{ name: 'shop-app', path: '/Users/demo/shop-app' }] });
        return new Promise(() => {});
      }
      ensureInit(home, { quiet: true });
      const { viewerStateFile, ensureViewer } = await import('../view/launcher.js');
      if (opts.serve) {
        // background server process (started by ensureViewer)
        await serveViewer(opts.file || p.log, { port: Number(opts.port) || 0, open: false, stateFile: viewerStateFile(home), idleMs: (Number(opts.idle) || 60) * 60000, detect: loadConfig(home, opts.config).detect, projects: loadConfig(home, opts.config).projects, log: () => {} });
        return new Promise(() => {});
      }
      if (opts.foreground || opts.file) {
        await serveViewer(opts.file || p.log, { port: Number(opts.port) || 0, open: !opts.no_open, detect: loadConfig(home, opts.config).detect, projects: loadConfig(home, opts.config).projects });
        return new Promise(() => {});
      }
      const url = await ensureViewer(home, { open: !opts.no_open });
      process.stdout.write(`SealBook 화면: ${url}\n(이 컴퓨터 안에서만 열린다. 한 시간 동안 안 보면 저절로 꺼진다)\n`);
      return 0;
    }
    case 'setup': {
      const { setupAgent, detectAgents, renderPlan, TARGETS, installRuntime } = await import('../setup/setup.js');
      ensureInit(home, { quiet: true });
      if (opts.runtime_only) { process.stdout.write(`실행 파일 사본: ${installRuntime(home)}\n`); return 0; }
      const asked = opts._.length ? opts._ : opts.all ? detectAgents() : [];
      if (!asked.length) {
        const found = detectAgents();
        process.stdout.write(`연결할 수 있는 에이전트: ${Object.keys(TARGETS).join(', ')}\n이 컴퓨터에서 찾은 것: ${found.join(', ') || '없음'}\n사용법: sealbook setup <에이전트...|--all> [--apply] [--wrap] [--project] [--remove] [--no-hooks] [--no-mcp]\n`);
        return 0;
      }
      for (const a of asked) {
        const r = setupAgent(home, a, { apply: Boolean(opts.apply), wrap: Boolean(opts.wrap), project: Boolean(opts.project), remove: Boolean(opts.remove), hooks: !opts.no_hooks, mcp: !opts.no_mcp });
        process.stdout.write(renderPlan(r, opts) + '\n');
      }
      if (!opts.apply) process.stdout.write('\n(미리보기다. 실제로 바꾸려면 --apply. 바꾸는 파일은 .bak-sealbook-<시각> 사본이 남는다)\n');
      else process.stdout.write('\n에이전트를 다시 시작하면 적용된다.\n');
      return 0;
    }
    case 'recap': {
      ensureInit(home, { quiet: true });
      if (opts.enable || opts.disable) {
        const c = JSON.parse(fs.readFileSync(p.config, 'utf8'));
        c.recap = { ...DEFAULTS.recap, ...(c.recap || {}), enabled: Boolean(opts.enable) };
        if (opts.sessions) c.recap.sessions = Number(opts.sessions);
        if (opts.max_tokens) c.recap.max_tokens = Number(opts.max_tokens);
        if (opts.all_folders) c.recap.same_folder = false;
        fs.writeFileSync(p.config, JSON.stringify(c, null, 2) + '\n');
        process.stdout.write(opts.enable
          ? `세션 요약 주입을 켰다: 새 Claude Code 세션이 시작될 때 같은 폴더의 지난 세션 ${c.recap.sessions}개를 약 ${c.recap.max_tokens}토큰 안으로 요약해 넣는다.\n(Claude Code 훅이 연결돼 있어야 한다: sealbook setup claude-code --apply)\n`
          : '세션 요약 주입을 껐다.\n');
        return 0;
      }
      const { buildRecap } = await import('../recap/recap.js');
      const cfg = loadConfig(home, opts.config);
      const text = buildRecap(p.log, { cwd: opts.all_folders ? null : path.resolve(opts.cwd || process.cwd()), sessions: Number(opts.sessions) || cfg.recap.sessions, maxTokens: Number(opts.max_tokens) || cfg.recap.max_tokens, detect: cfg.detect });
      process.stdout.write((text || '(이 폴더의 지난 세션 기록이 없다. --all-folders로 전체를 볼 수 있다)') + '\n');
      if (text) process.stdout.write(`\n(${text.length}자, 약 ${Math.ceil(text.length / 3)}토큰 이하 · 상태: ${cfg.recap.enabled ? '켜짐' : '꺼짐 — 켜려면 sealbook recap --enable'})\n`);
      return 0;
    }
    case 'import': {
      const { planImport, runImport } = await import('../import/importer.js');
      const { SOURCES } = await import('../import/sources.js');
      ensureInit(home, { quiet: true });
      const agents = opts._.length ? opts._ : Object.keys(SOURCES);
      const plan = planImport(home, agents, { since: opts.since });
      if (!plan.length) { process.stdout.write(`가져올 새 세션이 없다 (확인한 에이전트: ${agents.join(', ')})\n`); return 0; }
      const by = {};
      for (const it of plan) (by[it.agent] = by[it.agent] || []).push(it);
      for (const [a, items] of Object.entries(by)) {
        process.stdout.write(`■ ${a}: 세션 ${items.length}개 · 요청 ${items.reduce((n, i) => n + i.prompts, 0)} · 행동 ${items.reduce((n, i) => n + i.actions, 0)} (${items[0].from?.slice(0, 10)} ~ ${items[items.length - 1].to?.slice(0, 10)})\n`);
      }
      if (!opts.apply) { process.stdout.write('\n(미리보기다. 가져오려면 --apply. 가져온 기록은 "가져옴"으로 표시되고, 가져온 순간부터 봉인된다)\n'); return 0; }
      const r = runImport(home, plan);
      process.stdout.write(`\n가져왔다: 세션 ${r.sessions}개, 기록 ${r.records}개. sealbook view로 볼 수 있다.\n`);
      return 0;
    }
    case 'update': {
      const { runUpdate } = await import('../update/update.js');
      ensureInit(home, { quiet: true });
      await runUpdate(home, { from: opts.from, ref: opts.ref || 'master' });
      return 0;
    }
    case 'install-app': {
      ensureInit(home, { quiet: true });
      const { installApp } = await import('../desktop/install.js');
      process.stdout.write(installApp(home, opts).join('\n') + '\n');
      return 0;
    }
    case 'status': {
      if (!opts.file) ensureInit(home, { quiet: true }); // a fresh install has an empty (valid) chain, not a broken one
      const { verifyChain } = await import('../core/verify.js');
      const { runningViewer } = await import('../view/launcher.js');
      const { buildModel } = await import('../exporters/model.js');
      const r = verifyChain(opts.file || p.log);
      const m = buildModel(opts.file || p.log, { detect: loadConfig(home, opts.config).detect });
      const high = m.alerts.filter((a) => a.severity === 'high');
      const last = m.alerts[m.alerts.length - 1];
      const out = {
        ok: r.ok, records: r.records, chain: r.chain, last: r.last_ts, head: r.head ? r.head.seq : null,
        issues: r.issues.slice(0, 5).map((i) => i.message), warnings: r.warnings.length,
        alerts_high: high.length, alerts_medium: m.alerts.length - high.length,
        hook_errors: (() => { try { return fs.readFileSync(path.join(p.state, 'hook-errors.log'), 'utf8').trim().split('\n').filter(Boolean).length; } catch { return 0; } })(),
        last_alert: last ? { ts: last.ts, severity: last.severity, ko: last.ko, en: last.en, name: last.name, preview: last.preview } : null,
        viewer: await runningViewer(home), home,
      };
      if (opts.json) process.stdout.write(JSON.stringify(out) + '\n');
      else process.stdout.write(`${r.ok ? '봉인 온전함' : '봉인이 깨졌다'} · 기록 ${r.records}개 · 위험 ${high.length}건 · 주의 ${m.alerts.length - high.length}건 · 마지막 ${r.last_ts || '-'}${out.hook_errors ? ` · 훅 오류 ${out.hook_errors}건 (${path.join(p.state, 'hook-errors.log')})` : ''}\n`);
      return r.ok ? 0 : 1;
    }
    case 'timeline': case 'search': case 'show': {
      const { humanQuery } = await import('./human.js');
      return humanQuery(cmd, p, opts);
    }
    case 'report': {
      const { buildReport } = await import('../report/report.js');
      const anchors = (opts.anchor || []).flatMap((a) => parseAnchors(a));
      const out = buildReport(opts.file || p.log, { format: opts.format || 'md', session: opts.session, anchors, detect: loadConfig(home, opts.config).detect });
      if (opts.out) { fs.writeFileSync(opts.out, out); process.stdout.write(`보고서: ${opts.out}\n`); } else process.stdout.write(out);
      return 0;
    }
    case 'export': {
      const { runExport } = await import('../exporters/index.js');
      if (!opts.to || !opts.out) { process.stderr.write('사용법: sealbook export --to graph|obsidian|<플러그인.js> --out <경로>\n'); return 2; }
      const res = await runExport(opts.to, opts.file || p.log, path.resolve(opts.out), { session: opts.session });
      process.stdout.write(`내보내기 완료 (${opts.to}): ${res.summary}\n`);
      return 0;
    }
    case 'protect': {
      const { protect } = await import('./protect.js');
      return protect(p, opts);
    }
    case 'daemon': {
      const { runDaemon } = await import('../daemon/daemon.js');
      ensureInit(home, { quiet: true });
      await runDaemon(home, { socket: opts.socket });
      return new Promise(() => {});
    }
    case 'guard': {
      const { guard } = await import('../adapters/guard.js');
      return guard(home);
    }
    case 'hook': {
      const { hook } = await import('../adapters/hooks.js');
      return hook(home, opts);
    }
    case 'prune': {
      const cfg = loadConfig(home, opts.config);
      const n = pruneBlobs(p.blobs, Number(opts.days) || cfg.payload.blob_retention_days);
      process.stdout.write(`지운 blob: ${n}개 (기록 체인은 그대로)\n`);
      return 0;
    }
    case 'tokens': {
      const { queryToolDefinition } = await import('../query/tool.js');
      const def = JSON.stringify(queryToolDefinition(loadConfig(home, opts.config).query_tool));
      process.stdout.write(`조회 도구 정의: ${def.length}바이트 (영문 JSON 기준 약 ${Math.round(def.length / 3.5)}토큰 추정, 실측은 docs/ARCHITECTURE.md)\n${def}\n`);
      return 0;
    }
    default:
      process.stderr.write(`알 수 없는 명령: ${cmd}\n\n${HELP}`);
      return 2;
  }
}
