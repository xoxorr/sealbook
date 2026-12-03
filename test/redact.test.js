import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../src/redact/redactor.js';
import { rrnChecksumOk, luhnOk, brnChecksumOk } from '../src/redact/rules.js';

const KEY = Buffer.alloc(32, 7);
const R = (cfg = {}) => new Redactor(cfg, KEY);
const red = (t, cfg) => { const c = {}; return { out: R(cfg).redactString(t, c), c }; };

function masked(text, rule, cfg) {
  const { out, c } = red(text, cfg);
  assert.ok(c[rule] >= 1, `expected ${rule} in: ${text} -> ${out}`);
  return out;
}
function kept(text, cfg) {
  const { out, c } = red(text, cfg);
  assert.equal(out, text, `unexpected redaction ${JSON.stringify(c)}: ${text} -> ${out}`);
}

test('validators', () => {
  assert.equal(rrnChecksumOk('9001011234568'), true);
  assert.equal(rrnChecksumOk('9001011234567'), false);
  assert.equal(luhnOk('4111111111111111'), true);
  assert.equal(luhnOk('4111111111111112'), false);
  assert.equal(brnChecksumOk('2208162517'), true);
  assert.equal(brnChecksumOk('2208162518'), false);
});

test('주민등록번호: true positives', () => {
  masked('주민번호 900101-1234568 입니다', 'kr_rrn');
  masked('9001011234568', 'kr_rrn'); // valid checksum, no hyphen
  masked('주민등록번호: 9001011234567', 'kr_rrn'); // post-2020 style (no checksum) but keyword
  masked('생년 000229-3123456', 'kr_rrn'); // 2000-02-29 leap day, hyphenated
  const out = masked('id=900101-1234568;', 'kr_rrn');
  assert.ok(!out.includes('1234568'));
});

test('주민등록번호: false positives avoided', () => {
  kept('9001011234567'); // bad checksum, no hyphen, no keyword
  kept('901301-1234567'); // month 13
  kept('010229-3123456 is not a date'); // 2001-02-29 does not exist
  kept('1733212345678'); // epoch millis
  kept('order 9001011234568abc'); // glued to letters
});

test('외국인등록번호', () => {
  masked('외국인 900101-5234567', 'kr_frn');
  kept('9001015234567x');
});

test('휴대전화·일반전화 and HMAC linking across formats', () => {
  const a = masked('010-1234-5678', 'kr_mobile');
  const b = masked('01012345678', 'kr_mobile');
  const c = masked('+82 10-1234-5678', 'kr_mobile');
  assert.equal(a, b);
  assert.equal(a, c);
  assert.notEqual(a, masked('010-1234-5679', 'kr_mobile'));
  masked('대표번호 02-123-4567', 'kr_phone');
  masked('031) 123-4567', 'kr_phone');
  masked('070-1234-5678', 'kr_phone');
  kept('version 1.10.1234');
  kept('0212345678'); // landline without separators is too ambiguous
});

test('카드번호 (Luhn + prefix)', () => {
  masked('카드 4111-1111-1111-1111', 'card');
  masked('5555 5555 5555 4444', 'card');
  masked('378282246310005', 'card'); // amex, 15 digits
  kept('4111-1111-1111-1112'); // Luhn fails
  kept('id 1234567812345678'); // no card prefix
});

test('사업자등록번호', () => {
  masked('사업자 220-81-62517', 'kr_brn');
  masked('사업자등록번호 2208162517', 'kr_brn');
  kept('220-81-62518');
  kept('2208162517'); // no hyphen, no keyword
});

test('여권·운전면허', () => {
  masked('M123A4567', 'kr_passport');
  masked('여권번호 M12345678', 'kr_passport');
  kept('model M12345678');
  masked('면허 11-12-123456-12', 'kr_driver');
  masked('서울 12-345678-90', 'kr_driver');
});

test('email with allow list', () => {
  masked('mail a.b+c@example.co.kr', 'email');
  kept('git@github.com:org/repo.git', { allow: ['git@github.com'] });
});

test('secrets', () => {
  masked('key sk-ant-api03-' + 'a'.repeat(40), 'api_key');
  masked('ghp_' + 'A1'.repeat(18), 'api_key');
  masked('AKIAIOSFODNN7EXAMPLE', 'api_key');
  masked('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'jwt');
  masked('-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----', 'private_key');
  masked('password=hunter2!', 'secret_assign');
  masked('"api_key": "abcd1234"', 'secret_assign');
  masked('비밀번호: qwer1234', 'secret_assign');
  masked('DB_PASSWORD=hunter2-prod', 'secret_assign');
  masked('export GITHUB_TOKEN=abcd1234efgh', 'secret_assign');
  masked('Authorization: Bearer abcdefghijklmnop1234', 'bearer');
  masked('postgres://user:s3cret@db:5432/x', 'url_password');
});

test('ordinary technical text is untouched', () => {
  for (const t of [
    'sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'uuid 550e8400-e29b-41d4-a716-446655440000',
    '2026-12-03T10:27:50.033Z', 'v1.2.3', 'max_tokens=4096', 'port 8080, pid 12345',
    'tokens: 120', 'bypass=on', '$ git log --oneline -n 20',
  ]) kept(t);
});

test('JSON values: secret keys masked wholesale, structure kept, input not mutated', () => {
  const input = { password: 'abc', headers: { Authorization: 'Basic Zm9v' }, list: ['010 9999 8888', 3], ok: true };
  const copy = JSON.parse(JSON.stringify(input));
  const counts = {};
  const { value } = R().redactValue(input, counts);
  assert.deepEqual(input, copy);
  assert.match(value.password, /^\[REDACTED:secret_field:[0-9a-f]{10}\]$/);
  assert.match(value.headers.Authorization, /^\[REDACTED:secret_field:/);
  assert.match(value.list[0], /REDACTED:kr_mobile/);
  assert.equal(value.list[1], 3);
  assert.equal(value.ok, true);
});

test('rules can be turned off, made aggressive, or added', () => {
  kept('010-1234-5678', { rules: { kr_mobile: false } });
  masked('9001011234567', 'kr_rrn', { rules: { kr_rrn: 'aggressive' } });
  masked('사번 EMP-00123', 'employee_id', { custom: [{ name: 'employee_id', pattern: 'EMP-\\d{5}' }] });
  masked('ip 10.0.0.1', 'ipv4', { rules: { ipv4: true } });
  kept('ip 10.0.0.1');
});

test('different keys give unlinkable tokens; same key is stable', () => {
  const a = new Redactor({}, Buffer.alloc(32, 1)).redactString('010-1234-5678', {});
  const b = new Redactor({}, Buffer.alloc(32, 2)).redactString('010-1234-5678', {});
  const a2 = new Redactor({}, Buffer.alloc(32, 1)).redactString('010-1234-5678', {});
  assert.notEqual(a, b);
  assert.equal(a, a2);
});
