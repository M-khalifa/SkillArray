import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { MUST_MASK, runMask, runSessionIds } from './fixtures/round5/harness.mjs';

test('H2/M3/M4: every reviewer secret form is masked in the digest and the Markdown', async () => {
  const failed = [];
  for (const c of MUST_MASK) {
    const r = await runMask(mod, c);
    if (r) failed.push(`${c.id}: ${r}`);
  }
  assert.deepEqual(failed, []);
});

test('H1: session ids are never listed in affected_ids; request ids still are', async () => {
  assert.equal(await runSessionIds(mod), null);
});
