import { iterRecords } from '../core/reader.js';
import { compileDetect, actionFacts, detect } from '../detect/rules.js';

const CALL_METHODS = new Set(['tools/call', 'resources/read', 'prompts/get', 'sampling/createMessage', 'elicitation/create', 'roots/list']);

/**
 * Build a causal model (sessions, calls, prompts, resources, links) from a chain file.
 * Everything a graph / pipeline / mind-map view needs comes from these fields.
 */
export function buildModel(file, { session, sessions: only = null, from = null, to = null, detect: detectCfg } = {}) {
  const rules = compileDetect(detectCfg || {});
  const alerts = [];
  const sessions = new Map();
  const calls = new Map();
  const prompts = new Map();
  const resources = new Map();
  const redactions = {};
  let chain = null; let count = 0; let first = null; let last = null;
  const sess = (id) => {
    if (!sessions.has(id)) sessions.set(id, { id, start: null, end: null, client: null, src: null, cwd: null, calls: [], prompts: [] });
    return sessions.get(id);
  };
  for (const r of iterRecords(file)) {
    if (r.type === 'genesis') chain = r.body && r.body.chain;
    if (session && session !== 'all' && r.session !== session) continue;
    if (only && !only.has(r.session)) continue;
    if ((from && r.ts && r.ts < from) || (to && r.ts && r.ts > to)) continue;
    count++;
    if (!first) first = r.ts; last = r.ts;
    if (r.redactions) for (const [k, v] of Object.entries(r.redactions)) redactions[k] = (redactions[k] || 0) + v;
    if (!r.session) continue;
    const s = sess(r.session);
    if (!s.start) s.start = r.ts;
    s.end = r.ts;
    s.src = s.src || r.src;
    if (r.agent && !s.agent) s.agent = r.agent;
    if (r.type === 'session.client' && r.body) s.client = r.body.client;
    if (!s.cwd && r.body && typeof r.body.cwd === 'string' && (r.type === 'session.start' || r.type === 'hook.prompt' || r.type === 'hook.pre')) s.cwd = r.body.cwd;
    if (r.type === 'agent.reply') {
      (s.replies = s.replies || []).push({ id: r.id, seq: r.seq, ts: r.ts, text: (r.body && r.body.reply) || '', prompt: r.links && r.links.prompt });
      continue;
    }
    if (r.type === 'hook.prompt') {
      const p = { id: r.id, seq: r.seq, ts: r.ts, session: r.session, text: r.body && r.body.prompt, calls: [] };
      prompts.set(r.id, p); s.prompts.push(p);
      continue;
    }
    const isCall = (r.type === 'rpc.request' && CALL_METHODS.has(r.method)) || r.type === 'hook.pre';
    if (isCall) {
      const c = {
        id: r.id, seq: r.seq, ts: r.ts, session: r.session, src: r.src, dir: r.dir, server: r.server || (r.src === 'hook' ? 'claude-code' : null),
        name: r.tool || r.method, method: r.method, status: null, dur_ms: null,
        resources: r.resources || [], links: r.links || {},
        redactions: { ...(r.redactions || {}) }, preview: preview(r), result: null,
      };
      c.alerts = detect(rules, actionFacts(r, s.cwd));
      for (const a of c.alerts) alerts.push({ ...a, call: c.id, seq: c.seq, session: c.session, ts: c.ts, name: c.name, preview: c.preview });
      calls.set(r.id, c); s.calls.push(c);
      if (c.links.prompt && prompts.has(c.links.prompt)) prompts.get(c.links.prompt).calls.push(c.id);
      for (const res of c.resources) touch(resources, res, c);
      continue;
    }
    if (r.links && r.links.parent && calls.has(r.links.parent)) {
      const c = calls.get(r.links.parent);
      c.status = r.status || (r.type === 'hook.post' ? 'ok' : r.type === 'rpc.error' ? 'error' : null);
      c.dur_ms = r.dur_ms ?? null;
      c.result = r.id;
      c.resultSeq = r.seq;
      for (const [k, v] of Object.entries(r.redactions || {})) c.redactions[k] = (c.redactions[k] || 0) + v;
      for (const res of r.resources || []) { c.resources.push(res); touch(resources, res, c); }
    }
  }
  return { chain, count, first, last, sessions, calls, prompts, resources, redactions, alerts };
}

/** One-line description of what a call asked for (already redacted). */
function preview(r) {
  const b = r.body;
  if (!b && r.body_ref) return String(r.body_ref.head || '').slice(0, 160);
  if (!b || typeof b !== 'object') return '';
  const input = r.type === 'hook.pre' ? b.tool_input : b.arguments !== undefined ? b.arguments : b;
  if (!input || typeof input !== 'object') return String(input ?? '').slice(0, 160);
  const pick = input.command ?? input.cmd ?? input.pattern ?? input.query ?? input.file_path ?? input.path ?? input.url ?? input.uri ?? input.text ?? input.description;
  const out = typeof pick === 'string' ? pick : JSON.stringify(input);
  return out.replace(/\s+/g, ' ').slice(0, 160);
}

function touch(resources, res, c) {
  if (!resources.has(res.ref)) resources.set(res.ref, { ref: res.ref, kind: res.kind, uses: [] });
  resources.get(res.ref).uses.push({ call: c.id, session: c.session, op: res.op, ts: c.ts, name: c.name });
}
