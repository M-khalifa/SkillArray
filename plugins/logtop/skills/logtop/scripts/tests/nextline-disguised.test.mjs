// A line ending with a disguised secret key (look-alike letters, escapes, fullwidth) drops the value on the next line,
// like the plain key does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const KEYS = ['password', 'pаssword', 'pa\\u0073sword', 'ｐassword', 'pas%73word', 'pas&#115;word', 'Pass​word', 'pαssword'];

for (const key of KEYS) {
  test(`next-line value after ${JSON.stringify(key)}: is dropped`, async () => {
    const d = await digestOfText([`2025-03-10 10:00:00 ERROR login ${key}:`, 'ERROR open table admin'].join('\n'));
    const msgs = d.signatures.map((s) => s.message);
    assert.ok(!msgs.some((m) => m.includes('admin') || m.includes('open table')), msgs.join(' / '));
    assert.equal(d.logs[0].coverage.secret_value_lines, 1);
  });
}

test('a disguised key with = and a space before it also drops the next line', async () => {
  const d = await digestOfText(['2025-03-10 10:00:00 ERROR login ｐassword =', 'WARN open table user'].join('\n'));
  assert.equal(d.logs[0].coverage.secret_value_lines, 1);
});

test('a disguised auth scheme at the line end drops the next line', async () => {
  const d = await digestOfText(['2025-03-10 10:00:00 ERROR rejected Authorization: Веаrer', 'ERROR open table admin'].join('\n'));
  assert.equal(d.logs[0].coverage.secret_value_lines, 1);
});

test('an ordinary key at the line end keeps the next line', async () => {
  const d = await digestOfText(['2025-03-10 10:00:00 ERROR login failed for café:', 'ERROR open table admin'].join('\n'));
  assert.equal(d.logs[0].coverage.secret_value_lines, 0);
});
