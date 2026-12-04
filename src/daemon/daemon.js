import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { loadConfig, loadKey, paths } from '../core/config.js';
import { ChainStore } from '../core/store.js';
import { RecordBuilder } from '../core/pipeline.js';
import { storeOptions } from '../core/signing.js';
import { createHash } from 'node:crypto';
import { recordHookEvent } from '../adapters/hooks.js';
import { guardDecision } from '../adapters/guard.js';

/** Default local endpoint for a SealBook home: a unix socket in the home, or a per-home named pipe on Windows. */
export function defaultSocket(home) {
  if (process.platform === 'win32') return '\\\\.\\pipe\\sealbook-' + createHash('sha256').update(path.resolve(home).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(home, 'sealbook.sock');
}

/**
 * Separate-account recorder ("strong mode").
 * Run this as a different OS user that owns the log, the HMAC key and the signing key.
 * Gateways and hook adapters running as the agent's user only send events over a local socket;
 * they can read the log (for queries and the viewer) but cannot write it or forge signatures.
 *
 * Protocol: one JSON object per line, one JSON reply per line.
 *   {op:"ping"} -> {ok:true, chain, head}
 *   {op:"events", events:[...]} -> {ok:true, n}        (gateway events, same shape as the recorder worker's)
 *   {op:"hook", input:{...}, agent?, event?} -> {ok:true, id}
 */
export async function runDaemon(home, { socket, log = (m) => process.stderr.write(m + '\n') } = {}) {
  const cfg = loadConfig(home);
  const p = paths(home);
  const key = loadKey(home);
  const store = new ChainStore(p.log, storeOptions(cfg, home, { fsync: 'interval', fsyncMs: cfg.fsync_ms })).open();
  const builder = new RecordBuilder({ cfg, key, home });
  const sock = socket || (cfg.daemon && cfg.daemon.socket) || defaultSocket(home);
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(sock); } catch {}
    // the log must stay readable for queries and the viewer; keys stay private to this account
    try { fs.chmodSync(path.dirname(p.log), 0o755); fs.chmodSync(home, 0o755); } catch {}
  }

  const handle = (msg) => {
    switch (msg.op) {
      case 'ping': return { ok: true, chain: store.chainId, head: store.head() };
      case 'events': {
        const recs = [];
        for (const e of msg.events || []) {
          try { for (const r of builder.build(e)) recs.push(r); } catch (err) {
            recs.push({ type: 'recorder.error', id: 'err-' + Date.now(), ts: new Date().toISOString(), src: 'sealbook', session: e.session, body: { message: String(err && err.message) } });
          }
        }
        store.append(recs);
        if (msg.sync) store.sync();
        return { ok: true, n: recs.length };
      }
      case 'guard': {
        const d = guardDecision(home, msg.input || {});
        return { ok: true, block: d.block, reason: d.reason };
      }
      case 'hook': {
        const r = recordHookEvent(home, msg.input || {}, { agent: msg.agent, event: msg.event, store });
        return { ok: true, id: r && r.id };
      }
      default: return { ok: false, error: 'unknown op' };
    }
  };

  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let reply;
        try { reply = handle(JSON.parse(line)); } catch (e) { reply = { ok: false, error: String(e.message || e) }; }
        conn.write(JSON.stringify(reply) + '\n');
      }
    });
    conn.on('error', () => {});
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve); });
  if (process.platform !== 'win32') fs.chmodSync(sock, 0o666);
  const pidFile = path.join(p.state, 'daemon.json');
  try { fs.mkdirSync(p.state, { recursive: true }); fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, socket: sock })); } catch {}
  process.on('exit', () => { try { if (JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid === process.pid) fs.unlinkSync(pidFile); } catch {} });
  const timer = setInterval(() => { try { store.sync(); } catch {} }, cfg.fsync_ms || 1000);
  timer.unref();
  const stop = () => { try { store.close(); } catch {} server.close(); if (process.platform !== 'win32') { try { fs.unlinkSync(sock); } catch {} } process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  log(`sealbook daemon: ${sock} (log ${p.log}${store.signer ? ', signing ' + store.signer.kid : ''})`);
  return { server, socket: sock };
}
