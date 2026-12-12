import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectHistory, forecastFromRows, formatForecast } from '../cost-forecast.mjs';
import { costRowsOf } from '../build-report.mjs';

const WANTED = { A: 'model-A', B: 'model-B' };

// Seat tokens are [input, output]; null drops that seat's usage.
function manifestOf({ a = [100, 50], b = [200, 30], aud = [10, 5], models = WANTED } = {}) {
  const usage = (v) => (v === null ? undefined : { input_tokens: v[0], cached_input_tokens: 0, output_tokens: v[1] });
  return {
    reviewers: [
      { role: 'A', provider: 'openai', model_requested: models.A, usage: usage(a) },
      { role: 'B', provider: 'openai', model_resolved: models.B, usage: usage(b) },
    ],
    actors: [{ role: 'auditor', provider: 'openai', usage: usage(aud) }],
  };
}

async function addRun(root, name, { target, manifest = manifestOf(), age = 0 }) {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({ targetDir: target }));
  await fs.writeFile(path.join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  const when = new Date(Date.now() - age * 60000);
  await fs.utimes(path.join(dir, 'manifest.json'), when, when);
  return dir;
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cost-forecast-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'repo');
  await fs.mkdir(target);
  return { root, target };
}

test('forecast uses only runs with the same seat models', async (t) => {
  const { root, target } = await setup(t);
  await addRun(root, 'one', { target });
  await addRun(root, 'two', { target });
  await addRun(root, 'other', { target, manifest: manifestOf({ models: { A: 'model-A', B: 'model-X' } }) });
  const h = await collectHistory(root, target, WANTED);
  assert.equal(h.rows.length, 2);
  assert.equal(h.otherModels, 1);
});

test('a run of another repository is not counted at all', async (t) => {
  const { root, target } = await setup(t);
  await addRun(root, 'mine', { target });
  await addRun(root, 'theirs', { target: path.join(root, 'elsewhere') });
  const h = await collectHistory(root, target, WANTED);
  assert.equal(h.rows.length, 1);
  assert.equal(h.otherModels, 0);
});

test('forecast skips a run whose seat has no input figure', async (t) => {
  const { root, target } = await setup(t);
  await addRun(root, 'good', { target });
  await addRun(root, 'no-auditor', { target, manifest: manifestOf({ aud: null }) });
  await addRun(root, 'no-seat-b', { target, manifest: manifestOf({ b: null }) });
  const blank = manifestOf();
  blank.reviewers[0].usage = { output_tokens: 5 };
  await addRun(root, 'row-without-input', { target, manifest: blank });
  const h = await collectHistory(root, target, WANTED);
  assert.equal(h.rows.length, 1);
  assert.equal(h.noInput, 3);
});

test('forecast is the median and range of the newest 5', async (t) => {
  const { root, target } = await setup(t);
  // Newest first: 600, 500, 400, 300, 200, then the oldest (100) is dropped.
  for (const [i, tokens] of [600, 500, 400, 300, 200, 100].entries()) {
    await addRun(root, `r${i}`, { target, age: i, manifest: manifestOf({ a: [tokens, 0], b: [0, 0], aud: [0, 0] }) });
  }
  const f = forecastFromRows((await collectHistory(root, target, WANTED)).rows);
  assert.deepEqual({ tokens: f.tokens, low: f.low, high: f.high, runs: f.runs }, { tokens: 400, low: 200, high: 600, runs: 5 });
});

test('the median of an even count is the mean of the middle two', () => {
  assert.equal(forecastFromRows([{ tokens: 100 }, { tokens: 200 }, { tokens: 300 }, { tokens: 500 }]).tokens, 250);
  assert.equal(forecastFromRows([]), null);
});

test('a native-agent run (output null) marks the forecast as a lower bound', async (t) => {
  const { root, target } = await setup(t);
  const native = manifestOf();
  native.reviewers[0].usage = { new_input_tokens: 100, context_reread_tokens: 5, output_tokens: null };
  await addRun(root, 'native', { target, manifest: native });
  const h = await collectHistory(root, target, WANTED);
  const f = forecastFromRows(h.rows);
  assert.equal(f.lowerBound, true);
  assert.equal(f.tokens, 100 + 200 + 30 + 10 + 5);
  assert.match(formatForecast(f, { root, wanted: WANTED, history: h }), /Lower bound: native agents do not record output\./);
});

test('no history prints "forecast: none" and contains no dollar sign', async (t) => {
  const { root, target } = await setup(t);
  const h = await collectHistory(root, target, WANTED);
  const text = formatForecast(forecastFromRows(h.rows), { root, wanted: WANTED, history: h });
  assert.match(text, /^forecast: none\. No finished run of this repository with seat A model-A and seat B model-B under /);
  assert.equal(text.includes('$'), false);
  await addRun(root, 'one', { target });
  const h2 = await collectHistory(root, target, WANTED);
  const withHistory = formatForecast(forecastFromRows(h2.rows), { root, wanted: WANTED, falsification: true, history: h2 });
  assert.match(withHistory, /^forecast: about 395 new input \+ output tokens .*1 earlier run of this repository with the same models, no range.* Verifiers are not counted\.$/);
  assert.equal(withHistory.includes('$'), false);
});

test('an unreadable or malformed history file is skipped and counted, never thrown', async (t) => {
  const { root, target } = await setup(t);
  await addRun(root, 'good', { target });
  await addRun(root, 'bad-json', { target, manifest: '{not json' });
  await addRun(root, 'bad-shape', { target, manifest: { reviewers: 5 } });
  const h = await collectHistory(root, target, WANTED);
  assert.equal(h.rows.length, 1);
  assert.equal(h.unreadable, 2);
  assert.deepEqual(await collectHistory(path.join(root, 'missing'), target, WANTED), { rows: [], otherModels: 0, unreadable: 0, noInput: 0 });
});

test('costRowsOf orders seats, auditor and orchestrator and reads usage from either manifest shape', () => {
  const m = manifestOf();
  m.seat_usage = { orchestrator: { new_input_tokens: 7, context_reread_tokens: 1, output_tokens: null, calls: 2 } };
  const rows = costRowsOf(m);
  assert.deepEqual(rows.map((r) => [r.seat, r.newInput, r.output]), [['seat A', 100, 50], ['seat B', 200, 30], ['auditor', 10, 5], ['orchestrator', 7, null]]);
});
