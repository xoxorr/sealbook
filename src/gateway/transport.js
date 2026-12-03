import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

/** Newline-delimited JSON framing (MCP stdio transport). Emits each non-empty line as-is. */
export class LineSplitter {
  constructor(onLine) { this.buf = ''; this.onLine = onLine; }
  push(chunk) {
    let data = this.buf ? this.buf + chunk : chunk;
    let start = 0;
    for (;;) {
      const nl = data.indexOf('\n', start);
      if (nl < 0) break;
      let line = data.slice(start, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length) this.onLine(line);
      start = nl + 1;
    }
    this.buf = start ? data.slice(start) : data;
  }
  end() { if (this.buf.trim()) this.onLine(this.buf); this.buf = ''; }
}

/** Quote one argument for a cmd.exe command line (MSVC argv rules for the program that receives it). */
export function winQuote(a) {
  a = String(a);
  if (a === '') return '""';
  if (!/[\s"&|<>^()%!,;=]/.test(a)) return a;
  return '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/** A backend MCP server launched as a child process (stdio transport). */
export class StdioBackend extends EventEmitter {
  constructor(name, spec) {
    super();
    this.name = name;
    this.spec = spec;
    this.kind = 'stdio';
  }

  start() {
    const { command, args = [], env = {}, cwd } = this.spec;
    const win = process.platform === 'win32';
    // On Windows, npx/npm and other .cmd launchers need cmd.exe; quote every argument so paths with spaces survive.
    this.child = win
      ? spawn([command, ...args].map(winQuote).join(' '), [], { env: { ...process.env, ...env }, cwd: cwd || process.cwd(), stdio: ['pipe', 'pipe', 'inherit'], shell: true, windowsHide: true })
      : spawn(command, args, { env: { ...process.env, ...env }, cwd: cwd || process.cwd(), stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.stdout.setEncoding('utf8');
    const sp = new LineSplitter((line) => this.emit('message', line));
    this.child.stdout.on('data', (c) => sp.push(c));
    this.child.stdout.on('end', () => sp.end());
    this.child.on('error', (e) => this.emit('error', e));
    this.child.on('exit', (code, signal) => this.emit('exit', { code, signal }));
    this.child.stdin.on('error', () => {});
    return this;
  }

  send(text) {
    if (this.child && this.child.stdin.writable) this.child.stdin.write(text + '\n');
  }

  close() {
    if (!this.child) return;
    try { this.child.stdin.end(); } catch {}
    const c = this.child;
    setTimeout(() => { if (c.exitCode === null && c.signalCode === null) c.kill('SIGTERM'); }, 1500).unref();
  }
}

/** Minimal Server-Sent Events parser (WHATWG HTML §9.2 field rules) over a fetch() body. */
async function readSSE(body, onEvent) {
  const decoder = new TextDecoder();
  let buf = '';
  let data = [];
  let event = '';
  const dispatch = () => {
    if (data.length) onEvent(event || 'message', data.join('\n'));
    data = []; event = '';
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.search(/\r\n|\r|\n/)) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + (buf[idx] === '\r' && buf[idx + 1] === '\n' ? 2 : 1));
      if (line === '') { dispatch(); continue; }
      if (line.startsWith(':')) continue;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      let value = c < 0 ? '' : line.slice(c + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      else if (field === 'event') event = value;
    }
  }
  dispatch();
}

/** A backend MCP server reached over Streamable HTTP (MCP 2025-03-26+ transport). */
export class HttpBackend extends EventEmitter {
  constructor(name, spec) {
    super();
    this.name = name;
    this.spec = spec;
    this.kind = 'http';
    this.sessionId = null;
    this.protocolVersion = null;
    this.controllers = new Set();
  }

  start() { return this; }

  headers(extra = {}) {
    const h = { ...(this.spec.headers || {}), ...extra };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) h['mcp-protocol-version'] = this.protocolVersion;
    return h;
  }

  send(text) {
    this.post(text).catch((e) => this.fail(text, `HTTP backend ${this.name}: ${e.message}`));
  }

  fail(text, message) {
    let id;
    try { id = JSON.parse(text).id; } catch {}
    if (id !== undefined && id !== null) this.emit('message', JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }));
    else this.emit('warn', message);
  }

  async post(text) {
    const ac = new AbortController();
    this.controllers.add(ac);
    try {
      const res = await fetch(this.spec.url, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
        body: text,
        signal: ac.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid && !this.sessionId) this.sessionId = sid;
      if (res.status === 202 || res.status === 204) { await res.body?.cancel(); return; }
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        this.fail(text, `HTTP ${res.status} from backend ${this.name}${detail ? ': ' + detail : ''}`);
        return;
      }
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('text/event-stream')) {
        await readSSE(res.body, (ev, data) => { if (ev === 'message' && data.trim()) this.emit('message', data); });
      } else {
        const body = (await res.text()).trim();
        if (!body) return;
        if (body[0] === '[') { for (const m of JSON.parse(body)) this.emit('message', JSON.stringify(m)); }
        else this.emit('message', body);
      }
    } finally {
      this.controllers.delete(ac);
    }
  }

  /** Optional GET stream for server-initiated messages. 405 means the server does not offer one. */
  async openStream() {
    const ac = new AbortController();
    this.controllers.add(ac);
    try {
      const res = await fetch(this.spec.url, { method: 'GET', headers: this.headers({ accept: 'text/event-stream' }), signal: ac.signal });
      if (!res.ok || !(res.headers.get('content-type') || '').includes('text/event-stream')) { await res.body?.cancel(); return; }
      await readSSE(res.body, (ev, data) => { if (ev === 'message' && data.trim()) this.emit('message', data); });
    } catch (e) {
      if (e.name !== 'AbortError') this.emit('warn', `GET stream ${this.name}: ${e.message}`);
    } finally { this.controllers.delete(ac); }
  }

  close() {
    for (const ac of this.controllers) ac.abort();
    if (this.sessionId) {
      fetch(this.spec.url, { method: 'DELETE', headers: this.headers() }).then((r) => r.body?.cancel()).catch(() => {});
    }
  }
}

export function makeBackend(name, spec) {
  if (spec.url || spec.type === 'http' || spec.type === 'streamable-http') return new HttpBackend(name, spec);
  if (spec.type === 'sse') throw new Error(`${name}: 예전 HTTP+SSE 방식은 v0.1에서 지원하지 않는다 (Streamable HTTP만 지원)`);
  if (!spec.command) throw new Error(`${name}: command 또는 url이 필요하다`);
  return new StdioBackend(name, spec);
}
