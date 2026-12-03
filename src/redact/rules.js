// Built-in redaction rules. Korean formats are first-class: each one is validated with its
// official check-digit / structure rule where one exists, to keep false positives low.
//
// Rule shape:
//   { id, label, re (global RegExp), group?: capture index to mask (default: whole match),
//     validate?(m, text) -> boolean, normalize?(value) -> string (used for HMAC linking),
//     defaultOn: boolean }

const NB = '(?<![A-Za-z0-9])'; // not preceded by an ASCII letter/digit
const NA = '(?![A-Za-z0-9])'; // not followed by an ASCII letter/digit
const digits = (s) => s.replace(/\D/g, '');

function keywordBefore(text, index, re, window = 24) {
  return re.test(text.slice(Math.max(0, index - window), index));
}

// ---------- 주민등록번호 / 외국인등록번호 ----------
function validDate(yy, mm, dd, g) {
  const century = { 1: 1900, 2: 1900, 5: 1900, 6: 1900, 3: 2000, 4: 2000, 7: 2000, 8: 2000, 9: 1800, 0: 1800 }[g];
  if (century === undefined) return false;
  const y = century + yy;
  if (mm < 1 || mm > 12 || dd < 1) return false;
  const mdays = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return dd <= mdays[mm - 1];
}
const RRN_W = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
function rrnSum(d) { let s = 0; for (let i = 0; i < 12; i++) s += Number(d[i]) * RRN_W[i]; return s; }
export function rrnChecksumOk(d) { return (11 - (rrnSum(d) % 11)) % 10 === Number(d[12]); }
export function frnChecksumOk(d) { return (13 - (rrnSum(d) % 11)) % 10 === Number(d[12]); }

const RRN_KEYWORDS = /(주민|등록번호|생년월일|RRN|resident|외국인)/i;
const ID13_RE = new RegExp(`${NB}(\\d{6})(\\s?-\\s?)?([0-9])(\\d{6})${NA}`, 'g');

function id13(kind) {
  // kind: 'rrn' (gender digit 1-4, 9, 0) | 'frn' (5-8)
  return (m, text, opts = {}) => {
    const d = m[1] + m[3] + m[4];
    const g = Number(m[3]);
    const isFrn = g >= 5 && g <= 8;
    if ((kind === 'frn') !== isFrn) return false;
    if (!validDate(Number(d.slice(0, 2)), Number(d.slice(2, 4)), Number(d.slice(4, 6)), g)) return false;
    if (opts.mode === 'aggressive') return true;
    const hyphen = Boolean(m[2]);
    const sumOk = kind === 'frn' ? frnChecksumOk(d) : rrnChecksumOk(d);
    // Since Oct 2020 new RRNs no longer carry a valid check digit, so a hyphenated
    // "YYMMDD-GNNNNNN" with a real date is masked even without a valid checksum.
    return hyphen || sumOk || keywordBefore(text, m.index, RRN_KEYWORDS);
  };
}

// ---------- 카드번호 (Luhn) ----------
export function luhnOk(d) {
  let sum = 0; let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}
const CARD_PREFIX = /^(4|5[1-5]|2[2-7]|3[47]|35|36|6|9)/;

// ---------- 사업자등록번호 ----------
export function brnChecksumOk(d) {
  const w = [1, 3, 7, 1, 3, 7, 1, 3, 5];
  let s = 0;
  for (let i = 0; i < 9; i++) s += Number(d[i]) * w[i];
  s += Math.floor((Number(d[8]) * 5) / 10);
  return (10 - (s % 10)) % 10 === Number(d[9]);
}

export const BUILTIN_RULES = [
  // Secrets first: they are long and may contain digit runs other rules would split.
  {
    id: 'private_key', label: '개인 키 블록', defaultOn: true,
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    id: 'jwt', label: 'JWT', defaultOn: true,
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    id: 'api_key', label: 'API 키·토큰', defaultOn: true,
    re: new RegExp([
      'sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}', // Anthropic/OpenAI style
      '(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}', // Stripe style
      'gh[pousr]_[A-Za-z0-9]{30,}', 'github_pat_[A-Za-z0-9_]{40,}',
      'xox[abprs]-[A-Za-z0-9-]{10,}', // Slack
      'AKIA[0-9A-Z]{16}', 'ASIA[0-9A-Z]{16}', // AWS access key id
      'AIza[0-9A-Za-z_-]{35}', // Google API key
      'glpat-[A-Za-z0-9_-]{20,}', // GitLab
      'hf_[A-Za-z0-9]{30,}', // Hugging Face
      'npm_[A-Za-z0-9]{36}',
    ].map((s) => `\\b${s}`).join('|'), 'g'),
  },
  {
    id: 'bearer', label: 'Bearer 토큰', defaultOn: true, group: 1,
    re: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/g,
  },
  {
    id: 'url_password', label: 'URL 속 비밀번호', defaultOn: true, group: 1,
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@/gi,
  },
  {
    id: 'secret_assign', label: '비밀값 대입(password=…)', defaultOn: true, group: 3,
    re: /(?<![A-Za-z0-9_])(pass(?:word|wd)?|pwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|비밀번호|암호)(\\?["']?\s*[:=]\s*\\?["']?)([^\s"'`,;\\]{4,})/gi,
  },
  // Korean identifiers
  {
    id: 'kr_rrn', label: '주민등록번호', defaultOn: true, re: ID13_RE, validate: id13('rrn'), normalize: digits,
  },
  {
    id: 'kr_frn', label: '외국인등록번호', defaultOn: true, re: ID13_RE, validate: id13('frn'), normalize: digits,
  },
  {
    id: 'kr_driver', label: '운전면허번호', defaultOn: true, normalize: digits,
    re: new RegExp(`(?:(?:서울|부산|경기|강원|충북|충남|전북|전남|경북|경남|제주|대구|인천|광주|대전|울산)\\s?\\d{2}-\\d{6}-\\d{2}|${NB}(?:1[1-9]|2[0-8])-\\d{2}-\\d{6}-\\d{2}${NA})`, 'g'),
  },
  {
    id: 'kr_passport', label: '여권번호', defaultOn: true,
    re: new RegExp(`${NB}[MSRGDmsrgd](?:\\d{3}[A-Z]\\d{4}|\\d{8})${NA}`, 'g'),
    validate: (m, text) => /^[A-Za-z]\d{3}[A-Z]\d{4}$/.test(m[0]) || keywordBefore(text, m.index, /(여권|passport)/i, 30),
  },
  {
    id: 'kr_brn', label: '사업자등록번호', defaultOn: true, normalize: digits,
    re: new RegExp(`${NB}\\d{3}-?\\d{2}-?\\d{5}${NA}`, 'g'),
    validate: (m, text) => {
      const d = digits(m[0]);
      if (!brnChecksumOk(d)) return false;
      return m[0].includes('-') || keywordBefore(text, m.index, /(사업자|등록번호|BRN)/i);
    },
  },
  {
    id: 'card', label: '카드번호', defaultOn: true, normalize: digits,
    re: new RegExp(`${NB}(?:\\d{4}[ -]\\d{4}[ -]\\d{4}[ -]\\d{1,7}|\\d{4}[ -]\\d{6}[ -]\\d{4,5}|\\d{15,16})${NA}`, 'g'),
    validate: (m) => {
      const d = digits(m[0]);
      if (d.length < 13 || d.length > 19 || /^(\d)\1+$/.test(d)) return false;
      return CARD_PREFIX.test(d) && luhnOk(d);
    },
  },
  {
    id: 'kr_mobile', label: '휴대전화번호', defaultOn: true,
    re: new RegExp(`${NB}(?:\\+82[ -]?|0)1[016789](?:[ .-]?\\d{3,4}[ .-]?\\d{4})${NA}`, 'g'),
    normalize: (v) => '0' + digits(v).replace(/^(82|0)/, ''),
  },
  {
    id: 'kr_phone', label: '일반전화번호', defaultOn: true,
    re: new RegExp(`${NB}(?:\\+82[ -]?|0)(?:2|[3-6][1-5]|70|50[2-8])(?:\\)\\s?|[ .-])\\d{3,4}[ .-]\\d{4}${NA}`, 'g'),
    normalize: (v) => '0' + digits(v).replace(/^(82|0)/, ''),
  },
  {
    id: 'email', label: '이메일', defaultOn: true,
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    normalize: (v) => v.toLowerCase(),
  },
  {
    id: 'ipv4', label: 'IPv4 주소', defaultOn: false,
    re: new RegExp(`${NB}(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)${NA}`, 'g'),
  },
];

// JSON object keys whose string values are always masked as a whole.
export const SECRET_KEY_RE = /^(pass(word)?|passwd|pwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|api[_-]?key|apikey|x-api-key|authorization|proxy-authorization|cookie|set-cookie|private_?key|session_?token|비밀번호)$/i;
