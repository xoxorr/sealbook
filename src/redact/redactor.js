import { createHmac } from 'node:crypto';
import { BUILTIN_RULES, SECRET_KEY_RE } from './rules.js';

/**
 * Redacts personal data and secrets BEFORE anything is written.
 * A masked value becomes "[REDACTED:<rule>:<10 hex>]" where the hex is HMAC-SHA256(local key, rule|normalized value):
 * equal values link across the log, the original cannot be recovered without brute force + the local key.
 */
export class Redactor {
  constructor(cfg = {}, key) {
    this.enabled = cfg.enabled !== false;
    this.key = key;
    this.allow = new Set((cfg.allow || []).map((s) => s.toLowerCase()));
    this.secretKeys = cfg.secret_keys !== false;
    const ruleCfg = cfg.rules || {};
    this.rules = [];
    for (const r of BUILTIN_RULES) {
      const c = ruleCfg[r.id];
      const on = c === undefined ? r.defaultOn : c !== false;
      if (!on) continue;
      const opts = typeof c === 'string' ? { mode: c } : typeof c === 'object' && c ? c : {};
      this.rules.push({ ...r, re: new RegExp(r.re.source, r.re.flags.includes('d') ? r.re.flags : r.re.flags + 'd'), opts });
    }
    for (const c of cfg.custom || []) {
      if (!c || !c.name || !c.pattern) continue;
      const flags = [...new Set(((c.flags || '') + 'gd').split(''))].join('');
      this.rules.push({ id: c.name, label: c.label || c.name, re: new RegExp(c.pattern, flags), group: c.group, opts: {} });
    }
  }

  token(ruleId, value, normalize) {
    const norm = normalize ? normalize(value) : value;
    const h = createHmac('sha256', this.key).update(ruleId.replace(/^kr_frn$/, 'kr_rrn') + '\u0000' + norm).digest('hex').slice(0, 10);
    return `[REDACTED:${ruleId}:${h}]`;
  }

  /** Redact one string. Adds per-rule counts into `counts`. */
  redactString(text, counts) {
    if (!this.enabled || typeof text !== 'string' || text.length < 4) return text;
    let out = text;
    for (const r of this.rules) {
      const re = r.re;
      re.lastIndex = 0;
      let m = re.exec(out);
      if (!m) continue;
      let res = '';
      let last = 0;
      const spans = out.includes('[REDACTED:') ? [...out.matchAll(/\[REDACTED:[^\]]*\]/g)].map((t) => [t.index, t.index + t[0].length]) : null;
      while (m) {
        if (m[0] === '') { re.lastIndex++; m = re.exec(out); continue; }
        const ok = !r.validate || r.validate(m, out, r.opts);
        const target = r.group ? m[r.group] : m[0];
        const inside = spans && spans.some(([a, b]) => m.index < b && m.index + m[0].length > a);
        if (ok && !inside && target && !target.startsWith('[REDACTED:') && !this.allow.has(target.toLowerCase())) {
          const start = r.group ? m.indices[r.group][0] : m.index;
          res += out.slice(last, start) + this.token(r.id, target, r.normalize);
          last = start + target.length;
          counts[r.id] = (counts[r.id] || 0) + 1;
        }
        m = re.exec(out);
      }
      if (last) out = res + out.slice(last);
    }
    return out;
  }

  /** Deep-redact a JSON value. Returns { value, counts }. Never mutates the input. */
  redactValue(value, counts = {}) {
    const walk = (v, key) => {
      if (typeof v === 'string') {
        if (this.enabled && this.secretKeys && key && SECRET_KEY_RE.test(key) && v.length && !v.startsWith('[REDACTED:')) {
          counts.secret_field = (counts.secret_field || 0) + 1;
          return this.token('secret_field', v);
        }
        return this.redactString(v, counts);
      }
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v)) o[k] = walk(v[k], k);
        return o;
      }
      return v;
    };
    return { value: this.enabled ? walk(value) : value, counts };
  }
}
