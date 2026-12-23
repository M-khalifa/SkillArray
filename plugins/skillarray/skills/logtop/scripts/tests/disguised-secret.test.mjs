// A secret word written with look-alike letters, fullwidth forms, zero-width characters or escapes still cuts the line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

const t = (s) => templateOf(s).text;

const FORMS = {
  cyrillic: 'pаssword',
  fullwidth: 'ｐａｓｓｗｏｒｄ',
  zeroWidth: 'to​ken',
  escapeU: '\\u0070assword',
  htmlEntity: '&#112;assword',
};

for (const [name, word] of Object.entries(FORMS)) {
  test(`disguised secret word (${name}) cuts the rest of the line`, () => {
    const r = templateOf(`login ${word} is open table`);
    assert.equal(r.text, 'login <*> <redacted>', name);
    assert.equal(r.cut, true);
  });
}

test('more disguises: greek, hex entity, braces escape, percent, combining mark, joined with a word', () => {
  assert.equal(t('login ρassword open table'), 'login <*> <redacted>');
  assert.equal(t('login &#x70;assword open table'), 'login <*> <redacted>');
  assert.equal(t('login \\u{70}assword open table'), 'login <*> <redacted>');
  assert.equal(t('login pa%73sword open table'), 'login <*> <redacted>');
  assert.equal(t('login pássword open table'), 'login <*> <redacted>');
  assert.equal(t('login user​token=open table'), 'login <*> <redacted>');
  assert.equal(t('login failed seсret: open table'), 'login failed <*> <redacted>');
});

test('the earliest secret wins, plain or disguised', () => {
  assert.equal(t('login password open pаssword table'), 'login password <redacted>');
  assert.equal(t('login pаssword open password table'), 'login <*> <redacted>');
});

test('non-ASCII text without a secret word is not cut', () => {
  assert.equal(t('login café open table'), 'login <*> open table');
  assert.equal(t('order заказ failed'), 'order <*> failed');
  assert.equal(t('disk 95% full'), 'disk <*> full');
  assert.equal(templateOf('login café open table').cut, false);
  assert.equal(t('login пароль open table'), 'login <*> <redacted>');
});

test('the digest cuts a disguised secret word', async () => {
  const d = await digestOfText('2025-03-10 09:00:00,000 ERROR login pаssword is open table\n');
  assert.equal(d.signatures[0].message, 'login <*> <redacted>');
});
