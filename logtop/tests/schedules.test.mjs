// Schedules annotate, they do not hide: a schedule active for part of the log, two schedules with different
// periods, and half-period offsets are not bursts; a new signature inside a scheduled minute is still a burst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const T0 = Date.UTC(2026, 2, 1, 0, 0, 0);
const at = (min, s = 0) => new Date(T0 + min * 60000 + s * 1000).toISOString();

// minutes: total log length; runs: minute offsets where a 6-record run of `msg` starts; extra: [minute, count, msg]
function log(minutes, runs, extra = []) {
  const L = [];
  for (let m = 0; m < minutes; m++) L.push([m * 60, `${at(m)} INFO heartbeat`]);
  for (const r of runs) for (let i = 0; i < 6; i++) L.push([r * 60 + 5 + i, `${at(r, 5 + i)} ERROR backup job failed`]);
  for (const [m, n, msg] of extra) for (let i = 0; i < n; i++) L.push([m * 60 + 20 + i, `${at(m, 20 + i)} ERROR ${msg}`]);
  L.sort((a, b) => a[0] - b[0]);
  return `${L.map((x) => x[1]).join('\n')}\n`;
}
const hours = (from, to, minute, every = 1) => Array.from({ length: Math.floor((to - from) / every) }, (_, i) => (from + i * every) * 60 + minute);
const scheduled = (d) => d.warnings.filter((w) => w.type === 'periodic-activity');

test('F8: a schedule active only part of the log is not a burst (office hours, late start, early stop)', async () => {
  for (const [name, runs] of [['part', hours(8, 15, 10)], ['late', hours(12, 24, 10)], ['early-stop', [0, 60, 120, 180]]]) {
    const d = await digestOfText(log(name === 'early-stop' ? 600 : 1440, runs), { year: 2026 });
    assert.equal(d.bursts.length, 0, `${name}: ${JSON.stringify(d.bursts.map((b) => b.start))}`);
    assert.ok(scheduled(d).length >= 1, `${name}: ${JSON.stringify(d.warnings)}`);
  }
});

test('F8: two schedules with different periods (and a half-period offset) are both found', async () => {
  const cases = [
    ['hourly+4-hourly', 1440, [...hours(0, 24, 10), ...hours(0, 24, 40, 4)]],
    ['30min+6-hourly', 1440, [...Array.from({ length: 48 }, (_, i) => i * 30 + 3), ...hours(0, 24, 47, 6)]],
    ['hourly+2-hourly', 600, [...hours(0, 10, 0), 15, 135, 255, 375, 495]],
  ];
  for (const [name, minutes, runs] of cases) {
    const d = await digestOfText(log(minutes, [...new Set(runs)].sort((a, b) => a - b)), { year: 2026 });
    assert.equal(d.bursts.length, 0, `${name}: ${JSON.stringify(d.bursts.map((b) => b.start))}`);
    assert.equal(scheduled(d).length, 2, `${name}: ${JSON.stringify(scheduled(d))}`);
  }
});

test('F9: a new signature in the same minute as a scheduled run is reported as a burst', async () => {
  const d = await digestOfText(log(600, hours(0, 10, 0), [[240, 6, 'disk full on volume']]), { year: 2026 });
  assert.equal(d.bursts.length, 1, JSON.stringify(d.warnings));
  const disk = d.signatures.find((s) => s.message.startsWith('disk full'));
  assert.ok(d.bursts[0].top_signatures.some((x) => x.id === disk.id), JSON.stringify(d.bursts[0]));
  assert.ok(disk.reasons.includes('burst'), JSON.stringify(disk.reasons));
  assert.equal(d.bursts[0].reason, 'new-in-schedule');
  assert.equal(d.bursts[0].schedule, 'P1');
});

test('F9: a new signature that recurs in later runs is a burst where it first appears', async () => {
  const d = await digestOfText(log(600, hours(0, 10, 0), [[240, 6, 'disk full on volume'], [300, 6, 'disk full on volume'], [360, 6, 'disk full on volume']]), { year: 2026 });
  const disk = d.signatures.find((s) => s.message.startsWith('disk full'));
  const first = d.bursts.find((b) => b.start.startsWith('2026-03-01T04:00'));
  assert.ok(first, JSON.stringify(d.bursts.map((b) => b.start)));
  assert.equal(first.reason, 'new-in-schedule');
  assert.ok(first.top_signatures.some((x) => x.id === disk.id));
});

test('F9: an incident that lands on the slot between two nightly runs is still a burst', async () => {
  const L = [];
  for (let m = 0; m < 2880; m += 5) L.push([m * 60, `${at(m)} INFO heartbeat`]);
  for (const [start, msg] of [[120, 'backup job failed'], [840, 'payment gateway refused'], [1560, 'backup job failed']]) {
    for (let i = 0; i < 20; i++) for (let k = 0; k < 15; k++) L.push([(start + i) * 60 + k, `${at(start + i, k)} ERROR ${msg}`]);
  }
  L.sort((a, b) => a[0] - b[0]);
  const d = await digestOfText(`${L.map((x) => x[1]).join('\n')}\n`, { year: 2026 });
  const pay = d.signatures.find((s) => s.message.startsWith('payment'));
  assert.equal(d.bursts.length, 1, JSON.stringify(d.warnings));
  assert.ok(d.bursts[0].top_signatures.some((x) => x.id === pay.id));
});

test('F8: one run half a period late does not change the period', async () => {
  const d = await digestOfText(log(600, [0, 60, 120, 210, 240, 300, 360, 420, 480, 540]), { year: 2026 });
  const p = scheduled(d);
  assert.equal(p.length, 1, JSON.stringify(d.warnings));
  assert.equal(p[0].period_seconds, 3600);
});

test('dense random incidents are not a schedule (fill must beat chance)', async () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const starts = new Set();
  while (starts.size < 120) starts.add(Math.floor(rnd() * 2880));
  const d = await digestOfText(log(2880, [...starts].sort((a, b) => a - b)), { year: 2026 });
  assert.equal(scheduled(d).length, 0, JSON.stringify(scheduled(d)));
});

test('controls: a lone incident is a burst; an off-phase incident inside a schedule is a burst', async () => {
  const lone = await digestOfText(log(1440, [], [[810, 20, 'disk full on volume']]), { year: 2026 });
  assert.equal(lone.bursts.length, 1);
  const off = await digestOfText(log(1440, hours(0, 24, 10), [[810, 20, 'disk full on volume']]), { year: 2026 });
  assert.equal(off.bursts.length, 1, JSON.stringify(off.warnings));
});
