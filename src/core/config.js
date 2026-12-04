import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULTS = {
  // Backend MCP servers. Same shape as Claude Code's "mcpServers": {name: {command,args,env} | {type:"http", url, headers}}
  servers: {},
  naming: 'auto', // 'auto' (prefix "<server>__" only on name collision) | 'prefix' (always) | 'none'
  query_tool: { enabled: true, name: 'sealbook_query', default_limit: 10, max_limit: 50, open_browser: true },
  durability: 'batched', // 'batched' (async, grouped writes) | 'sync' (written + fsync before forwarding)
  flush_ms: 5,
  fsync_ms: 1000,
  payload: { max_inline_bytes: 16384, head_bytes: 1024, store_blobs: false, blob_retention_days: 30 },
  redact: { enabled: true, rules: {}, custom: [], allow: ['git@github.com', 'git@gitlab.com', 'noreply@github.com'], secret_keys: true },
  notary: { type: 'none' },
  detect: { enabled: true, disable: [], custom: [] },
  rotate: { max_bytes: 64 * 1024 * 1024 },
  sign: { enabled: false },
  protect: { auto: false },
  daemon: { socket: null },
  // opt-in: give a new agent session a short recap of earlier sessions in the same folder (Claude Code SessionStart)
  recap: { enabled: false, sessions: 3, max_tokens: 300, same_folder: true },
  // optional project names for the viewer: [{ "name": "shop", "path": "/work/shop" }] (git repositories are found automatically)
  projects: [],
};

export function resolveHome(home) {
  return path.resolve(home || process.env.SEALBOOK_HOME || path.join(os.homedir(), '.sealbook'));
}

export function paths(home) {
  return {
    home,
    config: path.join(home, 'config.json'),
    key: path.join(home, 'key'),
    log: path.join(home, 'log', 'chain.jsonl'),
    blobs: path.join(home, 'blobs'),
    state: path.join(home, 'state'),
  };
}

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null ? merge(base[k], v) : v;
  }
  return out;
}

export function loadConfig(home, file) {
  const p = paths(home);
  const f = file || p.config;
  let user = {};
  if (fs.existsSync(f)) user = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (user.mcpServers && !user.servers) user.servers = user.mcpServers;
  delete user.mcpServers;
  return merge(DEFAULTS, user);
}

/** Create `file` with `content` only if it does not exist yet, atomically (safe when several processes start at once). */
export function createExclusive(file, content, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  try { fs.linkSync(tmp, file); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; return false; } finally { fs.unlinkSync(tmp); }
}

/** Load the HMAC key (create it if missing). The key never leaves this machine. */
export function loadKey(home, { create = true } = {}) {
  const p = paths(home);
  if (!fs.existsSync(p.key)) {
    if (!create) throw new Error('키 파일이 없다: ' + p.key);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    createExclusive(p.key, randomBytes(32).toString('hex') + '\n');
  }
  const hex = fs.readFileSync(p.key, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('키 파일 형식이 잘못됐다: ' + p.key);
  return Buffer.from(hex, 'hex');
}

/** Where this home reads the chain from: its own log, or a separate-account recorder's log (daemon.log). */
export function logPath(home) {
  try {
    const c = JSON.parse(fs.readFileSync(paths(home).config, 'utf8'));
    if (c.daemon && c.daemon.log) return c.daemon.log;
  } catch {}
  return paths(home).log;
}
