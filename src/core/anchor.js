import fs from 'node:fs';
import { readTail, readChainId, segmentFiles } from './store.js';

/**
 * An anchor is the chain head (chain id, seq, hash) exported somewhere the agent cannot rewrite:
 * a git commit message, a file on another disk, a chat message, a notary. It carries no log content.
 */
export function makeAnchor(file) {
  const tail = readTail(segmentFiles(file).at(-1));
  if (!tail || tail.seq < 0) throw new Error('기록이 비어 있다');
  return { sealbook_anchor: 1, chain: readChainId(file), seq: tail.seq, hash: tail.hash, ts: new Date().toISOString() };
}

export function anchorToTrailer(a) {
  return `Sealbook-Anchor: ${a.chain}:${a.seq}:${a.hash}`;
}

const TRAILER_RE = /Sealbook-Anchor:\s*(sb-[0-9a-f]+):(\d+):([0-9a-f]{64})/g;

/** Parse anchors from a JSON file, JSONL file, git log text, or a single trailer string. */
export function parseAnchors(input) {
  let text = input;
  if (fs.existsSync(input)) text = fs.readFileSync(input, 'utf8');
  const out = [];
  for (const m of text.matchAll(TRAILER_RE)) out.push({ chain: m[1], seq: Number(m[2]), hash: m[3] });
  if (out.length) return out;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const a = JSON.parse(t);
      if (a && a.sealbook_anchor) out.push({ chain: a.chain, seq: a.seq, hash: a.hash, ...(a.tsa ? { tsa: a.tsa } : {}) });
    } catch {}
  }
  if (!out.length) {
    try { const a = JSON.parse(text); if (a.sealbook_anchor) out.push({ chain: a.chain, seq: a.seq, hash: a.hash, ...(a.tsa ? { tsa: a.tsa } : {}) }); } catch {}
  }
  return out;
}
