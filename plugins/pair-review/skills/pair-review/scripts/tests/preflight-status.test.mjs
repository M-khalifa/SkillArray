import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { preflightRun, throughPhase1, tmp, writeExchange } from './preflight-harness.mjs';
import { preflightStatusLine } from '../preflight-result.mjs';

async function toFinish(s) {
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, b.out + b.err);
  await writeExchange(s);
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(prep.code, 0, prep.out + prep.err);
}

test('report --json without --out leaves preflight/report.md alone and writes report.json', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  const md = await s.rr('report', '--run-dir', s.run);
  assert.equal(md.code, 0, md.out + md.err);
  const before = await fs.readFile(path.join(s.run, 'preflight', 'report.md'), 'utf8');
  assert.match(before, /^# Preflight result/);
  const js = await s.rr('report', '--run-dir', s.run, '--json');
  assert.equal(js.code, 0, js.out + js.err);
  assert.equal(await fs.readFile(path.join(s.run, 'preflight', 'report.md'), 'utf8'), before);
  assert.equal(JSON.parse(await fs.readFile(path.join(s.run, 'preflight', 'report.json'), 'utf8')).kind, 'preflight-result');
});

test('a Preflight run reports its own step: not a Preflight run is null, no result yet, finished, then manifest written', async (t) => {
  const plain = await tmp(t);
  assert.equal(await preflightStatusLine(plain), null);
  const s = await preflightRun(t);
  await toFinish(s);
  assert.match(await preflightStatusLine(s.run, { plansDirPath: s.plans }), /^preflight: no verified result yet .*next: audit --finish/);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.match(await preflightStatusLine(s.run, { plansDirPath: s.plans }), /^preflight finished: .*next: manifest, then report/);
  await s.rr('manifest', '--run-dir', s.run);
  const line = await preflightStatusLine(s.run, { plansDirPath: s.plans });
  assert.match(line, /^preflight finished: .*manifest\.json is written/);
  assert.doesNotMatch(line, /audit prepared/);
});

test('review-run status describes a Preflight run by its own step, not as "audit prepared"', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  const before = await s.rr('status', '--run-dir', s.run);
  assert.match(before.lines[0], /: preflight: no verified result yet .*next: audit --finish/);
  assert.doesNotMatch(before.lines[0], /audit prepared/);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.match((await s.rr('status', '--run-dir', s.run)).lines[0], /: preflight finished: .*next: manifest, then report/);
});
