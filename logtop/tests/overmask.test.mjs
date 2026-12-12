import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';
import { maskText, newMaskCounts, normalizeMessage } from '../digest.mjs';

const mask = (s) => maskText(s, newMaskCounts());

test('Basic/Bearer followed by an ordinary word are not secrets and do not merge signatures', async () => {
  const text = [
    '2025-03-01T10:00:01Z ERROR Basic authentication failed',
    '2025-03-01T10:00:02Z ERROR Basic authorization failed',
    '2025-03-01T10:00:03Z ERROR Basic validation failed',
    '2025-03-01T10:00:04Z ERROR Bearer configuration required',
  ].join('\n');
  const d = await digestOfText(`${text}\n`, { mask: false });
  assert.equal(d.signatures.length, 4, JSON.stringify(d.signatures.map((s) => s.message)));
});

test('Basic/Bearer followed by a token shape are masked', () => {
  for (const t of ['Basic dXNlcjpwYXNz', 'Bearer abc12345def', 'Authorization: Bearer abcdefghijklmnopqrst', 'Basic YWRtaW46c2VjcmV0cGFzcw==']) {
    assert.match(mask(t), /<masked:secret>/, t);
    assert.match(normalizeMessage(t), /<secret>/, t);
  }
});

test('password: and cookies: need = or a quoted value; PWD paths are not secrets; SID is not a key name', () => {
  const kept = ['password: must contain 8 characters', 'cookies: 3 rejected by browser', 'Cookie: consent banner failed', 'PWD=/srv/app', 'PWD=C:\\work\\app', 'PWD=D:/work', 'Oracle SID=ORCL listener down'];
  for (const t of kept) assert.equal(mask(t), t, t);
  const hidden = ['password=hunter2', 'password: "hunter2 x"', "passwd: 'abc'", 'PWD=hunter2', 'Cookie: sessionid=abc; theme=dark', 'Set-Cookie: a=b; Path=/', 'cookies="a=b"', 'sessionid=abc123'];
  for (const t of hidden) assert.match(mask(t), /<masked:secret>/, t);
});
