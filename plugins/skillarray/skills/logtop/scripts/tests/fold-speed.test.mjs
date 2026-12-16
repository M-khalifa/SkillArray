// Non-English text must not make templating much slower than English text of the same shape: the disguise fold runs
// once per distinct token, not on every token of every line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf } from '../digest.mjs';

const N = 20000;

function medianMs(lines) {
  const ts = [];
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    for (const l of lines) templateOf(l);
    ts.push(performance.now() - t0);
  }
  return ts.sort((a, b) => a - b)[1];
}

test('Cyrillic lines template within 1.5x the time of ASCII lines', () => {
  const cyr = [];
  const ascii = [];
  for (let k = 0; k < N; k++) {
    cyr.push(`Ошибка подключения к базе данных пользователь Иван номер ${k} узел сервер-${k % 13} причина отказ ${k * 7}`);
    ascii.push(`connection to database failed for user alice number ${k} host server-${k % 13} reason refused ${k * 7}`);
  }
  medianMs(ascii.slice(0, 2000));
  const a = medianMs(ascii);
  const c = medianMs(cyr);
  assert.ok(c < 1.5 * a, `cyrillic ${Math.round(c)} ms vs ascii ${Math.round(a)} ms`);
});

test('a disguised secret word is still found when its token was seen before', () => {
  for (let k = 0; k < 3; k++) {
    assert.equal(templateOf('login pаssword is open table').text, 'login <*> <redacted>');
    assert.equal(templateOf('отказ pаssword open').text, '<*> <redacted>');
  }
});
