import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const T0 = Date.parse('2025-03-01T00:00:00Z');
const stamp = (ms) => new Date(ms).toISOString();

test('an errors-only log with hours between errors still detects a burst and shows no range-sparse warning', async () => {
  const L = [];
  for (let h = 0; h < 7 * 24; h += 2) for (let k = 0; k < 3; k++) L.push([T0 + h * 3600000 + k * 1000, 'ERROR upstream timed out']);
  for (let i = 0; i < 8; i++) L.push([T0 + 3 * 86400000 + 1800000 + i * 5000, 'ERROR worker crashed']);
  L.sort((a, b) => a[0] - b[0]);
  const d = await digestOfText(`${L.map(([t, m]) => `${stamp(t)} ${m}`).join('\n')}\n`);
  assert.equal(d.bursts.length, 1, JSON.stringify(d.bursts));
  assert.equal(d.warnings.some((w) => w.type === 'range-sparse'), false, JSON.stringify(d.warnings));
});
