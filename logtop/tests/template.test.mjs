// Public templates: the inputs of the removed regex-masker tests (addresses, hosts, versions, URLs, secrets, IPv6,
// host-named files) leave no value in a template; ordinary words stay; every template passes validTemplate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { templateOf, validTemplate } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

const t = (s) => templateOf(s).text;

const VALUE_CASES = [
  ['call https://Contoso.com/api failed', ['Contoso']],
  ['resolve api.Example.Com failed', ['Example']],
  ['peer net.corp.example.com refused', ['corp', 'example']],
  ['mail to user@localhost bounced', ['localhost']],
  ['at fetch (https://api.corp.example.com/static/app.js:10:5)', ['corp', 'example']],
  ['reading /var/log/hosts/db01.corp.example.com.log failed', ['db01', 'corp']],
  ['ip_v=10.2.2.2', ['10.2']],
  ['iface 10.3.3.3-Prod down', ['10.3', 'Prod']],
  ['ip-10-1-2-3 down', ['10-1']],
  ['connect to 192.0.2.44:8080 failed', ['192', '8080']],
  ['peer ::1: refused', ['::1']],
  ['src=::1 dst=fe80::1,', ['fe80', '::1']],
  ['[::1]:8080', ['::1', '8080']],
  ['fe80::1%eth0 down', ['fe80', 'eth0']],
  ['2001:db8::/32 unreachable', ['2001', 'db8']],
  ['mac 00:11:22:33:44:55 flapping', ['00:11', '44:55']],
  ['connect failed postgres://app:hunter2@db01.corp.example.com:5432/app', ['hunter2', 'db01', 'example', '5432']],
  ['call https://svc:tok@api7.prod.example.com/v1/x failed', ['tok', 'api7', 'example']],
  ['user alice@example.com locked', ['alice', 'example']],
  ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc', ['eyJ']],
  ['aws key AKIAIOSFODNN7EXAMPLE rejected', ['AKIA']],
  ['github ghp_abcdefghijklmnopqrstuvwxyz0123456789 revoked', ['ghp_']],
  ['GET /login?user=bob&password=hunter2 failed', ['bob', 'hunter2']],
  ['Cookie: sessionid=abc123; theme=dark', ['abc123', 'dark']],
  ['version 1.2.3.4 failed to start', ['1.2.3.4']],
  ['Chrome/120.0.6099.109 crashed', ['6099']],
];

test('values (addresses, hosts, URLs, credentials, ids, versions) never reach a template', () => {
  for (const [input, values] of VALUE_CASES) {
    const out = t(input);
    assert.ok(validTemplate(out), `${input} -> ${out}`);
    for (const v of values) assert.equal(out.toLowerCase().includes(v.toLowerCase()), false, `${input} -> ${out} keeps ${v}`);
  }
});

test('ordinary words and punctuation stay readable', () => {
  assert.equal(t('payment failed for order 42 on 10.0.0.1'), 'payment failed for order <*> on <*>');
  assert.equal(t('Connection refused: connect to db01:5432'), 'Connection refused: connect to <*>:<*>');
  assert.equal(t('disk full on /dev/sda1 (98%)'), 'disk full on <*> (<*>)');
  assert.equal(t('Authentication failed for user admin'), 'Authentication failed for user admin');
  assert.equal(t('times 12:30:45 and std::vector'), 'times <*>:<*>:<*> and <*>::<*>');
});

test('the first secret-like word cuts the rest of the line', () => {
  assert.equal(t('login failed password=hunter2 for bob'), 'login failed password <redacted>');
  assert.equal(t('login failed for client_secret=abc'), 'login failed for client secret <redacted>');
  assert.equal(t('Cookie: a=b'), 'Cookie <redacted>');
  assert.equal(templateOf('token expired').cut, true);
  assert.equal(templateOf('connection refused').cut, false);
});

test('words that only contain a secret word are not cuts (passed, bypass, KeyError)', () => {
  assert.equal(t('test passed, bypass enabled'), 'test passed, bypass enabled');
  assert.equal(templateOf('KeyError: missing').cut, false);
});

test('signatures from the digest are templates: URL credentials and hosts with digits are gone', async () => {
  const text = [
    '2025-03-01T10:00:00Z ERROR connect failed postgres://app:hunter2@db01.corp.example.com:5432/app',
    '2025-03-01T10:00:01Z ERROR call https://svc:tok@api7.prod.example.com failed',
    '2025-03-01T10:00:02Z ERROR GET https://api7.prod.example.com/v1 failed',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.totals.records, 3);
  const all = JSON.stringify(d);
  for (const bad of ['hunter2', 'tok@', 'db01', 'api7', 'example', '5432']) assert.equal(all.includes(bad), false, bad);
  for (const s of d.signatures) assert.ok(validTemplate(s.message), s.message);
});

test('--no-mask and --max-sample-lines were removed and fail with exit 2', () => {
  const digest = fileURLToPath(new URL('../digest.mjs', import.meta.url));
  for (const flag of [['--no-mask'], ['--max-sample-lines', '5']]) {
    const r = spawnSync(process.execPath, [digest, '--log', 'x.log', '--out', 'x.json', ...flag], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /was removed/);
  }
});

test('templates are capped and stay valid for long and hostile input', () => {
  for (const s of ['a='.repeat(20000), 'x'.repeat(80000), `${'%26'.repeat(5000)}password`, `${'<a '.repeat(5000)}`, '\u0000‮ error  ']) {
    const out = t(s);
    assert.ok(validTemplate(out), out.slice(0, 80));
    assert.ok(out.length <= 2000);
  }
});
