import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, findPhaseSkill, locateEngine, manifestFromFiles } from '../locate-engine.mjs';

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

// A skill folder's CHANGELOG.md, newest heading first.
function changelog(skillDir, ...versions) {
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, 'CHANGELOG.md'), `# Changelog\n\n${versions.map((v) => `## ${v}\n\n- x\n`).join('\n')}`);
}

function layout(t) {
  const home = scratch(t);
  const cache = path.join(home, 'cache', 'skillarray');
  const pluginRoot = install(cache, 'skillarray', '1.3.0', []);
  return { home, cache, pluginRoot, env: {}, cwd: path.join(home, 'empty-cwd') };
}

// A bundled engine: <pluginRoot>/engine with scripts/, references/ and a MANIFEST.json that names every file.
function bundle(pluginRoot, extra = {}) {
  const files = {
    'scripts/preflight.mjs': '// stub\n',
    'scripts/snaptrail.mjs': '// stub\n',
    'scripts/blueprint.mjs': '// stub\n',
    'scripts/plan-record.mjs': '// engine marker\n',
    'references/preflight.md': 'text\n',
    ...extra,
  };
  const dir = path.join(pluginRoot, 'engine');
  const buffers = new Map();
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
    buffers.set(rel, Buffer.from(text));
  }
  writeFileSync(path.join(dir, 'MANIFEST.json'), `${JSON.stringify(manifestFromFiles(buffers), null, 2)}\n`);
  return dir;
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
  assert.match(r.message, /no bundled engine/);
  assert.match(r.message, /install the cross-review plugin/);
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
  changelog(path.dirname(scripts), '1.3.0 - Unreleased');
  const r = locateEngine({ need: 'preflight.mjs', pluginRoot, home: path.join(home, 'nohome'), cwd: home, env: {} });
  assert.equal(r.plugin, 'pair-review');
  assert.equal(r.version, '1.3.0');
});

test('standalone skills folder in the home directory', (t) => {
  const l = layout(t);
  const scripts = path.join(l.home, '.agents', 'skills', 'cross-review', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(scripts, 'plan-record.mjs'), '// engine marker\n');
  changelog(path.dirname(scripts), '1.3.0');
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

test('command line: --help prints usage on stdout and exits 0', () => {
  for (const flag of ['--help', '-h']) {
    const r = spawnSync(process.execPath, [tool, flag], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /usage:\s+node locate-engine\.mjs/);
    assert.match(r.stdout, /--phase-skill/);
  }
});

test('command line: a script outside the bundle is "not in the bundle", not "too old"', () => {
  const r = spawnSync(process.execPath, [tool, '--need', 'digest.mjs'], { encoding: 'utf8', env: { ...process.env, SKILLARRAY_ENGINE_DIR: '' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not part of the bundled engine/);
  assert.doesNotMatch(r.stderr, /too old|Update the plugin/);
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

test('bundled engine wins over an installed cross-review and pair-review', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  install(l.cache, 'pair-review', '1.3.0');
  const dir = bundle(l.pluginRoot);
  const r = find(l);
  assert.equal(r.ok, true);
  assert.equal(r.bundled, true);
  assert.equal(r.plugin, 'skillarray');
  assert.equal(r.skillDir, dir);
  assert.equal(r.script, path.join(dir, 'scripts', 'preflight.mjs'));
  assert.equal(r.scriptsDir, path.join(dir, 'scripts'));
  assert.deepEqual(r.others, []);
  assert.deepEqual(r.warnings ?? [], []);
});

test('bundled engine: found with nothing else installed, and a route needs no other plugin', (t) => {
  const l = layout(t);
  bundle(l.pluginRoot);
  assert.equal(find(l, 'blueprint.mjs').bundled, true);
  const r = locateEngine({ need: 'preflight.mjs', pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: {}, route: 'pair' });
  assert.equal(r.bundled, true);
  assert.deepEqual(r.warnings ?? [], []);
});

test('bundled engine: a changed file is refused and the sibling plugin is not used instead', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  const dir = bundle(l.pluginRoot);
  writeFileSync(path.join(dir, 'scripts', 'preflight.mjs'), '// tampered\n');
  const r = find(l);
  assert.equal(r.ok, false);
  assert.match(r.message, /scripts\/preflight\.mjs/);
  assert.match(r.message, /MANIFEST\.json/);
  assert.match(r.message, /Reinstall|reinstall/);
});

test('bundled engine: an extra, a missing and a manifest-less bundle are refused', (t) => {
  const l = layout(t);
  const dir = bundle(l.pluginRoot);
  writeFileSync(path.join(dir, 'scripts', 'extra.mjs'), '// extra\n');
  assert.match(find(l).message, /scripts\/extra\.mjs.*not in MANIFEST\.json/);
  rmSync(path.join(dir, 'scripts', 'extra.mjs'));
  rmSync(path.join(dir, 'references', 'preflight.md'));
  assert.match(find(l).message, /references\/preflight\.md.*missing/);
  rmSync(path.join(dir, 'MANIFEST.json'));
  const r = find(l);
  assert.equal(r.ok, false);
  assert.match(r.message, /MANIFEST\.json/);
});

test('bundled engine: CRLF line endings do not count as a change', (t) => {
  const l = layout(t);
  const dir = bundle(l.pluginRoot);
  writeFileSync(path.join(dir, 'scripts', 'snaptrail.mjs'), '// stub\r\n');
  assert.equal(find(l, 'snaptrail.mjs').ok, true);
});

test('bundled engine: a script the bundle lacks is not found, and the message says the bundle is missing it', (t) => {
  const l = layout(t);
  bundle(l.pluginRoot);
  const r = find(l, 'verify.mjs');
  assert.equal(r.ok, false);
  assert.match(r.message, /verify\.mjs/);
});

test('a lookalike skills folder in the working directory is never used', (t) => {
  const l = layout(t);
  const scripts = path.join(l.cwd, '.agents', 'skills', 'cross-review', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, 'preflight.mjs'), '// planted\n');
  writeFileSync(path.join(scripts, 'plan-record.mjs'), '// engine marker\n');
  const r = find(l);
  assert.equal(r.ok, false);
  assert.deepEqual(r.rejected, []);
  bundle(l.pluginRoot);
  assert.equal(find(l).bundled, true);
});

test('home skills folder is used only when the bundled engine is missing', (t) => {
  const l = layout(t);
  const scripts = path.join(l.home, '.claude', 'skills', 'cross-review', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(scripts, 'plan-record.mjs'), '// engine marker\n');
  changelog(path.dirname(scripts), '1.3.0');
  assert.match(find(l).plugin, /skills folder/);
  bundle(l.pluginRoot);
  assert.equal(find(l).plugin, 'skillarray');
});

test('route pair with only cross-review found: ok, but a warning names both engines', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  const r = locateEngine({ need: 'preflight.mjs', pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: {}, route: 'pair' });
  assert.equal(r.ok, true);
  assert.equal(r.plugin, 'cross-review');
  const routeWarnings = r.warnings.filter((w) => w.startsWith('--route'));
  assert.equal(routeWarnings.length, 1);
  assert.match(routeWarnings[0], /pair-review/);
  assert.match(routeWarnings[0], /cross-review/);
});

test('route cross with cross-review found gives no warning', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  const r = locateEngine({ need: 'preflight.mjs', pluginRoot: l.pluginRoot, home: l.home, cwd: l.cwd, env: {}, route: 'cross' });
  assert.deepEqual(r.warnings.filter((w) => w.startsWith('--route')), []);
});

test('SKILLARRAY_ENGINE_DIR still wins over the bundled engine', (t) => {
  const l = layout(t);
  bundle(l.pluginRoot);
  const own = path.join(l.home, 'mine');
  mkdirSync(path.join(own, 'scripts'), { recursive: true });
  writeFileSync(path.join(own, 'scripts', 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(own, 'scripts', 'plan-record.mjs'), '// engine marker\n');
  l.env = { SKILLARRAY_ENGINE_DIR: own };
  const r = find(l);
  assert.equal(r.skillDir, own);
  assert.equal(r.bundled, undefined);
});

test('command line: bundled engine is printed, and a route warning goes to stderr', (t) => {
  const dir = scratch(t);
  const pluginRoot = path.join(dir, 'skillarray');
  mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
  copyFileSync(tool, path.join(pluginRoot, 'scripts', 'locate-engine.mjs'));
  const engine = bundle(pluginRoot);
  const r = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'locate-engine.mjs'), '--need', 'preflight.mjs', '--route', 'pair'], { encoding: 'utf8', cwd: dir, env: { ...process.env, SKILLARRAY_ENGINE_DIR: '' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.skillDir, engine);
  assert.equal(out.bundled, true);
  assert.equal(r.stderr, '');
});

// The phase steps (Phase 1 onward) live only in the cross-review or pair-review skill, never in the bundled engine.
function withPhaseSteps(root, plugin) {
  const refs = path.join(root, 'skills', plugin, 'references');
  mkdirSync(refs, { recursive: true });
  writeFileSync(path.join(refs, 'phase-1-independent-passes.md'), 'phase 1\n');
}

test('phase skill: a skillarray-only layout gets a clear install message', (t) => {
  const l = layout(t);
  bundle(l.pluginRoot);
  const r = findPhaseSkill({ pluginRoot: l.pluginRoot, home: l.home, route: 'cross' });
  assert.equal(r.ok, false);
  assert.match(r.message, /cross-review/);
  assert.match(r.message, /\/plugin install cross-review@skillarray/);
  assert.match(r.message, /Phase 1/);
  const p = findPhaseSkill({ pluginRoot: l.pluginRoot, home: l.home, route: 'pair' });
  assert.match(p.message, /pair-review@skillarray/);
});

test('phase skill: found when the plugin with the phase steps is installed; a stub without them is not enough', (t) => {
  const l = layout(t);
  bundle(l.pluginRoot);
  const stub = install(l.cache, 'cross-review', '1.3.0');
  assert.equal(findPhaseSkill({ pluginRoot: l.pluginRoot, home: l.home, route: 'cross' }).ok, false);
  withPhaseSteps(stub, 'cross-review');
  const r = findPhaseSkill({ pluginRoot: l.pluginRoot, home: l.home, route: 'cross' });
  assert.equal(r.ok, true);
  assert.equal(r.plugin, 'cross-review');
  assert.equal(findPhaseSkill({ pluginRoot: l.pluginRoot, home: l.home, route: 'pair' }).ok, false);
});

test('command line: --phase-skill needs cross or pair and exits 2 with the message when the plugin is missing', () => {
  const bad = spawnSync(process.execPath, [tool, '--phase-skill', 'both'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--phase-skill/);
});

const phaseSkill = (l, route = 'cross') => findPhaseSkill({ pluginRoot: l.pluginRoot, home: l.home, route });

function installPhase(l, version) {
  const root = install(l.cache, 'cross-review', version);
  withPhaseSteps(root, 'cross-review');
  return path.join(root, 'skills', 'cross-review');
}

function homeSkill(l) {
  const skillDir = path.join(l.home, '.claude', 'skills', 'cross-review');
  withPhaseSteps(path.join(l.home, '.claude'), 'cross-review');
  return skillDir;
}

function engineAt(dir) {
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'scripts', 'preflight.mjs'), '// stub\n');
  writeFileSync(path.join(dir, 'scripts', 'plan-record.mjs'), '// engine marker\n');
  return dir;
}

test('phase skill: an older release is refused and the message names its folder and version', (t) => {
  const l = layout(t);
  const skillDir = installPhase(l, '1.2.4');
  changelog(skillDir, '1.2.4');
  const r = phaseSkill(l);
  assert.equal(r.ok, false);
  assert.ok(r.message.includes(`${skillDir} (version 1.2.4)`), r.message);
  assert.match(r.message, /\/plugin install cross-review@skillarray/);
});

test('phase skill: a folder with no readable version is refused as version unknown', (t) => {
  const l = layout(t);
  const skillDir = homeSkill(l);
  const r = phaseSkill(l);
  assert.equal(r.ok, false);
  assert.ok(r.message.includes(`${skillDir} (version unknown)`), r.message);
});

test('phase skill: an old cache install is passed over for a compatible one, whose version is returned', (t) => {
  const l = layout(t);
  installPhase(l, '1.2.4');
  const skillDir = homeSkill(l);
  changelog(skillDir, '1.3.1 - Unreleased', '1.2.4');
  const r = phaseSkill(l);
  assert.equal(r.ok, true);
  assert.equal(r.skillDir, skillDir);
  assert.equal(r.version, '1.3.1');
});

test('phase skill: the first CHANGELOG heading beats the version folder name', (t) => {
  const l = layout(t);
  changelog(installPhase(l, '1.3.0'), '1.2.4');
  assert.equal(phaseSkill(l).ok, false);
});

test('phase skill: without a CHANGELOG the version folder decides, compared as numbers', (t) => {
  const l = layout(t);
  installPhase(l, '1.10.0');
  const r = phaseSkill(l);
  assert.equal(r.ok, true);
  assert.equal(r.version, '1.10.0');
});

test('phase skill: the needed major.minor comes from this plugin\'s plugin.json', (t) => {
  for (const manifestDir of ['.claude-plugin', '.codex-plugin']) {
    const l = layout(t);
    installPhase(l, '1.3.0');
    mkdirSync(path.join(l.pluginRoot, manifestDir), { recursive: true });
    writeFileSync(path.join(l.pluginRoot, manifestDir, 'plugin.json'), '{"version":"1.4.0"}');
    assert.equal(phaseSkill(l).ok, false, manifestDir);
  }
});

test('fallback without a bundle: an old release is refused by version', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.2.4');
  const r = find(l);
  assert.equal(r.ok, false);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].reason, /1\.2\.4/);
  assert.match(r.message, /cross-review 1\.2\.4/);
});

test('fallback without a bundle: a folder with no readable version is refused and called unknown', (t) => {
  const l = layout(t);
  engineAt(homeSkill(l));
  const r = find(l);
  assert.equal(r.ok, false);
  assert.match(r.rejected[0].reason, /version unknown/);
  assert.match(r.message, /\(skills folder\) \(version unknown\)/);
});

test('fallback without a bundle: a compatible release is used with a warning', (t) => {
  const l = layout(t);
  install(l.cache, 'cross-review', '1.3.0');
  const r = find(l);
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 1);
  assert.ok(r.warnings[0].includes(`using cross-review 1.3.0 at ${r.skillDir}, not checked against a manifest`), r.warnings[0]);
});

test('SKILLARRAY_ENGINE_DIR: the result warns, and says the bundle was skipped only when there is one', (t) => {
  const l = layout(t);
  const own = engineAt(path.join(l.home, 'mine'));
  l.env = { SKILLARRAY_ENGINE_DIR: own };
  const without = find(l);
  assert.equal(without.warnings.length, 1);
  assert.ok(without.warnings[0].startsWith(`SKILLARRAY_ENGINE_DIR is set: using ${own}, which is not checked against the bundled MANIFEST.json.`), without.warnings[0]);
  assert.doesNotMatch(without.warnings[0], /skipped/);
  bundle(l.pluginRoot);
  const withBundle = find(l);
  assert.equal(withBundle.warnings.length, 1);
  assert.match(withBundle.warnings[0], /the bundled engine was skipped\. Unset it to use the bundled engine\./);
});

test('command line: the SKILLARRAY_ENGINE_DIR warning goes to stderr', (t) => {
  const dir = scratch(t);
  const pluginRoot = path.join(dir, 'skillarray');
  mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
  copyFileSync(tool, path.join(pluginRoot, 'scripts', 'locate-engine.mjs'));
  bundle(pluginRoot);
  const own = engineAt(path.join(dir, 'mine'));
  const r = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'locate-engine.mjs'), '--need', 'preflight.mjs'], { encoding: 'utf8', env: { ...process.env, SKILLARRAY_ENGINE_DIR: own } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^warning: SKILLARRAY_ENGINE_DIR is set/);
  assert.equal(JSON.parse(r.stdout).skillDir, own);
});
