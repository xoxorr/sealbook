import net from 'node:net';

/** Persistent line-protocol client for the separate-account recorder (see daemon.js). */
export class DaemonClient {
  constructor(socket) {
    this.socket = socket;
    this.conn = null;
    this.waiters = [];
    this.buf = '';
  }

  connect() {
    if (this.conn && !this.conn.destroyed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const c = net.createConnection(this.socket);
      c.setEncoding('utf8');
      c.once('connect', () => { this.conn = c; resolve(); });
      c.once('error', (e) => { if (this.conn !== c) reject(e); });
      c.on('data', (d) => {
        this.buf += d;
        let nl;
        while ((nl = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
          const w = this.waiters.shift();
          if (w) { try { w.resolve(JSON.parse(line)); } catch (e) { w.reject(e); } }
        }
      });
      c.on('close', () => { for (const w of this.waiters.splice(0)) w.reject(new Error('sealbook daemon connection closed')); this.conn = null; });
      c.on('error', () => {});
    });
  }

  async send(msg) {
    await this.connect();
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.conn.write(JSON.stringify(msg) + '\n');
    });
  }

  close() { if (this.conn) this.conn.end(); }
}

/** One-shot request (hook processes). */
export async function daemonRequest(socket, msg) {
  const c = new DaemonClient(socket);
  try { return await c.send(msg); } finally { c.close(); }
}
