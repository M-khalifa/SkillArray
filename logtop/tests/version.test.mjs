import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskText, newMaskCounts, normalizeMessage } from '../digest.mjs';

const mask = (t) => maskText(t, newMaskCounts());

test('four-part numbers that look like versions are not masked as IPv4', () => {
  const versions = [
    'version 1.2.3.4', 'Version: 10.0.19045.3693', 'ver=2.4.6.8', 'release 1.2.3.4', 'build 7.1.2.3', 'rev 1.2.3.4',
    'v1.2.3.4', 'running v10.20.30.40 now', 'app==1.2.3.4', 'pkg>=1.2.3.4', 'Chrome/120.0.6099.109',
    '1.2.3.4-rc1', '1.2.3.4+build5', 'agent 1.2.3.4-beta.2',
  ];
  for (const t of versions) assert.equal(mask(t), t, t);
});

test('the same four-part numbers without a version cue are IPv4 addresses', () => {
  const ips = ['connect to 1.2.3.4 failed', 'ip=10.0.0.1', 'from 192.0.2.44:8080', 'src 10.1.2.3, dst 10.4.5.6', 'client=1.2.3.4', 'at 1.2.3.4.', 'host 8.8.8.8', 'myhost/10.0.0.5', 'node/1.2.3.4', 'range 10.0.0.1-10.0.0.9'];
  for (const t of ips) assert.match(mask(t), /<masked:ipv4>/, t);
  assert.equal(mask('connect to 1.2.3.4 failed'), 'connect to <masked:ipv4> failed');
});

test('a version word before an address that is separated by other text does not protect it', () => {
  assert.equal(mask('version 2 ok, from 10.0.0.1'), 'version 2 ok, from <masked:ipv4>');
  assert.equal(mask('release notes at 10.0.0.1'), 'release notes at <masked:ipv4>');
});

test('numbers with an octet above 255 are not addresses', () => {
  assert.equal(mask('code 300.1.2.3 and 1.2.3.999'), 'code 300.1.2.3 and 1.2.3.999');
});

test('signature text follows the same rule', () => {
  assert.equal(normalizeMessage('upgrade to version 1.2.3.4 from 10.0.0.1'), 'upgrade to version <n>.<n> from <ip>');
  assert.equal(normalizeMessage('upgrade to v1.2.3.4'), 'upgrade to v<n>.<n>');
});
