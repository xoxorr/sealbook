# Changelog

## 0.1.3 — 2026-12-09

- Windows: hook commands now start with an unquoted word (`node` when it is on PATH, else the bare path). Some Claude Code installs run hooks through PowerShell, which read the old quoted path as a string, so the hooks never ran and Claude Code showed "A hook gave no usable answer" before every action. Run `sealbook update` once to rewrite the hooks.

## 0.1.2 — 2026-12-09

- Viewer: **Conversation** tab (first): what you asked → what the agent did in plain words → the agent's answer; "Show raw" opens the records underneath.
- The agent's final answer is now recorded (Claude Code transcript on Stop, Codex `last_assistant_message`, Gemini `prompt_response`) and imported from past transcripts; masked like everything else.
- Export: "Conversation (interpreted)" as HTML or Markdown; the forensic report gets a plain-language conversation section.
- Hooks are silent: Node warnings are suppressed and errors go to a log file instead of the agent's screen (`sealbook status` shows the count). Fixes warning lines on Windows after each prompt.
- Guard: bare log file names only trigger it for modifying commands or edits aimed at them (mentioning them in code or docs is fine).

## 0.1.1 — 2026-12-05

- `sealbook update`: swaps every installed copy (agent hooks' runtime, connected agents, menu bar/tray app, background recorder and viewer) in one go; the log, keys and config stay untouched.
- Windows installer: always downloads a fresh copy (npx used to reinstall an old cached one) and shows the installed version.
- `sealbook --version` also tells you when the hooks still run an older copy.
- Viewer: **Projects** tab — a 2D pipeline per project (project → sessions → requests → changed files; git repo or configured name, else Computer).
- Viewer: **Network** tab in 3D (drag to rotate, wheel to zoom, risky actions glow), drawn without libraries.
- Viewer: **⬇ Export** at the right end of the tab bar — all or a selection (session, picked sessions, date range) as the sealed log (verifiable), HTML/Markdown report, graph JSON or Obsidian notes; choose the folder in Chrome/Edge.
- `sealbook import` (past Claude Code and Codex sessions) and opt-in `sealbook recap` for new Claude Code sessions.
- Windows: tray passes the SealBook folder correctly; Korean/space paths; Git Bash paths in the guard.

## 0.1.0 — 2026-12-03

First public version: MCP gateway, hash chain, redaction, viewer, desktop apps, risky-action detection, agent setup, signing, RFC 3161 anchors, strong mode, Rust hook forwarder.
