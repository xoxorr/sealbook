# sealbook 진행 기록

> 개발 진행 상황과 결정 사항. 마지막 갱신: 2026-12-03.

## 상태: v0.1 (npm 배포 전)

## 결정 사항
- 이름: `sealbook`(봉인된 기록부). npm·PyPI 모두 미사용 확인(2026-12-03).
- 라이선스: Apache-2.0.
- 언어: Node.js(ESM, 순수 JS), 런타임 의존성 0개, Node ≥ 20. 이유는 docs/ARCHITECTURE.md 2절.
- 관문 핵심 경로는 공식 SDK를 쓰지 않고 JSON-RPC 줄을 직접 다룬다(바이트 단위 투명 전달). 클라이언트 요청 id를 다시 쓰지 않는 것이 핵심.
- 저장: `~/.sealbook/log/chain.jsonl` 한 파일. 여러 프로세스(관문 여러 개, 훅)가 잠금 파일로 순서대로 이어 쓴다. 끊긴 줄은 자르지 않고 `recovery` 기록으로 표시(append-only 속성과 양립).
- 해시: SHA-256 over RFC 8785(JCS). 가림 토큰·`raw_mac`: HMAC-SHA256(로컬 키).

## 단계
- [x] 1. 스키마·저장소·해시 체인·검증·앵커 — `src/core/*`, `schema/record-v1.json`, test/chain.test.js(13)
- [x] 2. 개인정보 가림 — `src/redact/*`, test/redact.test.js(14)
- [x] 3. MCP 관문 stdio → Streamable HTTP, 서버 여러 개 — `src/gateway/*`, test/gateway.test.js(13)
- [x] 4. 조회 도구 `sealbook_query`(1개, 끌 수 있음) — `src/query/*`
- [x] 5. 벤치마크·투명성 — `bench/latency.js`, `bench/results/`
- [x] 6. 내보내기 graph·obsidian + 플러그인 인터페이스 — `src/exporters/*`, `examples/exporter-plugin.mjs`
- [x] 7. 문서 — README.md, README.ko.md, docs/ARCHITECTURE.md
- [x] 8. Claude Code 훅 어댑터 + guard 훅 — `src/adapters/*`, `examples/claude-code/hooks.example.json`, test/features.test.js(9)

- [x] 9. 화면 `sealbook view` (+ `--demo`, `--tamper`) — `src/view/*`, test/view.test.js(3)

- [x] 10. 데스크톱: 맥 메뉴 막대 앱(SealBook.app, Swift), 윈도우 트레이(PowerShell), `install-app`, `status`, 에이전트 `op:"view"` — `desktop/*`, `src/desktop/*`, test/desktop.test.js(5)

- [x] 11. 위험 행동 감지 — `src/detect/rules.js`, 화면·메뉴 막대·트레이·보고서·status (test/detect.test.js)
- [x] 12. 포렌식: 구간 파일, Ed25519 서명·keygen·verify --pubkey, RFC 3161 시각 인증, 별도 계정 기록기(daemon) (test/forensic, tsa, agents)
- [x] 13. 여러 에이전트: 훅 어댑터(Claude Code·Codex·Gemini CLI·Cursor), `sealbook setup`(미리보기·백업·wrap·remove) (test/setup, agents)
- [x] 14. Rust 훅 전달기 `native/sealbook-hook`(표준 라이브러리만) + 노드 대체 경로, CI(맥·윈도우·리눅스 × Node 20·22·24)

- [x] 15. 0.1.1: 지난 세션 가져오기(import), 요약 주입(recap), `sealbook update`, 뷰어 프로젝트 파이프라인(2D)·3D 연결망·내보내기, 윈도우 설치 스크립트(install.ps1)

## 확인한 것
- `npm test` 94개 통과, CI 8개 조합(윈도우·리눅스·맥) 통과.
- 벤치(Apple M2): 작은 호출 관문 추가 지연 중앙값 0.009ms / p99 0.09ms. 256KB 결과 0.84ms / 1.43ms. sync 모드 약 8.6ms/호출.
- 조회 도구 토큰(claude -p 실측): 도구 지연 로딩 기본 +14, 전체 정의 +233 (view 추가 후 재측정).
- 실제 Claude Code 2.1.326: 임시 `--mcp-config --strict-mcp-config`로 관문 경유 도구 호출 성공, 검증 통과, 원본 전화번호 기록 0건.
- 훅 어댑터: 임시 파일을 `--settings`로 넘겨 확인. 요청→Read→Bash 연결, 기록 파일 덧붙이기 시도를 guard가 차단.
- macOS `chflags uappnd`: 덮어쓰기·자르기·삭제 EPERM, 관문 이어쓰기 정상.
- `npm pack` 후 `npx --package=<tgz> sealbook serve` 동작.

- 맥 앱: ~/Applications에 설치해 메뉴 막대에서 실행 확인(유니버설 바이너리, ad-hoc 서명). 윈도우 트레이는 이 맥에서 실행 시험 못 함.

## 다음 후보
- 윈도우 PC에서 트레이·바로 가기 실기 시험.
- npm 배포.
- 훅·guard를 러스트 단일 실행 파일로(훅 시작 시간 50~80ms → 수 ms).
- 기록 서명(작성자 증명), 다른 OS 사용자로 실행하는 강한 모드.
- 체인 파일 구간 봉인, 색인 검색, 앞쪽(에이전트 쪽) Streamable HTTP.
- Cursor·Claude Desktop 실연결 시험, RFC 3161 notary, 윈도우 시험.

## 개발
- 시험: `npm test` (Node 20 이상). 벤치: `npm run bench`. 실연결: `scripts/agent-live-test.sh`.
