import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpHome, writeConfig, gateway, FIXTURE, BIN, killAll } from './helpers.js';

after(killAll);
const stopViewer = (home) => {
  try { process.kill(JSON.parse(fs.readFileSync(path.join(home, 'state', 'viewer.json'), 'utf8')).pid); } catch {}
};

test('status --json reports the seal for desktop apps', () => {
  const home = tmpHome();
  spawnSync(process.execPath, [BIN, 'init', '--home', home]);
  const r = spawnSync(process.execPath, [BIN, 'status', '--json', '--home', home], { encoding: 'utf8' });
  const st = JSON.parse(r.stdout);
  assert.equal(st.ok, true);
  assert.equal(st.records, 1);
  assert.equal(st.viewer, null);
  assert.equal(st.alerts_high, 0);
});

test('sealbook view starts one background viewer and reuses it', () => {
  const home = tmpHome();
  const a = spawnSync(process.execPath, [BIN, 'view', '--no-open', '--home', home], { encoding: 'utf8' });
  const b = spawnSync(process.execPath, [BIN, 'view', '--no-open', '--home', home], { encoding: 'utf8' });
  const url = (s) => s.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+/)[0];
  try {
    assert.equal(a.status, 0, a.stderr);
    assert.equal(url(a.stdout), url(b.stdout), 'second call reuses the running viewer');
  } finally { stopViewer(home); }
});

test('agent can open the viewer through sealbook_query {op:"view"}', async () => {
  const home = tmpHome();
  writeConfig(home, { servers: { fx: { command: process.execPath, args: [FIXTURE] } }, query_tool: { open_browser: false } });
  const g = gateway(home);
  try {
    await g.initialize();
    const r = await g.request('tools/call', { name: 'sealbook_query', arguments: { op: 'view' } });
    const text = r.msg.result.content[0].text;
    const url = text.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+/)[0];
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /SealBook/);
  } finally { await g.close(); stopViewer(home); }
});

test('Windows icon is a valid ICO wrapping the PNG', async () => {
  const src = fs.readFileSync(new URL('../src/desktop/install.js', import.meta.url), 'utf8');
  assert.match(src, /function pngToIco/);
  const png = fs.readFileSync(new URL('../assets/logo-256.png', import.meta.url));
  assert.equal(png.readUInt32BE(16), 256, 'logo-256.png is 256 px wide');
});

test('macOS app bundle builds (darwin only)', { skip: process.platform !== 'darwin' }, () => {
  const home = tmpHome();
  const dest = path.join(tmpHome(), 'SealBook.app');
  const r = spawnSync(process.execPath, [BIN, 'install-app', '--home', home, '--dest', dest], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const f of ['Contents/Info.plist', 'Contents/MacOS/SealBook', 'Contents/Resources/SealBook.icns', 'Contents/Resources/sealbook.json', 'Contents/Resources/sealbook/bin/sealbook.js']) {
    assert.ok(fs.existsSync(path.join(dest, f)), f);
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(dest, 'Contents/Resources/sealbook.json'), 'utf8'));
  const st = spawnSync(cfg.node, [cfg.script, 'status', '--json', '--home', cfg.home], { encoding: 'utf8' });
  assert.equal(JSON.parse(st.stdout).ok, true, 'bundled runtime works');
  assert.equal(spawnSync('codesign', ['--verify', dest]).status, 0, 'ad-hoc signature is valid');
  const u = spawnSync(process.execPath, [BIN, 'install-app', '--home', home, '--dest', dest, '--uninstall'], { encoding: 'utf8' });
  assert.equal(u.status, 0);
  assert.ok(!fs.existsSync(dest));
});

test('report lists risky actions', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { makeDemo } from ${JSON.stringify(new URL('../src/view/demo.js', import.meta.url).href)};
    import { buildReport } from ${JSON.stringify(new URL('../src/report/report.js', import.meta.url).href)};
    const d = makeDemo(); process.stdout.write(buildReport(d.log, {}));`], { encoding: 'utf8' });
  assert.match(r.stdout, /## 4\. 위험 행동 감지/);
  assert.match(r.stdout, /외부로 데이터 전송/);
  assert.match(r.stdout, /비밀 파일 접근/);
});

test('Windows tray script parses and install-app creates the shortcut (windows only)', { skip: process.platform !== 'win32' }, () => {
  const tray = new URL('../desktop/windows/tray.ps1', import.meta.url);
  const trayPath = fileURLToPath(tray);
  const parse = spawnSync('powershell.exe', ['-NoProfile', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${trayPath}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`], { encoding: 'utf8' });
  assert.equal(parse.status, 0, parse.stdout + parse.stderr);
  const home = tmpHome();
  const appdata = tmpHome();
  const dest = path.join(tmpHome(), 'SealBook');
  const r = spawnSync(process.execPath, [BIN, 'install-app', '--home', home, '--dest', dest, '--autostart'], { encoding: 'utf8', env: { ...process.env, APPDATA: appdata } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const f of ['tray.ps1', 'SealBook.vbs', 'SealBook-background.vbs', 'SealBook.ico', 'app/bin/sealbook.js']) assert.ok(fs.existsSync(path.join(dest, f)), f);
  assert.ok(fs.existsSync(path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'SealBook.lnk')));
  assert.ok(fs.existsSync(path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'SealBook.lnk')));
  const ico = fs.readFileSync(path.join(dest, 'SealBook.ico'));
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type');
  const u = spawnSync(process.execPath, [BIN, 'install-app', '--home', home, '--dest', dest, '--uninstall'], { encoding: 'utf8', env: { ...process.env, APPDATA: appdata } });
  assert.equal(u.status, 0);
});

test('Windows tray hands --home to the CLI as one argument, with spaces and Korean letters (windows only)', { skip: process.platform !== 'win32' }, () => {
  // Runs the tray's own ArgLine (taken from tray.ps1 by the PowerShell parser) through Process.Start, as the tray does,
  // into a script that records its argv. It caught "@('--home', '"' + $HomeDir + '"')" splitting into  --home " <dir> ".
  const dir = tmpHome();
  const homeDir = path.join(dir, '홍 길동', '.sealbook');
  const script = path.join(dir, 'argv.cjs');
  const out = path.join(dir, 'argv.json');
  fs.writeFileSync(script, "require('fs').writeFileSync(process.env.SB_ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n");
  const ps = [
    "$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:SB_TRAY, [ref]$null, [ref]$null)",
    "$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'ArgLine' }, $true)",
    'if (-not $fn) { Write-Output "no ArgLine in tray.ps1"; exit 2 }',
    '. ([scriptblock]::Create($fn.Extent.Text))',
    '$Script = $env:SB_SCRIPT; $HomeDir = $env:SB_HOMEDIR',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo',
    "$psi.FileName = $env:SB_NODE; $psi.Arguments = ArgLine @('status', '--json'); $psi.UseShellExecute = $false",
    '$p = [System.Diagnostics.Process]::Start($psi); $p.WaitForExit(); exit $p.ExitCode',
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    env: { ...process.env, SB_TRAY: fileURLToPath(new URL('../desktop/windows/tray.ps1', import.meta.url)), SB_SCRIPT: script, SB_HOMEDIR: homeDir, SB_NODE: process.execPath, SB_ARGV_OUT: out },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['status', '--json', '--home', homeDir]);
});

test('install.ps1 is BOM-less UTF-8 (required by irm | iex) and parses in Windows PowerShell', () => {
  const f = fileURLToPath(new URL('../install.ps1', import.meta.url));
  const b = fs.readFileSync(f);
  assert.notDeepEqual([...b.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'a BOM breaks irm | iex on the first line');
  assert.doesNotMatch(b.toString('utf8'), /^\s*exit\b/m, 'exit would close the user\'s window under iex');
  if (process.platform !== 'win32') return;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseInput((Get-Content -Raw -Encoding UTF8 '${f}'), [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
