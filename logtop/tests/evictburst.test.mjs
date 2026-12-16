import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const T0 = Date.parse('2025-03-01T10:00:00Z');
const stamp = (ms) => new Date(ms).toISOString();

function lines(withFatal) {
  const L = [];
  for (let m = 0; m < 60; m++) L.push(`${stamp(T0 + m * 60000)} ERROR steady failure`);
  for (let i = 0; i < 20; i++) L.push(`${stamp(T0 + 30 * 60000 + 1000 + i * 1000)} WARN noisy warning`);
  if (withFatal) L.push(`${stamp(T0 + 61 * 60000)} FATAL disk gone`);
  return `${L.join('\n')}\n`;
}

test('records of an evicted signature leave the burst totals', async () => {
  const kept = await digestOfText(lines(false), { maxSignatures: 2 });
  assert.equal(kept.bursts.length, 1, 'both signatures kept: the warning flood is a burst');
  const evicted = await digestOfText(lines(true), { maxSignatures: 2 });
  assert.equal(evicted.truncation.dropped_occurrences, 20);
  assert.equal(evicted.bursts.length, 0, JSON.stringify(evicted.bursts));
});
