import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

function lines(n, level, word) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(`2025-03-10T10:${String(i % 60).padStart(2, '0')}:00Z ${level} ${word} ${'x'.repeat(i % 7)}${String.fromCharCode(97 + (i % 26))}k${i}z failed`);
  return out;
}

test('a later FATAL signature evicts the lowest-severity, lowest-count signature at the cap', async () => {
  const text = [...lines(3, 'WARN', 'cache'), '2025-03-10T11:00:00Z WARN cache key common stale', '2025-03-10T11:00:01Z WARN cache key common stale',
    '2025-03-10T11:01:00Z FATAL database corrupted', '2025-03-10T11:01:01Z FATAL database corrupted'].join('\n');
  const d = await digestOfText(`${text}\n`, { maxSignatures: 2 });
  const levels = d.signatures.map((s) => s.level);
  assert.ok(levels.includes('FATAL'), JSON.stringify(d.signatures.map((s) => [s.level, s.message])));
  assert.equal(d.signatures.length, 2);
});

test('totals count every record by level, dropped ones included, and dropped_by_level lists them', async () => {
  const text = [...lines(30, 'WARN', 'cache'), '2025-03-10T11:01:00Z FATAL database corrupted', '2025-03-10T11:01:01Z FATAL database corrupted'];
  const d = await digestOfText(`${text.join('\n')}\n`, { maxSignatures: 3 });
  assert.equal(d.totals.occurrences_by_level.WARN, 30);
  assert.equal(d.totals.occurrences_by_level.FATAL, 2);
  const kept = d.signatures.reduce((n, s) => n + s.count, 0);
  const dropped = Object.values(d.totals.dropped_by_level).reduce((a, b) => a + b, 0);
  assert.equal(kept + dropped, 32);
  assert.equal(d.totals.dropped_by_level.FATAL ?? 0, 0);
  assert.equal(dropped, d.truncation.dropped_occurrences);
});

test('evictionVictim does not scan when the incoming level is the least severe', async () => {
  const { evictionVictim } = await import('../digest.mjs');
  let scans = 0;
  const state = { sigs: { values() { scans += 1; return [][Symbol.iterator](); } } };
  assert.equal(evictionVictim(state, 'WARN'), null);
  assert.equal(scans, 0);
  evictionVictim(state, 'ERROR');
  assert.equal(scans, 1);
});
