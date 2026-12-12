import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfFiles, sys } from './_helpers.mjs';

const A = [sys(10, 0, 'web1', 'ERROR upstream down to web2'), sys(10, 1, 'web1', 'INFO ok')].join('\n') + '\n';
const B = [sys(10, 2, 'web2', 'ERROR upstream down'), sys(10, 3, 'web2', 'INFO ok')].join('\n') + '\n';

test('host pseudonyms follow the sorted host name, so the order of --log does not change them', async () => {
  const one = sys(10, 0, 'web1', 'ERROR alpha failure');
  const two = sys(10, 2, 'web2', 'ERROR beta failure');
  const hostOf = (d, word) => d.signatures.find((s) => s.message.includes(word)).hosts[0].host;
  const ab = await digestOfFiles({ 'a.log': `${one}\n`, 'b.log': `${two}\n` });
  const ba = await digestOfFiles({ 'b.log': `${two}\n`, 'a.log': `${one}\n` });
  for (const d of [ab, ba]) {
    assert.equal(hostOf(d, 'alpha'), 'HOST-01');
    assert.equal(hostOf(d, 'beta'), 'HOST-02');
  }
});

test('known host names inside sample lines are replaced by their pseudonym', async () => {
  const d = await digestOfFiles({ 'a.log': A, 'b.log': B });
  const dump = JSON.stringify(d);
  assert.equal(/web[12]/.test(dump), false, dump);
  const first = d.signatures.find((s) => s.sample.join('\n').includes('upstream down to'));
  assert.match(first.sample[0], /^Mar 10 10:00:00 HOST-01 ERROR upstream down to HOST-02$/);
});

test('--no-mask keeps host names in sample lines', async () => {
  const d = await digestOfFiles({ 'a.log': A, 'b.log': B }, { mask: false });
  assert.match(JSON.stringify(d), /web1/);
});
