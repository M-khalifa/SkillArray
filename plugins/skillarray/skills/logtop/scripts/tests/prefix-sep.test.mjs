// A logger or source name before the message (`c.e.Svc : msg`, `123#0: msg`, `[main] __main__: msg`) keeps the message
// words under the word grammar; a real key: value pair still drops its value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf, validTemplate } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

const t = (s) => templateOf(s).text;
const messages = (d) => d.signatures.map((s) => s.message).sort();

test('Spring Boot default lines keep distinct signatures', async () => {
  const d = await digestOfText([
    '2025-03-10 10:00:00.000 ERROR 1234 --- [main] c.e.OrderService : order payment failed',
    '2025-03-10 10:00:01.000 ERROR 1234 --- [main] c.e.StockService : inventory lookup timed out',
  ].join('\n'));
  assert.deepEqual(messages(d), ['<*> --- [main] <*> : inventory lookup timed out', '<*> --- [main] <*> : order payment failed']);
});

test('nginx error lines keep distinct signatures', async () => {
  const d = await digestOfText([
    '2025/03/10 10:00:01 [error] 123#0: *1 connect() failed (111: Connection refused) while connecting to upstream',
    '2025/03/10 10:00:02 [error] 123#0: *2 open() "/var/www/x" failed (2: No such file or directory)',
    '2025/03/10 10:00:03 [crit] 123#0: *3 SSL_do_handshake() failed',
  ].join('\n'));
  assert.equal(d.signatures.length, 3);
  for (const m of messages(d)) assert.ok(validTemplate(m), m);
  assert.ok(messages(d).includes('<*>: *<*> connect() failed (<*>: <*>) while connecting to upstream'), messages(d).join(' / '));
});

test('python logging and Logger: msg lines keep distinct signatures', async () => {
  const d = await digestOfText([
    '2025-03-10 10:00:00,000 ERROR [main] __main__: upstream timeout',
    '2025-03-10 10:00:01,000 ERROR [main] __main__: disk full',
    '2025-03-10 10:00:02,000 ERROR app.db: connection refused',
    '2025-03-10 10:00:03,000 ERROR app.db: connection timeout',
    'ERROR:root:cache miss',
    'ERROR:root:disk full',
  ].join('\n'));
  assert.equal(d.signatures.length, 6, messages(d).join(' / '));
  assert.ok(messages(d).includes('[main] <*>: upstream timeout'), messages(d).join(' / '));
  assert.ok(messages(d).includes('<*>: connection refused'), messages(d).join(' / '));
});

test('a plain word after a bracketed tag is a key, not a logger name', () => {
  assert.equal(t('[main] Main: disk full'), '[main] Main: <*>');
});

test('a real key: value pair still drops its value', () => {
  assert.equal(t('customer: open table price zone'), 'customer: <*>');
  assert.equal(t('Customer: open table'), 'Customer: <*>');
  assert.equal(t('mnemonic: open table price zone'), '<*>: <*>');
  assert.equal(t('order failed customer: open table'), 'order failed customer: <*>');
  assert.equal(t('order failed customer : open table'), 'order failed customer : <*>');
  assert.equal(t('[main] c.e.Svc : order failed customer: open table'), '[main] <*> : order failed customer: <*>');
  assert.equal(t('[main] c.e.Svc : order failed user=open table'), '[main] <*> : order failed user=<*>');
});

test('a secret key after a logger prefix is still cut', () => {
  assert.equal(t('[main] c.e.Svc : login password: open table'), '[main] <*> : login password <redacted>');
  assert.equal(t('app.db: token open table'), '<*>: token <redacted>');
  assert.equal(t('[main] Main: secret=open table'), '[main] Main: secret <redacted>');
});

test('the output gate keeps a key followed by words only at the start of a part', () => {
  assert.equal(validTemplate('[main] <*> : order failed'), true);
  assert.equal(validTemplate('[main] <*>: disk full'), true);
  assert.equal(validTemplate('[main] Main: disk full'), false);
  assert.equal(validTemplate('<*>: disk full :: <*>: order failed'), true);
  assert.equal(validTemplate('customer: open table'), false);
  assert.equal(validTemplate('Main: open table'), false);
  assert.equal(validTemplate('order failed <*>: open table'), false);
  assert.equal(validTemplate('<*>: disk full <*>: open table'), false);
  assert.equal(validTemplate('<*> order <*>: open table'), false);
});
