import fs from 'node:fs';
import path from 'node:path';

/** Delete stored large-payload blobs older than `days`. Records keep their raw_mac, so the chain stays valid. */
export function pruneBlobs(dir, days) {
  if (!days || days <= 0 || !fs.existsSync(dir)) return 0;
  const cutoff = Date.now() - days * 86400000;
  let n = 0;
  for (const f of fs.readdirSync(dir)) {
    const fp = path.join(dir, f);
    try { if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); n++; } } catch {}
  }
  return n;
}
