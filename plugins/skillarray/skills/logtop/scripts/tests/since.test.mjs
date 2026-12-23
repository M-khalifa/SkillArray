import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSince, CorrelateError } from '../correlate.mjs';

test('--since rejects dates and times that roll over', () => {
  for (const bad of ['2025-02-30', '2025-02-29', '2025-13-01', '2025-04-31', '2025-03-10T25:00:00', '2025-03-10 10:61', '2025-03-10T10:00:61Z', '2025-00-10']) {
    assert.throws(() => resolveSince('.', bad), CorrelateError, bad);
  }
});

test('--since accepts real dates, including Feb 29 in a leap year', () => {
  assert.equal(resolveSince('.', '2024-02-29'), Date.UTC(2024, 1, 29));
  assert.equal(resolveSince('.', '2025-03-10T10:00:00Z'), Date.UTC(2025, 2, 10, 10));
  assert.equal(resolveSince('.', '2025-03-10 10:00'), Date.UTC(2025, 2, 10, 10));
  assert.equal(resolveSince('.', '2025-03-10T10:00:00+02:00'), Date.UTC(2025, 2, 10, 8));
});
