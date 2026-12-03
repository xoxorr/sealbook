import fs from 'node:fs';
import path from 'node:path';

// Recursive copy/remove built from single-file calls.
// Node 24/25 on Windows crash the whole process (0xC0000409) in fs.cpSync / recursive fs.rmSync
// when the path contains Korean characters (e.g. C:\Users\홍길동), so SealBook never uses those two.

export function removeTree(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(p)) removeTree(path.join(p, name));
    fs.rmdirSync(p);
  } else {
    try { fs.unlinkSync(p); } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      fs.chmodSync(p, 0o666); // read-only files on Windows
      fs.unlinkSync(p);
    }
  }
}

export function copyTree(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dst, name));
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (st.mode & 0o111) { try { fs.chmodSync(dst, st.mode & 0o777); } catch {} }
  }
}
