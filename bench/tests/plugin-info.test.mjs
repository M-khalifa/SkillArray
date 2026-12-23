// Tests for ../plugin-info.mjs -- no model call. Run: node --test bench/tests/plugin-info.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describePlugin, hashTree, isInside } from '../plugin-info.mjs';

async function tmp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'plugin-info-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('describePlugin: name, version, file count and a hash that changes with any file byte', async (t) => {
  const dir = await tmp(t);
  await mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
  await mkdir(path.join(dir, 'skills', 's'), { recursive: true });
  await writeFile(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'p', version: '1.2.3' }));
  await writeFile(path.join(dir, 'skills', 's', 'SKILL.md'), 'one');
  const a = await describePlugin(dir);
  assert.deepEqual([a.name, a.version, a.files, a.path], ['p', '1.2.3', 2, path.resolve(dir)]);
  assert.equal((await describePlugin(dir)).sha256, a.sha256, 'same bytes, same hash');
  await writeFile(path.join(dir, 'skills', 's', 'SKILL.md'), 'two');
  assert.notEqual((await describePlugin(dir)).sha256, a.sha256);
});

test('describePlugin: a folder without .claude-plugin/plugin.json is refused', async (t) => {
  const dir = await tmp(t);
  await assert.rejects(() => describePlugin(dir), /no readable \.claude-plugin\/plugin\.json/);
});

test('hashTree: .git, node_modules and __pycache__ are left out, so a probe run does not look like an edit', async (t) => {
  const dir = await tmp(t);
  await writeFile(path.join(dir, 'a.py'), 'x');
  const before = await hashTree(dir);
  for (const skipped of ['__pycache__', 'node_modules', '.git']) {
    await mkdir(path.join(dir, skipped), { recursive: true });
    await writeFile(path.join(dir, skipped, 'f'), 'noise');
  }
  assert.deepEqual(await hashTree(dir), before);
  await writeFile(path.join(dir, 'b.py'), 'new');
  assert.notEqual((await hashTree(dir)).sha256, before.sha256);
});

test('isInside: the folder itself and anything below it, not a sibling with the same prefix', () => {
  const root = path.resolve('plugins', 'cross-review');
  assert.equal(isInside(root, root), true);
  assert.equal(isInside(root, path.join(root, 'skills', 'cross-review')), true);
  assert.equal(isInside(root, `${root}-old`), false);
  assert.equal(isInside(root, path.resolve('plugins')), false);
});
