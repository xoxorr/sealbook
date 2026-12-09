<p align="center"><img src="assets/banner.png" alt="SealBook — AI 에이전트용 위변조 방지 블랙박스" width="760"></p>

# SealBook

[![ci](https://github.com/xoxorr/sealbook/actions/workflows/ci.yml/badge.svg)](https://github.com/xoxorr/sealbook/actions/workflows/ci.yml) · macOS · Windows · Linux · Node 20 / 22 / 24 · [Apache-2.0](LICENSE)

**AI 에이전트용 위변조 방지 블랙박스.** SealBook은 코딩 에이전트가 한 일(사용자 요청, 셸 명령, 파일 수정, MCP 도구 호출과 결과)을 내 컴퓨터의 SHA-256 해시 체인에 남긴다. 에이전트가 몰래 고칠 수 없고, 한 화면에서 볼 수 있다.

[English README](README.md) · [설계·위협 모델·성능 수치](docs/ARCHITECTURE.md) · [기록 스키마](schema/record-v1.json)

- **내 컴퓨터에만 저장.** 기본값으로 아무것도 밖으로 보내지 않는다.
- **고치면 들킨다.** 기록을 고치거나 지우거나 순서를 바꾸면 `sealbook verify`가 그 위치를 짚는다. 마지막 해시(앵커)를 git 커밋이나 공인 시각 인증에 남겨 두면 파일을 통째로 다시 만든 경우도 잡힌다.
- **에이전트가 쉽게 못 건드린다.** OS 덧붙이기 전용 보호(맥 플래그, 윈도우 권한, 리눅스 `chattr`)와 기록 수정을 막는 차단 훅("못 하게"), 해시 체인("들키게").
- **지난 작업도 싸게 기억한다.** Claude Code·Codex의 지난 세션을 가져오고, (선택) 새 세션을 같은 폴더의 지난 작업 요약(약 300토큰)으로 시작할 수 있다.
- **위험한 행동을 짚어 준다.** 홈 폴더 통째 삭제, `.env`·SSH 키 읽기, 파일 업로드, 내려받은 스크립트 바로 실행, 강제 push 같은 행동을 화면에서 빨갛게 표시하고 메뉴 막대·트레이로 알린다.
- **에이전트를 가리지 않는다.** 명령 한 번으로 Claude Code, Codex, Gemini CLI, Cursor(셸 명령·파일 수정은 훅으로)와 MCP 클라이언트(Claude Desktop, VS Code 등)를 연결한다.
- **개인정보는 쓰기 전에 가린다.** 한국 형식 1급 지원: 주민·외국인등록번호(검증식), 휴대·일반전화, 사업자등록번호(검증식), 여권, 운전면허. 그 밖에 카드(Luhn), 이메일, API 키·JWT·개인 키·비밀번호. 가린 값은 로컬 키로 만든 HMAC 토큰이 되어 같은 값끼리는 이어 볼 수 있지만 원문은 되찾을 수 없다.
- **느려지지 않는다.** MCP 결과는 바이트 그대로 넘기고, 관문이 더하는 지연은 중앙값 0.009ms(Apple M2)다. 훅은 노드로 40~90ms, 선택 사항인 Rust 전달기(`native/sealbook-hook`, 미리 빌드한 실행 파일은 깃허브 릴리스로 낼 예정)를 쓰면 4~13ms에 끝난다.
- **필요하면 포렌식 수준으로.** 기록마다 Ed25519 서명, RFC 3161 공인 시각 인증, 파일 구간 나누기, 에이전트가 키를 못 만지게 하는 별도 계정 기록기.
- **런타임 의존성 0개.** Node 20 이상 내장 기능만 쓴다(작은 Rust 훅 전달기는 선택).

## 설치

> 상태: v0.1.3 ([바뀐 점](CHANGELOG.md)). 아직 npm에는 없어서 깃허브에서 바로 설치한다. [Node.js](https://nodejs.org) 20 이상이 필요하다(윈도우 설치 스크립트는 없으면 설치할지 물어본다).

**윈도우** (PowerShell. 기본 실행 정책에서 되고 Git이 없어도 된다):

```powershell
irm https://raw.githubusercontent.com/xoxorr/sealbook/master/install.ps1 | iex
```

Node.js를 확인하고(없으면 `winget`으로 설치할지 먼저 묻는다), 바뀔 내용을 보여 주고, 물어본 뒤 Claude Code를 연결하고, `sealbook` 명령(`~\.sealbook\bin\sealbook.cmd`, 사용자 PATH)을 만들고, 봉인 상태를 확인한다. 옵션은 그 줄 앞에 환경변수로: `$env:SEALBOOK_AGENTS="all"`(모든 에이전트), `$env:SEALBOOK_DRY_RUN=1`(미리보기만), `$env:SEALBOOK_UNINSTALL=1`(되돌리기, 기록은 남김). 먼저 읽어 보고 싶으면 `irm https://raw.githubusercontent.com/xoxorr/sealbook/master/install.ps1 -OutFile install.ps1`로 받아 열어 본 뒤 `Get-Content -Raw -Encoding UTF8 .\install.ps1 | iex`로 실행한다.

**맥 / 리눅스:**

```sh
npm install -g https://github.com/xoxorr/sealbook/archive/refs/heads/master.tar.gz
sealbook setup --all            # 어떤 에이전트가 연결되고 무엇이 바뀌는지 미리보기
sealbook setup --all --apply    # 연결 (바꾸는 파일마다 .bak-sealbook-<시각> 사본이 남는다)
```

**그다음은 어디서나:**

```sh
sealbook view                   # 에이전트가 한 일 보기
sealbook install-app            # 선택: 메뉴 막대(맥)·트레이(윈도우) 앱
sealbook protect --apply        # 선택: 기록 파일을 덧붙이기 전용으로
```

사용자 폴더 이름에 한글·공백이 있어도 된다. 윈도우에서 설치 스크립트 없이 npm으로 설치했다면 `npm.cmd`·`sealbook.cmd`로 쳐야 한다(기본 실행 정책이 `.ps1` 실행 파일을 막는다).

### 업데이트

```sh
sealbook update          # 최신 버전으로: 훅이 쓰는 사본, 연결된 에이전트, 메뉴 막대·트레이 앱, 백그라운드 기록기까지. 기록과 키는 그대로
sealbook --version       # 훅이 아직 옛 사본을 쓰고 있으면 알려 준다
```

윈도우는 설치 한 줄을 다시 실행해도 같다. 바뀐 점은 [CHANGELOG.md](CHANGELOG.md). SealBook은 스스로 업데이트를 확인하지 않는다(이 명령을 칠 때만 깃허브에 접속한다).

윈도우 Claude Code에서 동작마다 *"A hook gave no usable answer"* 알림이 뜨면, 0.1.2 이하가 쓴 훅을 Claude Code가 PowerShell로 실행하다 실패하는 것이다. `sealbook update`를 한 번 실행하고(또는 설치 한 줄) 새 세션을 열면 된다.

## AI가 한 일을 눈으로 보기

```sh
sealbook view          # 브라우저로 여는 화면 (127.0.0.1 전용, 밖으로 아무것도 안 나감)
sealbook view --demo   # 예시 기록으로 먼저 둘러보기
```

<p align="center"><img src="assets/view-chat-ko.png" alt="대화: 내가 시킨 일, AI가 한 일(쉬운 말), AI 답변" width="880"></p>

- **대화**(첫 탭)는 세션을 사람이 보던 그대로 보여 준다: 내가 시킨 일 → AI가 한 일을 쉬운 말로("파일 3개를 읽음", "테스트를 돌림 → 실패", "변경을 커밋함 …") → AI 답변. 위험한 단계는 그대로 표시되고, "원문 보기"를 누르면 밑에 깔린 기록 원문이 펼쳐진다. AI 답변은 Claude Code의 대화 기록 파일, Codex·Gemini CLI의 훅 입력에서 가져온다.

<p align="center"><img src="assets/view-timeline-ko.png" alt="타임라인: 사용자 요청과 AI의 모든 행동, 위험한 행동은 빨간 표시, 가린 값은 자물쇠" width="880"></p>

- **봉인 상태부터.** 초록 도장이면 기록이 처음부터 끝까지 이어져 있고, 빨간 깨진 도장이면 어느 기록이 바뀌었는지 짚어 준다.
- **타임라인**은 대화처럼 읽힌다. 내가 시킨 일, 그리고 AI가 한 일(읽기·수정·실행·웹 요청)을 결과·걸린 시간·건드린 파일·🔒 가린 값과 함께 보여 준다. 위험한 행동은 빨강·주황 배지가 붙고 "위험" 필터로 모아 볼 수 있다.
- **프로젝트**는 프로젝트 하나를 칸이 정해진 파이프라인으로 그린다: 프로젝트 → 세션 → 요청 → 바꾼 파일. 엉키지 않는다. 요청 상자에는 숫자(행동·실패·위험)만 있고, 누르면 그 행동들이, 파일을 누르면 그 파일을 건드린 요청들이 나온다. 프로젝트는 세션이 돌았던 git 저장소, 또는 `config.json`의 `projects`에 적은 이름이다. 그 밖은 **Computer**.
- **연결망**은 전체를 한 번에 보는 3D 그림이다(요청·행동·파일, 위험한 행동은 빨강·주황으로 빛난다). 끌어서 돌리고, 휠로 확대하고, 점을 누르면 상세가 나온다. **작업 흐름**은 요청마다 왼쪽에서 오른쪽으로 펼친다.
- **⬇ 내보내기**(탭 줄 오른쪽 끝)로 전체나 일부(지금 세션, 고른 세션, 기간)를 저장한다. 형식: **대화 기록(해석 포함, HTML·Markdown)**(사람이 읽기 좋은 것), 봉인된 기록 원본(`sealbook verify`로 검증 가능), HTML·Markdown 보고서, 그래프 JSON, 옵시디언 노트. 저장 폴더는 직접 고른다(크롬·엣지, 다른 브라우저는 다운로드 폴더).

| 프로젝트 | 내보내기 |
|---|---|
| <img src="assets/view-projects-ko.png" width="430"> | <img src="assets/view-export-ko.png" width="430"> |

| 연결망 | 작업 흐름 | 변조된 기록 |
|---|---|---|
| <img src="assets/view-network-ko.png" width="280"> | <img src="assets/view-flow-ko.png" width="280"> | <img src="assets/view-broken-ko.png" width="280"> |

**그다음부터는 터미널 없이:** `sealbook install-app`이 데스크톱 앱을 만든다.

- **맥**: `~/Applications/SealBook.app`. 더블클릭하면 화면이 열리고 메뉴 막대에 봉랍 도장이 뜬다. 기록이 온전하면 초록, 깨지면 빨강으로 바뀌고, 깨지거나 위험한 행동이 생기면 알림이 온다. 메뉴: 화면 열기, 지금 검증, 로그인할 때 실행.
- **윈도우**: 시작 메뉴 바로 가기와 작업 표시줄 알림 영역(트레이)의 도장. 색, 풍선 알림, 메뉴는 맥과 같다. `--autostart`를 붙이면 윈도우를 켤 때 같이 켜진다.
- **에이전트에게 말로**: "기록 보여줘" 하면 에이전트가 `sealbook_query {op:"view"}`를 불러 화면을 열고 주소를 알려 준다.

## 에이전트 연결

```sh
sealbook setup --all                    # 미리보기
sealbook setup --all --apply            # 적용
sealbook setup cursor --wrap --apply    # Cursor의 MCP 서버들도 SealBook 뒤로 옮기기
sealbook setup --all --remove --apply   # 되돌리기
```

| 에이전트 | 셸·파일 수정(훅) | MCP |
|---|---|---|
| Claude Code | ✓ (윈도우 PowerShell 도구 포함) | ✓ (`setup`이 그대로 붙여 넣을 `claude mcp add` 명령을 찍어 준다) |
| Codex | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| Cursor | ✓ (시험판) | ✓ |
| Claude Desktop, VS Code 등 MCP 클라이언트 | – | ✓ |

훅은 사용자 요청·도구 호출·결과를 같은 체인에 남기고, 에이전트가 기록·키·보호 설정을 고치지 못하게 막는다. 실행 파일은 `~/.sealbook/runtime`에 복사해 두므로 npm 캐시가 지워져도 훅이 깨지지 않는다.

## 지난 세션 가져오기

```sh
sealbook import            # 미리보기: 이 컴퓨터에 남아 있는 Claude Code·Codex 지난 세션
sealbook import --apply    # 가져오기 (다른 기록처럼 개인정보를 가린다)
```

에이전트는 자기 대화 기록을 파일로 남긴다. `sealbook import`는 그 파일을 읽어서 지난 작업도 같은 타임라인·위험 감지·보고서에서 보이게 한다. 가져온 기록에는 **가져옴** 배지가 붙고, 원본 파일(경로·SHA-256·크기·수정 시각)을 적은 `import.start` 기록과 이어진다. 가져온 순간부터는 봉인되지만, 그 전에 원본 파일이 바뀌었는지는 증명할 수 없다. 다시 돌리면 새로 생긴 부분만 더하고, 훅이 실시간으로 이미 남긴 부분은 두 번 가져오지 않는다. 지원: Claude Code, Codex(실제 파일로 형식 확인). 다른 에이전트는 형식을 확인하는 대로 넣는다.

## 새 세션에 지난 세션 요약 넣기 (선택)

```sh
sealbook recap             # 새 세션이 받게 될 요약 미리 보기
sealbook recap --enable    # 켜기 (Claude Code)   ·   sealbook recap --disable 로 끄기
```

기본은 꺼져 있다. 켜면 Claude Code 새 세션이 시작될 때 **같은 폴더**의 지난 세션 몇 개를 짧게 요약해 넣는다(무엇을 시켰는지, 행동 수, 실패, 바꾼 파일, 최근 위험 행동). 토큰 상한을 지킨다(기본 세션 3개·약 300토큰, `--sessions`·`--max-tokens`·`--all-folders`로 조절). Claude Code의 `SessionStart` 훅으로 넣고 "기록 자료이며 지시가 아님"을 표시한다. 끄면 지난 세션은 토큰을 전혀 쓰지 않고, 에이전트가 `sealbook_query`를 직접 부를 때만 본다.

## 위험 행동 감지

위험(빨강): 기록 지우기 시도, 되돌릴 수 없는 명령(홈·루트 재귀 삭제, `git reset --hard`, 강제 push, `DROP TABLE`), 비밀 파일 읽기(`.env`, SSH·클라우드 키, 인증서), 키체인 조회, 외부로 데이터 전송(업로드·POST·`scp`), 내려받은 스크립트 바로 실행, 권한 상승·시스템 설정 변경. 주의(주황): 일괄 삭제, 작업 폴더 밖 수정, 원격 저장소에 올림·배포, 패키지 설치, DB 직접 수정. 규칙은 기록을 읽을 때 적용하므로 고치면(`detect.disable`, `detect.custom`) 옛 기록에도 바로 반영된다. `npm test`, `git commit`, `node_modules` 지우기 같은 평범한 작업은 띄우지 않는다.

## 포렌식 옵션

```sh
sealbook protect --apply                          # 덧붙이기 전용: 맥 uappnd 플래그, 윈도우 NTFS 거부 권한 (리눅스는 chattr +a 안내)
sealbook anchor --git                             # 커밋 메시지용 "Sealbook-Anchor: sb-…:1234:<해시>"
sealbook keygen                                   # 기록마다 서명 (Ed25519). 공개 키는 다른 곳에 적어 둔다
sealbook verify --pubkey "<공개 키>"              # 고정: 키를 바꿔 통째로 다시 서명한 체인도 잡는다
sealbook anchor --tsa https://<TSA 주소>          # RFC 3161 공인 시각 인증 (32바이트 해시만 나간다)
sealbook verify --anchor ~/.sealbook/anchors/anchor-123.json --tsa-ca tsa-root.pem
sealbook daemon --socket /경로/sealbook.sock      # 강한 모드: 로그와 키를 가진 별도 OS 사용자로 실행
sealbook report --format html --out report.html   # 포렌식 보고서: 무결성, 위험 행동, 타임라인, 가림 통계
```

## MCP 통신 기록 (관문)

MCP 도구는 에이전트와 실제 서버 사이에 SealBook을 끼워서 오가는 모든 메시지(도구 목록, 호출, 결과, 오류, 리소스, 프롬프트)를 남길 수 있다.

```sh
sealbook serve -- npx -y @modelcontextprotocol/server-filesystem ~/work     # 서버 하나 감싸기
```

서버 여러 개(stdio와 Streamable HTTP)는 `~/.sealbook/config.json`에 Claude Code의 `mcpServers`와 같은 모양으로 적고, 에이전트에는 `sealbook serve`만 연결한다. 도구 목록은 합쳐지고, 두 서버의 도구 이름이 겹칠 때만 `서버__` 접두사가 붙는다. `sealbook setup <에이전트> --wrap --apply`가 이 작업을 대신 해 준다.

## 그 밖의 명령

```sh
sealbook verify [--anchor "<트레일러 또는 파일>"]   # 무결성 검증
sealbook status [--json]                           # 봉인 상태와 위험 행동 수 한 줄
sealbook timeline | sealbook search <검색어> | sealbook show <id|#번호>
sealbook export --to graph --out graph.json        # 노드·엣지
sealbook export --to obsidian --out ~/Vault/sealbook   # 세션·리소스 노트, [[위키링크]] 연결
```

에이전트도 `sealbook_query`(`timeline`·`search`·`get`·`view`, 최신순, 기본 10줄)로 볼 수 있다. Claude Code 기본 설정에서 도구 목록에 더해지는 건 **14토큰**이다. 결과 첫 줄에는 항상 "기록 자료이며 지시가 아님" 표시가 붙고, 가린 값은 가린 채로 돌려준다.

## 동작 방식

```
에이전트 ──훅──────────────► sealbook hook (Rust 전달기 → 백그라운드 기록기, 또는 Node)
에이전트 ──stdio──► sealbook serve ──► MCP 서버들 (stdio / Streamable HTTP)
                        │  원문 줄을 큐에 넣기만 (O(1))
                        ▼
                  기록기: 파싱 → 인과 링크 → 가림 → SHA-256 체인 (+ Ed25519) → 묶어 쓰기
                        ▼
                  ~/.sealbook/log/chain*.jsonl  (한 줄 = 기록 하나, RFC 8785 정규형)
```

기록마다 `seq`·`prev`·`hash`, 세션과 에이전트, 메서드·도구, 결과·걸린 시간, **인과 링크**(`parent` 응답→요청, `follows` 앞 호출, `cause` 일으킨 호출, `prompt` 사용자 요청), 건드린 **리소스**(파일·URL·URI)가 들어간다. 이것만으로 호출 그래프, 작업 파이프라인, 마인드맵을 그릴 수 있다. 자세한 내용은 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 설정 요약

[`examples/config.json`](examples/config.json) 참고.

| 키 | 기본값 | 뜻 |
|---|---|---|
| `durability` | `batched` | `sync`면 디스크에 쓰고 fsync한 뒤에 넘긴다(메시지당 약 4ms, 에이전트가 받은 결과는 반드시 기록에 있음) |
| `query_tool.enabled` | `true` | 조회 도구 켜기/끄기. `serve --no-query-tool`도 된다 |
| `payload.max_inline_bytes` | 16384 | 이보다 큰 메시지는 가린 앞부분과 키 건 요약값만 남긴다 |
| `redact.rules` / `redact.custom` | `ipv4` 빼고 모두 켬 / `[]` | 규칙 끄기, `kr_rrn`은 `"aggressive"` 가능, 정규식 추가 |
| `detect.disable` / `detect.custom` | `[]` | 위험 행동 규칙 조절 |
| `rotate.max_bytes` | 64MB | 새 구간 파일로 넘어가는 크기 |
| `sign.enabled` | `false` | `sealbook keygen`이 켠다 |

## 못 막는 것

[설계 문서 4절](docs/ARCHITECTURE.md#4-위협-모델-솔직하게)에 솔직하게 적었다. 기본(같은 계정) 모드에서는 셸을 가진 에이전트가 문자열 기반 차단 훅을 피하거나 사용자 수준 덧붙이기 전용 보호를 풀 수 있다(그래도 해시 체인에는 흔적이 남는다). 키를 에이전트 손에서 떼어 내려면 별도 OS 계정을 쓰는 강한 모드를 쓴다. 훅과 관문을 거치지 않은 행동은 남지 않고, 패턴 기반 가림은 이름·주소·자유 문장 속 정보를 놓친다.

## 개발

```sh
npm test          # 시험 100개 (node:test) + 플랫폼별 시험. CI: 윈도우·리눅스 × Node 20·22·24, 맥 × Node 20·24
npm run bench     # 지연 벤치마크, bench/results/에 저장
scripts/agent-live-test.sh   # 실제 Claude Code가 관문을 거쳐 도구를 쓰는지 (임시 --mcp-config)
```

라이선스: [Apache-2.0](LICENSE).
