import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SEAT_CLI_VERSION, qualRecord, tmp } from './preflight-harness.mjs';
import { RECORD_FORMAT, attemptEvidenceRecorded, decodeMechanism, recordMechanism, verifyRecord } from '../qualification-record.mjs';
import { isolationFailures } from '../preflight-result.mjs';

const NOW = new Date('2026-12-01T00:00:00Z');
const seats = [{ role: 'A', runtime: 'claude', transport: 'cli' }];
const check = (record) => isolationFailures({ qualifications: [record], skill: 'cross-review', seats, os: process.platform, cliVersions: { claude: [SEAT_CLI_VERSION] }, now: NOW });

test('the mechanism decoder maps only sandbox and profile; an absent field is the legacy sandbox; anything else is unknown', () => {
  assert.equal(decodeMechanism('profile'), 'profile');
  assert.equal(decodeMechanism('sandbox'), 'sandbox');
  assert.equal(decodeMechanism(undefined), 'sandbox');
  for (const bad of ['Profile', 'legacy', '', 0, false, {}]) assert.equal(decodeMechanism(bad), null, `${JSON.stringify(bad)} is not a mechanism`);
  assert.equal(recordMechanism({ mechanism: 'bogus' }), null);
  assert.equal(recordMechanism({}), 'sandbox');
});

test('a record with an unknown mechanism is refused with a clear message, never read as the legacy route', async (t) => {
  const dir = await tmp(t);
  const bogus = await qualRecord(dir, 'claude', { mechanism: 'bogus' });
  const r = check(bogus);
  assert.match(r.failures.join('\n'), /unknown mechanism "bogus"; it must be sandbox or profile/);
  assert.doesNotMatch(r.failures.join('\n'), /no qualification for/);
  assert.match(verifyRecord(bogus, { currentCliVersion: SEAT_CLI_VERSION }).problems.join('\n'), /unknown mechanism "bogus"/);
});

test('records written before the attempt-evidence format are valid and marked "attempt evidence not recorded"; new records are not marked', async (t) => {
  const dir = await tmp(t);
  const whole = await qualRecord(dir, 'claude');
  assert.equal(whole.recordFormat, RECORD_FORMAT);
  assert.equal(attemptEvidenceRecorded(whole), true);
  assert.deepEqual(check(whole).limits, []);
  const legacy = { ...whole };
  delete legacy.recordFormat;
  delete legacy.attempts;
  assert.equal(attemptEvidenceRecorded(legacy), false);
  const r = check(legacy);
  assert.deepEqual(r.failures, [], 'an old record stays valid');
  assert.match(r.limits.join('\n'), /attempt evidence not recorded/);
});

test('a new-format record whose passed test has no attempt evidence is refused', async (t) => {
  const dir = await tmp(t);
  const whole = await qualRecord(dir, 'claude');
  assert.deepEqual(verifyRecord(whole, { currentCliVersion: SEAT_CLI_VERSION }).problems, []);
  const noAttempt = { ...whole, attempts: { ...whole.attempts, network: undefined } };
  assert.match(verifyRecord(noAttempt, { currentCliVersion: SEAT_CLI_VERSION }).problems.join('\n'), /test network passed with no canary attempt recorded/);
});
