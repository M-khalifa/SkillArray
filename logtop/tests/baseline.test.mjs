import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDigest, DigestError } from '../digest.mjs';
import { withDir, sys } from './_helpers.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));
const lines = (...l) => `${l.join('\n')}\n`;

async function twoRuns(dir, textA, textB, optsA = {}, optsB = {}) {
  const a = path.join(dir, 'week1.log');
  const b = path.join(dir, 'week2.log');
  await fs.writeFile(a, textA);
  await fs.writeFile(b, textB);
  const first = await buildDigest([a], { year: 2025, ...optsA });
  const basePath = path.join(dir, 'week1.json');
  await fs.writeFile(basePath, JSON.stringify(first));
  const second = await buildDigest([b], { year: 2025, baseline: basePath, ...optsB });
  return { first, second, basePath };
}

const A = lines(sys(0, 0, 'h', 'ERROR disk slow on 10'), sys(0, 10, 'h', 'ERROR cache miss flood'), sys(1, 0, 'h', 'ERROR cache miss flood'), sys(2, 0, 'h', 'INFO end'));
const B = lines(sys(0, 0, 'h', 'ERROR cache miss flood'), sys(0, 10, 'h', 'ERROR cache miss flood'), sys(0, 20, 'h', 'ERROR totally new failure'), sys(2, 0, 'h', 'INFO end'));

test('new since the baseline run is flagged and ranks above older errors of the same severity', async () => {
  await withDir(async (dir) => {
    const { second } = await twoRuns(dir, A, B);
    const byMsg = Object.fromEntries(second.signatures.map((s) => [s.message, s]));
    assert.equal(byMsg['totally new failure'].vs_baseline.status, 'new');
    assert.equal(byMsg['cache miss flood'].vs_baseline.status, 'same');
    assert.equal(byMsg['cache miss flood'].vs_baseline.previous_count, 2);
    assert.equal(second.signatures[0].message, 'totally new failure');
    assert.match(second.signatures[0].rank_reason, /new since the baseline run/);
  });
});

test('errors in the baseline but gone now are listed as resolved', async () => {
  await withDir(async (dir) => {
    const { second } = await twoRuns(dir, A, B);
    assert.equal('file' in second.baseline, false);
    assert.deepEqual(second.baseline.resolved.map((r) => [r.level, r.message, r.count]), [['ERROR', 'disk slow on <*>', 1]]);
    assert.equal(second.baseline.new, 1);
    assert.equal(second.baseline.resolved_reliable, true);
  });
});

test('rising and falling use the share of all records, not raw counts', async () => {
  await withDir(async (dir) => {
    const textA = lines(...Array.from({ length: 10 }, (_, i) => sys(0, i, 'h', 'ERROR rising thing')), ...Array.from({ length: 10 }, (_, i) => sys(0, 20 + i, 'h', 'ERROR falling thing')));
    const textB = lines(...Array.from({ length: 30 }, (_, i) => sys(0, i, 'h', 'ERROR rising thing')), ...Array.from({ length: 6 }, (_, i) => sys(1, i, 'h', 'ERROR falling thing')), ...Array.from({ length: 60 }, (_, i) => sys(2, i % 60, 'h', 'ERROR other thing', i)));
    const { second } = await twoRuns(dir, textA, textB);
    const by = Object.fromEntries(second.signatures.map((s) => [s.message, s]));
    assert.equal(by['rising thing'].vs_baseline.status, 'same');
    assert.equal(by['falling thing'].vs_baseline.status, 'falling');
    const risingOnly = await twoRuns(dir, lines(...Array.from({ length: 10 }, (_, i) => sys(0, i, 'h', 'ERROR rising thing')), ...Array.from({ length: 90 }, (_, i) => sys(0, i % 60, 'h', 'INFO ok', i % 60))), lines(...Array.from({ length: 40 }, (_, i) => sys(0, i, 'h', 'ERROR rising thing')), sys(1, 0, 'h', 'INFO ok')));
    assert.equal(risingOnly.second.signatures[0].vs_baseline.status, 'rising');
  });
});

test('signature keys do not depend on host names or addresses', async () => {
  await withDir(async (dir) => {
    const { second } = await twoRuns(dir, lines(sys(0, 0, 'web1.example.com', 'ERROR connect to 192.0.2.7 failed'), sys(1, 0, 'h', 'INFO x')), lines(sys(0, 0, 'web2.example.com', 'ERROR connect to 192.0.2.9 failed'), sys(1, 0, 'h', 'INFO x')));
    assert.equal(second.signatures[0].vs_baseline.status, 'same');
  });
});

test('no baseline: no baseline fields', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'a.log');
    await fs.writeFile(f, A);
    const d = await buildDigest([f], { year: 2025 });
    assert.equal('baseline' in d, false);
    assert.equal('vs_baseline' in d.signatures[0], false);
    assert.match(d.signatures[0].key, /^[0-9a-f]{12}$/);
  });
});

test('a capped baseline makes "new" unreliable; a capped current run makes "gone" unreliable', async () => {
  await withDir(async (dir) => {
    const { second } = await twoRuns(dir, A, B, { maxSignatures: 1 });
    assert.ok(second.warnings.some((w) => w.type === 'baseline-incomplete'));
    assert.equal(second.baseline.new_reliable, false);
    assert.equal(second.baseline.resolved_reliable, true);
    const capped = await twoRuns(dir, A, B, {}, { maxSignatures: 1 });
    assert.equal(capped.second.baseline.resolved_reliable, false);
    assert.deepEqual(capped.second.baseline.resolved, []);
  });
});

test('bad baseline files are refused with a clear message', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'a.log');
    await fs.writeFile(f, A);
    const cases = {
      missing: [path.join(dir, 'nope.json'), /^cannot read the --baseline file \(ENOENT\)$/],
      notjson: ['{oops', /not valid JSON/],
      schema: [JSON.stringify({ schema: 'other/1', signatures: [] }), /not a logtop digest/],
      nokeys: [JSON.stringify({ schema: 'logtop-digest/2', totals: { records: 1 }, signatures: [{ id: 'S001', level: 'ERROR', message: 'x', count: 1 }] }), /no valid signature keys/],
      v1: [JSON.stringify({ schema: 'logtop-digest/1', signatures: [] }), /another logtop version/],
    };
    for (const [name, [content, re]] of Object.entries(cases)) {
      const p = name === 'missing' ? content : path.join(dir, `${name}.json`);
      if (name !== 'missing') await fs.writeFile(p, content);
      await assert.rejects(buildDigest([f], { year: 2025, baseline: p }), (e) => e instanceof DigestError && re.test(e.message), name);
    }
  });
});

test('CLI: --baseline works and a bad baseline exits 1', async () => {
  await withDir(async (dir) => {
    const { basePath } = await twoRuns(dir, A, B);
    const out = path.join(dir, 'out.json');
    const ok = spawnSync(process.execPath, [DIGEST, '--log', path.join(dir, 'week2.log'), '--out', out, '--year', '2025', '--baseline', basePath]);
    assert.equal(ok.status, 0, ok.stderr.toString());
    assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).baseline.new, 1);
    const bad = spawnSync(process.execPath, [DIGEST, '--log', path.join(dir, 'week2.log'), '--out', out, '--baseline', path.join(dir, 'nope.json')]);
    assert.equal(bad.status, 1);
  });
});
