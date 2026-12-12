import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

test('a CR-only file is split into lines', async () => {
  const text = '2025-03-10 10:00:00 ERROR one failed\r2025-03-10 10:00:01 INFO ok\r2025-03-10 10:00:02 ERROR two failed\r';
  const d = await digestOfText(text);
  assert.equal(d.logs[0].lines, 3);
  assert.equal(d.totals.records, 2);
  assert.equal(d.signatures.length, 2);
  assert.equal(d.logs[0].unparsed_lines, 0);
});

test('CRLF and LF lines are counted once each, also when CRLF straddles a read chunk', async () => {
  const pad = 'x'.repeat(65535 - '2025-03-10 10:00:00 INFO '.length);
  const text = `2025-03-10 10:00:00 INFO ${pad}\r\n2025-03-10 10:00:01 ERROR after chunk\r\n2025-03-10 10:00:02 INFO tail\n`;
  const d = await digestOfText(text);
  assert.equal(d.logs[0].lines, 3);
  assert.equal(d.totals.records, 1);
});

test('mixed LF, CRLF and CR endings', async () => {
  const d = await digestOfText('2025-03-10 10:00:00 ERROR a\n2025-03-10 10:00:01 ERROR b\r\n2025-03-10 10:00:02 ERROR c\r2025-03-10 10:00:03 ERROR d');
  assert.equal(d.logs[0].lines, 4);
  assert.equal(d.totals.records, 4);
});

test('CR CR LF is one line end, also when it straddles a read chunk', async () => {
  const d = await digestOfText('2025-03-10 10:00:00 ERROR job failed\r\r\nTraceback (most recent call last):\r\r\n  File "/srv/w.py", line 4, in main\r\r\nKeyError: x\r\r\n');
  assert.equal(d.logs[0].lines, 4);
  assert.equal(d.totals.records, 1);
  assert.equal(d.logs[0].unparsed_lines, 0);
  for (const [tail, fill] of [['\r\r\n', 65535], ['\r\r\n', 65534], ['\r\r\r\n', 65534], ['\r\r\r\n', 65533]]) {
    const pad = 'x'.repeat(fill - '2025-03-10 10:00:00 INFO '.length);
    const e = await digestOfText(`2025-03-10 10:00:00 INFO ${pad}${tail}2025-03-10 10:00:01 ERROR after chunk\n`);
    assert.equal(e.logs[0].lines, 2, JSON.stringify(tail));
  }
  const pad2 = 'x'.repeat(65535 - '2025-03-10 10:00:00 INFO '.length);
  const f = await digestOfText(`2025-03-10 10:00:00 INFO ${pad2}\r\r2025-03-10 10:00:01 ERROR after chunk\n`);
  assert.equal(f.logs[0].lines, 3, 'CR CR without LF is two line ends');
});
