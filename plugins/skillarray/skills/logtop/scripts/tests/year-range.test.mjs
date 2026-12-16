// A time past 9999-12-31T23:59:59Z (from --year or a zone offset) cannot be written as an ISO time: the record is kept
// without a timestamp and counted as an invalid date, and no output field becomes <invalid>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const SYS = 'Jan 10 10:00:00 dbhost01 app[12]: ERROR disk full\n';

for (const year of [10000, 275760, 275761, 999999]) {
  test(`--year ${year}: the syslog ERROR record is kept without a timestamp`, async () => {
    const d = await digestOfText(SYS, { year });
    assert.equal(d.totals.records, 1, JSON.stringify(d.logs[0].coverage));
    assert.equal(d.signatures[0].first_seen, null);
    assert.equal(d.signatures[0].no_timestamp_count, 1);
    assert.equal(d.privacy.suppressed.invalid_fields, 0);
    assert.ok(d.warnings.some((w) => w.type === 'invalid-date' && w.count === 1), JSON.stringify(d.warnings));
  });
}

test('a zone offset that moves 9999-12-31 past the year 9999 gives no timestamp, not <invalid>', async () => {
  const d = await digestOfText('2025-03-10T10:00:00Z ERROR disk full\n9999-12-31T23:59:59-14:00 ERROR far future line\n');
  assert.equal(d.totals.records, 2);
  const far = d.signatures.find((s) => s.message.endsWith('line'));
  assert.equal(far.first_seen, null);
  assert.equal(far.no_timestamp_count, 1);
  assert.equal(d.privacy.suppressed.invalid_fields, 0);
});

test('JSON, logfmt, RFC 5424 and access-log times past the year 9999 give no timestamp, not <invalid>', async () => {
  const d = await digestOfText([
    '{"time":"9999-12-31T23:59:59-14:00","level":"error","msg":"json disk full"}',
    'time=9999-12-31T23:59:59-14:00 level=error msg="logfmt disk full"',
    '<11>1 9999-12-31T23:59:59-14:00 h a - - - syslog disk full',
    '10.0.0.1 - - [31/Dec/9999:23:59:59 -1400] "GET /x HTTP/1.1" 500 1 "-" "-"',
  ].join('\n'));
  assert.equal(d.totals.records, 4);
  for (const s of d.signatures) assert.equal(s.first_seen, null, s.message);
  assert.equal(d.privacy.suppressed.invalid_fields, 0);
  assert.ok(d.warnings.some((w) => w.type === 'invalid-date' && w.count === 4), JSON.stringify(d.warnings));
});

test('the last ISO time that fits is still read', async () => {
  const d = await digestOfText('9999-12-31T23:59:59Z ERROR disk full\n');
  assert.equal(d.signatures[0].first_seen, '9999-12-31T23:59:59.000Z');
});
