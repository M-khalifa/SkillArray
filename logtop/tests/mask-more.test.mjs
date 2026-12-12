import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { maskText, newMaskCounts, scanLogs, finalizeDigest, renderMarkdown } from '../digest.mjs';

const mask = (t, counts = newMaskCounts()) => maskText(t, counts);

async function digestOfText(text, name = 'x.log', options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  const file = path.join(dir, name);
  await fs.writeFile(file, text, 'utf8');
  try {
    return finalizeDigest(await scanLogs([file], { year: 2025, ...options }));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('hostnames with any TLD are masked, including underscores and upper case', () => {
  for (const t of ['db1.acme.co', 'api.acme.dev', 'web.acme.ai', 'srv.corp.example.in', 'h.example.xyz', 'node.example.test', 'host_1.example.com', 'FS01.CORP.EXAMPLE.COM']) {
    assert.equal(mask(`host ${t} ok`), 'host <masked:hostname> ok', t);
  }
  assert.equal(mask('fs01.corp.example.com:445'), '<masked:hostname>:445');
});

test('code names are not hostnames: member calls, files, classes, packages, frames', () => {
  for (const t of ['console.info(x)', 'Logger.info', 'billing.py failed', 'in server.js now', 'java.sql.SQLException: x',
    'com.example.ledger.LedgerService', 'at com.example.ledger.LedgerService.post(LedgerService.java:142)', 'File "/a/b/c.py", line 3']) {
    assert.equal(mask(t), t, t);
  }
  assert.equal(maskText('x.example.com', newMaskCounts(), { hosts: false }), 'x.example.com');
});

test('IPv4 next to underscores or letters, IPv4-mapped IPv6', () => {
  const c = newMaskCounts();
  assert.equal(mask('conn_192.0.2.1 x', c), 'conn_<masked:ipv4> x');
  assert.equal(mask('ip=192.0.2.1x', c), 'ip=<masked:ipv4>x');
  assert.equal(c.ipv4, 2);
  const c2 = newMaskCounts();
  assert.equal(mask('peer ::ffff:192.0.2.1 up', c2), 'peer <masked:ipv6> up');
  assert.deepEqual([c2.ipv6, c2.ipv4], [1, 0]);
  assert.equal(mask('version 1.2.3.4.5 built'), 'version 1.2.3.4.5 built');
});

test('MAC: dotted Cisco form and keyed bare form; plain hex ids stay', () => {
  assert.equal(mask('mac 0011.2233.4455'), 'mac <masked:mac>');
  assert.equal(mask('mac=001122334455'), 'mac=<masked:mac>');
  assert.equal(mask('HWaddr: 00:11:22:33:44:55'), 'HWaddr: <masked:mac>');
  assert.equal(mask('mac 001122334455 up'), 'mac <masked:mac> up');
  assert.equal(mask('build 001122334455 done'), 'build 001122334455 done');
  assert.equal(mask('commit abcdef012345'), 'commit abcdef012345');
});

test('email: percent-encoded @ and address literals', () => {
  const c = newMaskCounts();
  assert.equal(mask('to jane%40example.com now', c), 'to <masked:email> now');
  assert.equal(mask('from user@[192.0.2.1] now', c), 'from <masked:email> now');
  assert.deepEqual([c.email, c.ipv4], [2, 0]);
});

test('masking happens before the 500-character clip: no partial value survives', async () => {
  const lead = '2025-03-10 09:00:00,000 ERROR ';
  const a = await digestOfText(`${lead}${'x'.repeat(500 - lead.length - 7)} jane.doe@example.com 192.0.2.77\n`);
  assert.ok(!/jane|doe@|@example/.test(a.signatures[0].sample[0]), a.signatures[0].sample[0].slice(-30));
  const b = await digestOfText(`${lead}${'x'.repeat(500 - lead.length - 8)} 198.51.100.200 end\n`);
  assert.ok(!b.signatures[0].sample[0].includes('198.51'), b.signatures[0].sample[0].slice(-30));
});

test('log file paths are masked to a basename in logs[], signatures[].logs and markdown', async () => {
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR boom\n', 'app-192.0.2.9.log');
  assert.equal(d.logs[0].file, 'app-<masked:ipv4>.log');
  assert.deepEqual(d.signatures[0].logs, ['app-<masked:ipv4>.log']);
  const text = JSON.stringify(d) + renderMarkdown(d);
  assert.ok(!text.includes('192.0.2.9') && !text.includes(os.tmpdir().replace(/\\/g, '\\\\')));
});

test('frame and function fields keep dotted code names', async () => {
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR boom\njava.lang.IllegalStateException: x\n\tat com.acme.app.Svc.run(Svc.java:10)\n');
  const s = d.signatures[0];
  assert.deepEqual(s.functions, ['com.acme.app.Svc.run']);
  assert.ok(s.sample.join('\n').includes('com.acme.app.Svc.run(Svc.java:10)'));
});
