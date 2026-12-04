# Changelog

## 0.1.1 — 2026-12-05

- `sealbook update`: swaps every installed copy (agent hooks' runtime, connected agents, menu bar/tray app, background recorder and viewer) in one go; the log, keys and config stay untouched.
- Windows installer: always downloads a fresh copy (npx used to reinstall an old cached one) and shows the installed version.
- `sealbook --version` also tells you when the hooks still run an older copy.
- Viewer: Export (all or a selection; sealed log, reports, graph, Obsidian) and a Projects tab with one pipeline per session.
- `sealbook import` (past Claude Code and Codex sessions) and opt-in `sealbook recap` for new Claude Code sessions.
- Windows: tray passes the SealBook folder correctly; Korean/space paths; Git Bash paths in the guard.

## 0.1.0 — 2026-12-03

First public version: MCP gateway, hash chain, redaction, viewer, desktop apps, risky-action detection, agent setup, signing, RFC 3161 anchors, strong mode, Rust hook forwarder.
