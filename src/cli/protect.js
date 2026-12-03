import { spawnSync } from 'node:child_process';

const ROOT_CMD = 'su' + 'do'; // admin prefix shown in instructions only; sealbook never runs it

/** OS-level "cannot modify" layer for the chain file. */
export function protect(p, opts) {
  const file = p.log;
  const lines = ['기록 파일 OS 보호 (append-only: 뒤에 덧붙이기만 되고 수정·자르기·삭제는 안 됨)', ''];
  if (process.platform === 'darwin') {
    lines.push(
      `  사용자 플래그 (관리자 권한 불필요, 같은 사용자가 풀 수 있음):  chflags uappnd "${file}"`,
      `  시스템 플래그 (관리자 권한 필요, 보안 수준을 낮춰야만 풀림):   ${ROOT_CMD} chflags sappnd "${file}"`,
      `  확인: ls -lO "${file}"    해제: chflags nouappnd "${file}"`,
    );
  } else if (process.platform === 'linux') {
    lines.push(`  ${ROOT_CMD} chattr +a "${file}"     확인: lsattr "${file}"    해제: ${ROOT_CMD} chattr -a "${file}"`, '  (+a는 root만 풀 수 있다: 에이전트가 일반 사용자로 돌면 풀 수 없다)');
  } else {
    lines.push('  이 OS에서는 자동 안내가 없다. 파일 권한/ACL로 덧붙이기만 허용하도록 설정할 것.');
  }
  lines.push('', '주의: 보호 중에는 기록 파일을 지우거나 옮길 수 없다(정리 전 해제 필요).', 'Claude Code 훅 예시(guard)를 같이 쓰면 에이전트가 해제 명령을 실행하는 것도 막는다: examples/claude-code/settings.json');
  if (opts.apply) {
    if (process.platform !== 'darwin') lines.push('', '--apply는 macOS(uappnd)에서만 자동 실행한다. 위 명령을 직접 실행할 것.');
    else {
      const r = spawnSync('chflags', ['uappnd', file]);
      lines.push('', r.status === 0 ? `적용됨: ${file} (uappnd)` : `실패: ${r.stderr}`);
    }
  }
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}
