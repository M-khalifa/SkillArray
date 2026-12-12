import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTimestamp, detectLevel, parseFrame, normalizeMessage, scanLogs, finalizeDigest, parseArgs, DigestError } from '../digest.mjs';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

async function digestOf(files, options = {}) {
  const raw = await scanLogs(files, { year: 2025, ...options });
  return finalizeDigest(raw);
}

async function tmpLog(text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  const file = path.join(dir, 'x.log');
  await fs.writeFile(file, text, 'utf8');
  return { file, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

test('timestamps: ISO with zone, space+comma-ms, syslog, none', () => {
  assert.equal(new Date(parseTimestamp('2025-03-11T14:10:00.000+02:00 WARN x').ms).toISOString(), '2025-03-11T12:10:00.000Z');
  assert.equal(new Date(parseTimestamp('2025-03-10 09:15:02,123 ERROR x').ms).toISOString(), '2025-03-10T09:15:02.123Z');
  assert.equal(new Date(parseTimestamp('Mar 12 08:10:05 host app: ERROR x', 2025).ms).toISOString(), '2025-03-12T08:10:05.000Z');
  assert.equal(parseTimestamp('ERROR:root:no time here'), null);
  assert.equal(parseTimestamp('Feb 30 08:10:05 host x', 2025), null);
});

test('levels: error-class detected, INFO/DEBUG ignored, bracketed lowercase accepted', () => {
  assert.equal(detectLevel('2025-03-10 09:15:02 ERROR boom').level, 'ERROR');
  assert.equal(detectLevel('x WARNING slow').level, 'WARN');
  assert.equal(detectLevel('x FATAL gone').level, 'FATAL');
  assert.equal(detectLevel('CRITICAL:root:x').level, 'CRITICAL');
  assert.equal(detectLevel('2025 [error] upstream failed').level, 'ERROR');
  assert.equal(detectLevel('2025 INFO retry after ERROR_CODE=5'), null);
  assert.equal(detectLevel('INFO handled an ERROR gracefully'), null);
});

test('frames: python, node, java', () => {
  assert.deepEqual(parseFrame('  File "/srv/app/billing.py", line 88, in charge'), { file: '/srv/app/billing.py', line: 88, function: 'charge' });
  assert.deepEqual(parseFrame('    at Client.connect (/app/src/redisClient.js:57:11)'), { file: '/app/src/redisClient.js', line: 57, function: 'Client.connect' });
  assert.deepEqual(parseFrame('    at /app/src/x.js:3:4'), { file: '/app/src/x.js', line: 3, function: null });
  assert.deepEqual(parseFrame('\tat com.example.ledger.LedgerService.post(LedgerService.java:142)'), { file: 'LedgerService.java', line: 142, function: 'com.example.ledger.LedgerService.post' });
  assert.equal(parseFrame('\tat java.base/java.lang.Thread.run(Native Method)'), null);
});

test('normalisation collapses numbers, ids, quotes, paths, hosts', () => {
  const a = normalizeMessage('order 4711 for "abc" at /var/log/app/x/y.log from db1.example.com 192.0.2.1 id 9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab');
  const b = normalizeMessage('order 99 for "zzz" at /var/log/app/other/z.log from db2.example.net 198.51.100.4 id 0a1b2c3d-bbbb-4ccc-9ddd-123456789abc');
  assert.equal(a, b);
  assert.notEqual(normalizeMessage('disk full'), normalizeMessage('disk empty'));
});

test('fixtures: repeats collapse, different errors stay apart', async () => {
  const d = await digestOf([path.join(FIX, 'python-service.log')]);
  const keyErr = d.signatures.filter((s) => s.message.includes('KeyError'));
  assert.equal(keyErr.length, 1);
  assert.equal(keyErr[0].count, 2);
  assert.equal(keyErr[0].first_seen, '2025-03-10T09:15:02.123Z');
  assert.equal(keyErr[0].last_seen, '2025-03-10T09:16:40.456Z');
  const db = d.signatures.filter((s) => s.message.includes('OperationalError'));
  assert.equal(db.length, 1);
  assert.equal(db[0].count, 2);
  assert.equal(d.signatures.length, 4);
  assert.equal(d.totals.records, 7);
});

test('fixtures: python traceback stays with its error, frames extracted', async () => {
  const d = await digestOf([path.join(FIX, 'python-service.log')]);
  const s = d.signatures.find((x) => x.message.includes('KeyError'));
  assert.equal(s.sample.length, 7);
  assert.match(s.sample.at(-1), /KeyError/);
  assert.deepEqual(s.source_files, ['/srv/app/src/orders/billing.py', '/srv/app/src/orders/pricing.py']);
  assert.deepEqual(s.functions, ['charge', 'lookup_rate']);
  const crit = d.signatures.find((x) => x.level === 'CRITICAL');
  assert.equal(crit.first_seen, null);
  assert.equal(crit.no_timestamp_count, 1);
});

test('fixtures: node stack, bare errors, zone offset, fatal first', async () => {
  const d = await digestOf([path.join(FIX, 'node-service.log')]);
  assert.equal(d.signatures[0].level, 'FATAL');
  const up = d.signatures.find((x) => x.message.includes('upstream call failed'));
  assert.equal(up.count, 2);
  assert.deepEqual(up.source_files, ['/app/src/cache/redisClient.js', '/app/src/session/store.js']);
  const bare = d.signatures.find((x) => x.message.startsWith('TypeError'));
  assert.equal(bare.count, 1);
  assert.deepEqual(bare.functions, ['formatUser', 'listUsers']);
  const slow = d.signatures.find((x) => x.level === 'WARN');
  assert.equal(slow.first_seen, '2025-03-11T12:10:00.000Z');
});

test('fixtures: java caused-by, syslog year, java frames', async () => {
  const d = await digestOf([path.join(FIX, 'java-syslog.log')]);
  const pay = d.signatures.find((x) => x.message.includes('ledger closed'));
  assert.equal(pay.count, 2);
  assert.match(pay.message, /<= java\.sql\.SQLException/);
  assert.deepEqual(pay.source_files, ['LedgerService.java', 'PaymentProcessor.java', 'Dao.java']);
  assert.equal(pay.first_seen, '2025-03-12T08:10:05.000Z');
  const npe = d.signatures.find((x) => x.message.includes('NullPointerException'));
  assert.deepEqual(npe.source_files, ['App.java']);
});

test('samples are capped with an omitted-lines marker and counted', async () => {
  const frames = Array.from({ length: 40 }, (_, i) => `  File "/srv/a${i}.py", line ${i + 1}, in f${i}\n    x()`).join('\n');
  const { file, cleanup } = await tmpLog(`2025-03-10 09:00:00,000 ERROR deep\nTraceback (most recent call last):\n${frames}\nValueError: bad\n`);
  try {
    const d = await digestOf([file], { maxSampleLines: 20 });
    const s = d.signatures[0];
    assert.equal(s.sample.length, 20);
    assert.match(s.sample.join('\n'), /lines omitted/);
    assert.match(s.sample.at(-1), /ValueError: bad/);
    assert.ok(s.sample_truncated_lines > 50);
    assert.equal(d.truncation.sample_lines_omitted, s.sample_truncated_lines);
    assert.equal(s.source_files.length, 20);
  } finally {
    await cleanup();
  }
});

test('signature cap drops new signatures and reports counts', async () => {
  const lines = [];
  for (let i = 0; i < 10; i++) lines.push(`2025-03-10 09:00:0${i},000 ERROR kind-${'abcdefghij'[i]} failed`);
  lines.push('2025-03-10 09:01:00,000 ERROR kind-a failed');
  lines.push('2025-03-10 09:01:01,000 ERROR kind-j failed');
  lines.push('2025-03-10 09:01:02,000 ERROR kind-j failed');
  const { file, cleanup } = await tmpLog(`${lines.join('\n')}\n`);
  try {
    const d = await digestOf([file], { maxSignatures: 3 });
    assert.equal(d.signatures.length, 3);
    assert.equal(d.truncation.dropped_signatures, 7);
    assert.equal(d.truncation.dropped_occurrences, 9);
    assert.equal(d.truncation.max_signatures, 3);
    assert.equal(d.signatures.find((s) => s.message === 'kind-a failed').count, 2);
  } finally {
    await cleanup();
  }
});

test('args: --since needs --repo, missing log file is a clear error', async () => {
  assert.throws(() => parseArgs(['--log', 'a', '--out', 'b', '--since', 'x']), /--since needs --repo/);
  assert.throws(() => parseArgs(['--out', 'b']), /at least one --log/);
  await assert.rejects(scanLogs([path.join(FIX, 'nope.log')]), DigestError);
});
