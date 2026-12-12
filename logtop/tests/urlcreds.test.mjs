import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

test('URL credentials: message, sample and key hide the credentials and a host with digits', async () => {
  const text = [
    '2025-03-01T10:00:00Z ERROR connect failed postgres://app:hunter2@db01.corp.example.com:5432/app',
    '2025-03-01T10:00:01Z ERROR call https://svc:tok@api7.prod.example.com failed',
    '2025-03-01T10:00:02Z ERROR call https://svc:tok@api7.prod.example.com/v1/x failed',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.signatures.length, 3);
  const all = JSON.stringify(d);
  for (const bad of ['hunter2', 'tok@', 'db01', 'api7', 'db<n>', 'api<n>', 'example']) assert.equal(all.includes(bad), false, bad);
  assert.match(d.signatures.map((s) => s.message).join('\n'), /postgres:\/\/<secret>@<host>:<n>\/app/);
});

test('a URL host without credentials still becomes <host> in the message', async () => {
  const d = await digestOfText('2025-03-01T10:00:00Z ERROR GET https://api7.prod.example.com/v1 failed\n');
  assert.equal(d.signatures[0].message.includes('example'), false);
});
