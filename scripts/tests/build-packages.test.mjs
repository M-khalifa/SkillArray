import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { twinParity } from '../build-packages.mjs';

const tool = fileURLToPath(new URL('../build-packages.mjs', import.meta.url));
const CROSS = 'plugins/cross-review/skills/cross-review';
const PAIR = 'plugins/pair-review/skills/pair-review';

function put(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// A small repository: two skills with shared and unshared files, a reference, a test and a skillarray skill naming a reference.
function makeRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'build-packages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const base of [CROSS, PAIR]) {
    put(root, `${base}/scripts/a.mjs`, "import { b } from './b.mjs';\nexport const a = b;\n");
    put(root, `${base}/scripts/b.mjs`, "export const b = 1;\n");
    put(root, `${base}/scripts/seat-settings.json`, '{"x": 1}\n');
    put(root, `${base}/scripts/tests/a.test.mjs`, '// test\n');
    put(root, `${base}/references/r.md`, 'reference\n');
  }
  put(root, `${CROSS}/references/hosts/codex.md`, 'cross only\n');
  put(root, `${PAIR}/references/hosts/codex.md`, 'pair only\n');
  put(root, 'plugins/skillarray/skills/x/SKILL.md', 'Read `references/r.md`.\n');
  return root;
}

const run = (root, ...args) => spawnSync(process.execPath, [tool, '--root', root, ...args], { encoding: 'utf8' });
const engine = (root, rel) => path.join(root, 'plugins/skillarray/engine', ...rel.split('/'));

test('writes the shared scripts and references, skips tests and files that differ, and --check then passes', (t) => {
  const root = makeRoot(t);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  for (const rel of ['scripts/a.mjs', 'scripts/b.mjs', 'scripts/seat-settings.json', 'references/r.md', 'MANIFEST.json']) assert.ok(existsSync(engine(root, rel)), rel);
  assert.equal(existsSync(engine(root, 'scripts/tests/a.test.mjs')), false);
  assert.equal(existsSync(engine(root, 'references/hosts/codex.md')), false);
  const manifest = JSON.parse(readFileSync(engine(root, 'MANIFEST.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.files), ['references/r.md', 'scripts/a.mjs', 'scripts/b.mjs', 'scripts/seat-settings.json']);
  assert.match(manifest.digest, /^[0-9a-f]{64}$/);
  assert.equal(run(root, '--check').status, 0);
});

test('output is deterministic: a second run changes nothing and the manifest bytes stay the same', (t) => {
  const root = makeRoot(t);
  run(root);
  const first = readFileSync(engine(root, 'MANIFEST.json'));
  const again = run(root);
  assert.match(again.stdout, /already up to date/);
  assert.ok(readFileSync(engine(root, 'MANIFEST.json')).equals(first));
});

test('CRLF sources are written with LF', (t) => {
  const root = makeRoot(t);
  for (const base of [CROSS, PAIR]) put(root, `${base}/scripts/b.mjs`, 'export const b = 1;\r\n');
  run(root);
  assert.equal(readFileSync(engine(root, 'scripts/b.mjs'), 'utf8'), 'export const b = 1;\n');
});

test('--check fails on a changed, a missing and a stale engine file, naming each', (t) => {
  const root = makeRoot(t);
  run(root);
  writeFileSync(engine(root, 'scripts/a.mjs'), '// edited\n');
  rmSync(engine(root, 'references/r.md'));
  writeFileSync(engine(root, 'scripts/old.mjs'), '// stale\n');
  const r = run(root, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /differs: scripts\/a\.mjs/);
  assert.match(r.stderr, /missing: references\/r\.md/);
  assert.match(r.stderr, /stale: scripts\/old\.mjs/);
  assert.equal(run(root).status, 0);
  assert.equal(run(root, '--check').status, 0);
  assert.equal(existsSync(engine(root, 'scripts/old.mjs')), false);
});

test('a new canonical script is copied into the twin and the engine with no list to edit', (t) => {
  const root = makeRoot(t);
  run(root);
  put(root, `${CROSS}/scripts/verify.mjs`, "export const v = 1;\n");
  assert.equal(run(root).status, 0);
  assert.equal(readFileSync(path.join(root, PAIR, 'scripts/verify.mjs'), 'utf8'), 'export const v = 1;\n');
  assert.ok(existsSync(engine(root, 'scripts/verify.mjs')));
});

test('the twin loses a removed shared file, keeps its per-skill files, and --check writes nothing', (t) => {
  const root = makeRoot(t);
  put(root, `${PAIR}/scripts/gone.mjs`, 'export {};\n');
  put(root, `${PAIR}/SKILL.md`, 'pair\n');
  put(root, `${CROSS}/scripts/b.mjs`, 'export const b = 2;\n');
  run(root, '--check');
  assert.ok(existsSync(path.join(root, PAIR, 'scripts/gone.mjs')));
  assert.equal(readFileSync(path.join(root, PAIR, 'scripts/b.mjs'), 'utf8'), 'export const b = 1;\n');
  assert.equal(run(root).status, 0);
  assert.equal(existsSync(path.join(root, PAIR, 'scripts/gone.mjs')), false);
  assert.equal(readFileSync(path.join(root, PAIR, 'scripts/b.mjs'), 'utf8'), 'export const b = 2;\n');
  assert.equal(readFileSync(path.join(root, PAIR, 'references/hosts/codex.md'), 'utf8'), 'pair only\n');
  assert.equal(readFileSync(path.join(root, PAIR, 'SKILL.md'), 'utf8'), 'pair\n');
});

test('a shared script that imports a missing file makes the build fail instead of shipping a broken engine', (t) => {
  const root = makeRoot(t);
  put(root, `${CROSS}/scripts/c.mjs`, "import './only-cross.mjs';\n");
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /c\.mjs imports \.\/only-cross\.mjs/);
  assert.equal(existsSync(engine(root, 'MANIFEST.json')), false);
});

test('a script that reads a reference which only one skill has, and a skill naming a missing reference, both fail the build', (t) => {
  const root = makeRoot(t);
  put(root, `${CROSS}/references/phase-1-independent-passes.md`, 'cross only\n');
  put(root, `${CROSS}/scripts/c.mjs`, "const p = path.join(dir, 'references', 'phase-1-independent-passes.md');\n");
  let r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /reads references\/phase-1-independent-passes\.md/);
  put(root, `${CROSS}/scripts/c.mjs`, 'export {};\n');
  put(root, 'plugins/skillarray/skills/x/SKILL.md', 'Read `references/missing.md`.\n');
  r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /names references\/missing\.md/);
});

test('the committed engine of this repository is up to date', () => {
  const r = spawnSync(process.execPath, [tool, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('--check fails on a script whose twin has other bytes and names it; a build copies it over', (t) => {
  const root = makeRoot(t);
  put(root, `${CROSS}/scripts/b.mjs`, 'export const b = 2;\n');
  const r = run(root, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /scripts\/b\.mjs differs/);
  assert.equal(run(root).status, 0);
  assert.deepEqual(twinParity(root), []);
});

test('reference files left out of the bundle are listed', (t) => {
  const root = makeRoot(t);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /left out of the bundle \(the twin differs or lacks them\): references\/hosts\/codex\.md/);
});

// Parity tests start without any per-skill file.
function parityRoot(t) {
  const root = makeRoot(t);
  for (const base of [CROSS, PAIR]) rmSync(path.join(root, ...base.split('/'), 'references', 'hosts'), { recursive: true });
  return root;
}

test('twinParity: identical twins and the documented per-skill files pass', (t) => {
  const root = parityRoot(t);
  put(root, `${CROSS}/references/hosts/codex.md`, 'cross\n');
  put(root, `${PAIR}/references/hosts/codex.md`, 'pair\n');
  put(root, `${CROSS}/references/phase-1-independent-passes.md`, 'cross\n');
  assert.deepEqual(twinParity(root), []);
});

test('twinParity: a file only in the canonical twin is reported', (t) => {
  const root = parityRoot(t);
  put(root, `${CROSS}/scripts/tests/new-only.test.mjs`, '// only here\n');
  assert.deepEqual(twinParity(root), ['scripts/tests/new-only.test.mjs is in cross-review but not in pair-review']);
});

test('twinParity: a file only in the pair twin is reported', (t) => {
  const root = parityRoot(t);
  put(root, `${PAIR}/references/extra.md`, 'x\n');
  assert.deepEqual(twinParity(root), ['references/extra.md is in pair-review but not in cross-review']);
});

test('twinParity: a one-byte difference in a shared file is reported', (t) => {
  const root = parityRoot(t);
  put(root, `${PAIR}/scripts/b.mjs`, 'export const b = 2;\n');
  assert.deepEqual(twinParity(root), ['scripts/b.mjs: pair-review and cross-review copies differ']);
});

test('--check fails on a relative markdown link in the engine that points at a file the engine lacks', (t) => {
  const root = parityRoot(t);
  for (const base of [CROSS, PAIR]) put(root, `${base}/references/r.md`, 'See [phase 1](phase-1.md#x) and [ok](b.md) and [web](https://example.com/a).\n');
  for (const base of [CROSS, PAIR]) put(root, `${base}/references/b.md`, 'b\n');
  assert.equal(run(root).status, 0);
  const r = run(root, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /references\/r\.md links phase-1\.md, which is not in the engine/);
  assert.doesNotMatch(r.stderr, /b\.md/);
  assert.doesNotMatch(r.stderr, /example\.com/);
});

test('--check fails when an engine script names a reference the engine lacks', (t) => {
  const root = parityRoot(t);
  const code = "export const p = 'references/gone.md';\n";
  for (const base of [CROSS, PAIR]) put(root, `${base}/scripts/c.mjs`, code);
  run(root);
  const r = run(root, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /scripts\/c\.mjs[^\n]*references\/gone\.md/);
});
