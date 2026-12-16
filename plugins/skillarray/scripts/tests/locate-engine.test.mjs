import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, locateEngine } from '../locate-engine.mjs';

const tool = fileURLToPath(new URL('../locate-engine.mjs', import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'locate-engine-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A marketplace cache: <cache>/<plugin>/<version>/skills/<plugin>/scripts/<script>.
function install(cache, plugin, version, scripts = ['preflight.mjs', 'snaptrail.mjs'], orphaned = false, marker = true) {
  const root = path.join(cache, plugin, version);
  const scriptsDir = path.join(root, 'skills', plugin, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  for (const s of scripts) writeFileSync(path.join(scriptsDir, s), '// stub\n');
  if (marker && scripts.length > 0) writeFileSync(path.join(scriptsDir, 'plan-record.mjs'), '// engine marker\n');
  if (orphaned) writeFileSync(path.join(root, '.orphaned_at'), '1');
  return root;
}

function layout(t) {
  const home = scratch(t);
  const cache = path.join(home, 'cache', 'skillarray');
  const pluginRoot = install(cache, 'skillarray', '1.3.0', []);
  return { home, cache, pluginRoot, env: {}, cwd: path.join(home, 'empty-cwd') };
}

const find = (l, need = 'preflight.mjs') => locateEngine({ need, pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: l.env });

test('found: cross-review in the sibling plugin folder', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  const r = find(l);
  assert.equal(r.ok, true);
  assert.equal(r.plugin, 'cross-review');
  assert.equal(r.version, '1.3.0');
  assert.equal(r.script, path.join(l.cache, 'cross-review', '1.3.0', 'skills', 'cross-review', 'scripts', 'preflight.mjs'));
});

test('found: pair-review alone is enough', (t) => {
  const l = layout(t);
  install(l.cache, 'pair-review', '1.3.0');
  assert.equal(find(l).plugin, 'pair-review');
});

test('found: snaptrail script is located the same way', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  assert.match(find(l, 'snaptrail.mjs').script, /snaptrail\.mjs$/);
});

test('not found: names the plugin to install and makes no guess', (t) => {
  const l = layout(t);
  const r = find(l);
  assert.equal(r.ok, false);
  assert.match(r.message, /Install the cross-review plugin/);
  assert.match(r.message, /pair-review/);
  assert.deepEqual(r.rejected, []);
});

test('both installed: cross-review wins and pair-review is listed as another', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  install(l.cache, 'pair-review', '1.3.0');
  const r = find(l);
  assert.equal(r.plugin, 'cross-review');
  assert.equal(r.others.length, 1);
  assert.match(r.others[0], /pair-review/);
});

test('wrong version: an engine without the script is rejected, and the message says to update', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.2.3', ['ready.mjs']);
  const r = find(l);
  assert.equal(r.ok, false);
  assert.equal(r.rejected.length, 1);
  assert.match(r.message, /cross-review 1\.2\.3/);
  assert.match(r.message, /Update the plugin/);
});

test('wrong version: a 1.2.4-shaped engine (old preflight.mjs, no new-engine marker) is rejected with the update message', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.2.4', ['preflight.mjs', 'ready.mjs'], false, false);
  const r = find(l);
  assert.equal(r.ok, false);
  assert.match(r.message, /cross-review 1\.2\.4/);
  assert.match(r.message, /Update the plugin/);
});

test('route: pair prefers pair-review, cross prefers cross-review, default is cross-review', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  install(l.cache, 'pair-review', '1.3.0');
  assert.equal(locateEngine({ need: 'preflight.mjs', pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: {}, route: 'pair' }).plugin, 'pair-review');
  assert.equal(locateEngine({ need: 'preflight.mjs', pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: {}, route: 'cross' }).plugin, 'cross-review');
  assert.equal(find(l).plugin, 'cross-review');
});

test('route: pair falls back to cross-review when pair-review is not installed', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  assert.equal(locateEngine({ need: 'preflight.mjs', pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: {}, route: 'pair' }).plugin, 'cross-review');
});

test('SKILLARRAY_ENGINE_DIR that is not an engine stops the search and is named', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  l.env = { SKILLARRAY_ENGINE_DIR: path.join(l.home, 'does-not-exist') };
  const r = find(l);
  assert.equal(r.ok, false);
  assert.match(r.message, /SKILLARRAY_ENGINE_DIR/);
  assert.match(r.message, /does-not-exist/);
});

test('wrong version: falls through to pair-review when cross-review is too old', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.2.3', ['ready.mjs']);
  install(l.cache, 'pair-review', '1.3.0');
  assert.equal(find(l).plugin, 'pair-review');
});

test('several versions: highest wins, an orphaned one is skipped', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.2.4');
  install(l.cache, 'cross-review', '1.10.0');
  install(l.cache, 'cross-review', '2.0.0', ['preflight.mjs'], true);
  assert.equal(find(l).version, '1.10.0');
});

test('repo layout: plugins/<plugin>/skills/<plugin> beside plugins/skillarray', (t) => {
  const home = scratch(t);
  const plugins = path.join(home, 'plugins');
  const pluginRoot = path.join(plugins, 'skillarray');
  mkdirSync(pluginRoot, { recursive: true });
  const scripts = path.join(plugins, 'pair-review', 'skills', 'pair-review', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(scripts, 'plan-record.mjs'), '// engine marker\n');
  const r = locateEngine({ need: 'preflight.mjs', pluginRoot, home: path.join(home, 'nohome'), cwd: home, env: {} });
  assert.equal(r.plugin, 'pair-review');
  assert.equal(r.version, null);
});

test('standalone skills folder in the home directory', (t) => {
  const l = layout(t);
  const scripts = path.join(l.home, '.agents', 'skills', 'cross-review', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(scripts, 'plan-record.mjs'), '// engine marker\n');
  assert.match(find(l).plugin, /skills folder/);
});

test('SKILLARRAY_ENGINE_DIR is tried first', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  const own = path.join(l.home, 'mine');
  mkdirSync(path.join(own, 'scripts'), { recursive: true });
  writeFileSync(path.join(own, 'scripts', 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(own, 'scripts', 'plan-record.mjs'), '// engine marker\n');
  l.env = { SKILLARRAY_ENGINE_DIR: own };
  assert.equal(find(l).skillDir, own);
});

test('compareVersions orders numbers, not text, and puts a preview below its release', () => {
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
  assert.ok(compareVersions('1.2.4', '1.2.4-preview.1') > 0);
  assert.equal(compareVersions('1.2.4', '1.2.4'), 0);
});

test('command line: exit 2 and a message on stderr when no engine is installed', () => {
  const r = spawnSync(process.execPath, [tool, '--need', 'no-such-script.mjs'], { encoding: 'utf8', env: { ...process.env, SKILLARRAY_ENGINE_DIR: '' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /No review engine found/);
});

test('command line: runs and prints JSON when started through a junction or symlink', (t) => {
  const dir = scratch(t);
  const real = path.join(dir, 'real');
  mkdirSync(path.join(real, 'scripts'), { recursive: true });
  copyFileSync(tool, path.join(real, 'scripts', 'locate-engine.mjs'));
  const link = path.join(dir, 'link');
  symlinkSync(real, link, 'junction');
  const own = path.join(dir, 'engine');
  mkdirSync(path.join(own, 'scripts'), { recursive: true });
  writeFileSync(path.join(own, 'scripts', 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(own, 'scripts', 'plan-record.mjs'), '// engine marker\n');
  const r = spawnSync(process.execPath, [path.join(link, 'scripts', 'locate-engine.mjs'), '--need', 'preflight.mjs'], { encoding: 'utf8', env: { ...process.env, SKILLARRAY_ENGINE_DIR: own } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).skillDir, own);
});

test('command line: --route pair is accepted and --route other is a usage error', (t) => {
  const bad = spawnSync(process.execPath, [tool, '--need', 'preflight.mjs', '--route', 'both'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--route/);
  const ok = spawnSync(process.execPath, [tool, '--need', 'no-such-script.mjs', '--route', 'pair'], { encoding: 'utf8', env: { ...process.env, SKILLARRAY_ENGINE_DIR: '' } });
  assert.equal(ok.status, 2);
  assert.match(ok.stderr, /No review engine found/);
});

test('command line: refuses a path as the script name', () => {
  const r = spawnSync(process.execPath, [tool, '--need', '../x.mjs'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});
