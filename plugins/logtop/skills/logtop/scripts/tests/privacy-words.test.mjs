// Text built from allowlisted pieces stays hidden: runs of single letters, names that are list words, camelCase joins,
// tokens joined by . - _ : / (host names, kebab passphrases, IPv6), and the whole value after key:, key = or key=.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateOf, validTemplate } from '../digest.mjs';
import { WORDS } from '../words.mjs';

const t = (s) => templateOf(s).text;
const collapse = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function hidden(input, markers) {
  const out = t(input);
  assert.ok(validTemplate(out), `${input} -> ${out}`);
  for (const m of markers) {
    assert.equal(out.toLowerCase().includes(m.toLowerCase()), false, `${input} -> ${out} keeps ${m}`);
    if (collapse(m).length >= 4) assert.equal(collapse(out).includes(collapse(m)), false, `${input} -> ${out} keeps ${m} split`);
  }
  return out;
}

test('runs of single letters or characters become <*>', () => {
  hidden('login failed for user admin with [z, q, x, h, u, n, t, e, r]', ['zqxhunter']);
  hidden('customer code Z Q X M B K not found', ['ZQXMBK']);
  hidden('license K-W-Q-V-Z-J rejected for J.P.Q.Z.X.', ['KWQVZJ', 'JPQZX']);
  hidden('account Q.X.Z.J.K locked', ['QXZJK']);
  hidden('lock C:K:m:h held', ['CKmh']);
  hidden('d+h+q+p+B+q+m+p+Q+w failed', ['dhqpBqmpQw']);
  assert.equal(/(?:^|[^A-Za-z<*>])[A-Za-z](?![A-Za-z])/.test(t('user x y z failed')), false);
});

test('names, products, months and weekdays are not list words', () => {
  for (const w of ['kafka', 'redis', 'postgres', 'postgresql', 'mongo', 'mongodb', 'mysql', 'nginx', 'apache', 'tomcat', 'docker',
    'kubernetes', 'java', 'python', 'spring', 'hibernate', 'target', 'will', 'page', 'price', 'max', 'min', 'shell', 'gap', 'windows',
    'ledger', 'storm', 'glitch', 'brand', 'com', 'org', 'net', 'www',
    'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
    'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
    'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']) {
    assert.equal(WORDS.has(w), false, w);
  }
  hidden('payment declined for Target', ['Target']);
  hidden('user April locked out', ['April']);
  hidden('reply from Will on Monday', ['Will', 'Monday']);
  hidden('agent on Windows crashed', ['Windows']);
});

test('camelCase and PascalCase joins of list words are not words', () => {
  hidden('order failed customer ServiceNow tenant NetApp store MongoDB', ['ServiceNow', 'NetApp', 'MongoDB']);
  assert.equal(t('OrderService crashed'), '<*> crashed');
  assert.equal(validTemplate('ServiceNow failed'), false);
});

test('a token joined by . - _ : / is <*> whatever its parts', () => {
  hidden('login failed ledger-storm-glitch-brand', ['ledger', 'storm']);
  hidden('host api.service.local down', ['api.service', 'service.local']);
  hidden('lost connection to kafka-broker.billing.internal:9092', ['broker', 'billing']);
  hidden('replica payments-db-primary lagging', ['payments-db', 'primary']);
  hidden('pool connection_pool exhausted', ['connection_pool']);
  hidden('path open/table/price/zone missing', ['table']);
  assert.equal(validTemplate('open.table failed'), false);
  assert.equal(validTemplate('open<*>table'), false);
});

test('a secret word inside a joined token hides the part before it', () => {
  assert.equal(templateOf('user table-token here').text, 'user <*> token <redacted>');
  assert.equal(templateOf('zone-key=abc').text, '<*> key <redacted>');
  assert.equal(templateOf('admin-secret x').text, '<*> secret <redacted>');
  assert.equal(templateOf('(password=x)').text, '(password <redacted>');
});

test('IPv6 addresses become <*> as a whole', () => {
  hidden('peer fe80::dead:beef refused', ['dead', 'beef']);
  hidden('route 2001:db8:cafe::1 down', ['cafe']);
});

test('the value after key:, key = and key= is dropped to the end of its field', () => {
  hidden('order failed customer = open table price zone', ['open table', 'table', 'price', 'zone']);
  hidden('order failed customer: open table price zone', ['table', 'price', 'zone']);
  hidden('account note=open table price zone ignored', ['table', 'price', 'zone', 'ignored']);
  hidden('wallet restore failed mnemonic: open table price zone', ['table', 'price', 'zone']);
  hidden('order failed customer: ServiceNow tenant: NetApp', ['ServiceNow', 'NetApp']);
  assert.equal(t('reason=open table price zone ignored'), 'reason=<*>');
  assert.equal(t('customer = open table'), 'customer = <*>');
  assert.equal(t('user=bob status=login failed'), 'user=<*> status=<*>');
  assert.equal(t('(reason=open table) failed'), '(reason=<*>) failed');
  assert.equal(validTemplate('customer: open table'), false);
  assert.equal(validTemplate('note=open'), false);
  assert.equal(validTemplate('customer: <*>'), true);
});

// The review's seeded fuzz (fewer lines): list words mixed with random consonant markers, whole or split by any separator.
test('seeded fuzz: no marker survives in a template', () => {
  for (const seed of [1, 7]) {
    let a = seed;
    const rnd = (n) => {
      a |= 0; a = (a + 0x6D2B79F5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4294967296) * n);
    };
    const words = [...WORDS];
    const L = 'bcdfghjkmnpqvwxzBCDFGHJKQVWXZ';
    const seps = [' ', ' ', '.', '-', '_', '$', ':', '=', ',', ';', '|', '/', '\\', '@', '%41', '"', "'", '`', '(', ')', '[', ']', '{', '}',
      '\0', '​', '‮', '­', '\t', '+', '#', '!', '?', '*', '&', '~', '^', '<', '>', '·', 'é', '́'];
    let leaks = 0;
    for (let k = 0; k < 20000; k++) {
      const m = Array.from({ length: 6 + rnd(5) }, () => L[rnd(L.length)]).join('');
      const parts = [];
      for (let q = 0; q < 3 + rnd(10); q++) {
        const r = rnd(10);
        if (r < 5) parts.push(words[rnd(words.length)]);
        else if (r < 7) parts.push(m);
        else if (r < 8) parts.push(m.split('').join(seps[rnd(seps.length)]));
        else if (r < 9) parts.push(words[rnd(words.length)] + m.slice(0, 3).toUpperCase() + words[rnd(words.length)]);
        else parts.push(String(rnd(100000)));
        parts.push(seps[rnd(seps.length)]);
      }
      const out = t(parts.join(''));
      if (collapse(out).includes(m.toLowerCase())) leaks++;
    }
    assert.equal(leaks, 0, `seed ${seed}`);
  }
});
