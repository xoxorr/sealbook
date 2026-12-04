import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalize } from './canonical.js';

export const SCHEMA_VERSION = 1;
export const SCHEMA_ID = 'https://sealbook.dev/schema/record-v1.json';
export const GENESIS_PREV = '0'.repeat(64);
// single source of truth: package.json
export const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Hash of a record = SHA-256 over the JCS canonical form of the record without its `hash` and `sig` fields. */
export function hashRecord(rec) {
  const { hash, sig, ...rest } = rec; // sig signs the hash, so it cannot be part of it
  return sha256Hex(canonicalize(rest));
}

/** Serialize a sealed record to its on-disk line (canonical JSON, no trailing newline). */
export function serializeRecord(rec) {
  return canonicalize(rec);
}

let idCounter = 0;
const idPrefix = randomBytes(4).toString('hex');
/** Short, unique-enough record id: time (base36) + process prefix + counter. */
export function newId() {
  idCounter = (idCounter + 1) % 0xffffff;
  return Date.now().toString(36) + '-' + idPrefix + idCounter.toString(36);
}

export function newChainId() {
  return 'sb-' + randomBytes(8).toString('hex');
}

export function genesisRecord(chainId) {
  return {
    v: SCHEMA_VERSION,
    type: 'genesis',
    id: newId(),
    ts: new Date().toISOString(),
    src: 'sealbook',
    body: { chain: chainId, hash_alg: 'sha256', canon: 'jcs-rfc8785', tool: 'sealbook ' + VERSION, schema: SCHEMA_ID },
  };
}
