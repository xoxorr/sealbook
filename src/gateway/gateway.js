import { makeBackend } from './transport.js';
import { VERSION } from '../core/record.js';
import { now } from '../core/recorder.js';
import { queryToolDefinition } from '../query/tool.js';

const GW = 'sealbook';
const INTERNAL = '__sb:';
const S2C = '__sb:s2c:';
const HEAD_ID = /^\{\s*"jsonrpc"\s*:\s*"2\.0"\s*,\s*"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")/;
const TAIL_ID = /"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")\s*\}\s*$/;

const idKey = (id) => (typeof id === 'string' ? 's' + id : 'n' + id);
const rpcError = (id, code, message) => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
const rpcResult = (id, result) => JSON.stringify({ jsonrpc: '2.0', id, result });

/** Find a response's id without parsing the (possibly huge) body. Returns undefined if not cheaply found. */
function peekResponseId(line) {
  const m = HEAD_ID.exec(line) || TAIL_ID.exec(line.length > 512 ? line.slice(-256) : line);
  if (!m) return undefined;
  return m[1][0] === '"' ? JSON.parse(m[1]) : Number(m[1]);
}

/**
 * The MCP gateway. Sits between one agent (client, stdio) and N backend MCP servers.
 * - Backend results are forwarded byte-for-byte (the JSON-RPC id is never rewritten for client requests).
 * - Every message in both directions is handed to the recorder (off the hot path).
 * - With one backend, everything except initialize/ping/the query tool is passed through untouched.
 */
export class Gateway {
  constructor({ cfg, recorder, session, write, log = () => {}, trace = null, home = null }) {
    this.home = home;
    this.cfg = cfg;
    this.rec = recorder;
    this.session = session;
    this.write = write; // (line) => void, to client
    this.log = log;
    this.trace = trace; // { c2s: [], s2c: [] } in-process hop latencies (ns) when enabled
    this.backends = new Map();
    this.internal = new Map();
    this.nextInternal = 0;
    this.s2cMap = new Map(); // gateway id -> { b, id }
    this.inflight = new Map(); // idKey(client id) -> backend
    this.augment = new Set(); // idKey of tools/list responses to extend with the query tool
    this.lists = {}; // multi-backend aggregation caches
    this.queryTool = cfg.query_tool && cfg.query_tool.enabled ? queryToolDefinition(cfg.query_tool) : null;
    this.initDone = null;
    for (const [name, spec] of Object.entries(cfg.servers || {})) {
      if (spec && spec.disabled) continue;
      const conn = makeBackend(name, spec);
      const b = { name, conn, ok: false, init: null, exited: false };
      conn.on('message', (line) => this.onBackendLine(b, line));
      conn.on('error', (e) => this.backendDown(b, 'error', String(e.message || e)));
      conn.on('exit', (info) => this.backendDown(b, 'exit', info));
      conn.on('warn', (m) => this.log(m));
      this.backends.set(name, b);
    }
    this.single = this.backends.size === 1 ? [...this.backends.values()][0] : null;
  }

  start() {
    for (const b of this.backends.values()) {
      try { b.conn.start(); } catch (e) { this.backendDown(b, 'error', e.message); }
    }
    this.lifecycle('session.start', { pid: process.pid, cwd: process.cwd(), sealbook: VERSION, servers: [...this.backends.keys()], durability: this.cfg.durability });
  }

  lifecycle(type, body, server) {
    return this.rec.observe({ src: GW, session: this.session, type, body, server });
  }

  record(dir, server, raw) {
    return this.rec.observe({ src: 'mcp', session: this.session, dir, server, raw });
  }

  // ---------- to client ----------
  toClient(server, line, t0) {
    const p = this.record('s2c', server, line);
    const send = () => {
      this.write(line);
      if (this.trace && t0) this.trace.s2c.push(Number(process.hrtime.bigint() - t0));
    };
    if (p) p.then(send); else send();
  }

  toBackend(b, line, recordRaw, t0) {
    const p = this.record('c2s', b.name, recordRaw === undefined ? line : recordRaw);
    const send = () => {
      if (b.exited) { this.failInflight(b); return; }
      b.conn.send(line);
      if (this.trace && t0) this.trace.c2s.push(Number(process.hrtime.bigint() - t0));
    };
    if (p) p.then(send); else send();
  }

  // ---------- client side ----------
  onClientLine(line) {
    const t0 = this.trace ? process.hrtime.bigint() : null;
    let msg;
    try { msg = JSON.parse(line); } catch {
      this.record('c2s', GW, line);
      this.toClient(GW, rpcError(null, -32700, 'Parse error'));
      return;
    }
    if (Array.isArray(msg)) { for (const m of msg) this.onClientMsg(m, JSON.stringify(m), t0); return; }
    this.onClientMsg(msg, line, t0);
  }

  onClientMsg(msg, raw, t0) {
    if (this.initializing && msg.method !== 'initialize') { this.queued.push([msg, raw, t0]); return; }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method !== 'string') {
      if (hasId && typeof msg.id === 'string' && msg.id.startsWith(S2C)) {
        // client's reply to a server->client request: restore the backend's original id
        const m = this.s2cMap.get(msg.id);
        if (!m) return;
        this.s2cMap.delete(msg.id);
        const restored = JSON.stringify({ ...msg, id: m.id });
        this.toBackend(m.b, restored, restored, t0);
      } else this.record('c2s', GW, raw);
      return;
    }
    if (!hasId) return this.onClientNotification(msg, raw, t0);
    switch (msg.method) {
      case 'initialize': return void this.initialize(msg, raw);
      case 'ping': this.record('c2s', GW, raw); return this.toClient(GW, rpcResult(msg.id, {}));
      case 'tools/call':
        if (this.queryTool && msg.params && msg.params.name === this.queryTool.name) return void this.runQueryTool(msg, raw);
        break;
      default: break;
    }
    if (this.single) return this.forward(this.single, msg, raw, t0);
    return void this.routeMulti(msg, raw, t0);
  }

  forward(b, msg, raw, t0) {
    if (b.exited) { this.record('c2s', b.name, raw); return this.toClient(b.name, rpcError(msg.id, -32000, `backend ${b.name} is not running`)); }
    if (this.inflight.size > 50000) this.inflight.clear();
    this.inflight.set(idKey(msg.id), b);
    if (this.queryTool && msg.method === 'tools/list' && !(msg.params && msg.params.cursor)) this.augment.add(idKey(msg.id));
    this.toBackend(b, raw, raw, t0);
  }

  onClientNotification(msg, raw, t0) {
    if (msg.method === 'notifications/initialized') { this.record('c2s', GW, raw); return; }
    if (msg.method === 'notifications/cancelled' && msg.params && msg.params.requestId !== undefined) {
      const b = this.inflight.get(idKey(msg.params.requestId));
      if (b) return this.toBackend(b, raw, raw, t0);
      this.record('c2s', GW, raw);
      return;
    }
    // broadcast (roots/list_changed, progress for server requests, etc.)
    const targets = [...this.backends.values()].filter((b) => b.ok);
    if (!targets.length) { this.record('c2s', GW, raw); return; }
    for (const b of targets) this.toBackend(b, raw, raw, t0);
  }

  // ---------- initialize ----------
  async initialize(msg, raw) {
    this.record('c2s', GW, raw);
    const params = msg.params || {};
    this.clientInfo = params.clientInfo;
    const backends = [...this.backends.values()];
    let resolveInit;
    this.initDone = new Promise((r) => { resolveInit = r; });
    this.initializing = true;
    this.queued = [];
    await Promise.all(backends.map(async (b) => {
      if (b.exited) return;
      try {
        const res = await this.internalRequest(b, 'initialize', params, 60000);
        if (res.error) throw new Error(res.error.message || 'initialize failed');
        b.init = res.result;
        b.ok = true;
        if (b.conn.kind === 'http') {
          b.conn.protocolVersion = b.init.protocolVersion;
        }
        const note = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
        this.record('g2s', b.name, note);
        b.conn.send(note);
        if (b.conn.kind === 'http') b.conn.openStream();
      } catch (e) {
        this.lifecycle('backend.error', { stage: 'initialize', message: String(e.message || e) }, b.name);
        this.log(`backend ${b.name} failed to initialize: ${e.message}`);
      }
    }));
    const ok = backends.filter((b) => b.ok);
    const versions = [...new Set(ok.map((b) => b.init.protocolVersion))];
    const protocolVersion = versions.length === 1 ? versions[0] : versions.length ? versions.sort()[0] : params.protocolVersion;
    const caps = {};
    const has = (k) => ok.filter((b) => b.init.capabilities && b.init.capabilities[k]);
    if (has('tools').length || this.queryTool) caps.tools = has('tools').some((b) => b.init.capabilities.tools.listChanged) ? { listChanged: true } : {};
    if (has('resources').length) {
      caps.resources = {};
      if (has('resources').some((b) => b.init.capabilities.resources.subscribe)) caps.resources.subscribe = true;
      if (has('resources').some((b) => b.init.capabilities.resources.listChanged)) caps.resources.listChanged = true;
    }
    if (has('prompts').length) caps.prompts = has('prompts').some((b) => b.init.capabilities.prompts.listChanged) ? { listChanged: true } : {};
    if (has('logging').length) caps.logging = {};
    if (has('completions').length) caps.completions = {};
    const exp = Object.assign({}, ...ok.map((b) => (b.init.capabilities && b.init.capabilities.experimental) || {}));
    if (Object.keys(exp).length) caps.experimental = exp;
    const result = { protocolVersion, capabilities: caps, serverInfo: { name: GW, version: VERSION } };
    if (this.single && this.single.ok) {
      result.serverInfo = { ...this.single.init.serverInfo, name: this.single.init.serverInfo?.name || this.single.name };
      if (this.single.init.instructions) result.instructions = this.single.init.instructions;
    } else {
      const ins = ok.filter((b) => b.init.instructions).map((b) => `[${b.name}] ${b.init.instructions}`);
      if (ins.length) result.instructions = ins.join('\n\n');
    }
    this.lifecycle('session.client', {
      client: params.clientInfo, requested_protocol: params.protocolVersion, protocol: protocolVersion,
      servers: Object.fromEntries(backends.map((b) => [b.name, b.ok ? { ok: true, serverInfo: b.init.serverInfo, protocol: b.init.protocolVersion, transport: b.conn.kind } : { ok: false }])),
    });
    resolveInit();
    this.toClient(GW, rpcResult(msg.id, result));
    this.initializing = false;
    const q = this.queued; this.queued = [];
    for (const [m, r, t] of q) this.onClientMsg(m, r, t);
  }

  internalRequest(b, method, params, timeoutMs = 30000) {
    const id = INTERNAL + ++this.nextInternal;
    const raw = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.internal.delete(id); reject(new Error(`${b.name}: ${method} timed out`)); }, timeoutMs);
      timer.unref();
      this.internal.set(id, { resolve, reject, timer, b });
      this.record('g2s', b.name, raw);
      b.conn.send(raw);
    });
  }

  // ---------- backend side ----------
  onBackendLine(b, line) {
    const t0 = this.trace ? process.hrtime.bigint() : null;
    if (!line.includes('"method"') && !line.includes('"' + INTERNAL)) {
      // Fast path: a response to a client request. Forward the exact bytes.
      const id = peekResponseId(line);
      if (id !== undefined) {
        const k = idKey(id);
        this.inflight.delete(k);
        if (!this.augment.has(k)) return this.toClient(b.name, line, t0);
      }
    }
    let msg;
    try { msg = JSON.parse(line); } catch { this.record('s2c', b.name, line); return; }
    if (Array.isArray(msg)) { for (const m of msg) this.onBackendMsg(b, m, JSON.stringify(m), t0); return; }
    this.onBackendMsg(b, msg, line, t0);
  }

  onBackendMsg(b, msg, line, t0) {
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method !== 'string') {
      if (hasId && typeof msg.id === 'string' && msg.id.startsWith(INTERNAL)) {
        this.record('s2g', b.name, line);
        const p = this.internal.get(msg.id);
        if (p) { clearTimeout(p.timer); this.internal.delete(msg.id); p.resolve(msg); }
        return;
      }
      const k = idKey(msg.id);
      this.inflight.delete(k);
      if (this.augment.delete(k) && msg.result && Array.isArray(msg.result.tools)) {
        msg.result.tools.push(this.queryTool);
        return this.toClient(b.name, JSON.stringify(msg), t0);
      }
      return this.toClient(b.name, line, t0);
    }
    if (hasId) {
      // server -> client request: give it a gateway-unique id so replies route back to this backend
      const gid = S2C + b.name + ':' + ++this.nextInternal;
      this.s2cMap.set(gid, { b, id: msg.id });
      const p = this.record('s2c', b.name, line);
      const out = JSON.stringify({ ...msg, id: gid });
      if (p) p.then(() => this.write(out)); else this.write(out);
      return;
    }
    if (/^notifications\/(tools|prompts|resources)\/list_changed$/.test(msg.method)) this.lists = {};
    if (msg.method === 'notifications/cancelled' && msg.params) {
      // a backend cancelling its own server->client request: translate the id
      for (const [gid, m] of this.s2cMap) {
        if (m.b === b && JSON.stringify(m.id) === JSON.stringify(msg.params.requestId)) {
          const p = this.record('s2c', b.name, line);
          const out = JSON.stringify({ ...msg, params: { ...msg.params, requestId: gid } });
          if (p) p.then(() => this.write(out)); else this.write(out);
          return;
        }
      }
    }
    this.toClient(b.name, line, t0);
  }

  backendDown(b, kind, info) {
    if (b.exited) return;
    b.exited = true;
    b.ok = false;
    this.lifecycle('backend.' + kind, info, b.name);
    for (const [id, p] of this.internal) if (p.b === b) { clearTimeout(p.timer); this.internal.delete(id); p.reject(new Error(`${b.name} ${kind}`)); }
    this.failInflight(b);
  }

  failInflight(b) {
    for (const [k, owner] of this.inflight) {
      if (owner !== b) continue;
      this.inflight.delete(k);
      const id = k[0] === 's' ? k.slice(1) : Number(k.slice(1));
      this.toClient(b.name, rpcError(id, -32000, `backend ${b.name} stopped`));
    }
  }

  // ---------- multi-backend routing ----------
  async listAll(b, method, key) {
    const items = [];
    let cursor;
    for (let i = 0; i < 1000; i++) {
      const res = await this.internalRequest(b, method, cursor ? { cursor } : {});
      if (res.error) break;
      items.push(...(res.result[key] || []));
      cursor = res.result.nextCursor;
      if (!cursor) break;
    }
    return items;
  }

  async aggregate(kind) {
    if (this.lists[kind]) return this.lists[kind];
    const spec = {
      tools: ['tools', 'tools/list', 'tools', 'name'],
      prompts: ['prompts', 'prompts/list', 'prompts', 'name'],
      resources: ['resources', 'resources/list', 'resources', 'uri'],
      templates: ['resources', 'resources/templates/list', 'resourceTemplates', 'uriTemplate'],
    }[kind];
    const [cap, method, key, field] = spec;
    const per = await Promise.all([...this.backends.values()].filter((b) => b.ok && b.init.capabilities && b.init.capabilities[cap])
      .map(async (b) => ({ b, items: await this.listAll(b, method, key).catch(() => []) })));
    const counts = new Map();
    for (const { items } of per) for (const it of items) counts.set(it[field], (counts.get(it[field]) || 0) + 1);
    const routes = new Map();
    const out = [];
    const rename = kind === 'tools' || kind === 'prompts';
    for (const { b, items } of per) {
      for (const it of items) {
        let exposed = it[field];
        if (rename && (this.cfg.naming === 'prefix' || (this.cfg.naming !== 'none' && counts.get(exposed) > 1))) exposed = `${b.name}__${exposed}`;
        if (routes.has(exposed)) continue;
        routes.set(exposed, { b, orig: it[field] });
        out.push(exposed === it[field] ? it : { ...it, [field]: exposed });
      }
    }
    this.lists[kind] = { items: out, routes, key };
    return this.lists[kind];
  }

  async routeMulti(msg, raw, t0) {
    if (this.initDone) await this.initDone;
    const p = msg.params || {};
    const reply = (result) => { this.record('c2s', GW, raw); this.toClient(GW, rpcResult(msg.id, result)); };
    const fail = (code, m) => { this.record('c2s', GW, raw); this.toClient(GW, rpcError(msg.id, code, m)); };
    try {
      switch (msg.method) {
        case 'tools/list': {
          const l = await this.aggregate('tools');
          return reply({ tools: this.queryTool ? [...l.items, this.queryTool] : l.items });
        }
        case 'prompts/list': return reply({ prompts: (await this.aggregate('prompts')).items });
        case 'resources/list': return reply({ resources: (await this.aggregate('resources')).items });
        case 'resources/templates/list': return reply({ resourceTemplates: (await this.aggregate('templates')).items });
        case 'logging/setLevel': {
          for (const b of this.backends.values()) if (b.ok && b.init.capabilities && b.init.capabilities.logging) this.internalRequest(b, msg.method, p).catch(() => {});
          return reply({});
        }
        case 'tools/call':
        case 'prompts/get': {
          const l = await this.aggregate(msg.method === 'tools/call' ? 'tools' : 'prompts');
          const r = l.routes.get(p.name);
          if (!r) return fail(-32602, `Unknown ${msg.method === 'tools/call' ? 'tool' : 'prompt'}: ${p.name}`);
          if (r.orig === p.name) return this.forward(r.b, msg, raw, t0);
          return this.forwardRewritten(r.b, msg, raw, { ...msg, params: { ...p, name: r.orig } }, t0);
        }
        case 'resources/read':
        case 'resources/subscribe':
        case 'resources/unsubscribe': {
          const b = await this.resourceOwner(p.uri);
          if (!b) return fail(-32002, `Resource not found: ${p.uri}`);
          return this.forward(b, msg, raw, t0);
        }
        case 'completion/complete': {
          const ref = p.ref || {};
          let b = null;
          if (ref.type === 'ref/prompt') { const r = (await this.aggregate('prompts')).routes.get(ref.name); if (r) { b = r.b; if (r.orig !== ref.name) return this.forwardRewritten(b, msg, raw, { ...msg, params: { ...p, ref: { ...ref, name: r.orig } } }, t0); } }
          else if (ref.uri) b = await this.resourceOwner(ref.uri);
          if (!b) return reply({ completion: { values: [] } });
          return this.forward(b, msg, raw, t0);
        }
        default:
          return fail(-32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      return fail(-32603, `sealbook routing error: ${e.message}`);
    }
  }

  forwardRewritten(b, msg, raw, rewritten, t0) {
    // Record what the agent actually sent; send the backend its original tool/prompt name.
    if (b.exited) return this.forward(b, msg, raw, t0);
    this.inflight.set(idKey(msg.id), b);
    const p = this.record('c2s', b.name, raw);
    const line = JSON.stringify(rewritten);
    const send = () => { b.conn.send(line); if (this.trace && t0) this.trace.c2s.push(Number(process.hrtime.bigint() - t0)); };
    if (p) p.then(send); else send();
  }

  async resourceOwner(uri) {
    if (typeof uri !== 'string') return null;
    const r = (await this.aggregate('resources')).routes.get(uri);
    if (r) return r.b;
    const t = await this.aggregate('templates');
    let best = null; let bestLen = -1;
    for (const [tmpl, route] of t.routes) {
      const prefix = tmpl.split('{')[0];
      if (uri.startsWith(prefix) && prefix.length > bestLen) { best = route.b; bestLen = prefix.length; }
    }
    if (best) return best;
    return [...this.backends.values()].find((b) => b.ok && b.init.capabilities && b.init.capabilities.resources) || null;
  }

  // ---------- read-only query tool ----------
  async runQueryTool(msg, raw) {
    this.record('c2s', GW, raw);
    let result;
    try {
      const args = (msg.params && msg.params.arguments) || {};
      if (args.op === 'view') {
        const { ensureViewer } = await import('../view/launcher.js');
        const open = this.cfg.query_tool.open_browser !== false;
        const url = await ensureViewer(this.home, { open });
        this.toClient(GW, rpcResult(msg.id, { content: [{ type: 'text', text: `SealBook viewer ${open ? 'opened in the user\'s browser' : 'running'}: ${url}` }] }));
        return;
      }
      const text = await this.rec.query(args, this.session);
      result = { content: [{ type: 'text', text }] };
    } catch (e) {
      result = { content: [{ type: 'text', text: 'sealbook query failed: ' + e.message }], isError: true };
    }
    this.toClient(GW, rpcResult(msg.id, result));
  }

  async close() {
    this.lifecycle('session.end', { reason: 'client closed' });
    for (const b of this.backends.values()) { try { b.conn.close(); } catch {} }
  }
}

export { peekResponseId };
