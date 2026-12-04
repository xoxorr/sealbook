# Changelog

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
