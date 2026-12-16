import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { MUST_MASK, MUST_KEEP, runMaskMust, runMustKeep } from './fixtures/round4/harness.mjs';

test('every must-mask case leaves no secret value in the digest or the Markdown', async () => {
  const failed = [];
  for (const c of MUST_MASK) {
    const r = await runMaskMust(mod, c);
    if (r) failed.push(`${c.id}: ${r}`);
  }
  assert.deepEqual(failed, []);
});

test('every must-keep phrase stays readable and no secret is counted', async () => {
  const failed = [];
  for (const t of MUST_KEEP) {
    const r = await runMustKeep(mod, t);
    if (r) failed.push(`${t}: ${r}`);
  }
  assert.deepEqual(failed, []);
});
