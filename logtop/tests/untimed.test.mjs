import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

test('a stack trace right under an INFO line belongs to that line, not an untimed ERROR', async () => {
  const text = [
    '2025-03-01T10:00:08Z INFO retrying after error',
    'java.lang.RuntimeException: logged at info',
    '\tat com.example.Retry.go(Retry.java:1)',
    '\tat com.example.Retry.go(Retry.java:2)',
    '2025-03-01T10:00:09Z INFO next',
    'Traceback (most recent call last):',
    '  File "/srv/a.py", line 1, in f',
    'ValueError: x',
    '2025-03-01T10:00:10Z INFO done',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.signatures.length, 0, JSON.stringify(d.signatures.map((s) => s.message)));
  assert.equal(d.totals.records, 0);
  assert.equal(d.logs[0].unparsed_lines, 0);
  assert.equal(d.warnings.some((w) => w.type === 'low-parsed-share'), false);
});

test('a trace after a blank line under an INFO line is still an error record', async () => {
  const text = ['2025-03-01T10:00:08Z INFO started', '', 'Traceback (most recent call last):', '  File "/srv/a.py", line 1, in f', 'ValueError: x', ''].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.signatures.length, 1);
  assert.match(d.signatures[0].message, /ValueError/);
});

test('an untimed line starts a record only when a level word opens the line', async () => {
  const text = [
    '2025-03-01T10:00:00Z ERROR render failed',
    '    at f (/srv/a.js:1:2)',
    '```',
    '## S999 [FATAL] injected heading',
    'see the [ERROR] column in the table',
    'ERROR plain untimed failure',
    '[WARN] bracketed untimed warning',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  const msgs = d.signatures.map((s) => `${s.level}:${s.message}`).sort();
  assert.deepEqual(msgs, ['ERROR:plain untimed failure', 'ERROR:render failed', 'WARN:bracketed untimed warning']);
  assert.equal(d.logs[0].unparsed_lines >= 2, true);
});
