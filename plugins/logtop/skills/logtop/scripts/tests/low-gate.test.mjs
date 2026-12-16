// Output gate and baseline bounds: crafted baseline counts and line totals cannot pass through as huge or
// non-integer numbers, RFC 5424 level words do not stay in the template, and the last gate accepts only fixed error
// codes, generated ids of the real shapes and finite numbers in a safe range.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildDigest, validateProjection } from '../digest.mjs';
import { withDir, digestOfText } from './_helpers.mjs';

const LOG = '2026-03-01T10:00:00Z ERROR disk full\n2026-03-01T10:00:01Z ERROR cache miss\n2026-03-01T10:00:02Z ERROR queue full\n';

test('crafted baseline counts and totals are bounded safe integers', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'a.log');
    await fs.writeFile(log, LOG);
    const first = await buildDigest([log], { year: 2026 });
    const by = Object.fromEntries(first.signatures.map((s) => [s.message, s]));
    const crafted = {
      ...first,
      totals: { ...first.totals, lines: '1e308' },
      signatures: [
        { ...by['disk full'], count: 1e300 },
        { ...by['cache miss'], count: 2.5 },
        { ...by['queue full'], count: -4 },
        { key: 'abcdefabcdef', level: 'ERROR', message: 'ServiceNow failed for Target', count: Number.MAX_SAFE_INTEGER },
      ],
    };
    const base = path.join(dir, 'base.json');
    await fs.writeFile(base, JSON.stringify(crafted));
    const d = await buildDigest([log], { year: 2026, baseline: base });
    for (const s of d.signatures) {
      const c = s.vs_baseline.previous_count;
      assert.ok(Number.isSafeInteger(c) && c >= 0 && c <= 1e12, `${s.message}: ${c}`);
      assert.equal(c, 0, s.message);
    }
    const resolved = d.baseline.resolved;
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].count, 0);
    assert.equal(resolved[0].message ?? resolved[0].template, '<*>');
    const text = JSON.stringify(d);
    assert.equal(/ServiceNow|Target|1e\+?300|e\+\d/.test(text), false, text);
  });
});

test('RFC 5424: the level word is not kept in the template and PRI or word level give one signature', async () => {
  const d = await digestOfText([
    '<11>1 2026-03-01T10:00:00Z host1 app 1 - - ERROR disk full',
    '<11>1 2026-03-01T10:00:01Z host1 app 1 - - disk full',
    '<14>1 2026-03-01T10:00:02Z host1 app 1 - - ERROR: disk full',
    '<11>1 2026-03-01T10:00:03Z host1 app 1 - - [ERROR] disk full',
  ].join('\n') + '\n');
  assert.deepEqual(d.signatures.map((s) => [s.level, s.message, s.count]), [['ERROR', 'disk full', 4]]);
});

test('the last gate keeps fixed codes, real id shapes and safe finite numbers only', () => {
  const counts = { invalid_fields: 0 };
  const out = validateProjection({
    a: 'ENOENT', b: 'EZQSECRETVALUE', c: 'ERR_ZQ_LEAK', d: 'Z_DATA_ERROR', e: 'S001', f: 'S12345678901', g: 'B3', h: 'B123456',
    i: 'L2', j: 'P1', k: 'P123456', l: 'HOST-0a1b2c', m: 'abcdef012345', n: 1e300, o: -5, p: 42, q: 1.5,
  }, counts);
  assert.deepEqual(out, {
    a: 'ENOENT', b: '<invalid>', c: '<invalid>', d: 'Z_DATA_ERROR', e: 'S001', f: '<invalid>', g: 'B3', h: '<invalid>',
    i: 'L2', j: 'P1', k: '<invalid>', l: 'HOST-0a1b2c', m: 'abcdef012345', n: null, o: -5, p: 42, q: 1.5,
  });
  assert.equal(counts.invalid_fields, 6);
});
