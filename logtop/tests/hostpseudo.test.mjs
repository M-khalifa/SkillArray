import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfFiles, sys } from './_helpers.mjs';

const A = [sys(10, 0, 'web1', 'ERROR upstream down to web2'), sys(10, 1, 'web1', 'INFO ok')].join('\n') + '\n';
const B = [sys(10, 2, 'web2', 'ERROR upstream down'), sys(10, 3, 'web2', 'INFO ok')].join('\n') + '\n';

test('host pseudonyms are random per run: never a hash or an order of the real names', async () => {
  const one = sys(10, 0, 'web1', 'ERROR disk failure');
  const two = sys(10, 2, 'web2', 'ERROR network failure');
  const hosts = (d) => d.signatures.map((s) => s.hosts[0].host);
  const r1 = await digestOfFiles({ 'a.log': `${one}\n`, 'b.log': `${two}\n` });
  const r2 = await digestOfFiles({ 'a.log': `${one}\n`, 'b.log': `${two}\n` });
  for (const h of [...hosts(r1), ...hosts(r2)]) assert.match(h, /^HOST-[0-9a-f]{6}$/);
  assert.notDeepEqual(hosts(r1), hosts(r2));
  assert.equal(new Set(hosts(r1)).size, 2);
  assert.deepEqual(r1.privacy.run_random_fields, ['hosts']);
});

test('one host keeps one pseudonym within a run, and no host name appears anywhere', async () => {
  const d = await digestOfFiles({ 'a.log': A, 'b.log': B });
  const dump = JSON.stringify(d);
  assert.equal(/web[12]/.test(dump), false, dump);
  const h = d.signatures.flatMap((s) => s.hosts.map((x) => x.host));
  assert.equal(new Set(h).size, 2);
});
