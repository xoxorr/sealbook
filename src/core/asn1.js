// Minimal DER (ITU-T X.690) encoder/decoder: just what RFC 3161 time-stamp requests/responses need.

export function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
export const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), encLen(body.length), body]);
export const seq = (...items) => tlv(0x30, Buffer.concat(items));
export const octets = (b) => tlv(0x04, b);
export const nul = () => Buffer.from([0x05, 0x00]);
export const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
export function int(v) {
  let b = Buffer.isBuffer(v) ? v : Buffer.from(v.toString(16).padStart(2, '0').replace(/^(.(..)*)$/, '0$1'), 'hex');
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
export function oid(str) {
  const parts = str.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = p >>> 7;
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

/** Parse one DER element at `pos`. Returns { tag, cls, constructed, num, start, hstart, end, value, children? }. */
export function parse(buf, pos = 0) {
  const hstart = pos;
  const tag = buf[pos++];
  let len = buf[pos++];
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error('unsupported DER length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos++];
  }
  const start = pos;
  const end = start + len;
  if (end > buf.length) throw new Error('truncated DER');
  const node = { tag, cls: tag >> 6, constructed: Boolean(tag & 0x20), num: tag & 0x1f, hstart, start, end, value: buf.subarray(start, end), raw: buf.subarray(hstart, end) };
  if (node.constructed) {
    node.children = [];
    let p = start;
    while (p < end) { const c = parse(buf, p); node.children.push(c); p = c.end; }
  }
  return node;
}

export function oidString(node) {
  const b = node.value;
  const out = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) { out.push(v); v = 0; }
  }
  return out.join('.');
}
export const intHex = (node) => node.value.toString('hex').replace(/^00(?=[89a-f])/, '');
export function genTime(node) {
  // GeneralizedTime YYYYMMDDHHMMSS[.fff]Z
  const s = node.value.toString('ascii');
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/.exec(s);
  if (!m) return s;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] || ''}Z`;
}
