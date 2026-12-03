import fs from 'node:fs';
import path from 'node:path';
import { sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { withFileLock } from './lock.js';
import { GENESIS_PREV, SCHEMA_VERSION, genesisRecord, hashRecord, newChainId, newId, serializeRecord, sha256Hex } from './record.js';

const TAIL_CHUNK = 256 * 1024;

/**
 * Read the end of the chain file and return the last sealed record's seq/hash.
 * Bytes after the last valid record (a line without '\n' or lines that are not valid JSON)
 * are a torn write from a crash: reported as `torn` so the writer can document them.
 */
export function readTail(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { size: 0, seq: -1, hash: null, torn: null };
    let readLen = Math.min(size, TAIL_CHUNK);
    for (;;) {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, size - readLen);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) {
        if (readLen < size) { readLen = Math.min(size, readLen * 4); continue; }
        return { size, seq: -1, hash: null, torn: tornInfo(buf, 0), endsWithNewline: false };
      }
      const prevNl = lastNl === 0 ? -1 : buf.lastIndexOf(0x0a, lastNl - 1);
      if (prevNl < 0 && readLen < size) { readLen = Math.min(size, readLen * 4); continue; }
      try {
        const rec = JSON.parse(buf.subarray(prevNl + 1, lastNl).toString('utf8'));
        if (typeof rec.seq !== 'number' || typeof rec.hash !== 'string') throw new Error('not a record');
        const trailing = lastNl + 1 < buf.length ? tornInfo(buf.subarray(lastNl + 1), size - (buf.length - lastNl - 1)) : null;
        return { size, seq: rec.seq, hash: rec.hash, type: rec.type, kid: rec.kid, torn: trailing, endsWithNewline: !trailing };
      } catch {
        return slowTail(fd, size);
      }
    }
  } finally { fs.closeSync(fd); }
}

function tornInfo(bytes, offset) {
  let b = bytes;
  if (b.length && b[b.length - 1] === 0x0a) b = b.subarray(0, b.length - 1);
  return { offset, bytes: b.length, sha256: sha256Hex(b) };
}

// Rare path (corrupt complete line at the end): scan the whole file forward.
function slowTail(fd, size) {
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, 0);
  let pos = 0; let seq = -1; let hash = null; let type = null; let kid = null; let validEnd = 0;
  while (pos < size) {
    let nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    try {
      const rec = JSON.parse(buf.subarray(pos, nl).toString('utf8'));
      if (typeof rec.seq === 'number' && typeof rec.hash === 'string') { seq = rec.seq; hash = rec.hash; type = rec.type; kid = rec.kid; validEnd = nl + 1; }
    } catch {}
    pos = nl + 1;
  }
  const endsWithNewline = buf[size - 1] === 0x0a;
  return { size, seq, hash, type, kid, torn: validEnd < size ? tornInfo(buf.subarray(validEnd), validEnd) : null, endsWithNewline };
}

export function readChainId(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    const nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl < 0) return null;
    const g = JSON.parse(buf.subarray(0, nl).toString('utf8'));
    return g.type === 'genesis' ? g.body.chain : null;
  } catch { return null; } finally { fs.closeSync(fd); }
}

const SEG_RE = /^chain(?:-(\d{6}))?\.jsonl$/;

/**
 * All segment files of a chain, oldest first: chain.jsonl, chain-000001.jsonl, chain-000002.jsonl, ...
 * A chain is cut into segments so files stay small; seq and prev continue across segments.
 */
export function segmentFiles(base) {
  const dir = path.dirname(base);
  let names;
  try { names = fs.readdirSync(dir); } catch { return [base]; }
  const segs = names.map((n) => [n, SEG_RE.exec(n)]).filter(([, m]) => m).map(([n, m]) => [n, m[1] ? Number(m[1]) : 0]);
  if (!segs.length) return [base];
  return segs.sort((a, b) => a[1] - b[1]).map(([n]) => path.join(dir, n));
}
const segName = (base, n) => path.join(path.dirname(base), n === 0 ? 'chain.jsonl' : `chain-${String(n).padStart(6, '0')}.jsonl`);
const segNumber = (file) => { const m = SEG_RE.exec(path.basename(file)); return m && m[1] ? Number(m[1]) : 0; };

/**
 * Append-only, hash-chained JSONL store. Safe for several writer processes:
 * every batch is appended under a lock file after re-reading the tail.
 * Options:
 *   rotate.max_bytes  start a new segment file when the current one grows past this size
 *   protect           on macOS, set the user append-only flag (uappnd) on new segment files
 *   signer            { key: KeyObject (Ed25519 private), pub: base64 SPKI, kid } — sign every record
 */
export class ChainStore {
  constructor(file, { fsync = 'interval', fsyncMs = 1000, rotate = null, protect = false, signer = null } = {}) {
    this.file = file; // base path (segment 0)
    this.lockFile = file + '.lock';
    this.fsyncMode = fsync; // 'always' | 'interval' | 'never'
    this.fsyncMs = fsyncMs;
    this.maxBytes = rotate && rotate.max_bytes ? rotate.max_bytes : 0;
    this.protect = protect;
    this.signer = signer;
    this.cache = null; // { size, seq, hash, type, kid }
    this.fd = null;
    this.cur = null;
    this.lastFsync = 0;
    this.dirty = false;
  }

  open() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    withFileLock(this.lockFile, () => {
      const tail = readTail(this.file);
      if (!tail || tail.size === 0) {
        const g = genesisRecord(newChainId());
        g.seq = 0; g.prev = GENESIS_PREV; g.hash = hashRecord(g);
        fs.appendFileSync(this.file, serializeRecord(g) + '\n');
      }
    });
    this.useSegment(segmentFiles(this.file).at(-1));
    this.chainId = readChainId(this.file);
    return this;
  }

  useSegment(file) {
    if (this.fd) { try { this.sync(); } catch {} fs.closeSync(this.fd); }
    this.cur = file;
    this.fd = fs.openSync(file, 'a');
    this.cache = null;
  }

  seal(r, seq, prev) {
    r.v = SCHEMA_VERSION;
    r.seq = seq;
    r.prev = prev;
    delete r.hash; delete r.sig;
    if (this.signer) r.kid = this.signer.kid;
    r.hash = hashRecord(r);
    if (this.signer) r.sig = sign(null, Buffer.from(r.hash, 'hex'), this.signer.key).toString('base64');
    return r;
  }

  /** Seal and append records (objects without seq/prev/hash). Returns the sealed records. */
  append(records) {
    if (!records.length) return [];
    if (!this.fd) this.open();
    return withFileLock(this.lockFile, () => {
      let size = fs.fstatSync(this.fd).size;
      let tail = this.cache && this.cache.size === size ? this.cache : readTail(this.cur);
      if (tail.type === 'segment.end') {
        // another writer rotated: continue in the newest segment
        this.useSegment(segmentFiles(this.file).at(-1));
        size = fs.fstatSync(this.fd).size;
        tail = readTail(this.cur);
      }
      let out = '';
      const sealed = [];
      let { seq, hash } = tail;
      const push = (r) => { this.seal(r, ++seq, hash); hash = r.hash; out += serializeRecord(r) + '\n'; sealed.push(r); };
      if (tail.torn) {
        // Never truncate (the file may be append-only). Terminate the torn line and document it.
        if (!tail.endsWithNewline) out += '\n';
        push({ type: 'recovery', id: newId(), ts: new Date().toISOString(), src: 'sealbook', body: { torn: tail.torn, note: 'incomplete or corrupt line found at end of log (likely crash); kept as-is' } });
      }
      if (this.maxBytes && size >= this.maxBytes) {
        // close this segment and continue the same chain in a new file
        const next = segName(this.file, segNumber(this.cur) + 1);
        push({ type: 'segment.end', id: newId(), ts: new Date().toISOString(), src: 'sealbook', body: { file: path.basename(this.cur), next: path.basename(next), bytes: size } });
        fs.writeSync(this.fd, Buffer.from(out, 'utf8'));
        out = '';
        const prevFile = path.basename(this.cur);
        this.useSegment(next);
        if (this.protect && process.platform === 'darwin') spawnSync('chflags', ['uappnd', next]);
        if (this.protect && process.platform === 'win32') spawnSync('icacls', [next, '/deny', `${process.env.USERDOMAIN}\\${process.env.USERNAME}:(WD,DE)`]);
        size = 0;
        push({ type: 'segment.start', id: newId(), ts: new Date().toISOString(), src: 'sealbook', body: { file: path.basename(next), prev_file: prevFile, chain: this.chainId } });
      }
      if (this.signer && tail.kid !== this.signer.kid && !sealed.some((r) => r.type === 'key.announce')) {
        push({ type: 'key.announce', id: newId(), ts: new Date().toISOString(), src: 'sealbook', body: { alg: 'ed25519', pub: this.signer.pub, kid: this.signer.kid } });
      }
      for (const r of records) push(r);
      const buf = Buffer.from(out, 'utf8');
      fs.writeSync(this.fd, buf);
      this.dirty = true;
      const last = sealed[sealed.length - 1];
      this.cache = { size: size + buf.length, seq, hash, type: last.type, kid: last.kid, torn: null };
      const now = Date.now();
      if (this.fsyncMode === 'always' || (this.fsyncMode === 'interval' && now - this.lastFsync >= this.fsyncMs)) this.sync();
      return sealed;
    });
  }

  sync() {
    if (this.fd && this.dirty) { fs.fsyncSync(this.fd); this.dirty = false; this.lastFsync = Date.now(); }
  }

  head() {
    const t = readTail(segmentFiles(this.file).at(-1));
    return t ? { chain: this.chainId || readChainId(this.file), seq: t.seq, hash: t.hash } : null;
  }

  close() {
    if (this.fd) { try { this.sync(); } catch {} fs.closeSync(this.fd); this.fd = null; }
  }
}
