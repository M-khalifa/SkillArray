import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';
import { maskText, newMaskCounts } from '../digest.mjs';

const mask = (s) => maskText(s, newMaskCounts());

test('file names built from a host name are masked for every known extension', () => {
  for (const ext of ['conf', 'yaml', 'yml', 'cfg', 'ini', 'xml', 'log', 'json', 'toml', 'sql']) {
    assert.equal(mask(`cannot read /etc/app/db01.corp.example.com.${ext}`), `cannot read /etc/app/<masked:hostname>.${ext}`, ext);
  }
});

test('a host-named config file in a sample and in the message leaves no host', async () => {
  const d = await digestOfText('2025-03-01T10:00:00Z ERROR cannot read /etc/app/db01.corp.example.com.conf\n');
  const all = JSON.stringify(d);
  for (const bad of ['db01', 'db<n>', 'example']) assert.equal(all.includes(bad), false, bad);
});

test('code-looking names with a file extension are not masked', () => {
  assert.equal(mask('at src.app.main.js:3'), 'at src.app.main.js:3');
  assert.equal(mask('loaded app.settings.yaml'), 'loaded app.settings.yaml');
});
