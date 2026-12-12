import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanLogs, finalizeDigest } from '../digest.mjs';
import { withDir, digestOfText, sys } from './_helpers.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

function bigText(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(`2025-03-10 10:00:${String(i % 60).padStart(2, '0')} INFO line ${i} padding padding padding padding`);
  out.push('2025-03-10 10:01:00 ERROR late failure');
  return `${out.join('\n')}\n`;
}

test('time budget: stops reading, reports what was and was not read, skips later files', async () => {
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log');
    const b = path.join(dir, 'b.log');
    await fs.writeFile(a, bigText(60000));
    await fs.writeFile(b, bigText(10));
    const d = finalizeDigest(await scanLogs([a, b], { year: 2025, timeBudgetMs: 0 }));
    const w = d.warnings.find((x) => x.type === 'time-budget');
    assert.ok(w, JSON.stringify(d.warnings));
    assert.equal(w.file, 'a.log');
    assert.ok(w.lines_read > 0 && w.lines_read < 60000, String(w.lines_read));
    assert.ok(w.bytes_read < w.bytes_total);
    assert.equal(w.unread_bytes, w.bytes_total - w.bytes_read);
    assert.ok(d.warnings.some((x) => x.type === 'file-skipped' && x.file === 'b.log' && x.reason === 'time-budget'));
    assert.equal(d.options.time_budget_seconds, 0);
    assert.equal(d.signatures.length, 0);
  });
});

test('a generous budget reads everything and adds no warning', async () => {
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log');
    await fs.writeFile(a, bigText(2000));
    const d = finalizeDigest(await scanLogs([a], { year: 2025, timeBudgetMs: 60000 }));
    assert.equal(d.warnings.length, 0);
    assert.equal(d.signatures.length, 1);
  });
});

test('CLI: --time-budget takes whole seconds, rejects junk, shows in options', async () => {
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log');
    await fs.writeFile(a, bigText(10));
    const out = path.join(dir, 'd.json');
    const ok = spawnSync(process.execPath, [DIGEST, '--log', a, '--out', out, '--year', '2025', '--time-budget', '30']);
    assert.equal(ok.status, 0, ok.stderr.toString());
    assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).options.time_budget_seconds, 30);
    const bad = spawnSync(process.execPath, [DIGEST, '--log', a, '--out', out, '--time-budget', 'soon']);
    assert.equal(bad.status, 2);
  });
});

test('signature cap is reported as a warning', async () => {
  const text = ['ERROR one', 'ERROR two', 'ERROR three', 'ERROR three', 'ERROR four'].join('\n');
  const d = await digestOfText(`${text}\n`, { maxSignatures: 2 });
  const w = d.warnings.find((x) => x.type === 'signatures-capped');
  assert.deepEqual([w.max_signatures, w.dropped_signatures, w.dropped_occurrences], [2, 2, 3]);
});

test('host and id tracking caps are reported', async () => {
  const lines = [];
  for (let i = 0; i < 6; i++) lines.push(sys(0, i, `host${i}`, `INFO ok request_id=rid-${1000 + i}`));
  const d = await digestOfText(`${lines.join('\n')}\n`, { maxHosts: 3, maxIds: 3 });
  assert.equal(d.hosts.known, 3);
  const w = d.warnings.map((x) => x.type);
  assert.ok(w.includes('hosts-capped'), String(w));
  assert.ok(w.includes('ids-capped'), String(w));
});

test('time buckets that had to be widened are reported', async () => {
  const lines = [];
  for (let i = 0; i < 2600; i++) {
    const t = new Date(Date.UTC(2025, 2, 10, 0, i)).toISOString().slice(0, 19).replace('T', ' ');
    lines.push(`${t} ERROR tick ${i % 2 ? 'a' : 'b'}`);
  }
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const w = d.warnings.find((x) => x.type === 'bucket-coarsened');
  assert.ok(w, JSON.stringify(d.warnings));
  assert.ok(w.bucket_seconds >= 120);
});

test('no cap warning on an ordinary log', async () => {
  const d = await digestOfText(`${sys(0, 0, 'h', 'ERROR x')}\n`);
  assert.deepEqual(d.warnings, []);
});

test('time budget also stops a small, highly compressed .gz', async () => {
  const { gzipSync } = await import('node:zlib');
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log.gz');
    const text = `${'2025-03-10 10:00:00 INFO heartbeat ok ok ok ok\n'.repeat(200000)}2025-03-10 10:01:00 ERROR late failure\n`;
    const gz = gzipSync(Buffer.from(text));
    assert.ok(gz.length < 65536, String(gz.length));
    await fs.writeFile(a, gz);
    const d = finalizeDigest(await scanLogs([a], { year: 2025, timeBudgetMs: 0 }));
    const w = d.warnings.find((x) => x.type === 'time-budget');
    assert.ok(w, JSON.stringify(d.warnings));
    assert.ok(w.lines_read < 200001, String(w.lines_read));
  });
});

test('the year pre-scan stops at the time budget', async () => {
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log');
    const lines = [];
    for (let i = 0; i < 4500; i++) lines.push(`Mar  1 10:00:00 h1 app: INFO line ${i} padding padding`);
    lines.push('2023-03-01T10:00:01Z INFO anchor late', 'Mar  1 10:00:02 h1 app: ERROR z');
    await fs.writeFile(a, `${lines.join('\n')}\n`);
    const full = finalizeDigest(await scanLogs([a], {}));
    assert.equal(full.warnings.find((x) => x.type === 'syslog-year-inferred').source, 'file-dates');
    const cut = finalizeDigest(await scanLogs([a], { timeBudgetMs: 0 }));
    assert.equal(cut.warnings.find((x) => x.type === 'syslog-year-inferred')?.source ?? 'mtime', 'mtime');
  });
});

test('time budget on a .gz reports the unread size as unknown, not 0', async () => {
  const { gzipSync } = await import('node:zlib');
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log.gz');
    const text = `${'2025-03-10 10:00:00 INFO heartbeat ok ok ok ok\n'.repeat(200000)}2025-03-10 10:01:00 ERROR late failure\n`;
    await fs.writeFile(a, gzipSync(Buffer.from(text)));
    const d = finalizeDigest(await scanLogs([a], { year: 2025, timeBudgetMs: 0 }));
    const w = d.warnings.find((x) => x.type === 'time-budget');
    assert.equal(w.unread_bytes, null, JSON.stringify(w));
    assert.equal(w.compressed, true);
  });
});
