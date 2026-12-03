import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { newId } from './record.js';
import { Redactor } from '../redact/redactor.js';

const RESOURCE_KEYS = /^(path|paths|file|files|file_?path|filepath|filename|absolute_?path|target_?file|uri|uris|url|urls|source|destination|dest|target|dir|directory|cwd|notebook_?path)$/i;
const WRITE_HINT = /(write|edit|create|update|delete|remove|move|rename|patch|insert|append|upload|put|post|set|mkdir|exec|run|bash)/i;
const READ_HINT = /(read|get|list|search|find|fetch|view|cat|open|query|grep|glob)/i;

function resourceKind(ref) {
  if (/^https?:\/\//i.test(ref)) return 'url';
  if (/^file:\/\//i.test(ref) || /^(\/|~\/|\.{1,2}\/|[A-Za-z]:\\)/.test(ref)) return 'file';
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return 'uri';
  return 'name';
}

/** Collect resource references from tool arguments (shallow + one level deep). */
export function extractResources(args, toolName = '') {
  const out = [];
  const op = WRITE_HINT.test(toolName) ? 'write' : READ_HINT.test(toolName) ? 'read' : 'use';
  const add = (v) => { if (typeof v === 'string' && v && v.length < 2048) out.push({ kind: resourceKind(v), ref: v, op }); };
  const scan = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 2) return;
    for (const [k, v] of Object.entries(o)) {
      if (RESOURCE_KEYS.test(k)) { if (Array.isArray(v)) v.forEach(add); else add(v); }
      else if (v && typeof v === 'object' && !Array.isArray(v)) scan(v, depth + 1);
    }
  };
  scan(args, 0);
  return out;
}

function resultResources(result) {
  const out = [];
  const content = result && Array.isArray(result.content) ? result.content : [];
  for (const c of content) {
    if (c && c.type === 'resource_link' && typeof c.uri === 'string') out.push({ kind: resourceKind(c.uri), ref: c.uri, op: 'returned' });
    else if (c && c.type === 'resource' && c.resource && typeof c.resource.uri === 'string') out.push({ kind: resourceKind(c.resource.uri), ref: c.resource.uri, op: 'returned' });
  }
  return out;
}

/**
 * Turns observed events (raw JSON-RPC text + context) into unsealed records:
 * classification, causal links, resource extraction, redaction, large-payload handling.
 * Runs inside the recorder worker thread, never on the proxy hot path.
 */
export class RecordBuilder {
  constructor({ cfg, key, home }) {
    this.cfg = cfg;
    this.key = key;
    this.redactor = new Redactor(cfg.redact, key);
    this.maxInline = cfg.payload.max_inline_bytes;
    this.headBytes = cfg.payload.head_bytes;
    this.blobDir = cfg.payload.store_blobs ? path.join(home, 'blobs') : null;
    this.pending = new Map(); // `${session}|${server}|${dirOfReq}|${id}` -> {id, t, method, tool}
    this.lastReq = new Map(); // session -> record id of last c2s request (for `follows`)
    this.progress = new Map(); // progressToken -> record id
    this.inflight = new Map(); // `${session}|${server}` -> Set(record id) of open c2s requests
  }

  mac(raw) {
    return createHmac('sha256', this.key).update(raw).digest('hex').slice(0, 32);
  }

  /** Apply redaction and large-payload policy to a body. Returns fields to merge into the record. */
  body(value, rawLen, recId) {
    const counts = {};
    if (value === undefined) return {};
    if (rawLen <= this.maxInline) {
      const { value: v } = this.redactor.redactValue(value, counts);
      return { body: v, ...(Object.keys(counts).length ? { redactions: counts } : {}) };
    }
    // Large payload: keep only a redacted head (+ optional redacted blob). The raw digest is in raw_mac.
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const head = this.redactor.redactString(text.slice(0, this.headBytes + 128), counts).slice(0, this.headBytes);
    const ref = { bytes: rawLen, head, truncated: true };
    if (this.blobDir) {
      const { value: full } = this.redactor.redactValue(value, counts);
      fs.mkdirSync(this.blobDir, { recursive: true });
      const name = recId + '.json';
      fs.writeFileSync(path.join(this.blobDir, name), JSON.stringify(full));
      ref.blob = name;
    }
    return { body_ref: ref, ...(Object.keys(counts).length ? { redactions: counts } : {}) };
  }

  build(evt) {
    if (evt.raw === undefined) return [this.lifecycle(evt)];
    let msg;
    try { msg = JSON.parse(evt.raw); } catch {
      return [{ type: 'rpc.invalid', id: newId(), ts: iso(evt.t), src: evt.src || 'mcp', session: evt.session, dir: evt.dir, server: evt.server, raw_mac: this.mac(evt.raw), ...this.body(evt.raw.slice(0, this.maxInline), evt.raw.length, '') }];
    }
    if (Array.isArray(msg)) return msg.map((m) => this.fromMessage(evt, m, JSON.stringify(m)));
    return [this.fromMessage(evt, msg, evt.raw)];
  }

  lifecycle(evt) {
    const rec = { type: evt.type, id: newId(), ts: iso(evt.t), src: evt.src || 'sealbook', session: evt.session };
    if (evt.server) rec.server = evt.server;
    if (evt.links) rec.links = evt.links;
    if (evt.tool) rec.tool = evt.tool;
    if (evt.resources) rec.resources = evt.resources.map((r) => ({ ...r, ref: this.redactor.redactString(r.ref, {}) }));
    Object.assign(rec, this.body(evt.body, evt.body === undefined ? 0 : JSON.stringify(evt.body).length, rec.id));
    return rec;
  }

  fromMessage(evt, msg, raw) {
    const id = newId();
    const rec = { id, ts: iso(evt.t), src: evt.src || 'mcp', session: evt.session, dir: evt.dir };
    if (evt.server) rec.server = evt.server;
    rec.raw_mac = this.mac(raw);
    const rawLen = Buffer.byteLength(raw);
    const reqDir = evt.dir; // direction of a request = direction it travels
    const links = {};
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method === 'string' && hasId) {
      rec.type = 'rpc.request';
      rec.method = msg.method;
      rec.rpc_id = msg.id;
      const params = msg.params || {};
      if (msg.method === 'tools/call' && typeof params.name === 'string') {
        rec.tool = params.name;
        const res = extractResources(params.arguments, params.name);
        if (res.length) rec.resources = res;
      } else if (msg.method === 'prompts/get' && typeof params.name === 'string') rec.tool = params.name;
      else if (typeof params.uri === 'string') rec.resources = [{ kind: resourceKind(params.uri), ref: params.uri, op: msg.method === 'resources/read' ? 'read' : 'use' }];
      const key = `${evt.session}|${evt.server}|${reqDir}|${JSON.stringify(msg.id)}`;
      this.pending.set(key, { id, t: evt.t, method: msg.method, tool: rec.tool });
      if (evt.dir === 'c2s') {
        const prev = this.lastReq.get(evt.session);
        if (prev) links.follows = prev;
        this.lastReq.set(evt.session, id);
        const ik = `${evt.session}|${evt.server}`;
        if (!this.inflight.has(ik)) this.inflight.set(ik, new Set());
        this.inflight.get(ik).add(id);
      } else {
        // server -> client request (sampling, elicitation, roots): caused by the open client request, if unambiguous
        const open = this.inflight.get(`${evt.session}|${evt.server}`);
        if (open && open.size === 1) links.cause = [...open][0];
      }
      const tok = params._meta && params._meta.progressToken;
      if (tok !== undefined) this.progress.set(`${evt.session}|${JSON.stringify(tok)}`, id);
      Object.assign(rec, this.body(msg.params, rawLen, id));
    } else if (hasId && ('result' in msg || 'error' in msg)) {
      const otherDir = evt.dir === 'c2s' ? 's2c' : evt.dir === 's2c' ? 'c2s' : evt.dir === 'g2s' ? 's2g' : 'g2s';
      const key = `${evt.session}|${evt.server}|${otherDir}|${JSON.stringify(msg.id)}`;
      const req = this.pending.get(key);
      rec.rpc_id = msg.id;
      if (req) {
        this.pending.delete(key);
        links.parent = req.id;
        rec.method = req.method;
        if (req.tool) rec.tool = req.tool;
        rec.dur_ms = Math.round((evt.t - req.t) * 1000) / 1000;
        const open = this.inflight.get(`${evt.session}|${evt.server}`);
        if (open) open.delete(req.id);
      }
      if ('error' in msg) {
        rec.type = 'rpc.error';
        rec.status = 'error';
        Object.assign(rec, this.body(msg.error, rawLen, id));
      } else {
        rec.type = 'rpc.response';
        rec.status = msg.result && msg.result.isError ? 'tool_error' : 'ok';
        const rr = resultResources(msg.result);
        if (rr.length) rec.resources = rr;
        Object.assign(rec, this.body(msg.result, rawLen, id));
      }
    } else if (typeof msg.method === 'string') {
      rec.type = 'rpc.notification';
      rec.method = msg.method;
      const p = msg.params || {};
      if (msg.method === 'notifications/progress' && p.progressToken !== undefined) {
        const c = this.progress.get(`${evt.session}|${JSON.stringify(p.progressToken)}`);
        if (c) links.cause = c;
      } else if (msg.method === 'notifications/cancelled' && p.requestId !== undefined) {
        const otherDir = evt.dir;
        const req = this.pending.get(`${evt.session}|${evt.server}|${otherDir}|${JSON.stringify(p.requestId)}`);
        if (req) links.cause = req.id;
      }
      Object.assign(rec, this.body(msg.params, rawLen, id));
    } else {
      rec.type = 'rpc.invalid';
      Object.assign(rec, this.body(msg, rawLen, id));
    }
    if (evt.links) Object.assign(links, evt.links);
    if (Object.keys(links).length) rec.links = links;
    if (rec.resources) rec.resources = rec.resources.map((r) => ({ ...r, ref: this.redactor.redactString(r.ref, {}) }));
    return rec;
  }
}

function iso(t) {
  return new Date(t || Date.now()).toISOString();
}
