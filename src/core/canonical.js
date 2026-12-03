// RFC 8785 (JSON Canonicalization Scheme) for the value space sealbook records use.
// ECMAScript JSON.stringify already serializes strings and numbers the way JCS requires,
// and Array.prototype.sort() with no comparator orders keys by UTF-16 code units.
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('non-finite number cannot be canonicalized');
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return 'null';
    if (typeof value === 'bigint') throw new TypeError('bigint cannot be canonicalized');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i) out += ',';
      out += canonicalize(value[i]);
    }
    return out + ']';
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  let out = '{';
  for (let i = 0; i < keys.length; i++) {
    if (i) out += ',';
    out += JSON.stringify(keys[i]) + ':' + canonicalize(value[keys[i]]);
  }
  return out + '}';
}
