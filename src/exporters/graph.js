import fs from 'node:fs';
import path from 'node:path';
import { buildModel } from './model.js';

/** Build the node/edge document from a model (shared by the exporter and `sealbook view`). */
export function graphFromModel(m) {
    const nodes = []; const edges = [];
    const servers = new Set();
    for (const s of m.sessions.values()) nodes.push({ id: 'session:' + s.id, type: 'session', label: s.id, start: s.start, end: s.end, client: s.client && s.client.name });
    for (const p of m.prompts.values()) {
      nodes.push({ id: 'prompt:' + p.id, type: 'prompt', label: (p.text || '').slice(0, 60), ts: p.ts, seq: p.seq });
      edges.push({ source: 'session:' + p.session, target: 'prompt:' + p.id, type: 'contains' });
    }
    for (const c of m.calls.values()) {
      nodes.push({ id: 'call:' + c.id, type: 'call', label: c.name, server: c.server, status: c.status, dur_ms: c.dur_ms, ts: c.ts, seq: c.seq, src: c.src, risk: (c.alerts || []).some((a) => a.severity === 'high') ? 'high' : (c.alerts || []).length ? 'medium' : undefined });
      edges.push({ source: 'session:' + c.session, target: 'call:' + c.id, type: 'contains' });
      if (c.server) { servers.add(c.server); edges.push({ source: 'call:' + c.id, target: 'server:' + c.server, type: 'served_by' }); }
      if (c.links.follows && m.calls.has(c.links.follows)) edges.push({ source: 'call:' + c.links.follows, target: 'call:' + c.id, type: 'follows' });
      if (c.links.cause && m.calls.has(c.links.cause)) edges.push({ source: 'call:' + c.links.cause, target: 'call:' + c.id, type: 'caused' });
      if (c.links.prompt && m.prompts.has(c.links.prompt)) edges.push({ source: 'prompt:' + c.links.prompt, target: 'call:' + c.id, type: 'triggered' });
      const seen = new Set();
      for (const r of c.resources) {
        const k = r.ref + '|' + r.op;
        if (seen.has(k)) continue; seen.add(k);
        edges.push({ source: 'call:' + c.id, target: 'resource:' + r.ref, type: 'touches', op: r.op });
      }
    }
    for (const s of servers) nodes.push({ id: 'server:' + s, type: 'server', label: s });
    for (const r of m.resources.values()) nodes.push({ id: 'resource:' + r.ref, type: 'resource', kind: r.kind, label: r.ref });
    return { schema: 'sealbook-graph/1', chain: m.chain, generated: new Date().toISOString(), note: 'Redacted values stay redacted.', nodes, edges };
}

/** Node/edge JSON for graph tools (Cytoscape, D3, Gephi via conversion, Obsidian canvas, ...). */
export default {
  name: 'graph',
  description: 'nodes/edges JSON (sealbook-graph/1)',
  async export(file, out, opts = {}) {
    const doc = graphFromModel(buildModel(file, opts));
    const { nodes, edges } = doc;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(doc, null, 1));
    return { summary: `${out} (노드 ${nodes.length}, 엣지 ${edges.length})`, nodes: nodes.length, edges: edges.length };
  },
};
