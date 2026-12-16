import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as mod from '../digest.mjs';
import { TS_SHAPES, runShape, digestWith } from './fixtures/round4/harness.mjs';

test('every timestamp shape keeps its record, its time (or a counted no-time) and its visible prefix', async () => {
  const failed = [];
  for (const s of TS_SHAPES) {
    const r = await runShape(mod, s);
    if (r) failed.push(`${s.id}: ${r}`);
  }
  assert.deepEqual(failed, []);
});

test('a mixed log keeps every error and warning record: none dropped', async () => {
  const text = `${TS_SHAPES.map((s) => s.line).join('\n')}\n`;
  const { d } = await digestWith(mod, { 'mix.log': text });
  assert.equal(d.totals.records, TS_SHAPES.length, JSON.stringify(d.signatures.map((s) => s.message)));
  const untimed = TS_SHAPES.filter((s) => s.first === 'untimed').length;
  assert.ok(d.logs[0].no_timestamp_records >= untimed, String(d.logs[0].no_timestamp_records));
});

test('the reviewer fixtures m3.log and m3b.log keep all their error and warning records', async () => {
  const dir = new URL('./fixtures/round4/', import.meta.url);
  const m3 = await digestWith(mod, { 'm3.log': await fs.readFile(new URL('m3.log', dir)) });
  const msgs = m3.d.signatures.map((s) => s.message).join('\n');
  assert.equal(m3.d.totals.records, 8, msgs);
  // `ValueError: compose trace` is `<*>: <*>`: the text after an exception class is a dropped value
  for (const w of ['compose prefixed failure', 'pipe separated failure', 'level first pipe failure', 'tag pid failure', '<*>: <*>', 'json compose']) assert.ok(msgs.includes(w), `${w} missing from ${msgs}`);
  const m3b = await digestWith(mod, { 'm3b.log': await fs.readFile(new URL('m3b.log', dir)) });
  assert.equal(m3b.d.totals.records, 5, JSON.stringify(m3b.d.signatures.map((s) => s.message)));
  assert.equal(m3b.d.signatures.filter((s) => s.first_seen === null).length, 0);
});
