import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

test('a raw crash trace right after a timed INFO line is an ERROR record flagged after_non_error', async () => {
  const cases = {
    py: ['2025-03-01 10:00:05,000 INFO processing batch 7', 'Traceback (most recent call last):', '  File "/srv/app/worker.py", line 42, in <module>', "KeyError: 'customer_id'"],
    java: ['2025-03-01 10:00:05.000  INFO 1 --- [pool-1] c.a.Job : running job 7', 'java.lang.IllegalStateException: connection pool exhausted', '\tat com.acme.db.Pool.borrow(Pool.java:88)'],
    node: ['2025-03-01T10:00:05.000Z INFO handling request 7', "TypeError: Cannot read properties of undefined (reading 'id')", '    at handler (/srv/app/routes.js:22:15)'],
    dotnet: ['2025-03-01 10:00:05.000 +00:00 [INF] Application started', 'System.InvalidOperationException: Sequence contains no elements', '   at Acme.Worker.Run() in /src/Worker.cs:line 31'],
  };
  for (const [name, lines] of Object.entries(cases)) {
    const d = await digestOfText(`${lines.join('\n')}\n`);
    assert.equal(d.totals.records, 1, name);
    assert.equal(d.signatures.length, 1, name);
    assert.equal(d.signatures[0].level, 'ERROR', name);
    assert.equal(d.signatures[0].after_non_error, true, name);
    if (name === 'dotnet') continue;
    assert.equal(d.logs[0].unparsed_lines, 0, name);
    assert.equal(d.warnings.some((w) => w.type === 'low-parsed-share'), false, name);
  }
});

test('lines that continue an INFO line are not unparsed, and a trace start there is not a record when it has no exception head', async () => {
  const text = ['2025-03-01T10:00:08Z INFO retrying', '    at com.example.Retry.go(Retry.java:1)', '    at com.example.Retry.go(Retry.java:2)', '2025-03-01T10:00:09Z INFO next'].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.totals.records, 0);
  assert.equal(d.logs[0].unparsed_lines, 0);
});

test('a normal timed ERROR is not flagged after_non_error', async () => {
  const d = await digestOfText('2025-03-01T10:00:00Z INFO a\n2025-03-01T10:00:01Z ERROR boom\nValueError: x\n');
  assert.equal(d.signatures[0].after_non_error, false);
});

test('a trace after a blank line under an INFO line is still an error record', async () => {
  const text = ['2025-03-01T10:00:08Z INFO started', '', 'Traceback (most recent call last):', '  File "/srv/a.py", line 1, in f', 'ValueError: x', ''].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.signatures.length, 1);
  assert.equal(d.signatures[0].message, '<*>: <*>');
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

test('docker compose and tag[pid] prefixes are stripped before time and level detection', async () => {
  const text = [
    'web_1    | 2025-03-01T10:00:00Z ERROR payment failed for order 7',
    'web_1    | 2025-03-01T10:00:01Z INFO ok',
    'worker_1 | ERROR: queue unreachable',
    'app[123]: ERROR cache stampede',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.totals.records, 3, JSON.stringify(d.signatures.map((s) => s.message)));
  assert.deepEqual(d.signatures.map((s) => s.message).sort(), ['cache stampede', 'payment failed for order <*>', 'queue unreachable']);
  const timed = d.signatures.find((s) => s.message.startsWith('payment'));
  assert.equal(timed.first_seen, '2025-03-01T10:00:00.000Z');
});

test('a prefixed stack trace stays with its record, and a plain "a | b" line is not rewritten', async () => {
  const text = [
    'web_1 | 2025-03-01T10:00:00Z ERROR render failed',
    'web_1 | Traceback (most recent call last):',
    'web_1 |   File "/srv/a.py", line 1, in f',
    'web_1 | ValueError: x',
    'status | ok',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.totals.records, 1);
  assert.equal(d.signatures[0].message, 'render failed :: <*>: <*>');
  assert.equal(d.signatures[0].with_stack, 1);
  assert.equal(d.logs[0].unparsed_lines, 1);
});
