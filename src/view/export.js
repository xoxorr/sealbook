import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { segmentFiles } from '../core/store.js';
import { iterRecords } from '../core/reader.js';
import { verifyChain } from '../core/verify.js';
import { buildModel } from '../exporters/model.js';
import { graphFromModel } from '../exporters/graph.js';
import obsidian from '../exporters/obsidian.js';
import { buildReport } from '../report/report.js';
import { removeTree } from '../core/fsutil.js';
import { zip } from '../core/zip.js';
import { chatDocument } from '../interpret/chat.js';
import { VERSION } from '../core/record.js';

/**
 * One export from the viewer. Everything stays redacted. Formats:
 *   chain        the sealed log itself: exact bytes of every segment (+ manifest) — verifiable with `sealbook verify`
 *                with a selection: only the chosen records (each still carries its hash/prev), marked as partial
 *   report-html  report-md  forensic report
 *   graph        nodes/edges JSON
 *   obsidian     zipped Obsidian notes
 * scope: { sessions: Set|null, from: ISO|null, to: ISO|null }
 */
export async function buildExport(file, format, { sessions = null, from = null, to = null, detect = {}, lang = 'ko' } = {}) {
  const v = verifyChain(file);
  const chain = (v.chain || 'sb').replace(/^sb-/, '').slice(0, 8);
  const partial = Boolean(sessions || from || to);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const base = `sealbook-${chain}-${stamp}${partial ? '-selected' : ''}`;
  const manifest = {
    sealbook: VERSION, exported_at: new Date().toISOString(), chain: v.chain, integrity_at_export: v.ok, head: v.head,
    scope: partial ? { sessions: sessions ? [...sessions] : 'all', from, to } : 'all',
  };
  switch (format) {
    case 'chain': {
      if (!partial) {
        const files = segmentFiles(file).map((f) => ({ name: `sealbook-log/${path.basename(f)}`, data: fs.readFileSync(f) }));
        files.push({ name: 'sealbook-log/MANIFEST.json', data: JSON.stringify({ ...manifest, verify: 'sealbook verify --file sealbook-log/chain.jsonl' }, null, 2) });
        return { name: `${base}-log.zip`, type: 'application/zip', data: zip(files) };
      }
      const lines = [];
      for (const r of iterRecords(file)) {
        if (sessions && !sessions.has(r.session)) continue;
        if ((from && r.ts < from) || (to && r.ts > to)) continue;
        lines.push(JSON.stringify(r));
      }
      const note = 'Partial export: selected records from the sealed chain. Each record keeps seq/prev/hash, so it can be checked against the full chain (same seq => same hash). The chain itself is only provable with the full log.';
      return {
        name: `${base}-records.zip`, type: 'application/zip',
        data: zip([{ name: 'records.jsonl', data: lines.join('\n') + '\n' }, { name: 'MANIFEST.json', data: JSON.stringify({ ...manifest, partial: true, records: lines.length, note }, null, 2) }]),
      };
    }
    case 'report-html':
    case 'report-md': {
      const fmt = format === 'report-html' ? 'html' : 'md';
      return { name: `${base}-report.${fmt}`, type: fmt === 'html' ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8', data: Buffer.from(buildReport(file, { format: fmt, sessions, from, to, detect })) };
    }
    case 'chat-md':
    case 'chat-html': {
      const m = buildModel(file, { sessions, from, to, detect });
      const ids = [...m.sessions.values()].filter((s) => s.calls.length || s.prompts.length).sort((a, b) => String(a.start).localeCompare(String(b.start))).map((s) => s.id);
      const html = format === 'chat-html';
      return { name: `${base}-conversation.${html ? 'html' : 'md'}`, type: html ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8', data: Buffer.from(chatDocument(m, ids, { format: html ? 'html' : 'md', lang })) };
    }
    case 'graph':
      return { name: `${base}-graph.json`, type: 'application/json', data: Buffer.from(JSON.stringify(graphFromModel(buildModel(file, { sessions, from, to, detect })), null, 1)) };
    case 'obsidian': {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealbook-obsidian-'));
      try {
        await obsidian.export(file, dir, { sessions, from, to });
        const files = [];
        const walk = (d, rel) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p, rel + n + '/'); else files.push({ name: `sealbook/${rel}${n}`, data: fs.readFileSync(p) }); } };
        walk(dir, '');
        return { name: `${base}-obsidian.zip`, type: 'application/zip', data: zip(files) };
      } finally { removeTree(dir); }
    }
    default:
      throw new Error('unknown export format: ' + format);
  }
}
