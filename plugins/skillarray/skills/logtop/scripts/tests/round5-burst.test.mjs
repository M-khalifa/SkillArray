import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { burstLogs, runBurstCase } from './fixtures/round5/harness.mjs';

test('H3/M2: schedules give no false burst, genuine bursts are found (reviewer burst set)', async () => {
  const failed = [];
  for (const [name, text] of Object.entries(burstLogs())) {
    const r = await runBurstCase(mod, name, text);
    if (r) failed.push(`${name}: ${r}`);
  }
  assert.deepEqual(failed, []);
});
