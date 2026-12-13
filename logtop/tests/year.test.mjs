import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfFiles, digestOfText } from './_helpers.mjs';

const MTIME = new Date('2026-12-12T00:00:00Z');
const opt = { year: null, mtime: MTIME };

test('yearless syslog lines anchor to explicit years in the same file, not the file mtime', async () => {
  const text = 'Mar  1 10:00:00 web1 app: ERROR disk full\n2025-03-01T10:00:07Z ERROR json side failed\n';
  const d = await digestOfFiles({ 'm.log': text }, opt);
  const disk = d.signatures.find((s) => s.message.includes('disk full'));
  assert.equal(disk.first_seen, '2025-03-01T10:00:00.000Z');
  const w = d.warnings.find((x) => x.type === 'syslog-year-inferred');
  assert.deepEqual([w.log, w.year, w.source], ['L1', 2025, 'file-dates']);
});

test('without explicit years the mtime gives the year and the warning says so', async () => {
  const d = await digestOfFiles({ 'm.log': 'Mar  1 10:00:00 web1 app: ERROR disk full\n' }, opt);
  const w = d.warnings.find((x) => x.type === 'syslog-year-inferred');
  assert.deepEqual([w.year, w.source], [2026, 'mtime']);
});

test('--year given: no inference warning', async () => {
  const d = await digestOfText('Mar  1 10:00:00 web1 app: ERROR disk full\n', { year: 2025 });
  assert.equal(d.warnings.some((x) => x.type === 'syslog-year-inferred'), false);
});

function steady(extra = '') {
  const out = [];
  for (let i = 0; i < 600; i++) {
    const t = new Date(Date.UTC(2025, 2, 1, 8, 0, 0) + i * 6000).toISOString();
    out.push(`${t} ERROR db timeout after ${i} ms`);
  }
  return `${out.join('\n')}\n${extra}`;
}

test('one far-away INFO line does not turn steady errors into bursts', async () => {
  const plain = await digestOfText(steady());
  const stray = await digestOfText(steady('2025-03-02T08:00:00.000Z INFO heartbeat\n'));
  assert.equal(plain.bursts.length, 0);
  assert.equal(stray.bursts.length, 0, JSON.stringify(stray.bursts));
  assert.ok(!stray.signatures[0].reasons.includes('spike'), JSON.stringify(stray.signatures[0].reasons));
  const w = stray.warnings.find((x) => x.type === 'range-sparse');
  assert.ok(w, JSON.stringify(stray.warnings));
  assert.ok(w.range_seconds > 80000 && w.covered_seconds < 5000, JSON.stringify(w));
  assert.equal(plain.warnings.some((x) => x.type === 'range-sparse'), false);
});

test('Feb 29 in a non-leap inferred year stays parsed', async () => {
  const d = await digestOfFiles({ 'l.log': 'Feb 29 10:00:00 h1 app: ERROR leap day\nMar  1 10:00:00 h1 app: ERROR next day\n' }, { year: null, mtime: new Date('2025-03-02T00:00:00Z') });
  assert.equal(d.logs[0].unparsed_lines, 0);
  assert.equal(d.signatures.length, 2);
  assert.equal(d.signatures.find((s) => s.message.includes('leap day')).first_seen, '2024-02-29T10:00:00.000Z');
});

test('year rolls over a gap of more than 6 months even without Jan/Feb lines', async () => {
  const d = await digestOfFiles({ 'g.log': 'Nov 30 10:00:00 h1 app: ERROR disk\nMar  2 10:00:00 h1 app: ERROR queue\n' }, { year: 2025 });
  const gap = d.signatures.find((s) => s.message.includes('queue'));
  assert.equal(gap.first_seen, '2026-03-02T10:00:00.000Z');
});

const LEAP_MID = 'Feb 28 10:00:00 h1 app: ERROR disk\nFeb 29 10:00:00 h1 app: ERROR leap\nMar  1 10:00:00 h1 app: ERROR cache\n';

test('Feb 29 in the middle of a non-leap context year is invalid, not moved a year back', async () => {
  for (const mtime of ['2025-03-05T00:00:00Z', '2026-12-12T00:00:00Z']) {
    const d = await digestOfFiles({ 'd.log': LEAP_MID }, { year: null, mtime: new Date(mtime) });
    const yr = new Date(mtime).getUTCFullYear();
    const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
    assert.equal(by.disk.first_seen, `${yr}-02-28T10:00:00.000Z`, mtime);
    assert.equal(by.cache.first_seen, `${yr}-03-01T10:00:00.000Z`, mtime);
    assert.equal(by.leap.first_seen, null, mtime);
    assert.equal(by.leap.no_timestamp_count, 1, mtime);
    const w = d.warnings.find((x) => x.type === 'invalid-date');
    assert.ok(w, JSON.stringify(d.warnings));
    assert.equal(w.count, 1);
    const inferred = d.warnings.find((x) => x.type === 'syslog-year-inferred');
    assert.deepEqual(inferred.years, [yr], mtime);
  }
});

test('Feb 29 as the first syslog line re-anchors the whole file to the leap year', async () => {
  const d = await digestOfFiles({ 'l.log': 'Feb 29 10:00:00 h1 app: ERROR leap day\nMar  1 10:00:00 h1 app: ERROR next day\n' }, { year: null, mtime: new Date('2025-03-02T00:00:00Z') });
  assert.equal(d.signatures.find((s) => s.message.includes('leap day')).first_seen, '2024-02-29T10:00:00.000Z');
  assert.equal(d.signatures.find((s) => s.message.includes('next day')).first_seen, '2024-03-01T10:00:00.000Z');
  assert.equal(d.warnings.some((x) => x.type === 'invalid-date'), false);
});

test('syslog lines after an explicit date stay in its year or the next, never before it', async () => {
  const d = await digestOfFiles({ 'f.log': '2025-06-01T00:00:00Z INFO start\nDec 31 23:00:00 h1 app: ERROR disk\nJan  1 01:00:00 h1 app: ERROR queue\n' }, opt);
  const at = (word) => d.signatures.find((s) => s.message.includes(word)).first_seen;
  assert.equal(at('disk'), '2025-12-31T23:00:00.000Z');
  assert.equal(at('queue'), '2026-01-01T01:00:00.000Z');
});

test('with only the modified time, the last line is not after it', async () => {
  const d = await digestOfFiles({ 'g.log': 'Nov 30 10:00:00 h1 app: ERROR disk\nMar  2 10:00:00 h1 app: ERROR queue\n' }, opt);
  const at = (word) => d.signatures.find((s) => s.message.includes(word)).first_seen;
  assert.equal(at('queue'), '2026-03-02T10:00:00.000Z');
  assert.equal(at('disk'), '2025-11-30T10:00:00.000Z');
  assert.ok(Date.parse(at('queue')) <= MTIME.getTime());
});

test('the most common explicit year anchors, not a stray date at the top', async () => {
  const many = await digestOfFiles({ 'c.log': '2019-06-01 12:00:00 INFO build stamp\n2025-03-01 09:00:00 INFO a\n2025-03-01 09:30:00 INFO b\nMar  1 10:00:00 h1 app: ERROR x\n' }, opt);
  assert.equal(many.signatures[0].first_seen, '2025-03-01T10:00:00.000Z');
  assert.equal(many.warnings.find((w) => w.type === 'syslog-year-inferred').source, 'file-dates');
});
