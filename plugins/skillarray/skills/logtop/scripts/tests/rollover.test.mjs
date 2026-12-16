import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';
import { parseTimestamp } from '../digest.mjs';

const log = (...l) => `${l.join('\n')}\n`;

test('explicit --year is the year of the first syslog line; December to January rolls forward', async () => {
  const d = await digestOfText(log(
    'Dec 31 23:59:58 h1 ERROR before midnight',
    'Dec 31 23:59:59 h1 INFO tick',
    'Jan  1 00:00:01 h1 ERROR after midnight',
    'Jan  1 00:00:02 h1 INFO tick',
  ), { year: 2024 });
  const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
  assert.equal(by['before midnight'].first_seen, '2024-12-31T23:59:58.000Z');
  assert.equal(by['after midnight'].first_seen, '2025-01-01T00:00:01.000Z');
});

test('without --year the file modified time decides: a January file holding December lines', async () => {
  const d = await digestOfText(log(
    'Dec 30 10:00:00 h1 ERROR old year',
    'Dec 31 23:59:59 h1 INFO tick',
    'Jan  1 00:00:01 h1 ERROR new year',
  ), { year: undefined, mtime: new Date(Date.UTC(2026, 0, 2, 12, 0, 0)) });
  const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
  assert.equal(by['old year'].first_seen, '2025-12-30T10:00:00.000Z');
  assert.equal(by['new year'].first_seen, '2026-01-01T00:00:01.000Z');
});

test('a late December line after the rollover stays in the old year and does not roll twice', async () => {
  const d = await digestOfText(log(
    'Dec 31 23:59:59 h1 INFO tick',
    'Jan  1 00:00:01 h1 ERROR new year',
    'Dec 31 23:59:58 h2 ERROR straggler',
    'Jan  1 00:00:05 h1 ERROR new year again',
  ), { year: 2024 });
  const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
  assert.equal(by.straggler.first_seen, '2024-12-31T23:59:58.000Z');
  assert.equal(by['new year again'].first_seen, '2025-01-01T00:00:05.000Z');
});

test('a mid-year log never rolls', async () => {
  const d = await digestOfText(log('Mar 10 10:00:00 h ERROR disk', 'Jun 10 10:00:00 h ERROR queue', 'Nov 10 10:00:00 h ERROR cache'), { year: 2025 });
  assert.deepEqual(d.signatures.map((s) => s.first_seen.slice(0, 4)), ['2025', '2025', '2025']);
});

test('parseTimestamp with a plain year still works', () => {
  assert.equal(new Date(parseTimestamp('Jan  1 00:00:01 h x', 2030).ms).toISOString(), '2030-01-01T00:00:01.000Z');
});
