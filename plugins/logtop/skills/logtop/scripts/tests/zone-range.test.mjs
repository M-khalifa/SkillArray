// A UTC offset beyond ±14:00 or with minutes over 59 is an unknown zone: read as UTC and warned, never a ~100 h shift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTimestamp } from '../digest.mjs';
import { zoneOk } from '../formats.mjs';
import { digestOfText } from './_helpers.mjs';

const zoneWarning = (d) => d.warnings.find((w) => w.type === 'unknown-zone')?.count ?? 0;

test('ISO offsets out of range are unknown zones read as UTC', async () => {
  for (const line of [
    '2025-03-10T09:00:00+99:99 ERROR disk full',
    '2025-03-10T09:00:00+9999 ERROR disk full',
    '2025-03-10T09:00:00-15:00 ERROR disk full',
    '2025-03-10T09:00:00+14:01 ERROR disk full',
    '2025-03-10T09:00:00+05:60 ERROR disk full',
    '2025-03-10 09:00:00 +99:99 ERROR disk full',
    '10 Mar 2025 09:00:00 +9999 ERROR disk full',
  ]) {
    const d = await digestOfText(`${line}\n`);
    assert.equal(d.signatures[0].first_seen, '2025-03-10T09:00:00.000Z', line);
    assert.equal(zoneWarning(d), 1, line);
  }
});

test('offsets up to ±14:00 still apply', async () => {
  const d = await digestOfText('2025-03-10T23:00:00+14:00 ERROR disk full\n2025-03-09T21:00:00-12:00 ERROR queue full\n');
  for (const s of d.signatures) assert.equal(s.first_seen, '2025-03-10T09:00:00.000Z', s.message);
  assert.equal(zoneWarning(d), 0);
  assert.equal(parseTimestamp('2025-03-10T09:00:00+05:30 x').ms, Date.UTC(2025, 2, 10, 3, 30));
});

test('access log and RFC 5424 offsets out of range are read as UTC', async () => {
  for (const line of ['10.0.0.1 - - [10/Mar/2025:09:00:00 +9999] "GET /a HTTP/1.1" 500 12', '<11>1 2025-03-10T09:00:00+99:99 h1 app - - - disk full']) {
    const d = await digestOfText(`${line}\n`);
    assert.equal(d.signatures[0].first_seen, '2025-03-10T09:00:00.000Z', line);
    assert.equal(zoneWarning(d), 1, line);
  }
});

test('zoneOk bounds', () => {
  for (const z of [null, 'Z', '+00:00', '+14:00', '-14:00', '+0530', '-09', '+13:59']) assert.equal(zoneOk(z), true, String(z));
  for (const z of ['+99:99', '+9999', '+14:01', '-15', '+05:60', '+1460']) assert.equal(zoneOk(z), false, z);
});
