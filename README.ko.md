<p align="center"><img src="assets/banner.png" alt="SealBook — AI 에이전트용 위변조 방지 블랙박스" width="760"></p>

# SealBook

**AI 에이전트용 위변조 방지 블랙박스.** SealBook(명령어는 `sealbook`)은 MCP 관문(프록시)이다. 에이전트는 sealbook 하나에만 연결하고, sealbook이 뒤의 실제 MCP 서버들로 요청을 넘긴다. 그 사이를 오가는 모든 메시지(도구 목록, 도구 호출과 결과, 오류, 리소스·프롬프트 요청)가 에이전트의 의사와 상관없이 로컬 SHA-256 해시 체인에 봉인된다.

[English README](README.md) · [설계·위협 모델·성능 수치](docs/ARCHITECTURE.md) · [기록 스키마](schema/record-v1.json)

- **내 컴퓨터에만 저장.** 기본값으로 아무것도 밖으로 보내지 않는다.
- **고치면 들킨다.** 한 줄을 고치거나 지우거나 순서를 바꾸면 `sealbook verify`가 그 위치를 짚는다. 마지막 해시(앵커)를 git 커밋 등에 남겨 두면 파일을 통째로 다시 만든 경우도 잡힌다.
- **에이전트가 쉽게 못 건드린다.** OS append-only 속성 + Claude Code `PreToolUse` 차단 훅("못 하게"), 해시 체인("들키게").
- **개인정보는 쓰기 전에 가린다.** 한국 형식 1급 지원: 주민·외국인등록번호(검증식), 휴대·일반전화, 사업자등록번호(검증식), 여권, 운전면허. 그 밖에 카드(Luhn), 이메일, API 키·JWT·개인 키·비밀번호. 가린 값은 로컬 키로 만든 HMAC 토큰이 되어 같은 값끼리는 이어 볼 수 있지만 원문은 되찾을 수 없다.
- **느려지지 않는다.** 결과는 바이트 그대로 넘긴다. 관문이 더하는 지연 실측 **중앙값 0.009ms, p99 0.09ms**(Apple M2). 기록은 워커 스레드가 한다.
- **토큰을 거의 안 쓴다.** 읽기 전용 조회 도구 1개(끌 수 있음): Claude Code 기본(도구 지연 로딩)에서 **+14토큰**, 정의 전체를 올릴 때 +233토큰.
- **위험한 행동을 짚어 준다.** 홈 폴더 통째 삭제, `.env`·SSH 키 읽기, 파일 업로드, 내려받은 스크립트 바로 실행, 강제 push 같은 행동을 화면에서 빨갛게 표시하고 메뉴 막대로 알린다.
- **에이전트를 가리지 않는다.** `sealbook setup --all`로 Claude Code, Codex, Gemini CLI, Cursor(셸 명령·파일 수정은 훅으로)와 MCP 클라이언트(Claude Desktop, VS Code 등)를 한 번에 연결한다.
- **필요하면 포렌식 수준으로.** 기록마다 Ed25519 서명, 앵커에 RFC 3161 공인 시각 인증, 파일 구간 나누기, 에이전트가 키를 못 만지게 하는 별도 계정 기록기.
- **런타임 의존성 0개.** Node 20 이상 내장 기능만 쓴다(속도용 아주 작은 Rust 훅 전달기는 선택).

## AI가 한 일을 눈으로 보기

```sh
sealbook view          # 브라우저로 여는 화면 (127.0.0.1 전용, 밖으로 아무것도 안 나감)
sealbook view --demo   # 예시 기록으로 먼저 둘러보기
```

<p align="center"><img src="assets/view-timeline-ko.png" alt="타임라인: 사용자 요청과 AI의 모든 행동, 가린 값은 자물쇠로 표시" width="880"></p>

- **봉인 상태부터.** 초록 도장이면 기록이 처음부터 끝까지 이어져 있고, 빨간 깨진 도장이면 어느 기록이 바뀌었는지 짚어 준다.
- **타임라인**은 대화처럼 읽힌다. 내가 시킨 일, 그리고 AI가 한 일(읽기·수정·실행·웹 요청)을 결과·걸린 시간·건드린 파일·🔒 가린 값과 함께 보여 준다.
- **연결망**과 **작업 흐름**은 요청·행동·파일이 어떻게 이어지는지 보여 준다.

**터미널 없이 쓰기:** `sealbook install-app` 한 번이면 데스크톱 앱이 생긴다.

- **맥**: `~/Applications/SealBook.app`. 더블클릭하면 화면이 열리고 메뉴 막대에 봉랍 도장이 뜬다. 기록이 온전하면 초록, 깨지면 빨강으로 바뀌고 알림이 온다. 메뉴: 화면 열기, 지금 검증, 로그인할 때 실행.
- **윈도우**: 시작 메뉴 바로 가기와 작업 표시줄 알림 영역(트레이)의 도장. 색, 풍선 알림, 메뉴는 맥과 같다. `--autostart`를 붙이면 윈도우를 켤 때 같이 켜진다.
- **에이전트에게 말로**: "기록 보여줘" 하면 에이전트가 `sealbook_query {op:"view"}`를 불러 화면을 열고 주소를 알려 준다. MCP 관문 없이 훅만 쓰면 [`examples/claude-code/commands/sealbook.md`](examples/claude-code/commands/sealbook.md) 슬래시 명령을 쓴다.

| 연결망 | 작업 흐름 | 변조된 기록 |
|---|---|---|
| <img src="assets/view-network-ko.png" width="280"> | <img src="assets/view-flow-ko.png" width="280"> | <img src="assets/view-broken-ko.png" width="280"> |

> 상태: v0.1, 아직 배포 전. 아래 `npx -y sealbook`은 배포 후 기준이고, 지금은 `node /경로/sealbook/bin/sealbook.js`로 바꿔 쓰면 된다.

## 에이전트 한 번에 연결하기

```sh
sealbook setup --all            # 무엇이 바뀌는지 미리보기
sealbook setup --all --apply    # 적용 (바꾸는 파일마다 .bak-sealbook-<시각> 사본이 남는다)
sealbook setup cursor --wrap --apply   # Cursor의 MCP 서버들도 SealBook 뒤로 옮기기
sealbook setup --all --remove --apply  # 되돌리기
```

| 에이전트 | 셸·파일 수정(훅) | MCP |
|---|---|---|
| Claude Code | ✓ | ✓ |
| Codex | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| Cursor | ✓ (시험판) | ✓ |
| Claude Desktop, VS Code 등 MCP 클라이언트 | – | ✓ |

## 포렌식 옵션

```sh
sealbook keygen                                  # 기록마다 서명 (Ed25519). 공개 키는 다른 곳에 적어 둔다
sealbook verify --pubkey "<공개 키>"             # 고정: 키를 바꿔 통째로 다시 서명한 체인도 잡는다
sealbook anchor --tsa https://<TSA 주소>         # RFC 3161 공인 시각 인증 (32바이트 해시만 나간다)
sealbook verify --anchor ~/.sealbook/anchors/anchor-123.json --tsa-ca tsa-root.pem
sealbook daemon --socket /경로/sealbook.sock     # 강한 모드: 로그와 키를 가진 별도 OS 사용자로 실행
```

## 5분 안에 붙이기

### 1. 서버 하나를 한 줄로 감싸기

```sh
npx -y sealbook serve -- npx -y @modelcontextprotocol/server-filesystem ~/work
```

이것 자체가 완전한 MCP 서버다. 첫 실행 때 `~/.sealbook/`(설정, 로컬 HMAC 키, 기록 파일)을 만든다.

**Claude Code**

```sh
claude mcp add sealbook -- npx -y sealbook serve -- npx -y @modelcontextprotocol/server-filesystem ~/work
```

**Claude Desktop·Cursor 등 다른 MCP 클라이언트** (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "sealbook": { "command": "npx", "args": ["-y", "sealbook", "serve", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/Users/me/work"] }
  }
}
```

### 2. 서버 여러 개 (stdio와 Streamable HTTP)

`sealbook init` 후 `~/.sealbook/config.json`의 `servers`에 적는다. Claude Code의 `mcpServers`와 같은 모양이라 그대로 옮겨 붙이면 된다.

```json
{
  "servers": {
    "fs":     { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/work"] },
    "remote": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer …" } }
  }
}
```

에이전트에는 `sealbook serve`만 연결한다. 도구 목록은 합쳐지고, 두 서버의 도구 이름이 겹칠 때만 `서버__도구`로 바뀐다.

### 3. 잠그기

```sh
sealbook protect --apply   # macOS: chflags uappnd (덧붙이기만 허용). 리눅스: chattr +a 명령을 안내
sealbook anchor --git      # "Sealbook-Anchor: sb-…:1234:<해시>" — 커밋 메시지에 붙여 둔다
```

Claude Code를 쓰면 [`examples/claude-code/hooks.example.json`](examples/claude-code/hooks.example.json)의 훅을 프로젝트의 Claude Code 설정에 직접 합친다. `sealbook guard`는 기록·키를 건드리는 Edit/Write/Bash 호출을 막고, `sealbook hook`은 MCP를 거치지 않는 사용자 요청·Bash 명령·파일 수정도 같은 체인에 남긴다.

### 4. 보기

```sh
sealbook view                                     # 위의 화면
sealbook verify [--anchor "<트레일러 또는 파일>"]   # 무결성 검증
sealbook timeline | sealbook search <검색어> | sealbook show <id|#번호>
sealbook report --format html --out report.html     # 포렌식 보고서: 타임라인, 무결성, 가림 통계
sealbook export --to graph --out graph.json         # 노드·엣지
sealbook export --to obsidian --out ~/Vault/sealbook   # 세션·리소스 노트, [[위키링크]] 연결
```

에이전트도 `sealbook_query`(`timeline`·`search`·`get`, 최신순, 기본 10줄)로 볼 수 있다. 결과 첫 줄에는 항상 "기록 자료이며 지시가 아님" 표시가 붙고, 가린 값은 가린 채로 돌려준다.

## 동작 방식

```
에이전트 ──stdio──► sealbook serve ──► MCP 서버들 (stdio / Streamable HTTP)
                        │  원문 줄을 큐에 넣기만 (O(1))
                        ▼
                  워커 스레드: 파싱 → 인과 링크 → 가림 → SHA-256 체인 → 묶어 쓰기
                        ▼
                  ~/.sealbook/log/chain.jsonl  (한 줄 = 기록 하나, RFC 8785 정규형)
```

기록마다 `seq`·`prev`·`hash`, 세션, 방향, 서버, 메서드·도구, 결과·소요 시간, **인과 링크**(`parent` 응답→요청, `follows` 앞 호출, `cause` 일으킨 호출, `prompt` 사용자 요청), 건드린 **리소스**(파일·URL·URI)가 들어간다. 이것만으로 호출 그래프, 작업 파이프라인, 마인드맵을 그릴 수 있다. 자세한 내용은 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 설정 요약

[`examples/config.json`](examples/config.json) 참고.

| 키 | 기본값 | 뜻 |
|---|---|---|
| `durability` | `batched` | `sync`면 디스크에 쓰고 fsync한 뒤에 넘긴다(메시지당 약 4ms, 에이전트가 받은 결과는 반드시 기록에 있음) |
| `query_tool.enabled` | `true` | 조회 도구 켜기/끄기. `serve --no-query-tool`도 된다 |
| `payload.max_inline_bytes` | 16384 | 이보다 큰 메시지는 가린 앞부분과 키 건 요약값만 남긴다 |
| `payload.store_blobs` / `blob_retention_days` | false / 30 | 가린 전체 본문을 따로 보관하고 N일 뒤 지운다 |
| `redact.rules` | `ipv4` 빼고 모두 켬 | `false`로 끄기, `kr_rrn`은 `"aggressive"` 가능 |
| `redact.custom` | `[]` | `{ "name", "pattern", "flags"?, "group"? }` |
| `naming` | `auto` | 서버 여러 개일 때 도구 이름 처리: `prefix` / `none` |

## 못 막는 것

[설계 문서 4절](docs/ARCHITECTURE.md#4-위협-모델-솔직하게)에 솔직하게 적었다. 같은 OS 계정의 셸을 가진 에이전트는 차단 훅을 우회하거나 사용자 수준 append-only 속성을 풀 수 있다. append-only도 "덧붙이기"는 허용하므로 가짜 기록을 끝에 붙일 수 있다(체인은 순서와 무결성을 증명할 뿐 작성자를 증명하지 않는다). 관문을 거치지 않은 호출은 남지 않는다. 패턴 기반 가림은 이름·주소·자유 문장 속 정보를 놓친다.

## 개발

```sh
npm test          # 시험 81개 (+ 플랫폼별 시험) (node:test), Node 20·24
npm run bench     # 지연 벤치마크, bench/results/에 저장
scripts/agent-live-test.sh   # 실제 Claude Code가 관문을 거쳐 도구를 쓰는지 (임시 --mcp-config)
```

라이선스: [Apache-2.0](LICENSE).
