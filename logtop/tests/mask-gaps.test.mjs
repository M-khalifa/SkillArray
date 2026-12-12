import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskText, newMaskCounts, scanLogs, finalizeDigest, renderMarkdown } from '../digest.mjs';
import { withDir, digestOfFiles, sys } from './_helpers.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const mask = (t, o) => maskText(t, newMaskCounts(), o);

test('host names: capitalised, mixed-case TLD, package-looking, .md and user@localhost', () => {
  assert.equal(mask('call https://Contoso.com/api failed'), 'call https://<masked:hostname>/api failed');
  assert.equal(mask('resolve api.Example.Com failed'), 'resolve <masked:hostname> failed');
  assert.equal(mask('peer net.corp.example.com refused'), 'peer <masked:hostname> refused');
  assert.equal(mask('host shop.example.md timeout'), 'host <masked:hostname> timeout');
  assert.equal(mask('mail to user@localhost bounced'), 'mail to <masked:email> bounced');
  assert.equal(mask('see README.md and org.apache.commons.io and System.Collections.Generic'), 'see README.md and org.apache.commons.io and System.Collections.Generic');
});

test('URL hosts are masked even in code text (frames, files)', () => {
  assert.equal(mask('at fetch (https://api.corp.example.com/static/app.js:10:5)', { hosts: false }), 'at fetch (https://<masked:hostname>/static/app.js:10:5)');
  assert.equal(mask('http://10.4.4.4/app.js', { hosts: false }), 'http://<masked:ipv4>/app.js');
});

test('host names inside log file names are masked', () => {
  assert.equal(mask('reading /var/log/hosts/db01.corp.example.com.log failed'), 'reading /var/log/hosts/<masked:hostname>.log failed');
  assert.equal(mask('db01.corp.example.com.log'), '<masked:hostname>.log');
  assert.equal(mask('app.server.log and secrets.log'), 'app.server.log and secrets.log');
});

test('version rule: versions stay, addresses that only look versioned are masked', () => {
  assert.equal(mask('ip_v=10.2.2.2'), 'ip_v=<masked:ipv4>');
  assert.equal(mask('rel 10.5.5.5 gone'), '<masked:ipv4>'.replace(/^/, 'rel ') + ' gone');
  assert.equal(mask('iface 10.3.3.3-Prod down'), 'iface <masked:ipv4>-Prod down');
  assert.equal(mask('ip-10-1-2-3 down'), '<masked:ipv4> down');
  for (const t of ['v1.2.3.4', 'Chrome/120.0.6099.109', 'pkg 1.2.3.4-rc1', 'version 1.2.3.4']) assert.equal(mask(t), t, t);
  assert.equal(mask('0x7f000001 and 167772161'), '0x7f000001 and 167772161');
});

test('secrets: bearer, JWT, AWS, GitHub tokens, passwords, URL credentials, cookies, query strings', () => {
  const cases = [
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEFghiJKLmnop failed', 'Authorization: Bearer <masked:secret> failed'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEFghiJKLmnop x', 'jwt <masked:secret> x'],
    ['aws AKIAIOSFODNN7EXAMPLE rejected', 'aws <masked:secret> rejected'],
    ['aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY ok', 'aws_secret_access_key=<masked:secret> ok'],
    ['token=ghp_ABCDEFabcdef1234567890ABCDEFabcd stolen', 'token=<masked:secret> stolen'],
    ['gho_ABCDEFabcdef1234567890ABCDEFabcd', '<masked:secret>'],
    ['login failed password=hunter2 for user=alice', 'login failed password=<masked:secret> for user=alice'],
    ['passwd: "two words" pwd=x1', 'passwd: <masked:secret> pwd=<masked:secret>'],
    ['db postgres://admin:S3cr3tPw!@db.internal:5432/app refused', 'db postgres://<masked:secret>@<masked:hostname>:5432/app refused'],
    ['Cookie: sid=AbC123; theme=dark\nnext', 'Cookie: <masked:secret>\nnext'],
    ['session cookie=sid=AbC123xyz987 more', 'session cookie=<masked:secret> more'],
    ['"GET /api/user?id=7&token=abc HTTP/1.1" 500', '"GET /api/user?<masked:query> HTTP/1.1" 500'],
  ];
  for (const [input, want] of cases) assert.equal(mask(input), want, input);
});

test('counts carry secret and query kinds', () => {
  const c = newMaskCounts();
  maskText('password=a GET /x?y=1 HTTP/1.1', c);
  assert.equal(c.secret, 1);
  assert.equal(c.query, 1);
});

test('a digest masks secrets in samples and messages, and --no-mask keeps them', async () => {
  const text = '2025-03-01T10:00:00Z ERROR login failed password=hunter2 for alice\n';
  const on = await digestOfFiles({ 'a.log': text });
  assert.ok(!JSON.stringify(on).includes('hunter2'));
  const off = await digestOfFiles({ 'a.log': text }, { mask: false });
  assert.ok(JSON.stringify(off).includes('hunter2'));
});

test('signature messages carry no secret fragments', async () => {
  const text = '2025-03-01T10:00:13Z ERROR auth Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEFghiJKLmnop failed\n2025-03-01T10:00:14Z ERROR aws AKIAIOSFODNN7EXAMPLE secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY rejected\n';
  const d = await digestOfFiles({ 'a.log': text });
  for (const sig of d.signatures) assert.ok(!/eyJ|AKIA|wJalr|NiJ/.test(sig.message), sig.message);
});

test('hosts are pseudonyms HOST-01, HOST-02 in sorted name order, stable across the digest; --no-mask keeps names', async () => {
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push(sys(10, i, 'web-b.example.com', 'ERROR upstream down'), sys(10, i, 'alpha', 'INFO ok'));
    if (i < 3) lines.push(sys(10, i, 'zeta', 'ERROR upstream down'));
  }
  lines.push(sys(11, 30, 'alpha', 'INFO ok'));
  const text = `${lines.join('\n')}\n`;
  const d = await digestOfFiles({ 'x.log': text });
  const dump = JSON.stringify(d) + renderMarkdown(d);
  for (const real of ['web-b', 'alpha', 'zeta']) assert.ok(!dump.includes(real), real);
  const s = d.signatures[0];
  assert.deepEqual(s.hosts.map((h) => h.host), ['HOST-02', 'HOST-03']);
  assert.equal(s.hosts_hit, 2);
  assert.equal(d.hosts.known, 3);
  assert.deepEqual(d.hosts.quiet.map((h) => h.host), ['HOST-02']);
  const off = await digestOfFiles({ 'x.log': text }, { mask: false });
  assert.deepEqual(off.signatures[0].hosts.map((h) => h.host), ['web-b.example.com', 'zeta']);
});

test('hostnames in log file names and URL hosts in stack frames do not leak', async () => {
  const stack = '2025-03-01T10:00:21Z ERROR browser stack\n    at fetch (https://api.corp.example.com/static/app.js:10:5)\n';
  const d = await digestOfFiles({ 'db01.corp.example.com.log': stack });
  const dump = JSON.stringify(d) + renderMarkdown(d);
  assert.ok(!dump.includes('corp.example.com'), dump);
  assert.ok(!dump.includes('db01'), dump);
});
