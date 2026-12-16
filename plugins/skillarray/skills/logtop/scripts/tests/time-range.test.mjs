// A JSON time out of range (1e300, a huge negative number) is an invalid date, never a crash; every ISO output of a
// time goes through isoOf, which gives null for a time the Date range cannot hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isoOf, validMs, parseStructured } from '../formats.mjs';
import { digestOfText, withDir } from './_helpers.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

test('out-of-range JSON times are invalid dates, counted and warned, and the record stays', async () => {
  const d = await digestOfText([
    '{"level":"error","time":1e300,"msg":"disk full"}',
    '{"level":"error","time":-99999999999999999,"msg":"disk full"}',
    '{"level":"error","ts":1e20,"msg":"disk full"}',
    '{"level":"error","time":1741597200000,"msg":"queue full"}',
  ].join('\n'));
  assert.equal(d.totals.records, 4);
  const disk = d.signatures.find((s) => s.message === 'disk full');
  assert.equal(disk.count, 3);
  assert.equal(disk.first_seen, null);
  assert.ok(d.warnings.some((w) => w.type === 'invalid-date' && w.count === 3), JSON.stringify(d.warnings));
  assert.equal(d.signatures.find((s) => s.message === 'queue full').first_seen, '2025-03-10T09:00:00.000Z');
});

test('a cut JSON line and a time-only JSON line with a bad time do not crash', async () => {
  const d = await digestOfText([
    `{"level":"error","time":1e300,"msg":"disk full","pad":"${'x'.repeat(40000)}"}`,
    '{"time":1e300,"msg":"disk full"}',
  ].join('\n'));
  assert.equal(d.totals.records, 1);
});

test('the CLI exits 0 on the reviewer reproducer line', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'rob.log');
    await fs.writeFile(log, '{"level":"error","time":1e300,"msg":"disk failed"}\n{"level":"error","time":-99999999999999999,"msg":"disk failed"}\n');
    const r = spawnSync(process.execPath, [DIGEST, '--log', log, '--out', path.join(dir, 'o.json')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
});

test('validMs and isoOf bound times', () => {
  for (const v of [1e300, -1, -1e17, NaN, Infinity, Date.UTC(10000, 0, 1), null, '1']) assert.equal(validMs(v), false, String(v));
  assert.equal(validMs(0), true);
  assert.equal(isoOf(1e300), null);
  assert.equal(isoOf(NaN), null);
  assert.equal(isoOf(null), null);
  assert.equal(isoOf(8.64e15 + 1), null);
  assert.equal(isoOf(0), '1970-01-01T00:00:00.000Z');
  const deps = { parseIso: () => null, detectLevel: () => null };
  assert.equal(parseStructured('{"level":"error","time":1e300,"msg":"x"}', deps).badTime, true);
  assert.equal(parseStructured('{"level":"error","time":1741597200,"msg":"x"}', deps).ts, 1741597200000);
});
