import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const GROUP = [
  '2025-03-10 10:00:00,000 ERROR task group failed',
  '  + Exception Group Traceback (most recent call last):',
  '  |   File "/srv/app/main.py", line 10, in run',
  '  |     async with asyncio.TaskGroup() as tg:',
  '  | ExceptionGroup: unhandled errors in a TaskGroup (2 sub-exceptions)',
  '  +-+---------------- 1 ----------------',
  '    | Traceback (most recent call last):',
  '    |   File "/srv/app/jobs/a.py", line 3, in f',
  '    |     raise ValueError("bad")',
  '    | ValueError: bad',
  '    +---------------- 2 ----------------',
  '    | Traceback (most recent call last):',
  '    |   File "/srv/app/jobs/b.py", line 5, in g',
  '    |     raise KeyError("x")',
  '    | KeyError: \'x\'',
  '    +------------------------------------',
];

test('an ExceptionGroup traceback is one record with one signature', async () => {
  const d = await digestOfText(`${GROUP.join('\n')}\n2025-03-10 10:00:05,000 INFO next\n`);
  assert.equal(d.signatures.length, 1, JSON.stringify(d.signatures.map((s) => s.message)));
  const s = d.signatures[0];
  assert.equal(s.count, 1);
  assert.equal(s.message, 'task group failed :: ExceptionGroup: unhandled errors in a TaskGroup (<n> sub-exceptions)');
  assert.deepEqual(s.source_files, ['/srv/app/main.py', '/srv/app/jobs/a.py', '/srv/app/jobs/b.py']);
  assert.equal(d.totals.records, 1);
  assert.equal(d.logs[0].unparsed_lines, 0);
});

test('two groups differing only by sub-exception count group together', async () => {
  const other = GROUP.map((l) => l.replace('2 sub-exceptions', '3 sub-exceptions').replace('10:00:00', '10:01:00'));
  const d = await digestOfText(`${GROUP.join('\n')}\n${other.join('\n')}\n`);
  assert.equal(d.signatures.length, 1);
  assert.equal(d.signatures[0].count, 2);
});

test('a bare group traceback (no log line before it) is a record too', async () => {
  const bare = GROUP.slice(1).map((l) => l.replace(/^  \+ Exception/, '+ Exception'));
  const d = await digestOfText(`${bare.join('\n')}\n`);
  assert.equal(d.signatures.length, 1);
  assert.match(d.signatures[0].message, /^ExceptionGroup: unhandled errors/);
});

test('the sample keeps the group lines and the record ends at the next log line', async () => {
  const d = await digestOfText(`${GROUP.join('\n')}\n2025-03-10 10:00:05,000 ERROR second\n`);
  assert.equal(d.signatures.length, 2);
  const g = d.signatures.find((s) => s.message.startsWith('task group'));
  assert.ok(g.sample.some((l) => l.includes('ValueError: bad')));
  assert.ok(!g.sample.some((l) => l.includes('second')));
});

const CHAINED = [
  '2025-03-10 10:00:00,000 ERROR chained group failed',
  'Traceback (most recent call last):',
  '  File "/srv/app/main.py", line 14, in chained',
  '    raise RuntimeError(\'root cause\')',
  'RuntimeError: root cause',
  '',
  'The above exception was the direct cause of the following exception:',
  '',
  '  + Exception Group Traceback (most recent call last):',
  '  |   File "/srv/app/main.py", line 15, in chained',
  '  | ExceptionGroup: wrapped (1 sub-exception)',
  '  +-+---------------- 1 ----------------',
  '    | ValueError: w',
  '    +------------------------------------',
];

test('an ExceptionGroup after a chain note stays in the same record', async () => {
  const d = await digestOfText(`${CHAINED.join('\n')}\n2025-03-10 10:00:05,000 INFO next\n`);
  assert.equal(d.totals.records, 1);
  assert.equal(d.signatures.length, 1, JSON.stringify(d.signatures.map((s) => s.message)));
  assert.equal(d.logs[0].unparsed_lines, 0);
});

test('1 sub-exception and 2 sub-exceptions group together', async () => {
  const one = CHAINED.join('\n');
  const two = one.replace('1 sub-exception', '2 sub-exceptions').replace('10:00:00', '10:01:00');
  const d = await digestOfText(`${one}\n${two}\n`);
  assert.equal(d.signatures.length, 1, JSON.stringify(d.signatures.map((s) => s.message)));
  assert.equal(d.signatures[0].count, 2);
});
