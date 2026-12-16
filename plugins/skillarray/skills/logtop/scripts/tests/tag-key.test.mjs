// After a bracketed thread tag, `word:` is a key and its value is dropped; dotted logger names and process numbers
// still keep the message words after them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf, validTemplate } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

const t = (s) => templateOf(s).text;

test('a key after a bracketed tag drops its value', () => {
  assert.equal(t('[main] user: admin login failed'), '[main] user: <*>');
  assert.equal(t('[http-nio-8080-exec-1] customer: open table zone'), '[<*>] customer: <*>');
  assert.equal(t('[req] Main: root'), '[<*>] Main: <*>');
  assert.equal(t('[main] user : admin login failed'), '[main] user : <*>');
  assert.equal(t('[a] [b] owner: north river project'), '[<*>] [<*>] owner: <*>');
});

test('dotted logger names, process numbers and dunder names still keep the message', () => {
  assert.equal(t('com.foo.Bar: payment failed'), '<*>: payment failed');
  assert.equal(t('[main] c.e.Svc : order failed'), '[main] <*> : order failed');
  assert.equal(t('123#0: connect() failed'), '<*>: connect() failed');
  assert.equal(t('[main] __main__: disk full'), '[main] <*>: disk full');
});

test('the output gate rejects a plain key followed by words after a tag', () => {
  assert.equal(validTemplate('[main] user: admin login failed'), false);
  assert.equal(validTemplate('[main] Main: disk full'), false);
  assert.equal(validTemplate('[main] <*>: disk full'), true);
});

test('a tagged key line in a log keeps no value word', async () => {
  const d = await digestOfText([
    '2025-03-10 10:00:00,123 ERROR [main] user: admin login failed',
    '2025-03-10 10:00:01,123 [pool-1-thread-2] ERROR account: root disabled',
  ].join('\n'));
  const m = d.signatures.map((s) => s.message).sort();
  assert.deepEqual(m, ['[<*>] account: <*>', '[main] user: <*>']);
});
