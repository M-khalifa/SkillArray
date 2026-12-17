import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { run } from '../review-run.mjs';
import { argvOf, reproducerOf } from '../fix-tasks.mjs';
import { parseSpec } from '../verify.mjs';

async function cli(...argv) {
  let out = '';
  let err = '';
  const code = await run(argv, { stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } } });
  return { code, out, err };
}

const f = (id, severity, extra = {}) => ({
  id, origins: ['A1'], severity, final_state: 'settled-agree', summary: `Summary of ${id}`, evidence: [`lib/${id.toLowerCase()}.js:${id.slice(1)}0\n  code of ${id}`],
  recommended_fix: `Fix text of ${id}`, trigger: [`A1: trigger of ${id}`], same_shape: [`A1: also lib/other.js for ${id}`], auditor_check: { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: `audit note ${id}` }, ...extra,
});

async function fixture(findings, notes) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fixtasks-'));
  const runDir = path.join(root, 'run');
  const target = path.join(root, 'target');
  await fs.mkdir(path.join(runDir, 'phase3'), { recursive: true });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'keep.txt'), 'untouched');
  await fs.writeFile(path.join(runDir, 'run.json'), JSON.stringify({ skill: 'cross-review', targetDir: target }));
  await fs.writeFile(path.join(runDir, 'phase3', 'findings.json'), JSON.stringify({ findings }));
  if (notes) await fs.writeFile(path.join(runDir, 'phase3', 'report-notes.md'), notes);
  return { root, runDir, target, out: path.join(root, 'out') };
}

const tree = async (dir) => (await fs.readdir(dir, { recursive: true })).sort().join('|');

test('fix-tasks writes one task file per Fix now finding, and Fix next with --all', async () => {
  const s = await fixture([f('F1', 'HIGH'), f('F2', 'MEDIUM'), f('F3', 'HIGH', { final_state: 'settled-refuted', auditor_check: { result: 'REFUTED' } }), f('F4', 'HIGH'), f('F5', 'LOW')], '## Finding status\n- F4: fixed\n');
  const r = await cli('fix-tasks', '--run-dir', s.runDir, '--out', s.out);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual((await fs.readdir(s.out)).sort(), ['F1.md']);
  const text = await fs.readFile(path.join(s.out, 'F1.md'), 'utf8');
  for (const part of ['# F1:', 'Priority: Fix now', '## What is wrong', 'Summary of F1', '- lib/f1.js:10', '## Evidence and reproducer', 'code of F1', 'A1: trigger of F1', 'Auditor: CONFIRMED (STATIC_TRACE)', 'audit note F1', '## Suggested fix', 'Fix text of F1', '## Same shape elsewhere', 'also lib/other.js for F1', '## How to confirm', 'review-run outcome --run-dir', 'F1=fixed']) {
    assert.ok(text.includes(part), `F1.md has "${part}"`);
  }
  const all = await cli('fix-tasks', '--run-dir', s.runDir, '--out', path.join(s.root, 'out-all'), '--all');
  assert.equal(all.code, 0, all.out);
  assert.deepEqual((await fs.readdir(path.join(s.root, 'out-all'))).sort(), ['F1.md', 'F2.md']);
  assert.match(await fs.readFile(path.join(s.root, 'out-all', 'F2.md'), 'utf8'), /Priority: Fix next/);
});

test('fix-tasks builds verify-spec.json only from explicit Reproducer lines, and /verify accepts it', async () => {
  const s = await fixture([
    f('F1', 'HIGH', { evidence: ['lib/a.js:3\nReproducer: `node tests/empty.js --flag "two words"` expect exit 3'] }),
    f('F2', 'HIGH', { evidence: ['lib/b.js:4\nReproducer: `cat x | grep y`'] }),
    f('F3', 'HIGH', { evidence: ['lib/c.js:5\n$ node run-me.js'] }),
  ]);
  const r = await cli('fix-tasks', '--run-dir', s.runDir, '--out', s.out);
  assert.equal(r.code, 0, r.out);
  const specText = await fs.readFile(path.join(s.out, 'verify-spec.json'), 'utf8');
  const { cases } = parseSpec(specText);
  assert.deepEqual(cases.map((c) => c.id), ['F1']);
  assert.deepEqual(cases[0].command, ['node', 'tests/empty.js', '--flag', 'two words']);
  assert.equal(cases[0].expect.exit, 3);
  assert.equal(cases[0].kind, 'reproducer');
  assert.match(r.out, /1 reproducer case\(s\) \(F1\)/);
  assert.match(await fs.readFile(path.join(s.out, 'F1.md'), 'utf8'), /\/verify run --spec .*verify-spec\.json .*case F1/);
  assert.match(await fs.readFile(path.join(s.out, 'F2.md'), 'utf8'), /No runnable reproducer was recorded/);
});

test('fix-tasks writes no verify-spec.json when no finding names a reproducer', async () => {
  const s = await fixture([f('F1', 'HIGH')]);
  const r = await cli('fix-tasks', '--run-dir', s.runDir, '--out', s.out);
  assert.equal(r.code, 0);
  assert.deepEqual(await fs.readdir(s.out), ['F1.md']);
  assert.match(r.out, /verify-spec\.json: not written/);
});

test('fix-tasks refuses an --out inside the run folder or the target and writes nothing', async () => {
  const s = await fixture([f('F1', 'HIGH')]);
  const before = [await tree(s.runDir), await tree(s.target)];
  for (const out of [path.join(s.runDir, 'tasks'), s.runDir, path.join(s.target, 'tasks'), s.target]) {
    const r = await cli('fix-tasks', '--run-dir', s.runDir, '--out', out);
    assert.equal(r.code, 1, out);
    assert.match(r.out, /FAILED fix-tasks: --out .* is inside the (?:run folder|target)/);
  }
  assert.deepEqual([await tree(s.runDir), await tree(s.target)], before);
  assert.equal(await fs.readFile(path.join(s.target, 'keep.txt'), 'utf8'), 'untouched');
});

test('fix-tasks never overwrites an existing file and withholds secret-like text', async () => {
  const key = '-----BEGIN RSA PRIVATE KEY-----';
  const s = await fixture([f('F1', 'HIGH', { evidence: [`lib/a.js:1\n${key}`] }), f('F2', 'HIGH')]);
  await fs.mkdir(s.out);
  await fs.writeFile(path.join(s.out, 'F2.md'), 'mine');
  const refused = await cli('fix-tasks', '--run-dir', s.runDir, '--out', s.out);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /already holds F2\.md/);
  assert.deepEqual((await fs.readdir(s.out)).sort(), ['F2.md']);
  assert.equal(await fs.readFile(path.join(s.out, 'F2.md'), 'utf8'), 'mine');
  const next = path.join(s.root, 'out2');
  assert.equal((await cli('fix-tasks', '--run-dir', s.runDir, '--out', next)).code, 0);
  const text = await fs.readFile(path.join(next, 'F1.md'), 'utf8');
  assert.ok(!text.includes(key));
  assert.match(text, /withheld: the secret screen matched private-key/);
});

test('fix-tasks refuses a run folder it cannot read, a run with nothing open, and bad arguments', async () => {
  const s = await fixture([f('F1', 'MEDIUM')]);
  const none = await cli('fix-tasks', '--run-dir', s.runDir, '--out', s.out);
  assert.equal(none.code, 1);
  assert.match(none.out, /no Fix now finding is open in this run \(--all adds Fix next\)/);
  assert.equal(await fs.stat(s.out).then(() => true, () => false), false, 'no folder is made when nothing is written');
  const empty = await cli('fix-tasks', '--run-dir', path.join(s.root, 'nope'), '--out', s.out);
  assert.equal(empty.code, 1);
  assert.match(empty.out, /cannot read .*run\.json/);
  assert.equal((await cli('fix-tasks', '--run-dir', s.runDir)).code, 2);
  assert.equal((await cli('fix-tasks', '--out', s.out)).code, 2);
  assert.equal((await cli('fix-tasks', '--run-dir', s.runDir, '--out', s.out, '--x')).code, 2);
});

test('argvOf and reproducerOf never need a shell and never invent a command', () => {
  assert.deepEqual(argvOf('node a.js "x y" \'z\''), ['node', 'a.js', 'x y', 'z']);
  for (const bad of ['a | b', 'a && b', 'a > f', 'echo $(x)', 'a `b`', 'node "open', '']) assert.equal(argvOf(bad), null, bad);
  assert.equal(reproducerOf(['no marker: `node a.js`']), null);
  assert.equal(reproducerOf(['Reproducer: `FILL: program`']), null);
  assert.deepEqual(reproducerOf(['x', 'Reproducer: `node a.js`']), { command: ['node', 'a.js'], exit: 0 });
});
