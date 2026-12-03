// Example exporter plugin: Mermaid flowchart of a session's pipeline.
// Run: sealbook export --to examples/exporter-plugin.mjs --out pipeline.mmd --session <id>
import fs from 'node:fs';
import { buildModel } from '../src/exporters/model.js'; // in a separate package: import { buildModel } from 'sealbook'

export default {
  name: 'mermaid',
  description: 'Mermaid flowchart (calls in order, resources as side nodes)',
  async export(file, out, opts) {
    const m = buildModel(file, opts);
    const L = ['flowchart TD'];
    const q = (s) => String(s).replace(/["\[\]]/g, "'");
    const rid = new Map();
    for (const c of m.calls.values()) {
      L.push(`  c${c.seq}["${q(c.name)} (${c.status || '?'})"]`);
      if (c.links.follows && m.calls.has(c.links.follows)) L.push(`  c${m.calls.get(c.links.follows).seq} --> c${c.seq}`);
      for (const r of c.resources) {
        if (!rid.has(r.ref)) { rid.set(r.ref, 'r' + rid.size); L.push(`  ${rid.get(r.ref)}[("${q(r.ref)}")]`); }
        L.push(`  c${c.seq} -. ${r.op} .-> ${rid.get(r.ref)}`);
      }
    }
    fs.writeFileSync(out, L.join('\n') + '\n');
    return { summary: `${out} (${m.calls.size} calls)` };
  },
};
