// Tests for ../scorer-agreement.mjs on hand-made run folders in a temp dir -- synthetic data, no model call.
// Run: node --test bench/tests/scorer-agreement.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agreement, AgreementError, compareAgreement, parseArgs, parseLabels, renderText } from '../scorer-agreement.mjs';

const SCRIPT = fileURLToPath(new URL('../scorer-agreement.mjs', import.meta.url));

// Case c1 has defects D1 (hint "alpha") and D2 (hint "beta"); skillarray reports F1 (alpha), F2 (beta), F3 (noise).
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'bench-agreement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const casesDir = path.join(root, 'cases');
  await mkdir(path.join(casesDir, 'c1'), { recursive: true });
  await writeFile(path.join(casesDir, 'c1', 'ground-truth.json'), JSON.stringify({ defects: [
    { id: 'D1', severity: 'HIGH', matches: ['alpha'] }, { id: 'D2', severity: 'LOW', matches: ['beta'] },
  ] }));
  const armDir = path.join(root, 'run', 'c1', 'trial-1', 'skillarray');
  await mkdir(armDir, { recursive: true });
  const findings = [
    { id: 'F1', severity: 'HIGH', evidence: ['alpha is wrong'] },
    { id: 'F2', severity: 'LOW', evidence: ['beta is wrong'] },
    { id: 'F3', severity: 'LOW', evidence: ['unrelated'] },
  ];
  await writeFile(path.join(armDir, 'result.json'), JSON.stringify({ status: 'completed', findings, case_id: 'c1', kind: 'defect', split: 'eval', usage: { source: 'unavailable' } }));
  const labelsFile = path.join(root, 'labels.json');
  const write = (labels) => writeFile(labelsFile, JSON.stringify(labels));
  return { root, casesDir, results: path.join(root, 'run'), labelsFile, write };
}

const label = (finding, defect) => ({ case: 'c1', arm: 'skillarray', trial: 1, finding, defect });

test('full agreement: every cell matches, percent is 100', async (t) => {
  const f = await fixture(t);
  await f.write({ labels: [label('F1', 'D1'), label('F2', 'D2'), label('F3', null)] });
  const r = await agreement({ results: f.results, labels: f.labelsFile, casesDir: f.casesDir });
  assert.deepEqual([r.cells, r.agree, r.agreement_percent, r.disagreements], [3, 3, 100, []]);
});

test('disagreements are listed with the scorer answer and the label', async (t) => {
  const f = await fixture(t);
  await f.write([label('F1', 'D2'), label('F2', 'D2'), label('F3', 'D1')]);
  const r = await agreement({ results: f.results, labels: f.labelsFile, casesDir: f.casesDir });
  assert.equal(r.agree, 1);
  assert.equal(Number(r.agreement_percent.toFixed(1)), 33.3);
  assert.deepEqual(r.disagreements, [
    { case: 'c1', arm: 'skillarray', trial: 1, finding: 'F1', scorer: 'D1', label: 'D2' },
    { case: 'c1', arm: 'skillarray', trial: 1, finding: 'F3', scorer: null, label: 'D1' },
  ]);
  const text = renderText(r);
  assert.match(text, /cells compared: 3/);
  assert.match(text, /agreement: 1 of 3 \(33\.3%\)/);
  assert.match(text, /c1 \/ skillarray \/ trial 1 \/ F1: scorer said D1, label said D2/);
  assert.match(text, /F3: scorer said null, label said D1/);
});

test('bad label input is rejected with a clear message', async (t) => {
  const f = await fixture(t);
  assert.throws(() => parseLabels({ nope: 1 }), /array/);
  assert.throws(() => parseLabels([{ case: 'c1', arm: 'a', trial: 0, finding: 'F1', defect: null }]), /trial/);
  assert.throws(() => parseLabels([{ case: 'c1', arm: 'a', trial: 1, finding: 'F1' }]), /defect/);
  assert.throws(() => parseLabels([label('F1', null), label('F1', 'D1')]), /repeats/);
  const run = (labels) => f.write(labels).then(() => agreement({ results: f.results, labels: f.labelsFile, casesDir: f.casesDir }));
  await assert.rejects(() => run([{ ...label('F1', 'D1'), case: 'zzz' }]), /no run for zzz/);
  await assert.rejects(() => run([label('F9', null)]), /no finding "F9"/);
  await assert.rejects(() => run([label('F1', 'D9')]), /"D9" is not a defect/);
  await assert.rejects(() => agreement({ results: f.results, labels: path.join(f.root, 'missing.json'), casesDir: f.casesDir }), AgreementError);
});

test('an unscored cell (failed arm) is bad input, not a silent disagreement', () => {
  const runs = [{ case_id: 'c1', arm: 'skillarray', trial: 1, status: 'failed', score: null, score_error: null, findings: [], defects: [] }];
  assert.throws(() => compareAgreement(runs, [label('F1', null)]), /has no score \(status failed\)/);
});

test('parseArgs: both folders are required', () => {
  assert.throws(() => parseArgs(['--labels', 'x']), /--results/);
  assert.throws(() => parseArgs(['--results', 'x']), /--labels/);
  assert.throws(() => parseArgs(['--results', 'x', '--labels', 'y', '--bogus']), /unrecognized/);
});

test('CLI: prints the report with exit 0 even on disagreement, exits 1 with a message on bad input', async (t) => {
  const f = await fixture(t);
  await f.write([label('F1', 'D2')]);
  const ok = spawnSync(process.execPath, [SCRIPT, '--results', f.results, '--labels', f.labelsFile, '--cases', f.casesDir], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /agreement: 0 of 1 \(0\.0%\)/);
  const json = spawnSync(process.execPath, [SCRIPT, '--results', f.results, '--labels', f.labelsFile, '--cases', f.casesDir, '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(json.stdout).disagreements.length, 1);
  await f.write([label('F9', null)]);
  const bad = spawnSync(process.execPath, [SCRIPT, '--results', f.results, '--labels', f.labelsFile, '--cases', f.casesDir], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /no finding "F9"/);
  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 1);
});
