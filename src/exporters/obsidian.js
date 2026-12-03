import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildModel } from './model.js';

function slug(s, max = 60) {
  const base = String(s).replace(/^[a-z]+:\/\//i, '').replace(/[\\/:*?"<>|#^[\]\s]+/g, '_').replace(/^_+|_+$/g, '').slice(-max) || 'x';
  return base + '-' + createHash('sha256').update(String(s)).digest('hex').slice(0, 6);
}
const t = (ts) => (ts ? ts.replace('T', ' ').slice(0, 19) : '');
const yaml = (o) => '---\n' + Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n') + '\n---\n';

/** Obsidian vault folder: one note per session and per resource, connected with [[wikilinks]]. */
export default {
  name: 'obsidian',
  description: 'Obsidian markdown notes (sessions, resources, wikilinks)',
  async export(file, out, opts = {}) {
    const m = buildModel(file, opts);
    const sDir = path.join(out, 'Sessions'); const rDir = path.join(out, 'Resources');
    fs.mkdirSync(sDir, { recursive: true }); fs.mkdirSync(rDir, { recursive: true });
    const rNote = new Map([...m.resources.keys()].map((ref) => [ref, slug(ref)]));
    let files = 0;
    for (const s of m.sessions.values()) {
      const lines = [yaml({ type: 'sealbook-session', session: s.id, start: s.start, end: s.end, client: s.client && s.client.name, calls: s.calls.length, chain: m.chain, tags: ['sealbook/session'] })];
      lines.push(`# ${s.id}`, '', '> sealbook 기록에서 만든 노트. 가린 값은 가린 그대로다.', '');
      if (s.prompts.length) {
        lines.push('## 사용자 요청', '');
        for (const p of s.prompts) lines.push(`- ${t(p.ts)} #${p.seq} ${(p.text || '').replace(/\s+/g, ' ').slice(0, 140)}`);
        lines.push('');
      }
      lines.push('## 호출', '');
      for (const c of s.calls) {
        const res = [...new Set(c.resources.map((r) => r.ref))].map((ref) => `[[Resources/${rNote.get(ref)}|${ref.replace(/[|\]]/g, '_')}]]`).join(', ');
        lines.push(`- ${t(c.ts)} #${c.seq} \`${c.server ? c.server + '/' : ''}${c.name}\` ${c.status || '결과 없음'}${c.dur_ms != null ? ` ${c.dur_ms}ms` : ''}${res ? ' → ' + res : ''}`);
      }
      fs.writeFileSync(path.join(sDir, s.id + '.md'), lines.join('\n') + '\n'); files++;
    }
    for (const r of m.resources.values()) {
      const lines = [yaml({ type: 'sealbook-resource', kind: r.kind, ref: r.ref, uses: r.uses.length, tags: ['sealbook/resource'] })];
      lines.push(`# ${r.ref}`, '', '## 사용 기록', '');
      for (const u of r.uses) lines.push(`- ${t(u.ts)} ${u.op} \`${u.name}\` — [[Sessions/${u.session}]]`);
      fs.writeFileSync(path.join(rDir, rNote.get(r.ref) + '.md'), lines.join('\n') + '\n'); files++;
    }
    const idx = [yaml({ type: 'sealbook-index', chain: m.chain, records: m.count, from: m.first, to: m.last }), '# sealbook 기록', '', '## 세션', ''];
    for (const s of m.sessions.values()) idx.push(`- [[Sessions/${s.id}]] (${t(s.start)}, 호출 ${s.calls.length})`);
    idx.push('', '## 리소스', '');
    for (const r of m.resources.values()) idx.push(`- [[Resources/${rNote.get(r.ref)}|${r.ref.replace(/[|\]]/g, '_')}]] (${r.uses.length})`);
    fs.writeFileSync(path.join(out, 'sealbook index.md'), idx.join('\n') + '\n'); files++;
    return { summary: `${out} (노트 ${files}개)`, files };
  },
};
