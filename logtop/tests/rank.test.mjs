import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText, sys } from './_helpers.mjs';

// Two-hour log on web1..web4 with one noisy baseline error, one late multi-host error, one FATAL once.
function incidentLog() {
  const lines = [];
  for (let m = 0; m < 120; m += 5) lines.push(sys(Math.floor(m / 60), m % 60, 'web1', `ERROR cache miss rate high ${m}`));
  for (let m = 0; m < 120; m += 10) lines.push(sys(Math.floor(m / 60), m % 60, 'web2', 'INFO heartbeat'), sys(Math.floor(m / 60), m % 60, 'web3', 'INFO heartbeat'), sys(Math.floor(m / 60), m % 60, 'web4', 'INFO heartbeat'));
  for (const [m, host] of [[100, 'web2'], [102, 'web3'], [104, 'web4'], [106, 'web2'], [108, 'web3'], [110, 'web4']]) {
    lines.push(sys(1, m - 60, host, 'ERROR disk full on volume 7'));
  }
  lines.push(sys(1, 30, 'web1', 'FATAL kernel panic'));
  lines.push(sys(1, 50, 'web1', 'WARN retry queue growing 99'));
  return `${lines.join('\n')}\n`;
}

test('rank: severity, then hosts hit, then rarity, then first seen', async () => {
  const d = await digestOfText(incidentLog());
  const order = d.signatures.map((s) => s.message);
  assert.deepEqual(order, ['kernel panic', 'disk full on volume <*>', 'cache miss rate high <*>', 'retry queue growing <*>']);
  assert.deepEqual(d.signatures.map((s) => s.rank), [1, 2, 3, 4]);
  assert.deepEqual(d.signatures.map((s) => s.id), ['S001', 'S002', 'S003', 'S004']);
});

test('rank: hosts hit counted per signature', async () => {
  const d = await digestOfText(incidentLog());
  const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
  assert.equal(by['disk full on volume <*>'].hosts_hit, 3);
  assert.equal(by['cache miss rate high <*>'].hosts_hit, 1);
});

test('class: noise spanning the whole log is baseline, a late burst is an anomaly with reasons', async () => {
  const d = await digestOfText(incidentLog());
  const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
  assert.equal(by['cache miss rate high <*>'].class, 'baseline');
  const disk = by['disk full on volume <*>'];
  assert.equal(disk.class, 'anomaly');
  for (const r of ['new', 'blast-radius']) assert.ok(disk.reasons.includes(r), `${r} in ${disk.reasons}`);
});

test('rank_reason names the keys that decided the order', async () => {
  const d = await digestOfText(incidentLog());
  const disk = d.signatures.find((s) => s.message.startsWith('disk full'));
  assert.match(disk.rank_reason, /severity ERROR/);
  assert.match(disk.rank_reason, /3 hosts hit/);
  assert.match(disk.rank_reason, /anomaly/);
  assert.match(disk.rank_reason, /first seen 2025-03-10T01:40:00/);
  const fatal = d.signatures[0];
  assert.match(fatal.rank_reason, /severity FATAL/);
});

test('rarity: an anomaly outranks baseline noise of equal severity and hosts, rarer first within a class', async () => {
  const lines = [];
  for (let m = 0; m < 120; m += 4) lines.push(sys(Math.floor(m / 60), m % 60, 'a1', 'ERROR background noise'));
  for (let m = 0; m < 120; m += 6) lines.push(sys(Math.floor(m / 60), m % 60, 'a1', 'INFO tick'));
  for (const m of [100, 101, 102, 103, 104, 105]) lines.push(sys(1, m - 60, 'a1', 'ERROR late disk failure'));
  for (const m of [100, 101, 102]) lines.push(sys(1, m - 60, 'a1', 'ERROR late queue failure'));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  assert.deepEqual(d.signatures.map((s) => s.message), ['late queue failure', 'late disk failure', 'background noise']);
});

test('rank ties on first seen: earlier first, then stable', async () => {
  const text = [sys(1, 10, 'h1', 'ERROR second thing'), sys(1, 5, 'h1', 'ERROR first thing'), sys(1, 0, 'h1', 'INFO ok'), sys(2, 59, 'h1', 'INFO ok')].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.deepEqual(d.signatures.map((s) => s.message), ['first thing', 'second thing']);
});

test('reasons: spike and escalating', async () => {
  const lines = [];
  for (let m = 0; m < 180; m += 3) lines.push(sys(Math.floor(m / 60), m % 60, 'h1', 'INFO tick'));
  for (const m of [5, 60, 100, 150]) lines.push(sys(Math.floor(m / 60), m % 60, 'h1', 'ERROR sparse thing'));
  for (let i = 0; i < 40; i++) lines.push(sys(2, 20, 'h1', 'ERROR spiky thing', i));
  for (let i = 0; i < 2; i++) lines.push(sys(0, 10 + i, 'h1', 'WARN rising thing'));
  for (let i = 0; i < 10; i++) lines.push(sys(2, 30 + i, 'h1', 'WARN rising thing'));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const by = Object.fromEntries(d.signatures.map((s) => [s.message, s]));
  assert.ok(by['spiky thing'].reasons.includes('spike'), String(by['spiky thing'].reasons));
  assert.ok(by['rising thing'].reasons.includes('escalating'), String(by['rising thing'].reasons));
});

test('no timestamps: no class by time, order is severity then rarity then count', async () => {
  const d = await digestOfText('ERROR a b c\nERROR a b c\nFATAL z\nWARN w\n');
  assert.deepEqual(d.signatures.map((s) => s.level), ['FATAL', 'ERROR', 'WARN']);
  assert.equal(d.signatures[1].class, 'unclassified');
  assert.match(d.signatures[1].rank_reason, /no usable time range/);
});

test('digest shape: schema is logtop-digest/2', async () => {
  const d = await digestOfText('ERROR x\n');
  assert.equal(d.schema, 'logtop-digest/2');
});

test('hosts hit outranks rarity: a baseline error on 3 hosts sits above a rare anomaly on 1 host', async () => {
  const lines = [];
  for (let m = 0; m < 120; m += 5) {
    for (const h of ['n1', 'n2', 'n3']) lines.push(sys(Math.floor(m / 60), m % 60, h, 'ERROR everywhere noise'));
  }
  for (const m of [100, 101, 102]) lines.push(sys(1, m - 60, 'n1', 'ERROR rare local failure'));
  const d = await digestOfText(`${lines.join('\n')}\n`);
  assert.deepEqual(d.signatures.map((s) => [s.message, s.class, s.hosts_hit]), [['everywhere noise', 'baseline', 3], ['rare local failure', 'anomaly', 1]]);
});
