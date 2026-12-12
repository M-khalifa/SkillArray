import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText, sys } from './_helpers.mjs';

function burstLog({ withBurst = true } = {}) {
  const lines = [];
  for (let m = 0; m < 180; m += 10) lines.push(sys(Math.floor(m / 60), m % 60, 'h1', 'ERROR db timeout'), sys(Math.floor(m / 60), m % 60, 'h1', 'INFO tick', 30));
  for (const m of [86, 87, 88]) lines.push(sys(1, m - 60, 'h1', 'WARN heartbeat lost'));
  if (withBurst) {
    for (let m = 90; m < 95; m++) for (let s = 0; s < 20; s++) lines.push(sys(1, m - 60, 'h1', 'ERROR queue full', s * 2));
    for (const s of [5, 15, 25, 35]) lines.push(sys(1, 31, 'h1', 'ERROR db timeout', s));
  }
  return `${lines.join('\n')}\n`;
}

test('a burst is found with exact start and end', async () => {
  const d = await digestOfText(burstLog());
  assert.equal(d.bursts.length, 1);
  const b = d.bursts[0];
  assert.equal(b.id, 'B1');
  assert.equal(b.start, '2025-03-10T01:30:00.000Z');
  assert.equal(b.end, '2025-03-10T01:34:38.000Z');
  assert.ok(b.records >= 100, String(b.records));
  assert.equal(b.bucket_seconds, 60);
});

test('top signatures of the burst are listed with their window counts', async () => {
  const d = await digestOfText(burstLog());
  const queue = d.signatures.find((s) => s.message === 'queue full');
  assert.equal(d.bursts[0].top_signatures[0].id, queue.id);
  assert.equal(d.bursts[0].top_signatures[0].count, 100);
});

test('quiet-window comparison: what rose and what fell silent', async () => {
  const d = await digestOfText(burstLog());
  const b = d.bursts[0];
  const idOf = (msg) => d.signatures.find((s) => s.message === msg).id;
  assert.ok(b.rose.some((r) => r.id === idOf('queue full') && r.before === 0 && r.during === 100), JSON.stringify(b.rose));
  assert.ok(b.fell_silent.some((r) => r.id === idOf('heartbeat lost') && r.before === 3 && r.during === 0), JSON.stringify(b.fell_silent));
  assert.ok(b.prior_window.end <= b.start);
});

test('signatures inside a burst carry the burst reason', async () => {
  const d = await digestOfText(burstLog());
  assert.ok(d.signatures.find((s) => s.message === 'queue full').reasons.includes('burst'));
  assert.ok(!d.signatures.find((s) => s.message === 'heartbeat lost').reasons.includes('burst'));
});

test('a flat log has no burst', async () => {
  const d = await digestOfText(burstLog({ withBurst: false }));
  assert.deepEqual(d.bursts, []);
});

test('bursts are listed in the Markdown output', async () => {
  const { renderMarkdown } = await import('../digest.mjs');
  const md = renderMarkdown(await digestOfText(burstLog()));
  assert.match(md, /## Bursts/);
  assert.match(md, /B1 2025-03-10T01:30:00/);
});

test('a burst is found when it is the only error activity in the log', async () => {
  const lines = [];
  for (let m = 0; m < 120; m += 10) lines.push(sys(Math.floor(m / 60), m % 60, 'h1', 'INFO tick'));
  for (let m = 50; m < 55; m++) for (let s = 0; s < 20; s++) lines.push(sys(0, m, 'h1', 'ERROR only burst', s * 2));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  assert.equal(d.bursts.length, 1);
  assert.equal(d.bursts[0].start, '2025-03-10T00:50:00.000Z');
  assert.equal(d.bursts[0].records, 100);
});
