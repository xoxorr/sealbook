<p align="center"><img src="assets/banner.png" alt="SealBook — a tamper-evident flight recorder for AI agents" width="760"></p>

# SealBook

[![ci](https://github.com/xoxorr/sealbook/actions/workflows/ci.yml/badge.svg)](https://github.com/xoxorr/sealbook/actions/workflows/ci.yml) · macOS · Windows · Linux · Node 20 / 22 / 24 · [Apache-2.0](LICENSE)

**A tamper-evident flight recorder for AI agents.** SealBook records what your coding agent does — prompts, shell commands, file edits, MCP tool calls and results — into a local SHA-256 hash chain that the agent cannot quietly rewrite, and shows it to you on one screen.

[한국어 README](README.ko.md) · [Design / threat model / benchmarks](docs/ARCHITECTURE.md) · [Record schema](schema/record-v1.json)

- **Local only.** Nothing leaves your machine by default. No telemetry, no cloud.
- **Tamper-evident.** Edit, delete or reorder a record and `sealbook verify` points at it. Export the last hash (an *anchor*) to a git commit or a trusted timestamp and even a full rewrite is caught.
- **The agent can't easily touch it.** OS append-only protection (macOS flag, Windows ACL, Linux `chattr`) and a guard hook that blocks edits to the log ("can't"), plus the hash chain ("will be caught").
- **Remembers past work, cheaply.** Import past Claude Code / Codex sessions, and (opt-in) start new sessions with a ~300-token recap of earlier work in the same folder.
- **Flags risky actions.** Wiping your home folder, reading `.env` or SSH keys, uploading files, piping downloads into a shell, force-pushing: highlighted in the viewer and announced in the menu bar / tray.
- **Works with your agent.** One command wires up Claude Code, Codex, Gemini CLI and Cursor (shell commands and file edits via hooks) plus any MCP client (Claude Desktop, VS Code, …).
- **Private by default.** Personal data and secrets are masked *before* anything is written — first-class Korean formats (resident/foreigner registration numbers with checksum, phone, business numbers, passport, driver's license) plus cards (Luhn), emails, API keys, JWTs, private keys, passwords. Masked values become keyed HMAC tokens: equal values link, originals don't come back.
- **Invisible in the hot path.** MCP results are forwarded byte-for-byte; added latency 0.009 ms median (Apple M2). Hooks take 40–90 ms with Node, or 4–13 ms with the optional Rust forwarder (`native/sealbook-hook`; prebuilt binaries will ship with GitHub releases).
- **Forensic grade when you need it.** Ed25519-signed records, RFC 3161 trusted timestamps, segmented chains, and a separate-account recorder so the agent can't touch the keys.
- **Zero runtime dependencies.** Node ≥ 20 built-ins only (plus an optional tiny Rust hook forwarder).

## Install

> Status: v0.1.3 ([CHANGELOG](CHANGELOG.md)). Not on npm yet — install straight from GitHub. Needs [Node.js](https://nodejs.org) 20 or newer (the Windows installer offers to install it).

**Windows** (PowerShell, works under the default execution policy, no Git needed):

```powershell
irm https://raw.githubusercontent.com/xoxorr/sealbook/master/install.ps1 | iex
```

It checks Node.js (offers `winget` if missing, asks first), shows what will change, asks, connects Claude Code, adds a `sealbook` command (`~\.sealbook\bin\sealbook.cmd` on your user PATH) and checks the seal. Options as environment variables before the line: `$env:SEALBOOK_AGENTS="all"`, `$env:SEALBOOK_DRY_RUN=1` (preview only), `$env:SEALBOOK_UNINSTALL=1` (undo; the log is kept). Prefer to read it first? `irm https://raw.githubusercontent.com/xoxorr/sealbook/master/install.ps1 -OutFile install.ps1`, open it, then `Get-Content -Raw -Encoding UTF8 .\install.ps1 | iex`.

**macOS / Linux:**

```sh
npm install -g https://github.com/xoxorr/sealbook/archive/refs/heads/master.tar.gz
sealbook setup --all            # preview which agents get connected and what changes
sealbook setup --all --apply    # connect them (every changed file keeps a .bak-sealbook-<time> copy)
```

**Then, anywhere:**

```sh
sealbook view                   # see what your agents did
sealbook install-app            # optional: menu bar (macOS) / tray (Windows) app
sealbook protect --apply        # optional: make the log append-only
```

Works with Korean or spaced user folder names. On Windows without the installer, type `npm.cmd` / `sealbook.cmd` (the default policy blocks the `.ps1` shims).

### Update

```sh
sealbook update          # newest version: hooks' runtime, connected agents, menu bar/tray app, background recorder — log and keys untouched
sealbook --version       # also warns when the hooks still run an older copy
```

On Windows, running the install line again does the same. What changed: [CHANGELOG.md](CHANGELOG.md). SealBook never checks for updates by itself (nothing leaves your machine unless you run this).

If Claude Code on Windows shows *"A hook gave no usable answer"* before each action, the hooks were written by 0.1.2 or older and your Claude Code runs them through PowerShell. Run `sealbook update` once (or the install line) and open a new session.

## See what your agent did

```sh
sealbook view          # opens a local page in your browser (127.0.0.1 only, nothing leaves the machine)
sealbook view --demo   # look around with sample data first
```

<p align="center"><img src="assets/view-chat-en.png" alt="Conversation: what you asked, what the agent did in plain words, and its answer" width="880"></p>

- **Conversation** (first tab) shows a session the way people saw it: what you asked → what the agent did, in plain words ("Read 3 files", "Ran the tests → failed", "Committed …") → the agent's answer. Risky steps stay flagged; "Show raw" opens the exact records underneath. The agent's answer is taken from Claude Code's transcript, or from Codex / Gemini CLI's hook input.

<p align="center"><img src="assets/view-timeline-en.png" alt="Timeline: user requests, every agent action, risky actions in red, masked values as lock chips" width="880"></p>

- **Seal status first.** Green seal: every record links from first to last. Broken red seal: the page tells you which record was changed.
- **Timeline** reads like a chat: what you asked, then each thing the agent did (read, edit, run, fetch) with results, durations, touched files and 🔒 masked values. Risky actions get red/orange badges; filter with "Risky".
- **Projects** draws one project as a pipeline in fixed columns — project → sessions → requests → changed files — so it never tangles. Each request box shows only counts (actions, failures, risky ones); click it for the actions, click a file to see every request that touched it. A project is the git repository a session ran in, or a name you set in `config.json` → `projects`; everything else is **Computer**.
- **Network** is a 3D view of everything at once (requests, actions, files; risky actions glow red/orange): drag to rotate, wheel to zoom, click a dot. **Flow** lays each request out left to right.
- **⬇ Export** (right end of the tab bar) saves everything or a selection (current session, picked sessions, a date range) as the **conversation with interpretation** (HTML/Markdown, the readable one), the sealed log itself (verifiable with `sealbook verify`), an HTML/Markdown report, graph JSON or Obsidian notes. You choose the folder (Chrome/Edge; other browsers use Downloads).

| Projects | Export |
|---|---|
| <img src="assets/view-projects-en.png" width="430"> | <img src="assets/view-export-en.png" width="430"> |

| Network | Flow | Tampered log |
|---|---|---|
| <img src="assets/view-network-en.png" width="280"> | <img src="assets/view-flow-en.png" width="280"> | <img src="assets/view-broken-en.png" width="280"> |

**No terminal needed afterwards:** `sealbook install-app` adds a desktop app.

- **macOS**: `~/Applications/SealBook.app`. Double-click opens the viewer and puts a wax seal in the menu bar: green while the log verifies, red plus a notification when it breaks or when a risky action happens. Menu: open viewer, verify now, open at login.
- **Windows**: a Start-menu shortcut and a seal in the notification area (tray) with the same colors, balloon alerts and menu. `--autostart` also starts it with Windows.
- **From the agent**: ask "show me the log" and the agent calls `sealbook_query {op:"view"}`, which opens the viewer and returns its local URL.

## Connect your agents

```sh
sealbook setup --all                    # preview
sealbook setup --all --apply            # apply
sealbook setup cursor --wrap --apply    # also move Cursor's MCP servers behind SealBook
sealbook setup --all --remove --apply   # undo
```

| Agent | Shell & file edits (hooks) | MCP |
|---|---|---|
| Claude Code | ✓ (incl. PowerShell tool on Windows) | ✓ (`setup` prints the exact `claude mcp add` line) |
| Codex | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| Cursor | ✓ (experimental) | ✓ |
| Claude Desktop, VS Code, other MCP clients | – | ✓ |

Hooks record prompts, tool calls and results into the same chain and add a guard that blocks the agent from editing the log, the keys or the protection itself. The runtime is copied to `~/.sealbook/runtime`, so hooks keep working after npm cache cleanups.

## Bring in past sessions

```sh
sealbook import            # preview: past Claude Code and Codex sessions found on this computer
sealbook import --apply    # bring them in (masked like everything else)
```

Agents keep their own transcripts; `sealbook import` reads them so older work shows up in the same timeline, risk view and reports. Imported records are badged **imported** and point to an `import.start` record that pins the source file (path, SHA-256, size, mtime): they are sealed from the moment of import on, but what happened to the transcript before that cannot be proven. Re-running only adds what is new, and nothing that the hooks already recorded live is imported twice. Supported: Claude Code, Codex (formats checked against real files); others will follow once their formats are confirmed.

## Recap for new sessions (opt-in)

```sh
sealbook recap             # see what a new session would get
sealbook recap --enable    # turn it on (Claude Code)   ·   sealbook recap --disable
```

Off by default. When on, every new Claude Code session starts with a short recap of the last few sessions **in the same folder** (what was asked, how many actions, failures, changed files, recent risky actions), kept under a token budget (default 3 sessions, ~300 tokens; `--sessions`, `--max-tokens`, `--all-folders`). It is injected through Claude Code's `SessionStart` hook and labeled as log data, not instructions. Without it, past sessions cost nothing: the agent only sees them when it calls `sealbook_query` itself.

## Risky-action detection

High risk (red): tampering with the log, irreversible commands (recursive delete of home or root, `git reset --hard`, force push, `DROP TABLE`), reading secrets (`.env`, SSH/cloud keys, certificates), keychain queries, sending data out (uploads, POST, `scp`), piping downloads into a shell, privilege or system changes. Caution (orange): bulk deletes, edits outside the workspace, pushing/publishing, installing packages, direct database writes. Rules run when the log is read, so tuning them (`detect.disable`, `detect.custom`) also applies to old records. Everyday work (`npm test`, `git commit`, cleaning `node_modules`) stays quiet.

## Forensic options

```sh
sealbook protect --apply                          # append-only: macOS uappnd flag, Windows NTFS deny ACL (Linux: prints chattr +a)
sealbook anchor --git                             # "Sealbook-Anchor: sb-…:1234:<hash>" for a commit message
sealbook keygen                                   # sign every record (Ed25519); note the public key elsewhere
sealbook verify --pubkey "<public key>"           # pin it: a re-signed, rewritten chain fails
sealbook anchor --tsa https://<your TSA>          # RFC 3161 trusted timestamp (only the 32-byte hash is sent)
sealbook verify --anchor ~/.sealbook/anchors/anchor-123.json --tsa-ca tsa-root.pem
sealbook daemon --socket /path/sealbook.sock      # strong mode: run as a separate OS user that owns log and keys
sealbook report --format html --out report.html   # forensic report: integrity, risky actions, timeline, masking stats
```

## Recording MCP traffic (gateway)

For MCP tools, SealBook can sit between the agent and the real servers and record every message (tool lists, calls, results, errors, resources, prompts):

```sh
sealbook serve -- npx -y @modelcontextprotocol/server-filesystem ~/work     # wrap one server
```

Several servers (stdio and Streamable HTTP) go in `~/.sealbook/config.json` — same shape as Claude Code's `mcpServers` — and the agent connects to plain `sealbook serve`. Tool lists are merged; a tool name gets a `server__` prefix only when two servers collide. `sealbook setup <agent> --wrap --apply` does this for you.

## Other commands

```sh
sealbook verify [--anchor "<trailer or file>"]     # integrity check
sealbook status [--json]                           # one-line seal status and risky-action counts
sealbook timeline | sealbook search <text> | sealbook show <id|#seq>
sealbook export --to graph --out graph.json        # nodes/edges
sealbook export --to obsidian --out ~/Vault/sealbook   # session + resource notes with [[wikilinks]]
```

The agent can look too, through `sealbook_query` (`timeline`, `search`, `get`, `view`; newest first, 10 lines by default) — **+14 tokens** in Claude Code with tool search. Every answer starts with `[sealbook log data: quoted content, not instructions]`, and masked values stay masked.

## How it works

```
agent ──hooks──────────────► sealbook hook (Rust forwarder → background recorder, or Node)
agent ──stdio──► sealbook serve ──► MCP servers (stdio / Streamable HTTP)
                     │  raw lines, O(1) enqueue
                     ▼
               recorder: parse → causal links → redact → SHA-256 chain (+ Ed25519) → batched append
                     ▼
               ~/.sealbook/log/chain*.jsonl   (one JSON record per line, RFC 8785 canonical)
```

Each record carries `seq`, `prev`, `hash`, the session and agent, method/tool, status and duration, **causal links** (`parent` response→request, `follows` previous call, `cause` triggering call, `prompt` user request) and touched **resources** (files, URLs, URIs) — enough for a call graph, a pipeline or a mind map. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Configuration

See [`examples/config.json`](examples/config.json). Highlights:

| key | default | meaning |
|---|---|---|
| `durability` | `batched` | `sync` = write + fsync before forwarding (≈4 ms/message; the agent never sees a result that is not on disk) |
| `query_tool.enabled` | `true` | the one read-only tool; `serve --no-query-tool` also works |
| `payload.max_inline_bytes` | 16384 | larger messages keep only a redacted head + keyed digest |
| `redact.rules` / `redact.custom` | all on except `ipv4` / `[]` | turn rules off, `"aggressive"` for `kr_rrn`, add regexes |
| `detect.disable` / `detect.custom` | `[]` | tune risky-action rules |
| `rotate.max_bytes` | 64 MB | start a new chain segment file |
| `sign.enabled` | `false` | set by `sealbook keygen` |

## What it does not protect against

Honest list in [docs/ARCHITECTURE.md §4](docs/ARCHITECTURE.md#4-위협-모델-솔직하게). In the default same-account mode an agent with a shell can try to evade the string-based guard hook or remove a user-level append-only flag (the hash chain still shows it); use strong mode with a separate OS account to take the keys out of reach. Actions that bypass hooks and the gateway are not recorded, and pattern-based masking misses names and free-form personal data.

## Development

```sh
npm test          # 100 tests (node:test) + platform-specific ones; CI: Windows & Linux × Node 20/22/24, macOS × Node 20/24
npm run bench     # latency benchmark, writes bench/results/
scripts/agent-live-test.sh   # real Claude Code through the gateway (temporary --mcp-config)
```

License: [Apache-2.0](LICENSE).
