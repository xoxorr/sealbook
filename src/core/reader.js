import fs from 'node:fs';
import path from 'node:path';
import { segmentFiles } from './store.js';

/** A chain's base file (chain.jsonl) stands for all of its segments; any other file is read alone. */
export function filesOf(file) {
  return path.basename(file) === 'chain.jsonl' ? segmentFiles(file) : [file];
}

const CHUNK = 1024 * 1024;

/** Iterate raw lines (Buffer without '\n') of a chain (all segments) front to back, with file and byte offsets. */
export function* iterLines(file) {
  for (const f of filesOf(file)) for (const l of iterFileLines(f)) yield { ...l, file: f };
}

function* iterFileLines(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  try {
    let carry = Buffer.alloc(0);
    let fileOffset = 0; // offset of carry[0]
    const chunk = Buffer.alloc(CHUNK);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK, null);
      if (n === 0) break;
      let buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, start);
        if (nl < 0) break;
        yield { line: buf.subarray(start, nl), offset: fileOffset + start, terminated: true };
        start = nl + 1;
      }
      fileOffset += start;
      carry = Buffer.from(buf.subarray(start));
    }
    if (carry.length) yield { line: carry, offset: fileOffset, terminated: false };
  } finally { fs.closeSync(fd); }
}

/** Iterate parsed records front to back. Invalid lines are skipped. */
export function* iterRecords(file) {
  for (const { line } of iterLines(file)) {
    try { yield JSON.parse(line.toString('utf8')); } catch {}
  }
}

/** Iterate raw line strings back to front (newest first) across all segments. */
export function* iterLinesReverse(file) {
  for (const f of filesOf(file).reverse()) yield* iterFileLinesReverse(f);
}

function* iterFileLinesReverse(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  try {
    let pos = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const chunk = Buffer.alloc(len);
      fs.readSync(fd, chunk, 0, len, pos);
      let buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let end = buf.length;
      for (;;) {
        const nl = buf.lastIndexOf(0x0a, end - 1);
        if (nl < 0 || end === 0) break;
        if (nl + 1 < end) {
          yield buf.subarray(nl + 1, end).toString('utf8');
        }
        end = nl;
      }
      carry = Buffer.from(buf.subarray(0, end));
    }
    if (carry.length) yield carry.toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** Iterate parsed records back to front (newest first). */
export function* iterRecordsReverse(file) {
  for (const line of iterLinesReverse(file)) {
    try { yield JSON.parse(line); } catch {}
  }
}
