import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTimestamp, parseFrame, normalizeMessage, scanLogs, finalizeDigest } from '../digest.mjs';

async function digestOfText(text, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  const file = path.join(dir, 'x.log');
  await fs.writeFile(file, text, 'utf8');
  try {
    return finalizeDigest(await scanLogs([file], { year: 2025, ...options }));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const TB = (file, exc) => `Traceback (most recent call last):\n  File "${file}", line 1, in f\n${exc}\n`;

test('consecutive python tracebacks are separate records, with or without a blank line', async () => {
  for (const sep of ['', '\n']) {
    const d = await digestOfText(`${TB('/a/x.py', 'ValueError: first')}${sep}${TB('/a/y.py', "KeyError: 'k'")}`);
    assert.equal(d.totals.records, 2, JSON.stringify(sep));
    assert.deepEqual(d.signatures.map((s) => s.message).sort(), ['KeyError: <str>', 'ValueError: first']);
  }
});

test('chained python exceptions stay in one record', async () => {
  const text = `${TB('/a/x.py', 'ValueError: first')}\nDuring handling of the above exception, another exception occurred:\n\n${TB('/a/y.py', 'RuntimeError: second')}`;
  const d = await digestOfText(text);
  assert.equal(d.totals.records, 1);
  assert.deepEqual(d.signatures[0].source_files, ['/a/x.py', '/a/y.py']);
});

test('a timestamped or levelled line ends a truncated traceback and is never its exception line', async () => {
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR a failed\nTraceback (most recent call last):\n  File "/a/x.py", line 1, in f\n' +
    '2025-03-10 09:00:01,000 ERROR b totally different\n2025-03-10 09:00:02,000 ERROR b totally different\nERROR:root:c broke\n');
  assert.equal(d.totals.records, 4);
  const a = d.signatures.find((s) => s.message === 'a failed');
  assert.ok(a && a.source_files.length === 1);
  assert.equal(d.signatures.find((s) => s.message === 'b totally different').count, 2);
  assert.ok(d.signatures.find((s) => s.message.startsWith('root:c broke')));
});

test('timestamps: anchored at line start, impossible dates rejected', () => {
  assert.equal(parseTimestamp('2025-13-45 25:61:61,000 ERROR x'), null);
  assert.equal(parseTimestamp('2025-02-30 10:00:00 ERROR x'), null);
  assert.equal(parseTimestamp('request at 2025-03-10 09:00:00 ERROR x'), null);
  const sys = parseTimestamp('Mar 12 08:10:05 h app: ERROR backup from 2024-01-01 00:00:00 failed', 2025);
  assert.equal(new Date(sys.ms).toISOString(), '2025-03-12T08:10:05.000Z');
  assert.equal(parseTimestamp('[2025-03-10 09:00:00,000] ERROR x').text, '[2025-03-10 09:00:00,000]');
});

test('timestamps: zone forms right after the time; names and spaced offsets are unknown-zone', () => {
  const t = (s) => parseTimestamp(s);
  assert.equal(new Date(t('2025-03-10T09:15:02+02 ERROR x').ms).toISOString(), '2025-03-10T07:15:02.000Z');
  assert.equal(new Date(t('2025-03-10 09:15:02+0200 ERROR x').ms).toISOString(), '2025-03-10T07:15:02.000Z');
  assert.equal(new Date(t('2025-03-10 09:15:02 +02:00 ERROR x').ms).toISOString(), '2025-03-10T07:15:02.000Z');
  assert.equal(new Date(t('2025-03-10 09:15:02 UTC ERROR x').ms).toISOString(), '2025-03-10T09:15:02.000Z');
  assert.equal(t('2025-03-10 09:15:02 UTC ERROR x').unknownZone, null);
  assert.equal(t('2025-03-10 09:15:02.123 CET [1] ERROR x').unknownZone, 'CET');
  assert.equal(t('2025-03-10 09:15:02 -1000 bytes lost ERROR').unknownZone, '-1000');
  assert.equal(t('2025-03-10 09:15:02 ERROR x').unknownZone, null);
});

test('unknown zones are reported as a warning', async () => {
  const d = await digestOfText('2025-03-10 09:15:02.123 CET [1] ERROR x\n2025-03-10 09:16:02.123 CET [1] ERROR x\n');
  assert.deepEqual(d.warnings, [{ type: 'unknown-zone', file: 'x.log', count: 2, zones: ['CET'] }]);
});

test('java frames with packaging data parse', async () => {
  assert.deepEqual(parseFrame('\tat com.x.Foo.bar(Foo.java:10) ~[app.jar:1.0]'), { file: 'Foo.java', line: 10, function: 'com.x.Foo.bar' });
  assert.deepEqual(parseFrame('\tat com.x.Baz.qux(Baz.java:20) [app.jar:1.0]'), { file: 'Baz.java', line: 20, function: 'com.x.Baz.qux' });
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR boom\njava.lang.IllegalStateException: x\n\tat com.x.Foo.bar(Foo.java:10) ~[app.jar:1.0]\n\tat com.x.Baz.qux(Baz.java:20) [app.jar:1.0]\n');
  assert.deepEqual(d.signatures[0].source_files, ['Foo.java', 'Baz.java']);
});

test('hex ids with letters and digits (8+) normalise; plain words and numbers do not', () => {
  assert.equal(normalizeMessage('Foo@1a2b3c4d failed req=ab12cd34'), normalizeMessage('Foo@9f8e7d6c failed req=ffee0011'));
  assert.match(normalizeMessage('Foo@1a2b3c4d'), /Foo@<hex>/);
  assert.match(normalizeMessage('deadbeef used'), /deadbeef/);
  assert.match(normalizeMessage('count 12345678'), /count <n>/);
});

test('syslog host names are not part of the signature', async () => {
  const d = await digestOfText('Mar 12 08:10:05 alpha orders[1]: ERROR disk full\nMar 12 08:10:06 beta orders[2]: ERROR disk full\n');
  assert.equal(d.signatures.length, 1);
  assert.equal(d.signatures[0].count, 2);
  assert.equal(d.signatures[0].message, 'orders[<n>]: disk full');
});

test('"  at least 3 retries:5" is not a stack frame', async () => {
  assert.equal(parseFrame('  at least 3 retries:5'), null);
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR upload failed\n  at least 3 retries:5\n');
  assert.deepEqual(d.signatures[0].source_files, []);
  assert.equal(d.signatures[0].sample.length, 1);
});

test('JDK frames are not source files or functions', async () => {
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR boom\njava.lang.IllegalStateException: x\n\tat com.x.Foo.bar(Foo.java:10)\n' +
    '\tat java.base/java.lang.Thread.run(Thread.java:829)\n\tat jdk.internal.misc.X.y(X.java:1)\n\tat sun.nio.ch.Z.w(Z.java:2)\n\tat javax.net.ssl.Q.r(Q.java:3)\n');
  assert.deepEqual(d.signatures[0].source_files, ['Foo.java']);
  assert.deepEqual(d.signatures[0].functions, ['com.x.Foo.bar']);
});
