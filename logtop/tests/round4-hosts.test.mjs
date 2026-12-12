import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as mod from '../digest.mjs';
import { HOST_WORD_LOG, digestWith } from './fixtures/round4/harness.mjs';

test('F4: host names that are ordinary words stay in paths, frames, messages and samples', async () => {
  const { d } = await digestWith(mod, { 'h.log': HOST_WORD_LOG });
  const sig = (w) => d.signatures.find((s) => s.sample.join('\n').includes(w));
  const web = sig('web request failed');
  assert.ok(web.sample[0].includes('/srv/web/app.py'), web.sample[0]);
  assert.ok(web.sample[0].includes('web request failed') && web.sample[0].includes('web-client'), web.sample[0]);
  assert.ok(sig('connection to db lost').sample[0].includes('connection to db lost'));
  assert.ok(sig('java.lang.Error').sample[0].includes('com.app.Main'));
  const trace = d.signatures.find((s) => s.frames.length);
  assert.equal(trace.frames[0].file, '/srv/web/app.py');
  assert.ok(trace.sample.join('\n').includes('/srv/web/app.py'));
  assert.ok(!JSON.stringify(d.signatures.map((s) => [s.frames, s.source_files, s.functions])).includes('HOST-'));
});

test('F4: the host field itself and a distinctive host name in the text are pseudonymised, the same way in message and sample', async () => {
  const { d } = await digestWith(mod, { 'h.log': HOST_WORD_LOG });
  const dump = JSON.stringify(d);
  for (const bad of ['prod-db-07', 'zeta', 'alpha']) assert.equal(dump.includes(bad), false, bad);
  const s = d.signatures.find((x) => x.sample[0].includes('failed for'));
  const pseudo = s.hosts[0].host;
  assert.match(pseudo, /^HOST-\d\d$/);
  assert.ok(s.sample[0].includes(` ${pseudo} sshd[2]:`), s.sample[0]);
  assert.ok(s.sample[0].endsWith(`failed for ${pseudo}`), s.sample[0]);
  assert.ok(s.message.includes(pseudo) || !s.message.includes('prod'), s.message);
});

test('F13: a config file such as app.config.local.ini is not read as a host name, db01.corp.example.com.conf still is', async () => {
  const { d } = await digestWith(mod, { 'c.log': '2026-03-01T10:00:00Z ERROR cannot read app.config.local.ini\n2026-03-01T10:00:01Z ERROR cannot read /etc/x/db01.corp.example.com.conf\n' });
  const a = d.signatures.find((s) => s.sample[0].includes('app.config'));
  assert.ok(a.sample[0].endsWith('cannot read app.config.local.ini'), a.sample[0]);
  assert.ok(a.message.includes('app.config.local.ini'), a.message);
  assert.equal(JSON.stringify(d).includes('db01'), false);
});

test('F14: the compose service name stays in the sample, also on trace lines', async () => {
  const dir = new URL('./fixtures/round4/', import.meta.url);
  const { d } = await digestWith(mod, { 'm3.log': await fs.readFile(new URL('m3.log', dir)) });
  const t = d.signatures.find((s) => s.message.includes('compose trace'));
  assert.ok(t.sample.slice(1).every((l) => l.startsWith('worker_1 |')), JSON.stringify(t.sample));
  assert.ok(d.signatures.find((s) => s.message.includes('compose prefixed')).sample[0].startsWith('web_1    | '));
});
