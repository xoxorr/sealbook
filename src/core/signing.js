import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createExclusive } from './config.js';

export const kidOf = (pubB64) => createHash('sha256').update(Buffer.from(pubB64, 'base64')).digest('hex').slice(0, 16);

/** Create an Ed25519 signing key pair (sign.key 0600, sign.pub). Never overwrites an existing key. */
export function keygen(home) {
  const keyFile = path.join(home, 'sign.key');
  const pubFile = path.join(home, 'sign.pub');
  if (fs.existsSync(keyFile)) throw new Error('서명 키가 이미 있다: ' + keyFile);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  createExclusive(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), 0o600);
  createExclusive(pubFile, pub + '\n', 0o644);
  return { pub, kid: kidOf(pub), keyFile, pubFile };
}

/** Load the signer for writers, or null when signing is off or the key is not readable by this process. */
export function loadSigner(cfg, home) {
  const s = cfg.sign || {};
  if (!s.enabled) return null;
  const keyFile = s.key || path.join(home, 'sign.key');
  let pem;
  try { pem = fs.readFileSync(keyFile, 'utf8'); } catch { return null; }
  const key = createPrivateKey(pem);
  const pub = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  return { key, pub, kid: kidOf(pub) };
}

/** Read pinned public keys from files or literal base64 strings. */
export function readPubkeys(list) {
  return (list || []).map((x) => (fs.existsSync(x) ? fs.readFileSync(x, 'utf8').trim() : String(x).trim()));
}

/** ChainStore options for a writer process, from the config. */
export function storeOptions(cfg, home, extra = {}) {
  return { rotate: cfg.rotate, protect: Boolean(cfg.protect && cfg.protect.auto), signer: loadSigner(cfg, home), ...extra };
}
