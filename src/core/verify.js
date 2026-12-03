import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey, createHash, verify as edVerify } from 'node:crypto';
import { GENESIS_PREV, hashRecord, sha256Hex } from './record.js';
import { canonicalize } from './canonical.js';
import { iterLines } from './reader.js';

/**
 * Verify a sealbook chain file.
 * Detects: edited records (hash mismatch), deleted records (seq gap), reordered/inserted records
 * (seq goes backwards or prev link broken), non-canonical rewrites, and torn tails.
 * With anchors, also detects whole-file rewrites made after the anchor was exported.
 */
export function verifyChain(file, { anchors = [], maxIssues = 50, pubkeys = null } = {}) {
  const res = {
    ok: true, file, records: 0, chain: null, first_ts: null, last_ts: null,
    head: null, issues: [], warnings: [], anchors: [], segments: 0,
    signing: { keys: [], signed: 0, unsigned_after_key: 0 },
  };
  let activeKey = null; let activeKid = null; let curFile = null; let prevRec = null;
  const pinned = pubkeys ? new Set(pubkeys) : null;
  if (!fs.existsSync(file)) {
    res.ok = false;
    res.issues.push({ kind: 'missing', message: '기록 파일이 없다' });
    return res;
  }
  const anchorBySeq = new Map();
  for (const a of anchors) anchorBySeq.set(a.seq, { ...a, matched: false });

  let expectSeq = 0;
  let prevHash = GENESIS_PREV;
  let lineNo = 0;
  let pendingBad = []; // raw invalid lines awaiting a recovery record
  const issue = (kind, message, extra = {}) => {
    res.ok = false;
    if (res.issues.length < maxIssues) res.issues.push({ kind, line: lineNo, message, ...extra });
  };

  for (const { line, terminated, file: segFile } of iterLines(file)) {
    if (segFile !== curFile) {
      res.segments++;
      if (curFile !== null && prevRec && !(prevRec.type === 'segment.end' && prevRec.body && prevRec.body.next === path.basename(segFile))) {
        res.warnings.push({ kind: 'segment', message: `${path.basename(segFile)} 앞 구간이 정상적으로 닫히지 않았다` });
      }
      curFile = segFile;
      lineNo = 0;
    }
    lineNo++;
    let rec;
    try { rec = JSON.parse(line.toString('utf8')); } catch { rec = null; }
    if (!rec || typeof rec !== 'object' || typeof rec.seq !== 'number') {
      pendingBad.push({ line: Buffer.from(line), lineNo, terminated });
      continue;
    }
    if (pendingBad.length) {
      const region = Buffer.concat(pendingBad.flatMap((b, i) => (i ? [Buffer.from('\n'), b.line] : [b.line])));
      const t = rec.type === 'recovery' && rec.body && rec.body.torn;
      if (t && t.sha256 === sha256Hex(region) && t.bytes === region.length) {
        res.warnings.push({ kind: 'torn-tail-recovered', line: pendingBad[0].lineNo, message: `비정상 종료로 끊긴 기록 ${region.length}바이트를 다음 기록(#${rec.seq})이 복구 표시했다` });
      } else {
        const cur = lineNo;
        for (const b of pendingBad) { lineNo = b.lineNo; issue('unparseable', '읽을 수 없는 줄 (내용 훼손 또는 끼워 넣기)'); }
        lineNo = cur;
      }
      pendingBad = [];
    }
    res.records++;
    if (rec.seq === 0) {
      if (rec.type !== 'genesis') issue('genesis', '첫 기록이 genesis가 아니다');
      res.chain = rec.body && rec.body.chain;
    }
    const want = hashRecord(rec);
    if (rec.hash !== want) issue('modified', `#${rec.seq} 내용이 바뀌었다 (해시 불일치)`, { seq: rec.seq });
    else if (canonicalize(rec) !== line.toString('utf8')) res.warnings.push({ kind: 'noncanonical', line: lineNo, message: `#${rec.seq} 줄 형식이 표준형이 아니다 (내용은 해시와 일치)` });
    if (rec.seq !== expectSeq) {
      if (rec.seq > expectSeq) issue('deleted', `#${expectSeq}~#${rec.seq - 1} 기록이 빠졌다 (삭제 의심)`, { seq: rec.seq });
      else issue('reordered', `#${rec.seq}가 순서에 맞지 않는다 (순서 바꿈 또는 끼워 넣기, 기대 #${expectSeq})`, { seq: rec.seq });
    } else if (rec.prev !== prevHash) {
      issue('broken-link', `#${rec.seq}의 앞 기록 해시가 맞지 않는다 (앞 기록 변경·교체 의심)`, { seq: rec.seq });
    }
    // signatures
    if (rec.type === 'key.announce' && rec.body && rec.body.pub) {
      try {
        const k = createPublicKey({ key: Buffer.from(rec.body.pub, 'base64'), format: 'der', type: 'spki' });
        const kid = createHash('sha256').update(Buffer.from(rec.body.pub, 'base64')).digest('hex').slice(0, 16);
        if (kid !== rec.body.kid) issue('signature', `#${rec.seq} 서명 키 ID가 공개 키와 맞지 않는다`, { seq: rec.seq });
        if (pinned && !pinned.has(rec.body.pub)) issue('untrusted-key', `#${rec.seq} 고정해 둔 공개 키가 아닌 키로 바뀌었다 (위조 의심)`, { seq: rec.seq });
        if (activeKid && activeKid !== kid) res.warnings.push({ kind: 'key-change', message: `#${rec.seq}에서 서명 키가 바뀌었다 (${activeKid} → ${kid})` });
        activeKey = k; activeKid = kid;
        res.signing.keys.push({ kid, seq: rec.seq });
      } catch { issue('signature', `#${rec.seq} 공개 키를 읽을 수 없다`, { seq: rec.seq }); }
    }
    if (activeKey) {
      if (!rec.sig) { res.signing.unsigned_after_key++; issue('unsigned', `#${rec.seq} 서명이 없다 (키를 가진 기록기가 쓰지 않은 기록, 덧붙이기 위조 의심)`, { seq: rec.seq }); }
      else if (rec.kid !== activeKid) issue('signature', `#${rec.seq} 현재 서명 키가 아닌 키로 서명됐다`, { seq: rec.seq });
      else {
        let ok = false;
        try { ok = edVerify(null, Buffer.from(rec.hash, 'hex'), activeKey, Buffer.from(rec.sig, 'base64')); } catch {}
        if (ok) res.signing.signed++; else issue('bad-signature', `#${rec.seq} 서명이 맞지 않는다`, { seq: rec.seq });
      }
    } else if (pinned && rec.seq > 0 && rec.type !== 'genesis') {
      // a pinned key is expected but no announce yet: tolerated only for records before signing started
    }
    prevRec = rec;
    const a = anchorBySeq.get(rec.seq);
    if (a && (!a.chain || a.chain === res.chain)) {
      a.matched = true;
      a.ok = a.hash === rec.hash;
      if (!a.ok) issue('anchor-mismatch', `앵커(#${rec.seq})의 해시와 지금 기록의 해시가 다르다 (파일 통째 재작성 의심)`, { seq: rec.seq });
    }
    if (!res.first_ts && rec.ts) res.first_ts = rec.ts;
    if (rec.ts) res.last_ts = rec.ts;
    expectSeq = rec.seq + 1;
    prevHash = rec.hash;
    res.head = { chain: res.chain, seq: rec.seq, hash: rec.hash };
  }
  if (pendingBad.length) {
    const unterminatedOnlyLast = pendingBad.length === 1 && !pendingBad[0].terminated;
    if (unterminatedOnlyLast) res.warnings.push({ kind: 'torn-tail', line: pendingBad[0].lineNo, message: '마지막 줄이 끊겨 있다 (비정상 종료 직후로 보임, 다음 기록 때 복구 표시됨)' });
    else for (const b of pendingBad) { lineNo = b.lineNo; issue('unparseable', '읽을 수 없는 줄'); }
  }
  for (const a of anchorBySeq.values()) {
    if (a.chain && res.chain && a.chain !== res.chain) {
      res.ok = false;
      res.issues.push({ kind: 'anchor-chain', message: `앵커의 체인 ID(${a.chain})가 기록의 체인 ID(${res.chain})와 다르다 (파일 교체 의심)` });
      res.anchors.push({ seq: a.seq, ok: false });
    } else if (!a.matched) {
      res.ok = false;
      res.issues.push({ kind: 'anchor-missing', message: `앵커가 가리키는 #${a.seq} 기록이 없다 (잘라내기·재작성 의심)` });
      res.anchors.push({ seq: a.seq, ok: false });
    } else res.anchors.push({ seq: a.seq, ok: a.ok });
  }
  return res;
}
