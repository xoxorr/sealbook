import fs from 'node:fs';
import path from 'node:path';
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
        return { size, seq: rec.seq, hash: rec.hash, torn: trailing, endsWithNewline: !trailing };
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
  let pos = 0; let seq = -1; let hash = null; let validEnd = 0;
  while (pos < size) {
    let nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    try {
      const rec = JSON.parse(buf.subarray(pos, nl).toString('utf8'));
      if (typeof rec.seq === 'number' && typeof rec.hash === 'string') { seq = rec.seq; hash = rec.hash; validEnd = nl + 1; }
    } catch {}
    pos = nl + 1;
  }
  const endsWithNewline = buf[size - 1] === 0x0a;
  return { size, seq, hash, torn: validEnd < size ? tornInfo(buf.subarray(validEnd), validEnd) : null, endsWithNewline };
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

/**
 * Append-only, hash-chained JSONL store. Safe for several writer processes:
 * every batch is appended under a lock file after re-reading the tail.
 */
export class ChainStore {
  constructor(file, { fsync = 'interval', fsyncMs = 1000 } = {}) {
    this.file = file;
    this.lockFile = file + '.lock';
    this.fsyncMode = fsync; // 'always' | 'interval' | 'never'
    this.fsyncMs = fsyncMs;
    this.cache = null; // { size, seq, hash }
    this.fd = null;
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
    this.fd = fs.openSync(this.file, 'a');
    this.chainId = readChainId(this.file);
    return this;
  }

  /** Seal and append records (objects without seq/prev/hash). Returns the sealed records. */
  append(records) {
    if (!records.length) return [];
    if (!this.fd) this.open();
    return withFileLock(this.lockFile, () => {
      const size = fs.fstatSync(this.fd).size;
      let tail = this.cache && this.cache.size === size ? this.cache : readTail(this.file);
      let out = '';
      const sealed = [];
      let { seq, hash } = tail;
      if (tail.torn) {
        // Never truncate (the file may be append-only). Terminate the torn line and document it.
        if (!tail.endsWithNewline) out += '\n';
        const rec = {
          v: SCHEMA_VERSION, type: 'recovery', id: newId(), ts: new Date().toISOString(), src: 'sealbook',
          body: { torn: tail.torn, note: 'incomplete or corrupt line found at end of log (likely crash); kept as-is' },
        };
        rec.seq = seq + 1; rec.prev = hash; rec.hash = hashRecord(rec);
        seq = rec.seq; hash = rec.hash;
        out += serializeRecord(rec) + '\n';
        sealed.push(rec);
      }
      for (const r of records) {
        r.v = SCHEMA_VERSION;
        r.seq = ++seq;
        r.prev = hash;
        delete r.hash;
        r.hash = hashRecord(r);
        hash = r.hash;
        out += serializeRecord(r) + '\n';
        sealed.push(r);
      }
      const buf = Buffer.from(out, 'utf8');
      fs.writeSync(this.fd, buf);
      this.dirty = true;
      this.cache = { size: size + buf.length, seq, hash, torn: null };
      const now = Date.now();
      if (this.fsyncMode === 'always' || (this.fsyncMode === 'interval' && now - this.lastFsync >= this.fsyncMs)) this.sync();
      return sealed;
    });
  }

  sync() {
    if (this.fd && this.dirty) { fs.fsyncSync(this.fd); this.dirty = false; this.lastFsync = Date.now(); }
  }

  head() {
    const t = readTail(this.file);
    return t ? { chain: this.chainId || readChainId(this.file), seq: t.seq, hash: t.hash } : null;
  }

  close() {
    if (this.fd) { try { this.sync(); } catch {} fs.closeSync(this.fd); this.fd = null; }
  }
}
