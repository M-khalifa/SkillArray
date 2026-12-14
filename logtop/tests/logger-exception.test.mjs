// After a bracketed tag (and an optional level word), a class-like name (OrderService, Scheduler, Main$Inner,
// Main.java:42) or an error word (error, Exception, WARNING) is a logger name; an identity or secret word never is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf, validTemplate } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

const t = (s) => templateOf(s).text;

test('a class-like name after a bracketed tag keeps the message words', () => {
  assert.equal(t('[main] OrderService: payment declined for order'), '[main] <*>: payment declined for order');
  assert.equal(t('[worker-3] Scheduler: job failed to start'), '[<*>] Scheduler: job failed to start');
  assert.equal(t('[main] HttpClient: connection refused'), '[main] <*>: connection refused');
  assert.equal(t('[main] Main$Inner: disk full'), '[main] <*>: disk full');
  assert.equal(t('[main] Main.java:42: disk full'), '[main] <*>: disk full');
  assert.equal(t('[main] PaymentGateway : charge failed'), '[main] <*> : charge failed');
  assert.equal(t('[main] ERROR OrderService: payment declined'), '[main] ERROR <*>: payment declined');
});

test('an error word after a bracketed tag keeps the message words', () => {
  assert.equal(t('[main] error: disk full on volume'), '[main] error: disk full on volume');
  assert.equal(t('[main] Exception: disk full'), '[main] Exception: disk full');
  assert.equal(t('[main] WARNING: disk almost full'), '[main] WARNING: disk <*> full');
  assert.equal(t('[main] fatal: queue stuck'), '[main] fatal: queue <*>');
});

test('identity and secret words after a bracketed tag stay keys', () => {
  assert.equal(t('[main] user: admin login failed'), '[main] user: <*>');
  assert.equal(t('[main] User: admin'), '[main] User: <*>');
  assert.equal(t('[main] Customer: Acme'), '[main] Customer: <*>');
  assert.equal(t('[main] Account: root'), '[main] Account: <*>');
  assert.equal(t('[main] Client: admin'), '[main] Client: <*>');
  assert.equal(t('[main] Owner: root'), '[main] Owner: <*>');
  assert.equal(t('[main] UserName: admin'), '[main] <*>: <*>');
  assert.equal(t('[main] CustomerName: root'), '[main] <*>: <*>');
  assert.equal(t('[main] CustomerId: admin'), '[main] <*>: <*>');
  assert.equal(t('[main] EmailAddress: admin'), '[main] <*>: <*>');
  assert.equal(t('[main] HostName: root'), '[main] <*>: <*>');
  assert.equal(t('[main] Usеr: admin'), '[main] <*>: <*>');
  assert.equal(t('[main] Ｕser: admin'), '[main] <*>: <*>');
  assert.equal(t('[main] Main: root'), '[main] Main: <*>');
  assert.equal(t('[main] main: disk full'), '[main] main: <*>');
  assert.equal(t('[main] reason: timeout'), '[main] reason: <*>');
});

test('without a bracketed tag the exception does not apply', () => {
  assert.equal(t('error: disk full on volume'), 'error: <*>');
  assert.equal(t('OrderService: payment declined'), '<*>: <*>');
  assert.equal(t('order failed error: disk full'), 'order failed error: <*>');
});

test('the output gate accepts tagged logger words and rejects tagged keys', () => {
  assert.equal(validTemplate('[main] error: disk full'), true);
  assert.equal(validTemplate('[<*>] Scheduler: job failed'), true);
  assert.equal(validTemplate('[main] ERROR <*>: payment declined'), true);
  assert.equal(validTemplate('error: disk full'), false);
  assert.equal(validTemplate('[main] Main: disk full'), false);
  assert.equal(validTemplate('[main] user: admin'), false);
  assert.equal(validTemplate('[main] Client: admin'), false);
  assert.equal(validTemplate('order <*> error: disk full'), false);
});

test('java lines with class-like names keep distinct signatures', async () => {
  const d = await digestOfText([
    '2026-12-01 10:00:08,000 ERROR [req-42] OrderService: payment declined',
    '2026-12-01 10:00:09,000 ERROR [req-42] OrderService: inventory missing',
    '2026-12-01 10:00:16,000 ERROR [main] error: disk full',
    '2026-12-01 10:00:17,000 ERROR [main] error: queue stuck',
    '2026-12-01 10:00:22,000 ERROR [main] user: alice',
    '2026-12-01 10:00:23,000 ERROR [main] user: bob',
  ].join('\n'));
  const m = d.signatures.map((s) => s.message).sort();
  assert.deepEqual(m, ['[<*>] <*>: inventory missing', '[<*>] <*>: payment declined', '[main] error: disk full', '[main] error: queue <*>',
    '[main] user: <*>']);
});
