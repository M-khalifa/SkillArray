import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTimestamp, detectLevel, parseFrame, templateOf, scanLogs, finalizeDigest, parseArgs, DigestError } from '../digest.mjs';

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

test('templates drop numbers, ids, quotes, paths, hosts', () => {
  const a = templateOf('order 4711 for "abc" at /var/log/app/x/y.log from db1.example.com 192.0.2.1 id 9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab');
  const b = templateOf('order 99 for "zzz" at /var/log/app/other/z.log from db2.example.com 198.51.100.4 id 0a1b2c3d-bbbb-4ccc-9ddd-123456789abc');
  assert.equal(a.text, b.text);
  assert.notEqual(templateOf('disk full').text, templateOf('disk empty').text);
});

test('fixtures: repeats collapse, different errors stay apart', async () => {
  const d = await digestOf([path.join(FIX, 'python-service.log')]);
  const keyErr = d.signatures.filter((s) => s.message.includes('charge failed for order'));
  assert.equal(keyErr.length, 1);
  assert.equal(keyErr[0].count, 2);
  assert.equal(keyErr[0].first_seen, '2025-03-10T09:15:02.123Z');
  assert.equal(keyErr[0].last_seen, '2025-03-10T09:16:40.456Z');
  const db = d.signatures.filter((s) => s.message.includes('could not connect to server'));
  assert.equal(db.length, 1);
  assert.equal(db[0].count, 2);
  assert.equal(d.signatures.length, 4);
  assert.equal(d.totals.records, 7);
});

test('fixtures: python traceback stays with its error; no frame text in the output', async () => {
  const d = await digestOf([path.join(FIX, 'python-service.log')]);
  const s = d.signatures.find((x) => x.message.includes('charge failed for order'));
  assert.equal(JSON.stringify(d).includes('KeyError'), false);
  assert.equal(s.with_stack, 2);
  assert.equal(JSON.stringify(d).includes('billing.py'), false);
  assert.equal(JSON.stringify(d).includes('lookup_rate'), false);
  const crit = d.signatures.find((x) => x.level === 'CRITICAL');
  assert.equal(crit.first_seen, null);
  assert.equal(crit.no_timestamp_count, 1);
});

test('fixtures: node stack, bare errors, zone offset, fatal first', async () => {
  const d = await digestOf([path.join(FIX, 'node-service.log')]);
  assert.equal(d.signatures[0].level, 'FATAL');
  const up = d.signatures.find((x) => x.message.includes('upstream call failed'));
  assert.equal(up.count, 2);
  assert.equal(up.with_stack, 2);
  const bare = d.signatures.find((x) => x.message === '<*>: <*>');
  assert.equal(bare.count, 1);
  assert.equal(bare.first_seen, null);
  assert.equal(JSON.stringify(d).includes('formatUser'), false);
  const slow = d.signatures.find((x) => x.level === 'WARN');
  assert.equal(slow.first_seen, '2025-03-11T12:10:00.000Z');
});

test('fixtures: java caused-by, syslog year, java frames', async () => {
  const d = await digestOf([path.join(FIX, 'java-syslog.log')]);
  const pay = d.signatures.find((x) => x.message.includes('process payment'));
  assert.equal(pay.count, 2);
  assert.ok(pay.message.endsWith(' :: <*>: <*> closed for account <*> | caused by: <*>: connection reset by <*>'), pay.message);
  assert.equal(JSON.stringify(d).includes('LedgerService.java'), false);
  assert.equal(JSON.stringify(d).includes('SQLException'), false);
  assert.equal(pay.first_seen, '2025-03-12T08:10:05.000Z');
  const npe = d.signatures.find((x) => x.message.startsWith('Exception in thread'));
  assert.equal(npe.with_stack, 1);
});

test('signature cap drops new signatures and reports counts', async () => {
  const lines = [];
  const kinds = ['disk', 'queue', 'cache', 'index', 'socket', 'buffer', 'thread', 'lock', 'pool', 'stream'];
  for (let i = 0; i < 10; i++) lines.push(`2025-03-10 09:00:0${i},000 ERROR ${kinds[i]} failed`);
  lines.push('2025-03-10 09:01:00,000 ERROR disk failed');
  lines.push('2025-03-10 09:01:01,000 ERROR stream failed');
  lines.push('2025-03-10 09:01:02,000 ERROR stream failed');
  const { file, cleanup } = await tmpLog(`${lines.join('\n')}\n`);
  try {
    const d = await digestOf([file], { maxSignatures: 3 });
    assert.equal(d.signatures.length, 3);
    assert.equal(d.truncation.dropped_signatures, 7);
    assert.equal(d.truncation.dropped_occurrences, 9);
    assert.equal(d.truncation.max_signatures, 3);
    assert.equal(d.signatures.find((s) => s.message === 'disk failed').count, 2);
  } finally {
    await cleanup();
  }
});

test('args: --since needs --repo, missing log file is a clear error', async () => {
  assert.throws(() => parseArgs(['--log', 'a', '--out', 'b', '--since', 'x']), /--since needs --repo/);
  assert.throws(() => parseArgs(['--out', 'b']), /at least one --log/);
  await assert.rejects(scanLogs([path.join(FIX, 'nope.log')]), DigestError);
});
