/**
 * Notary (external trusted timestamp) extension point. Off by default: sealbook never sends anything out
 * unless a user explicitly configures a notary. A notary receives ONLY the anchor hash, never log content.
 *
 * Interface:
 *   { name: string, async stamp(anchor) -> { type, token, ts } , async check(anchor, receipt) -> boolean }
 *
 * Planned implementations (not shipped in v0.1): RFC 3161 Time-Stamp Protocol client, OpenTimestamps.
 */
const registry = new Map();

registry.set('none', {
  name: 'none',
  async stamp() { throw new Error('외부 시각 인증(notary)이 꺼져 있다. config.json의 "notary"를 설정해야 한다.'); },
  async check() { return false; },
});

registry.set('rfc3161', {
  name: 'rfc3161',
  async stamp(anchor, cfg = {}) {
    if (!cfg.url) throw new Error('notary.url (TSA 주소)이 필요하다');
    const { requestTimestamp } = await import('./tsa.js');
    return requestTimestamp(cfg.url, anchor.hash);
  },
  async check(anchor, receipt, cfg = {}) {
    const { parseResponse, verifyReceipt } = await import('./tsa.js');
    return verifyReceipt(parseResponse(Buffer.from(receipt.tsr, 'base64')), { hashHex: anchor.hash, nonce: receipt.nonce, caPem: cfg.caPem });
  },
});

export function registerNotary(impl) { registry.set(impl.name, impl); }
export function getNotary(cfg = { type: 'none' }) {
  const n = registry.get(cfg.type || 'none');
  if (!n) throw new Error('알 수 없는 notary: ' + cfg.type);
  return n;
}
