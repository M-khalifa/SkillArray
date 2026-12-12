import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { maskText, newMaskCounts, scanLogs, finalizeDigest, renderMarkdown } from '../digest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(HERE, '..', 'fixtures');
const CLI = path.resolve(HERE, '..', 'digest.mjs');
const FIXTURES = ['python-service.log', 'node-service.log', 'java-syslog.log'].map((f) => path.join(FIX, f));

test('maskText: ipv4, ipv6, mac, email, fqdn, with counts', () => {
  const c = newMaskCounts();
  const out = maskText('a 192.0.2.1 b 2001:db8::5 c 00:11:22:33:44:55 d jane@example.com e db1.example.net f 198.51.100.2', c);
  assert.equal(out, 'a <masked:ipv4> b <masked:ipv6> c <masked:mac> d <masked:email> e <masked:hostname> f <masked:ipv4>');
  assert.deepEqual(c, { email: 1, mac: 1, ipv6: 1, ipv4: 2, hostname: 1, secret: 0, query: 0 });
});

test('maskText: leaves times, file names and java packages alone', () => {
  const c = newMaskCounts();
  const text = 'at 09:15:02 in billing.py via com.example.ledger.LedgerService.post (server.js:3) Foo::bar';
  assert.equal(maskText(text, c), text);
  assert.equal(Object.values(c).reduce((a, b) => a + b, 0), 0);
});

test('digest of fixtures leaks no raw address, email or host', async () => {
  const d = finalizeDigest(await scanLogs(FIXTURES, { year: 2025 }));
  const text = JSON.stringify(d) + renderMarkdown(d);
  for (const secret of ['192.0.2.', '198.51.100.', '2001:db8', '@example.com', 'db1.example.com', 'api-2.example.com', '00:11:22:33:44:55', 'cache-7.example.net']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.equal(d.masking.enabled, true);
  assert.ok(d.masking.total > 10);
  assert.ok(d.masking.counts.ipv4 > 0 && d.masking.counts.ipv6 > 0 && d.masking.counts.mac > 0);
  assert.ok(d.masking.counts.email > 0 && d.masking.counts.hostname > 0);
});

test('--no-mask keeps values and reports masking off', async () => {
  const d = finalizeDigest(await scanLogs(FIXTURES, { year: 2025, mask: false }));
  const text = JSON.stringify(d);
  assert.ok(text.includes('192.0.2.44'));
  assert.ok(text.includes('jane.doe@example.com'));
  assert.equal(d.masking.enabled, false);
  assert.equal(d.masking.total, 0);
});

test('CLI writes json and md; --no-mask flag is honoured', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  try {
    const out = path.join(dir, 'sub', 'd.json');
    const md = path.join(dir, 'd.md');
    const r = spawnSync(process.execPath, [CLI, ...FIXTURES.flatMap((f) => ['--log', f]), '--year', '2025', '--out', out, '--md', md]);
    assert.equal(r.status, 0, r.stderr.toString());
    const parsed = JSON.parse(await fs.readFile(out, 'utf8'));
    assert.equal(parsed.schema, 'logtop-digest/1');
    assert.ok(!(await fs.readFile(md, 'utf8')).includes('192.0.2.'));
    const r2 = spawnSync(process.execPath, [CLI, '--log', FIXTURES[2], '--year', '2025', '--no-mask', '--out', out]);
    assert.equal(r2.status, 0);
    assert.ok((await fs.readFile(out, 'utf8')).includes('192.0.2.44'));
    const bad = spawnSync(process.execPath, [CLI, '--out', out]);
    assert.equal(bad.status, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
