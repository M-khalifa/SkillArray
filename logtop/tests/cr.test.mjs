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
