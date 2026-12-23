// Level rules: an explicit level in the level column wins over any later level=/severity=/error word and is never
// promoted; error lines with the level far right, two-field logfmt, ERRO/EROR and MongoDB "s" are read; error words on
// lines that are not records are counted in a warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const T = '2026-03-01T10:00:00Z';
const recs = async (lines) => digestOfText(`${lines.join('\n')}\n`, { year: 2026 });

test('F5/B5: an explicit non-error level column is never promoted by level=, severity= or an error word', async () => {
  const lines = [
    `${T} INFO request done alpha level=error`,
    `${T} DEBUG config bravo severity=error threshold`,
    `${T} [INFO] set log charlie level=ERROR`,
    `${T} INFO mike changed severity=critical to severity=low`,
    `${T} VERBOSE kilo level=fatal`,
    `${T} TRACE india level=error`,
    `${T} [main] INFO lima level=ERROR`,
    `${T} INFO msg=x level=warn`,
    `${T} INFO level=error msg=ok user=alice`,
    `${T} DEBUG saved severity=warn`,
    `${T} info restarted after ERROR`,
    `${T} NOTICE disk check found ERROR count 0`,
  ];
  for (const l of lines) {
    const d = await recs([l]);
    assert.equal(d.totals.records, 0, l);
  }
});

test('F5/B5: an explicit error level column stays the level of its record', async () => {
  const d1 = await recs([`${T} ERROR config level=info msg=ok user=alice`]);
  assert.deepEqual(d1.signatures.map((s) => [s.level, s.count]), [['ERROR', 1]]);
  const d2 = await recs([`${T} error state=WARN`]);
  assert.deepEqual(d2.signatures.map((s) => s.level), ['ERROR']);
  const d3 = await recs([`${T} WARN retry level=fatal`]);
  assert.deepEqual(d3.signatures.map((s) => s.level), ['WARN']);
});

test('F6/A5: a level word after context brackets past column 120 is read; ERRO, EROR, lvl=eror and MongoDB "s" too', async () => {
  const mdc = '[main] [tenant=acme-corporation-unit-42] [trace=0123456789abcdef0123456789abcdef] [span=0011223344556677] [user=someone-long-name]';
  const cases = [
    [`${T} ${mdc} ERROR payment failed`, 'ERROR'],
    [`${T} ${mdc} WARN payment slow`, 'WARN'],
    [`${T} ERRO payment failed`, 'ERROR'],
    [`${T} [EROR] payment failed`, 'ERROR'],
    [`time=${T} lvl=eror msg="payment failed"`, 'ERROR'],
    ['{"t":{"$date":"2026-03-01T10:00:00.000Z"},"s":"E","c":"NETWORK","id":1,"ctx":"conn1","msg":"payment failed"}', 'ERROR'],
    ['{"t":{"$date":"2026-03-01T10:00:00.000Z"},"s":"W","c":"NETWORK","id":1,"ctx":"conn1","msg":"payment slow"}', 'WARN'],
  ];
  for (const [line, level] of cases) {
    const d = await recs([line]);
    assert.deepEqual(d.signatures.map((s) => s.level), [level], line);
  }
  const info = await recs([`${T} ${mdc} INFO payment ok level=error`]);
  assert.equal(info.totals.records, 0);
  const mongoInfo = await recs(['{"t":{"$date":"2026-03-01T10:00:00.000Z"},"s":"I","c":"NETWORK","id":1,"ctx":"conn1","msg":"ok"}']);
  assert.equal(mongoInfo.totals.records, 0);
});

test('F7/B6: two-field logfmt and lower-case levels after a time of day or a dotted date are records', async () => {
  for (const line of ['level=error msg=bad', '12:34:56 error disk full', '2026.01.01 00:00:00 error disk full']) {
    const d = await recs([line]);
    assert.equal(d.totals.records, 1, line);
    assert.equal(d.signatures[0].level, 'ERROR', line);
  }
});

test('java.util.logging words are a level column only in upper case (config, fine are prose)', async () => {
  const jul = await recs([`${T} CONFIG level=error applied`, `${T} FINE error path taken`]);
  assert.equal(jul.totals.records, 0);
  const prose = await recs([`${T} config load failed level=error`]);
  assert.equal(prose.totals.records, 1);
  assert.equal(prose.signatures[0].level, 'ERROR');
});

test('a short level code after a space-separated timestamp is a level, not a time zone name', async () => {
  const d = await recs(['2026-03-01 10:00:10 ERR db write failed', '2026-03-01 10:00:11 WRN disk low', '2026-03-01 10:00:12 FTL out of memory']);
  assert.equal(d.totals.records, 3);
  assert.deepEqual(d.totals.occurrences_by_level, { ERROR: 1, WARN: 1, FATAL: 1 });
  assert.ok(d.signatures.every((s) => s.first_seen !== null));
  assert.ok(!d.warnings.some((w) => w.type === 'unknown-zone'), JSON.stringify(d.warnings));
});

test('error words on lines that are not records are counted and warned about', async () => {
  const d = await recs([
    `${T} INFO start`,
    'connection reset, ERROR code 104 from upstream',
    'something FAILED badly',
    'plain text without the word',
    `${T} INFO done`,
  ]);
  assert.equal(d.totals.records, 0);
  const w = d.warnings.find((x) => x.type === 'error-token-unclassified');
  assert.ok(w, JSON.stringify(d.warnings));
  assert.equal(w.log, 'L1');
  assert.equal(w.count, 2);
});
