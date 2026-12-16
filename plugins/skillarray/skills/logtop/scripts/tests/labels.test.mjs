import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText, sys } from './_helpers.mjs';
import { renderMarkdown } from '../digest.mjs';

function lateErrorLog() {
  const lines = [];
  for (let m = 0; m < 120; m += 10) lines.push(sys(Math.floor(m / 60), m % 60, 'web1', 'INFO heartbeat'));
  for (const m of [100, 102, 104]) lines.push(sys(1, m - 60, 'web1', 'ERROR disk full on volume 7'));
  return `${lines.join('\n')}\n`;
}

test('the late-first-seen reason reads "first seen late in the log" while the code stays new', async () => {
  const d = await digestOfText(lateErrorLog());
  const s = d.signatures[0];
  assert.ok(s.reasons.includes('new'), String(s.reasons));
  assert.match(s.rank_reason, /anomaly \(first seen late in the log/);
  assert.ok(!/\(new[,)]/.test(s.rank_reason), s.rank_reason);
});

test('insufficient-baseline carries bucket_seconds and the message explains whole buckets', async () => {
  const lines = [];
  for (let m = 0; m < 8; m++) lines.push(sys(0, m, 'h1', 'INFO tick'));
  for (let s = 0; s < 60; s++) lines.push(sys(0, 5, 'h1', 'ERROR queue full', s));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const w = d.warnings.find((x) => x.type === 'insufficient-baseline');
  assert.ok(w, JSON.stringify(d.warnings));
  assert.equal(typeof w.bucket_seconds, 'number');
  const md = renderMarkdown(d);
  assert.match(md, new RegExp(`${w.observed_seconds} s observed, counted in whole ${w.bucket_seconds} s buckets, over a ${w.range_seconds} s log range`));
});

test('no host data: widest-impact line says so; one host and one record use singular', async () => {
  const none = renderMarkdown(await digestOfText('ERROR a b c\n'));
  assert.match(none, /^- 1 record, no time on the line/m);
  assert.ok(!/0 hosts|Hosts hit/.test(none), none);
  const one = renderMarkdown(await digestOfText(`${sys(1, 0, 'h1', 'ERROR boom')}\n`));
  assert.match(one, /^- Hosts hit: 1 \(/m);
  assert.match(one, /^- 1 record at /m);
  const many = renderMarkdown(await digestOfText(`${[sys(1, 0, 'h1', 'ERROR boom'), sys(1, 1, 'h2', 'ERROR boom')].join('\n')}\n`));
  assert.match(many, /^- Hosts hit: 2 \(/m);
  assert.match(many, /^- 2 records from /m);
});

test('unclassified label tells a missing timestamp from a too-short time range', async () => {
  const untimed = await digestOfText('ERROR a b c\n');
  assert.equal(untimed.signatures[0].class, 'unclassified');
  assert.match(untimed.signatures[0].rank_reason, /no timestamp/);
  const short = await digestOfText(`${[sys(1, 0, 'h1', 'ERROR boom'), sys(1, 1, 'h1', 'INFO ok')].join('\n')}\n`);
  assert.equal(short.signatures[0].class, 'unclassified');
  assert.match(short.signatures[0].rank_reason, /log time range too short to classify/);
});

test('level-dash lines without a time are all parsed; INFO lines are not records', async () => {
  const text = [
    'INFO - Working Directory: /tmp/work_3',
    'INFO - Opening file /tmp/work_3/DEVICE_output.jsn',
    'WARNING - widget map is empty while 12 item(s) exist - role may lack access',
    'ERROR - failed to write row 42 to table fact_example',
    'CRITICAL - parser stopped',
    'DEBUG - detail',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.logs[0].parsed_share, 1);
  assert.equal(d.warnings.some((w) => w.type === 'low-parsed-share'), false);
  assert.deepEqual(d.signatures.map((s) => s.level).sort(), ['CRITICAL', 'ERROR', 'WARN']);
  assert.equal(d.totals.records, 3);
  assert.ok(d.signatures.every((s) => !s.message.startsWith('ERROR -') && !s.message.startsWith('CRITICAL -')), JSON.stringify(d.signatures.map((s) => s.message)));
});
