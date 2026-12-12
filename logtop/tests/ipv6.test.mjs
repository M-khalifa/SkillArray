import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskText, newMaskCounts, normalizeMessage } from '../digest.mjs';

const mask = (t) => maskText(t, newMaskCounts());

test('short IPv6 forms are masked in every position', () => {
  const cases = {
    '::1': '<masked:ipv6>',
    'fe80::1': '<masked:ipv6>',
    'FE80::1': '<masked:ipv6>',
    'peer ::1: refused': 'peer <masked:ipv6> refused',
    '[::1]:8080': '[<masked:ipv6>]:8080',
    'src=::1 dst=fe80::1,': 'src=<masked:ipv6> dst=<masked:ipv6>,',
    '"ip":"::1"': '"ip":"<masked:ipv6>"',
    '::1/128 and 2001:db8::/32': '<masked:ipv6>/128 and <masked:ipv6>/32',
    'fe80::1%eth0': '<masked:ipv6>%eth0',
    'from ::1:54321 x': 'from <masked:ipv6>:54321 x',
    'from fe80::1:5432 x': 'from <masked:ipv6> x',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(mask(input), want, input);
});

test('short IPv6 forms normalise to <ip> in signature text', () => {
  assert.equal(normalizeMessage('peer ::1 and fe80::1 and from ::1:54321'), 'peer <ip> and <ip> and from <ip>:<n>');
});

test('times, scope operators and short colon strings are left alone', () => {
  for (const t of ['12:30:45', '10:00:00.123', 'Foo::bar failed', 'std::vector', 'ns::fn()', '1:2', 'ratio 3:1', 'time 10:20:30 done']) {
    assert.equal(mask(t), t, t);
  }
});
