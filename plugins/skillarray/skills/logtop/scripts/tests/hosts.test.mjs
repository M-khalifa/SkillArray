import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText, digestOfFiles, sys, iso } from './_helpers.mjs';

function fleetLog() {
  const lines = [];
  for (let m = 0; m <= 120; m += 5) {
    const h = Math.floor(m / 60);
    const mm = m % 60;
    lines.push(sys(h, mm, 'web1', 'INFO ok'), sys(h, mm, 'web2', 'INFO ok'));
    if (m <= 60) lines.push(sys(h, mm, 'web3', 'INFO ok'));
  }
  lines.push(sys(1, 30, 'web1', 'ERROR upstream down'), sys(1, 31, 'web2.example.com', 'ERROR upstream down'));
  return `${lines.join('\n')}\n`;
}

test('hosts hit per signature are listed with counts, masked', async () => {
  const d = await digestOfText(fleetLog());
  const s = d.signatures[0];
  assert.equal(s.hosts_hit, 2);
  assert.equal(s.hosts.length, 2);
  for (const h of s.hosts) {
    assert.match(h.host, /^HOST-[0-9a-f]{6}$/);
    assert.equal(h.count, 1);
  }
});

test('hosts section: known hosts and hosts that stopped logging', async () => {
  const d = await digestOfText(fleetLog());
  assert.equal(d.hosts.known, 4);
  assert.equal(d.hosts.quiet.length, 1);
  assert.match(d.hosts.quiet[0].host, /^HOST-[0-9a-f]{6}$/);
  assert.equal(d.signatures[0].hosts.some((h) => h.host === d.hosts.quiet[0].host), false);
  assert.equal(d.hosts.quiet[0].last_seen, '2025-03-10T01:00:00.000Z');
  assert.equal(d.hosts.quiet[0].lines, 13);
});

test('no quiet hosts when every host is active to the end', async () => {
  const lines = [];
  for (let m = 0; m <= 120; m += 5) lines.push(sys(Math.floor(m / 60), m % 60, 'a', 'INFO ok'), sys(Math.floor(m / 60), m % 60, 'b', 'INFO ok'));
  const d = await digestOfText(`${lines.join('\n')}\nERROR x\n`);
  assert.deepEqual(d.hosts.quiet, []);
});

function pair(offsetSeconds) {
  const a = [];
  const b = [];
  for (let i = 0; i < 6; i++) {
    a.push(iso(10, 0, `INFO handled request_id=req-100${i}`, i));
    const t = 10 * 3600 + i + offsetSeconds;
    const pad = (n) => String(n).padStart(2, '0');
    b.push(`2025-03-10 ${pad(Math.floor(t / 3600))}:${pad(Math.floor(t / 60) % 60)}:${pad(t % 60)} INFO got "request_id":"req-100${i}"`);
  }
  return { 'a.log': `${a.join('\n')}\n`, 'b.log': `${b.join('\n')}\n` };
}

test('clock offset between files that share request ids: whole-hour shift', async () => {
  const d = await digestOfFiles(pair(3600));
  assert.equal(d.clock_offsets.length, 1);
  const c = d.clock_offsets[0];
  assert.deepEqual(c.logs, ['L1', 'L2']);
  assert.equal(c.shared_ids, 6);
  assert.equal(c.offset_seconds, 3600);
  assert.match(c.likely, /time zone/);
});

test('clock offset: small skew reported, sub-second differences ignored, too few shared ids ignored', async () => {
  const skew = await digestOfFiles(pair(4));
  assert.equal(skew.clock_offsets[0].offset_seconds, 4);
  assert.match(skew.clock_offsets[0].likely, /skew|delay/);
  assert.deepEqual((await digestOfFiles(pair(0))).clock_offsets, []);
  const few = pair(3600);
  few['a.log'] = few['a.log'].split('\n').slice(0, 2).join('\n');
  assert.deepEqual((await digestOfFiles(few)).clock_offsets, []);
});

test('single file: no clock check', async () => {
  const d = await digestOfText(fleetLog());
  assert.deepEqual(d.clock_offsets, []);
});
