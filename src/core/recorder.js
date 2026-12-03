import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { ChainStore } from './store.js';
import { RecordBuilder } from './pipeline.js';
import { paths } from './config.js';
import { runQuery } from '../query/query.js';
import { pruneBlobs } from './blobs.js';
import { storeOptions } from './signing.js';

export const now = () => performance.timeOrigin + performance.now();

/**
 * Main-thread side of the recorder. `observe()` is O(1): it pushes the raw message text onto an
 * in-memory batch; a timer hands batches to a worker thread that parses, redacts, hashes and writes.
 * In 'sync' durability mode `observe()` returns a promise that resolves once the event is on disk (fsync).
 */
export class Recorder {
  constructor({ cfg, home, key }) {
    this.cfg = cfg;
    this.sync = cfg.durability === 'sync';
    this.flushMs = cfg.flush_ms;
    this.batch = [];
    this.timer = null;
    this.ackSeq = 0;
    this.acks = new Map();
    this.queries = new Map();
    this.qseq = 0;
    this.closed = false;
    this.worker = new Worker(new URL(import.meta.url), {
      workerData: { cfg, home, key: key.toString('hex') },
    });
    this.worker.unref();
    this.ready = new Promise((resolve, reject) => {
      this.worker.once('error', reject);
      this.worker.once('online', resolve);
    });
    this.worker.on('error', (e) => process.stderr.write(`sealbook: recorder error: ${e && e.stack || e}\n`));
    this.worker.on('message', (m) => {
      if (m.k === 'ack') { const r = this.acks.get(m.n); if (r) { this.acks.delete(m.n); r(); } }
      else if (m.k === 'qres') { const q = this.queries.get(m.qid); if (q) { this.queries.delete(m.qid); m.error ? q.reject(new Error(m.error)) : q.resolve(m.text); } }
      else if (m.k === 'log') process.stderr.write(`sealbook: ${m.text}\n`);
    });
  }

  observe(evt) {
    if (this.closed) return undefined;
    if (evt.t === undefined) evt.t = now();
    this.batch.push(evt);
    if (this.sync) {
      const n = ++this.ackSeq;
      const p = new Promise((r) => this.acks.set(n, r));
      this.flush(n);
      return p;
    }
    if (this.batch.length >= 256) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), this.flushMs);
    return undefined;
  }

  flush(ack) {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.batch.length) return;
    const events = this.batch;
    this.batch = [];
    this.worker.postMessage({ k: 'events', events, ack });
  }

  query(args, session) {
    this.flush();
    const qid = ++this.qseq;
    return new Promise((resolve, reject) => {
      this.queries.set(qid, { resolve, reject });
      this.worker.postMessage({ k: 'query', qid, args, session });
    });
  }

  async close(timeoutMs = 3000) {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    const done = new Promise((resolve) => {
      this.worker.on('message', (m) => { if (m.k === 'closed') resolve(); });
      this.worker.once('exit', resolve);
    });
    this.worker.postMessage({ k: 'close' });
    await Promise.race([done, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    await this.worker.terminate().catch(() => {});
  }
}

// ---------------- worker thread ----------------
if (!isMainThread && workerData && workerData.cfg) {
  const { cfg, home } = workerData;
  const key = Buffer.from(workerData.key, 'hex');
  const p = paths(home);
  const daemonSock = cfg.daemon && cfg.daemon.socket;
  const logFile = (cfg.daemon && cfg.daemon.log) || p.log;
  const store = daemonSock ? null : new ChainStore(p.log, storeOptions(cfg, home, {
    fsync: cfg.durability === 'sync' ? 'always' : 'interval',
    fsyncMs: cfg.fsync_ms,
  })).open();
  const builder = daemonSock ? null : new RecordBuilder({ cfg, key, home });
  let daemon = null;
  if (daemonSock) {
    const { DaemonClient } = await import('../daemon/client.js');
    daemon = new DaemonClient(daemonSock);
  }
  let chainTail = Promise.resolve();
  let fsyncTimer = null;
  const scheduleFsync = () => {
    if (!store || fsyncTimer || cfg.durability === 'sync') return;
    fsyncTimer = setTimeout(() => { fsyncTimer = null; try { store.sync(); } catch {} }, cfg.fsync_ms);
  };
  if (cfg.payload.store_blobs) { try { pruneBlobs(p.blobs, cfg.payload.blob_retention_days); } catch {} }

  parentPort.on('message', (m) => {
    try {
      if (m.k === 'events' && daemon) {
        // strong mode: the separate-account recorder builds, signs and writes; keep order with a promise chain
        chainTail = chainTail.then(() => daemon.send({ op: 'events', events: m.events, sync: Boolean(m.ack) && cfg.durability === 'sync' }))
          .catch((err) => parentPort.postMessage({ k: 'log', text: 'daemon unreachable, events lost: ' + err.message }))
          .then(() => { if (m.ack) parentPort.postMessage({ k: 'ack', n: m.ack }); });
      } else if (m.k === 'events') {
        const recs = [];
        for (const e of m.events) {
          try { for (const r of builder.build(e)) recs.push(r); } catch (err) {
            recs.push({ type: 'recorder.error', id: 'err-' + Date.now(), ts: new Date().toISOString(), src: 'sealbook', session: e.session, body: { message: String(err && err.message) } });
          }
        }
        store.append(recs);
        scheduleFsync();
        if (m.ack) parentPort.postMessage({ k: 'ack', n: m.ack });
      } else if (m.k === 'query') {
        // in strong mode, let pending events reach the daemon first
        chainTail.then(() => {
        try {
          const text = runQuery(logFile, m.args || {}, { session: m.session, cfg: cfg.query_tool });
          parentPort.postMessage({ k: 'qres', qid: m.qid, text });
        } catch (err) {
          parentPort.postMessage({ k: 'qres', qid: m.qid, error: String(err && err.message || err) });
        }
        });
      } else if (m.k === 'close') {
        if (store) store.close();
        chainTail.then(() => { if (daemon) daemon.close(); parentPort.postMessage({ k: 'closed' }); });
      }
    } catch (err) {
      parentPort.postMessage({ k: 'log', text: 'recorder failure: ' + (err && err.stack || err) });
      if (m.ack) parentPort.postMessage({ k: 'ack', n: m.ack });
    }
  });
}
