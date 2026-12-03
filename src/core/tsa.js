import { createHash, randomBytes, verify as cryptoVerify, X509Certificate } from 'node:crypto';
import { seq, octets, nul, bool, int, oid, parse, oidString, intHex, genTime } from './asn1.js';

// RFC 3161 Time-Stamp Protocol client. Only the anchor hash (32 bytes) is sent to the TSA — never log content.

const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_TSTINFO = '1.2.840.113549.1.9.16.1.4';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const DIGESTS = { '2.16.840.1.101.3.4.2.1': 'sha256', '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512', '1.3.14.3.2.26': 'sha1' };

/** TimeStampReq for a SHA-256 digest (hex), with a random nonce and certReq=true. */
export function buildRequest(hashHex, nonce = randomBytes(8)) {
  const der = seq(
    int(1),
    seq(seq(oid(OID_SHA256), nul()), octets(Buffer.from(hashHex, 'hex'))),
    int(nonce),
    bool(true),
  );
  return { der, nonce: nonce.toString('hex').replace(/^0+(?=.)/, '') };
}

/** Parse a TimeStampResp (or a bare TimeStampToken). Returns status, TSTInfo fields and the raw token. */
export function parseResponse(buf) {
  const top = parse(buf);
  let tokenNode;
  let status = 0;
  if (top.children[0] && top.children[0].tag === 0x30 && top.children[0].children && top.children[0].children[0].tag === 0x02) {
    status = parseInt(intHex(top.children[0].children[0]) || '0', 16);
    tokenNode = top.children[1];
  } else tokenNode = top;
  if (status > 1 || !tokenNode) return { status, granted: false };
  const ci = tokenNode.children;
  if (oidString(ci[0]) !== OID_SIGNED_DATA) throw new Error('time-stamp token is not CMS SignedData');
  const sd = ci[1].children[0].children; // [0] EXPLICIT SignedData
  const encap = sd[2].children;
  if (oidString(encap[0]) !== OID_TSTINFO) throw new Error('not a TSTInfo');
  const eContent = encap[1].children[0].value; // [0] EXPLICIT OCTET STRING
  const tst = parse(eContent).children;
  const imprint = tst[2].children;
  const out = {
    status, granted: true,
    token: tokenNode.raw,
    tstInfo: eContent,
    policy: oidString(tst[1]),
    hashAlg: oidString(imprint[0].children[0]),
    hashedMessage: imprint[1].value.toString('hex'),
    serial: intHex(tst[3]),
    genTime: genTime(tst[4]),
    nonce: null,
  };
  for (const n of tst.slice(5)) if (n.tag === 0x02) out.nonce = intHex(n);
  // certificates [0] IMPLICIT and signerInfos SET (last element)
  let idx = 3;
  out.certs = [];
  if (sd[idx] && sd[idx].tag === 0xa0) { out.certs = sd[idx].children.map((c) => c.raw); idx++; }
  if (sd[idx] && sd[idx].tag === 0xa1) idx++;
  out.signerInfo = sd[sd.length - 1].children[0];
  return out;
}

/**
 * Check a receipt: imprint matches the anchor hash, nonce matches, the CMS signature verifies with the
 * TSA certificate inside the token, and (when a CA certificate is given) that certificate chains to it.
 */
export function verifyReceipt(parsed, { hashHex, nonce, caPem } = {}) {
  const res = { ok: false, genTime: parsed.genTime, checks: {} };
  res.checks.imprint = parsed.hashAlg === OID_SHA256 && parsed.hashedMessage === hashHex;
  // compare as numbers: DER may add or drop a leading zero byte
  const nz = (h) => String(h || '').toLowerCase().replace(/^0+/, '') || '0';
  res.checks.nonce = nonce ? nz(parsed.nonce) === nz(nonce) : null;
  const si = parsed.signerInfo.children;
  const digestAlg = DIGESTS[oidString(si[2].children[0])] || 'sha256';
  const signedAttrs = si.find((c) => c.tag === 0xa0);
  const sigNode = si.find((c, i) => c.tag === 0x04 && i > 2);
  let digestOk = false;
  if (signedAttrs) {
    for (const attr of signedAttrs.children) {
      if (oidString(attr.children[0]) === OID_MESSAGE_DIGEST) {
        digestOk = attr.children[1].children[0].value.equals(createHash(digestAlg).update(parsed.tstInfo).digest());
      }
    }
  }
  res.checks.messageDigest = digestOk;
  const toSign = signedAttrs ? Buffer.concat([Buffer.from([0x31]), signedAttrs.raw.subarray(1)]) : parsed.tstInfo;
  let sigOk = false; let cert = null;
  for (const c of parsed.certs) {
    try {
      const x = new X509Certificate(c);
      if (cryptoVerify(digestAlg, toSign, x.publicKey, sigNode.value)) { sigOk = true; cert = x; break; }
    } catch {}
  }
  res.checks.signature = sigOk;
  if (cert) {
    res.tsa = cert.subject.replace(/\n/g, ', ');
    res.checks.timeStampingEKU = (cert.keyUsage || []).includes('1.3.6.1.5.5.7.3.8');
  }
  if (caPem && cert) {
    try { res.checks.chain = cert.verify(new X509Certificate(caPem).publicKey); } catch { res.checks.chain = false; }
  }
  res.ok = res.checks.imprint && res.checks.nonce !== false && digestOk && sigOk && res.checks.chain !== false;
  return res;
}

/** Send the request to a TSA over HTTP(S). */
export async function requestTimestamp(url, hashHex) {
  const { der, nonce } = buildRequest(hashHex);
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/timestamp-query', accept: 'application/timestamp-reply' }, body: der });
  if (!r.ok) throw new Error(`TSA HTTP ${r.status}`);
  const resp = Buffer.from(await r.arrayBuffer());
  const parsed = parseResponse(resp);
  if (!parsed.granted) throw new Error(`TSA refused (status ${parsed.status})`);
  const v = verifyReceipt(parsed, { hashHex, nonce });
  if (!v.checks.imprint || v.checks.nonce === false) throw new Error('TSA reply does not match the request');
  return { url, genTime: parsed.genTime, serial: parsed.serial, nonce, tsr: resp.toString('base64'), verified: v };
}
