import fs from 'node:fs';

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) { Atomics.wait(sleepBuf, 0, 0, ms); }

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Cross-process mutex using O_EXCL lock files (portable, no native deps).
 * Holders are short-lived (one batch append), so a lock older than staleMs or held by a dead pid is broken.
 */
export function withFileLock(lockPath, fn, { timeoutMs = 10000, staleMs = 10000 } = {}) {
  const start = Date.now();
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      break;
    } catch (e) {
      // Windows reports a lock file that is being deleted by another process as EPERM/EACCES/EBUSY: just retry
      const transient = e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY';
      if (e.code !== 'EEXIST' && !transient) throw e;
      if (transient) {
        if (Date.now() - start > timeoutMs) throw new Error('sealbook: timed out waiting for log lock ' + lockPath);
        sleepMs(1 + Math.floor(Math.random() * 3));
        continue;
      }
      try {
        const st = fs.statSync(lockPath);
        const pid = Number(fs.readFileSync(lockPath, 'utf8')) || 0;
        if (Date.now() - st.mtimeMs > staleMs || (pid && !pidAlive(pid))) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch { /* lock vanished between calls: retry */ }
      if (Date.now() - start > timeoutMs) throw new Error('sealbook: timed out waiting for log lock ' + lockPath);
      sleepMs(1 + Math.floor(Math.random() * 3));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}
