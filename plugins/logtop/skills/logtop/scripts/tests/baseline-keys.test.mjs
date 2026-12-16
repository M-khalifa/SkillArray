// baseline.resolved[].key is recomputed from the level and template written next to it, never copied from the
// --baseline file, so a hand-made file cannot put its own 12-hex text into the digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildDigest } from '../digest.mjs';
import { withDir, sys } from './_helpers.mjs';

const lines = (...l) => `${l.join('\n')}\n`;
const keyOf = (level, message) => createHash('sha1').update(`${level}|${message}`).digest('hex').slice(0, 12);

test('a crafted baseline key is not echoed; the resolved key matches its level and template', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'now.log');
    await fs.writeFile(log, lines(sys(0, 0, 'h', 'ERROR cache miss flood')));
    const bl = path.join(dir, 'bl.json');
    await fs.writeFile(bl, JSON.stringify({
      schema: 'logtop-digest/2', totals: { lines: 10 }, truncation: { dropped_occurrences: 0 },
      signatures: [
        { key: 'abcdef012345', level: 'ERROR', count: 3, message: 'open table' },
        { key: 'fedcba987654', level: 'NOPE', count: 2, message: 'not a list word qzqx' },
      ],
    }));
    const d = await buildDigest([log], { year: 2025, baseline: bl });
    const text = JSON.stringify(d);
    assert.ok(!text.includes('abcdef012345') && !text.includes('fedcba987654'), text);
    assert.equal(d.baseline.resolved.length, 2);
    for (const r of d.baseline.resolved) assert.equal(r.key, keyOf(r.level, r.message));
  });
});

test('a real baseline keeps the same keys for its resolved signatures', async () => {
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log');
    const b = path.join(dir, 'b.log');
    await fs.writeFile(a, lines(sys(0, 0, 'h', 'ERROR disk slow'), sys(0, 10, 'h', 'ERROR cache miss flood')));
    await fs.writeFile(b, lines(sys(0, 0, 'h', 'ERROR cache miss flood')));
    const first = await buildDigest([a], { year: 2025 });
    const bl = path.join(dir, 'a.json');
    await fs.writeFile(bl, JSON.stringify(first));
    const second = await buildDigest([b], { year: 2025, baseline: bl });
    const gone = first.signatures.find((s) => s.message === 'disk slow');
    assert.deepEqual(second.baseline.resolved.map((r) => r.key), [gone.key]);
  });
});
