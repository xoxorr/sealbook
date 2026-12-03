import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../core/record.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Copy the sealbook runtime (bin, src, package.json) somewhere self-contained. */
function copyRuntime(dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const x of ['bin', 'src', 'package.json']) fs.cpSync(path.join(ROOT, x), path.join(dest, x), { recursive: true });
  return path.join(dest, 'bin', 'sealbook.js');
}

const plist = () => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.sealbook.app</string>
  <key>CFBundleName</key><string>SealBook</string>
  <key>CFBundleDisplayName</key><string>SealBook</string>
  <key>CFBundleExecutable</key><string>SealBook</string>
  <key>CFBundleIconFile</key><string>SealBook</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>SealBook — Apache-2.0</string>
</dict></plist>
`;

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} 실패: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`);
  return r.stdout;
}

function macIcns(resDir) {
  const set = path.join(os.tmpdir(), `sealbook-${process.pid}.iconset`);
  fs.rmSync(set, { recursive: true, force: true });
  fs.mkdirSync(set);
  const src = path.join(ROOT, 'assets', 'logo.png');
  for (const s of [16, 32, 128, 256, 512]) {
    run('sips', ['-z', String(s), String(s), src, '--out', path.join(set, `icon_${s}x${s}.png`)]);
    run('sips', ['-z', String(s * 2), String(s * 2), src, '--out', path.join(set, `icon_${s}x${s}@2x.png`)]);
  }
  run('iconutil', ['-c', 'icns', set, '-o', path.join(resDir, 'SealBook.icns')]);
  fs.rmSync(set, { recursive: true, force: true });
}

export function installMac({ home, dest, uninstall }) {
  const app = dest || path.join(os.homedir(), 'Applications', 'SealBook.app');
  if (uninstall) {
    spawnSync('pkill', ['-f', path.join(app, 'Contents', 'MacOS', 'SealBook')]);
    fs.rmSync(app, { recursive: true, force: true });
    return [`지웠다: ${app}`, '(로그인 항목으로 켜 두었다면 시스템 설정 > 일반 > 로그인 항목에서도 빠진다)'];
  }
  const macos = path.join(app, 'Contents', 'MacOS');
  const res = path.join(app, 'Contents', 'Resources');
  fs.rmSync(app, { recursive: true, force: true });
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(res, { recursive: true });
  const prebuilt = path.join(ROOT, 'desktop', 'macos', 'bin', 'SealBook');
  const exe = path.join(macos, 'SealBook');
  if (fs.existsSync(prebuilt)) fs.copyFileSync(prebuilt, exe);
  else run('swiftc', ['-O', '-o', exe, path.join(ROOT, 'desktop', 'macos', 'SealBook.swift')]);
  fs.chmodSync(exe, 0o755);
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), plist());
  macIcns(res);
  const script = copyRuntime(path.join(res, 'sealbook'));
  fs.writeFileSync(path.join(res, 'sealbook.json'), JSON.stringify({ node: process.execPath, script, home }, null, 2));
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  return [
    `설치했다: ${app}`,
    '  · 더블클릭하면 화면이 열리고 메뉴 막대에 봉인 도장이 뜬다 (초록 = 온전, 빨강 = 깨짐 + 알림).',
    '  · 로그인할 때 자동으로 켜려면 메뉴 막대 도장 > "로그인할 때 실행".',
    `  · 사용하는 노드: ${process.execPath} (노드를 지우거나 옮기면 install-app을 다시 실행)`,
  ];
}

function pngToIco(png) {
  // ICO container with one embedded PNG (supported since Windows Vista).
  const h = Buffer.alloc(22);
  h.writeUInt16LE(0, 0); h.writeUInt16LE(1, 2); h.writeUInt16LE(1, 4);
  h.writeUInt8(0, 6); h.writeUInt8(0, 7); // 0 = 256 px
  h.writeUInt8(0, 8); h.writeUInt8(0, 9);
  h.writeUInt16LE(1, 10); h.writeUInt16LE(32, 12);
  h.writeUInt32LE(png.length, 14); h.writeUInt32LE(22, 18);
  return Buffer.concat([h, png]);
}

const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";

export function installWindows({ home, dest, autostart, uninstall }) {
  const base = dest || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SealBook');
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const startMenu = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'SealBook.lnk');
  const startup = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'SealBook.lnk');
  if (uninstall) {
    for (const f of [startMenu, startup]) fs.rmSync(f, { force: true });
    fs.rmSync(base, { recursive: true, force: true });
    return [`지웠다: ${base} 와 시작 메뉴 바로 가기`];
  }
  fs.mkdirSync(base, { recursive: true });
  const script = copyRuntime(path.join(base, 'app'));
  fs.copyFileSync(path.join(ROOT, 'desktop', 'windows', 'tray.ps1'), path.join(base, 'tray.ps1'));
  fs.writeFileSync(path.join(base, 'SealBook.ico'), pngToIco(fs.readFileSync(path.join(ROOT, 'assets', 'logo-256.png'))));
  const ps = `powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "${path.join(base, 'tray.ps1')}" -Node "${process.execPath}" -Script "${script}" -HomeDir "${home}"`;
  // VBScript runs PowerShell with no console window at all (0 = hidden).
  const vbs = (bg) => `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${(ps + (bg ? ' -Background' : '')).replace(/"/g, '""')}", 0, False\r\n`;
  fs.writeFileSync(path.join(base, 'SealBook.vbs'), vbs(false));
  fs.writeFileSync(path.join(base, 'SealBook-background.vbs'), vbs(true));
  const link = (lnk, vbsFile) => [
    `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psq(lnk)})`,
    `$s.TargetPath = ${psq(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe'))}`,
    `$s.Arguments = ${psq('"' + vbsFile + '"')}`,
    `$s.IconLocation = ${psq(path.join(base, 'SealBook.ico'))}`,
    `$s.WorkingDirectory = ${psq(base)}`,
    `$s.Description = 'SealBook'`,
    '$s.Save()',
  ].join('; ');
  fs.mkdirSync(path.dirname(startMenu), { recursive: true });
  if (autostart) fs.mkdirSync(path.dirname(startup), { recursive: true });
  const cmds = [link(startMenu, path.join(base, 'SealBook.vbs'))];
  if (autostart) cmds.push(link(startup, path.join(base, 'SealBook-background.vbs')));
  run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmds.join('; ')]);
  return [
    `설치했다: ${base}`,
    '  · 시작 메뉴의 SealBook을 누르면 화면이 열리고 작업 표시줄 알림 영역에 봉인 도장이 뜬다.',
    autostart ? '  · 윈도우를 켤 때 자동으로 실행된다 (시작프로그램).' : '  · 윈도우를 켤 때 자동 실행하려면: sealbook install-app --autostart',
    `  · 사용하는 노드: ${process.execPath}`,
  ];
}

export function installApp(home, opts) {
  if (process.platform === 'darwin') return installMac({ home, dest: opts.dest, uninstall: opts.uninstall });
  if (process.platform === 'win32') return installWindows({ home, dest: opts.dest, autostart: opts.autostart, uninstall: opts.uninstall });
  return ['이 OS에는 데스크톱 앱이 아직 없다. `sealbook view`로 브라우저 화면을 쓸 것.'];
}
