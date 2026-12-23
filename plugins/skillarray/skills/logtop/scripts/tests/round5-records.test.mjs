import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { RECORD_SHAPES, runRecord, runNotRecords, runDropQuiet, runNoDoubleCount, runLongJson } from './fixtures/round5/harness.mjs';

test('H4/M5: every error and warning shape is kept, timed where readable, untimed and counted where not', async () => {
  const failed = [];
  for (const s of RECORD_SHAPES) {
    const r = await runRecord(mod, s);
    if (r) failed.push(`${s.id}: ${r}`);
  }
  assert.deepEqual(failed, []);
});

test('H4: prose and markdown with a level word later in the line are not records', async () => {
  assert.equal(await runNotRecords(mod), null);
});

test('H4: drop-quiet.log keeps its 3 errors among 1000 INFO lines', async () => {
  assert.equal(await runDropQuiet(mod), null);
});

test('L1: time-only and untimed-level records are not also counted as unparsed lines', async () => {
  assert.equal(await runNoDoubleCount(mod), null);
});

test('a JSON error line cut at 32k characters is still an error record', async () => {
  assert.equal(await runLongJson(mod), null);
});
