// More disguised secret words: Latin small capitals and alpha, digit and symbol swaps (p@ssword, pa55word, s3cret,
// t0ken), octal escapes, double URL-encoding, and fullwidth or ratio key separators.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

const t = (s) => templateOf(s).text;

const HIDDEN = [
  '\u1d18\u1d00\ua731\ua731\u1d21\u1d0f\u0280\u1d05',
  'p\u0251ssword',
  'p@ssword',
  'pa55word',
  'pa$$word',
  's3cret',
  't0ken',
  'p4ssw0rd',
  'pas\\163word',
  'pas%2573word',
  'pas%252573word',
];

for (const key of HIDDEN) {
  test(`${JSON.stringify(key)} cuts the line`, () => {
    assert.equal(t(`login ${key} is open table`), 'login <*> <redacted>');
  });
}

test('fullwidth and ratio separators are key separators', () => {
  assert.equal(t('user\uff1a admin'), 'user: <*>');
  assert.equal(t('user\uff1d admin'), 'user= <*>');
  assert.equal(t('user \u2236 admin'), 'user : <*>');
});

test('ordinary tokens with digits or symbols are not read as secret words', () => {
  for (const line of ['login failed for user5 at stage 3', 's3 open failed', 'retry 5e55aa00 failed', 'retry 5e55101a failed',
    'mail to ops@example failed', 'path C:\\123\\456 failed', 'disk 70% full', 'build 1.0.3 passed', 'node k8s pod open failed']) {
    assert.ok(!t(line).includes('<redacted>'), `${line} -> ${t(line)}`);
    assert.ok(/ (failed|full|passed)\b/.test(t(line)), `${line} -> ${t(line)}`);
  }
});

test('a fullwidth separator after a secret key at the line end drops the next line', async () => {
  const d = await digestOfText(['2025-03-10 10:00:00 ERROR login password\uff1a', 'ERROR open table admin'].join('\n'));
  assert.equal(d.logs[0].coverage.secret_value_lines, 1);
});
