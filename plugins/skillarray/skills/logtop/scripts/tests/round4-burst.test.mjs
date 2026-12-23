import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { BURST_CASES, runBurst } from './fixtures/round4/harness.mjs';

test('the burst table: no false bursts, a warning when the baseline is too short, real spikes still found', async () => {
  const failed = [];
  for (const c of BURST_CASES) {
    const r = await runBurst(mod, c);
    if (r) failed.push(`${c.id}: ${r}`);
  }
  assert.deepEqual(failed, []);
});
