import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../digest.mjs';
import { HOST_WORD_LOG, digestWith } from './fixtures/round4/harness.mjs';

test('F4: host names that are ordinary words do not remove those words from other messages', async () => {
  const { d } = await digestWith(mod, { 'h.log': HOST_WORD_LOG });
  const msgs = d.signatures.map((s) => s.message);
  assert.ok(msgs.some((m) => m.includes('web request failed')), msgs.join(' / '));
  assert.ok(msgs.some((m) => m.includes('disk error on db')), msgs.join(' / '));
  assert.ok(msgs.includes('db error: <*>'), msgs.join(' / '));
});

test('F4: the host field is a per-run pseudonym and no host name appears anywhere', async () => {
  const { d, md } = await digestWith(mod, { 'h.log': HOST_WORD_LOG });
  const dump = `${JSON.stringify(d)}\n${md}`;
  for (const bad of ['prod-db-07', 'zeta', 'alpha']) assert.equal(dump.includes(bad), false, bad);
  const hosts = d.signatures.flatMap((s) => s.hosts.map((h) => h.host));
  assert.ok(hosts.length > 0);
  for (const h of hosts) assert.match(h, /^HOST-[0-9a-f]{6}$/);
});

test('F13: a host-named config file leaves no host name; both lines are still records', async () => {
  const { d } = await digestWith(mod, { 'c.log': '2026-03-01T10:00:00Z ERROR cannot read app.config.local.ini\n2026-03-01T10:00:01Z ERROR cannot read /etc/x/db01.corp.example.com.conf\n' });
  assert.equal(d.totals.records, 2);
  assert.ok(d.signatures.every((s) => s.message.startsWith('cannot read')), JSON.stringify(d.signatures.map((s) => s.message)));
  assert.equal(JSON.stringify(d).includes('db01'), false);
});
