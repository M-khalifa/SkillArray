import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText, sys } from './_helpers.mjs';
import { extractIds } from '../ids.mjs';

test('extractIds: key=value, JSON, header and camelCase forms; short and key-less values ignored', () => {
  assert.deepEqual(extractIds('x request_id=req-1001 y'), ['req-1001']);
  assert.deepEqual(extractIds('{"trace_id":"abcd1234ef","user_id": "u-77aa"}'), ['abcd1234ef', 'u-77aa']);
  assert.deepEqual(extractIds('x-request-id: r9f8e7 done'), ['r9f8e7']);
  assert.deepEqual(extractIds('requestId=AbC123'), ['AbC123']);
  assert.deepEqual(extractIds('id=ab user_id=xy plain text 12345'), []);
});

function incident({ pre = true } = {}) {
  const lines = [];
  for (let m = 0; m < 180; m += 6) lines.push(sys(Math.floor(m / 60), m % 60, 'h1', `ERROR background glitch request_id=bg-${1000 + m}`), sys(Math.floor(m / 60), m % 60, 'h1', `INFO ok request_id=ok-${1000 + m}`));
  if (pre) for (const m of [3, 4, 5]) lines.push(sys(0, m, 'h1', `ERROR queue full request_id=early-${m}`));
  for (let i = 0; i < 20; i++) lines.push(sys(2, 10 + Math.floor(i / 5), 'h1', `ERROR queue full request_id=req-${2000 + i}`, (i % 5) * 10));
  return `${lines.join('\n')}\n`;
}

test('affected ids come only from the window where the error is unusual', async () => {
  const d = await digestOfText(incident());
  const q = d.signatures.find((s) => s.message.startsWith('queue full'));
  assert.equal(q.reasons.includes('burst'), true);
  const ids = q.affected_ids;
  assert.equal(ids.total, 20);
  assert.equal(ids.ids[0], 'req-2000');
  assert.ok(!ids.ids.some((x) => x.startsWith('early-')));
  assert.equal(ids.capped, false);
  assert.ok(ids.windows.length >= 1 && ids.windows[0].start.startsWith('2025-03-10T02:10'));
});

test('baseline noise gets no id list', async () => {
  const d = await digestOfText(incident());
  const g = d.signatures.find((s) => s.message.startsWith('background glitch'));
  assert.equal(g.class, 'baseline');
  assert.deepEqual(g.affected_ids, { skipped: 'baseline' });
});

test('a signature without ids has affected_ids null', async () => {
  const d = await digestOfText('Mar 10 00:00:00 h ERROR plain\nMar 10 02:00:00 h INFO x\n');
  assert.equal(d.signatures[0].affected_ids, null);
});

test('implausibly large lists are flagged and warned about', async () => {
  const lines = [];
  for (let i = 0; i < 6; i++) lines.push(sys(Math.floor(i / 2), (i % 2) * 30, 'h', `INFO ok request_id=ok-${100 + i}`));
  for (let i = 0; i < 10; i++) lines.push(sys(2, 20 + (i >> 1), 'h', `ERROR dead request_id=bad-${100 + i}`, (i % 2) * 20));
  lines.push(sys(2, 55, 'h', 'INFO end'));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const s = d.signatures.find((x) => x.message.startsWith('dead'));
  assert.equal(s.affected_ids.total, 10);
  assert.equal(s.affected_ids.implausible, true);
  assert.ok(d.warnings.some((w) => w.type === 'id-list-large' && w.signature === s.id), JSON.stringify(d.warnings));
});

test('list is capped at 150 ids but the total is exact', async () => {
  const lines = [sys(0, 0, 'h', 'INFO start request_id=first-id')];
  for (let i = 0; i < 400; i++) lines.push(sys(2, 20 + Math.floor(i / 60), 'h', `ERROR many request_id=r-${10000 + i}`, i % 60));
  for (let i = 0; i < 2000; i++) lines.push(sys(0, 30 + (i % 25), 'h', `INFO load request_id=l-${10000 + i}`, i % 60));
  lines.push(sys(2, 59, 'h', 'INFO end'));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const s = d.signatures.find((x) => x.message.startsWith('many'));
  assert.equal(s.affected_ids.total, 400);
  assert.equal(s.affected_ids.ids.length, 150);
  assert.equal(s.affected_ids.capped, true);
  assert.equal(s.affected_ids.implausible, false);
});

test('ids are masked like any other output text', async () => {
  const lines = [sys(0, 0, 'h', 'INFO start')];
  for (let i = 0; i < 4; i++) lines.push(sys(2, 20, 'h', `ERROR rare user_id=jane${i}@example.com`, i));
  lines.push(sys(2, 59, 'h', 'INFO end'));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const ids = d.signatures[0].affected_ids.ids;
  assert.ok(ids.length === 4 && ids.every((x) => x === '<masked:email>'), JSON.stringify(ids));
});
