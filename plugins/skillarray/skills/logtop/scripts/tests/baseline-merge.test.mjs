// baseline.resolved[] merges entries that share a recomputed key and never lists a signature that is still current.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildDigest } from '../digest.mjs';
import { withDir, sys } from './_helpers.mjs';

const lines = (...l) => `${l.join('\n')}\n`;
const baselineOf = (...sigs) => JSON.stringify({
  schema: 'logtop-digest/2', totals: { lines: 10 }, truncation: { dropped_occurrences: 0 }, signatures: sigs,
});

test('baseline entries that collapse to one template are listed once with summed counts', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'now.log');
    await fs.writeFile(log, lines(sys(0, 0, 'h', 'ERROR cache miss flood')));
    const bl = path.join(dir, 'bl.json');
    await fs.writeFile(bl, baselineOf(
      { key: 'aaaaaaaaaaaa', level: 'ERROR', count: 5, message: 'qzqx wvwv' },
      { key: 'bbbbbbbbbbbb', level: 'ERROR', count: 6, message: 'zxzx qwqw' },
    ));
    const d = await buildDigest([log], { year: 2025, baseline: bl });
    const keys = d.baseline.resolved.map((r) => r.key);
    assert.equal(new Set(keys).size, keys.length, JSON.stringify(d.baseline));
    assert.equal(d.baseline.resolved_total, keys.length);
    const merged = d.baseline.resolved.find((r) => r.message === '<*>');
    assert.ok(merged, JSON.stringify(d.baseline));
    assert.equal(merged.count, 11);
  });
});

test('a resolved entry whose recomputed key is a current signature is dropped', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'now.log');
    await fs.writeFile(log, lines(sys(0, 0, 'h', 'ERROR 12345 67890')));
    const bl = path.join(dir, 'bl.json');
    await fs.writeFile(bl, baselineOf(
      { key: 'aaaaaaaaaaaa', level: 'ERROR', count: 5, message: 'qzqx wvwv' },
    ));
    const d = await buildDigest([log], { year: 2025, baseline: bl });
    const current = new Set(d.signatures.map((s) => s.key));
    for (const r of d.baseline.resolved) assert.ok(!current.has(r.key), JSON.stringify({ r, current: [...current] }));
    assert.equal(d.baseline.resolved_total, d.baseline.resolved.length);
  });
});
