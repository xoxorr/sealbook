import path from 'node:path';
import fs from 'node:fs';
import { loadConfig, loadKey, paths } from '../core/config.js';
import { Recorder } from '../core/recorder.js';
import { Gateway } from '../gateway/gateway.js';
import { LineSplitter } from '../gateway/transport.js';
import { ensureInit, sessionId } from './main.js';

function pct(sorted, q) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null; }

export async function serve(home, opts) {
  ensureInit(home, { quiet: true });
  const cfg = loadConfig(home, opts.config);
  if (opts.passthrough && opts.passthrough.length) {
    const [command, ...args] = opts.passthrough;
    cfg.servers = { [opts.name || 'mcp']: { command, args } };
  }
  if (opts.durability) cfg.durability = opts.durability;
  if (opts.no_query_tool) cfg.query_tool = { ...cfg.query_tool, enabled: false };
  if (!Object.keys(cfg.servers).length) process.stderr.write('sealbook: 연결된 MCP 서버가 없다 (config.json의 servers 또는 "serve -- <명령>")\n');

  const key = loadKey(home);
  const recorder = new Recorder({ cfg, home, key });
  await recorder.ready;
  const trace = process.env.SEALBOOK_TRACE ? { c2s: [], s2c: [] } : null;
  const session = opts.session || sessionId();
  const out = process.stdout;
  const gateway = new Gateway({
    cfg, recorder, session, trace, home,
    write: (line) => out.write(line + '\n'),
    log: (m) => process.stderr.write(`sealbook: ${m}\n`),
  });
  gateway.start();

  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    await gateway.close();
    await recorder.close();
    if (trace) {
      const s = (arr) => { const a = arr.slice().sort((x, y) => x - y); return { n: a.length, p50_us: pct(a, 0.5) / 1000, p99_us: pct(a, 0.99) / 1000, max_us: a.length ? a[a.length - 1] / 1000 : null }; };
      const report = JSON.stringify({ c2s: s(trace.c2s), s2c: s(trace.s2c) });
      if (process.env.SEALBOOK_TRACE_FILE) fs.writeFileSync(process.env.SEALBOOK_TRACE_FILE, report);
      else process.stderr.write(`sealbook trace: ${report}\n`);
    }
    process.exit(code);
  };

  process.stdin.setEncoding('utf8');
  const sp = new LineSplitter((line) => gateway.onClientLine(line));
  process.stdin.on('data', (c) => sp.push(c));
  process.stdin.on('end', () => { sp.end(); setTimeout(() => shutdown(0), 50); });
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  out.on('error', () => shutdown(0));
  return new Promise(() => {}); // runs until stdin closes
}
