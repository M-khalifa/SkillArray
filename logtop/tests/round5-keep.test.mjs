import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { NM, runKeep, runOvermaskLog } from './fixtures/round5/harness.mjs';

test('M1: the reviewer must-not-mask list stays as written (named exceptions asserted as masked)', () => {
  const failed = [];
  for (const c of NM) {
    const r = runKeep(mod, c);
    if (r) failed.push(`${c}: ${r}`);
  }
  assert.deepEqual(failed, []);
});

test('M1: different errors in overmask.log stay different signatures', async () => {
  assert.equal(await runOvermaskLog(mod), null);
});
