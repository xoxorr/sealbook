import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = path.join(ROOT, 'bin', 'sealbook.js');
export const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'echo-server.js');

export function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sealbook-test-'));
}

export function writeConfig(home, cfg) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2));
}

export function logLines(home) {
  const f = path.join(home, 'log', 'chain.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
}
export function logRecords(home) {
  return logLines(home).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** JSON-RPC client over a child process' stdio. Keeps the raw line of every response. */
const ALL = new Set();
export function killAll() { for (const c of ALL) { try { c.proc.kill('SIGKILL'); } catch {} } ALL.clear(); }

export class StdioClient {
  constructor(command, args, { env = {}, onRequest } = {}) {
    ALL.add(this);
    this.proc = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pending = new Map();
    this.notifications = [];
    this.lines = [];
    this.stderr = '';
    this.nextId = 1;
    this.onRequest = onRequest;
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (line.trim()) this.onLine(line);
      }
    });
    this.proc.stderr.on('data', (c) => { this.stderr += c; });
    this.proc.stdin.on('error', () => {});
    this.exited = new Promise((r) => this.proc.on('exit', (code, signal) => {
      for (const [k, p] of this.pending) { this.pending.delete(k); p({ raw: null, msg: null, exited: true }); }
      r({ code, signal });
    }));
  }

  onLine(line) {
    this.lines.push(line);
    const msg = JSON.parse(line);
    if (msg.method && msg.id !== undefined) {
      const result = this.onRequest ? this.onRequest(msg) : {};
      this.send({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }
    if (msg.method) { this.notifications.push(msg); return; }
    const p = this.pending.get(JSON.stringify(msg.id));
    if (p) { this.pending.delete(JSON.stringify(msg.id)); p({ raw: line, msg }); }
  }

  send(obj) { this.proc.stdin.write(JSON.stringify(obj) + '\n'); }

  request(method, params, id) {
    const rid = id !== undefined ? id : this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) return resolve({ raw: null, msg: null, exited: true });
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method} (${rid})\n${this.stderr}`)), 15000);
      t.unref();
      this.pending.set(JSON.stringify(rid), (r) => { clearTimeout(t); resolve(r); });
      this.send({ jsonrpc: '2.0', id: rid, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  notify(method, params) { this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }

  async initialize() {
    const r = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'test-client', version: '0' } });
    this.notify('notifications/initialized');
    return r;
  }

  async close() {
    this.proc.stdin.end();
    return this.exited;
  }
}

export function gateway(home, extraArgs = [], env = {}, opts = {}) {
  return new StdioClient(process.execPath, [BIN, 'serve', '--home', home, ...extraArgs], { env, ...opts });
}

export function direct(env = {}, opts = {}) {
  return new StdioClient(process.execPath, [FIXTURE], { env, ...opts });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
