#!/usr/bin/env node
// Finds the engine folder that holds a needed script: the one bundled in this plugin, else (opt-in or old install) a cross-review or pair-review one. No model call, no network.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const ENGINES = ['cross-review', 'pair-review'];
const OWN_PLUGIN = 'skillarray';
const STANDALONE_DIRS = [['.claude', 'skills'], ['.agents', 'skills'], ['.codex', 'skills']];

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export const MANIFEST_NAME = 'MANIFEST.json';
const BUNDLE_DIR = 'engine';
const TEXT_FILE = /\.(mjs|json|md|txt|yaml|yml)$/;

// Text files are hashed with LF line endings, so a CRLF checkout of the same bytes still matches.
export function hashFile(rel, buffer) {
  const data = TEXT_FILE.test(rel) ? Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n')) : buffer;
  return createHash('sha256').update(data).digest('hex');
}

export function digestOf(files) {
  const lines = Object.keys(files).sort().map((rel) => `${rel} ${files[rel]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}

// files: Map of relative path (forward slashes) to Buffer. Same input gives the same manifest.
export function manifestFromFiles(files) {
  const hashes = {};
  for (const rel of [...files.keys()].sort()) hashes[rel] = hashFile(rel, files.get(rel));
  return { schema: 1, digest: digestOf(hashes), files: hashes };
}

function listFilesUnder(dir, rel = '') {
  const out = [];
  for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesUnder(dir, next));
    else out.push(next);
  }
  return out.sort();
}

// Checks every file of an engine folder against its MANIFEST.json; returns the problems (empty = intact).
export function verifyEngine(dir) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(dir, MANIFEST_NAME), 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return [`${MANIFEST_NAME} cannot be read (${err.code ?? err.message})`];
  }
  if (!manifest || typeof manifest.files !== 'object' || manifest.files === null) return [`${MANIFEST_NAME} has no file list`];
  const problems = [];
  for (const [rel, expected] of Object.entries(manifest.files)) {
    let buffer;
    try { buffer = readFileSync(path.join(dir, ...rel.split('/'))); } catch { problems.push(`${rel} is missing`); continue; }
    if (hashFile(rel, buffer) !== expected) problems.push(`${rel} differs from ${MANIFEST_NAME}`);
  }
  for (const rel of listFilesUnder(dir)) {
    if (rel !== MANIFEST_NAME && !Object.hasOwn(manifest.files, rel)) problems.push(`${rel} is not in ${MANIFEST_NAME}`);
  }
  if (problems.length === 0 && digestOf(manifest.files) !== manifest.digest) problems.push(`${MANIFEST_NAME} digest does not match its file list`);
  return problems;
}

function versionKey(name) {
  const [core, pre] = name.split('-', 2);
  return { nums: core.split('.').map((n) => (/^\d+$/.test(n) ? Number(n) : -1)), release: pre === undefined };
}

export function compareVersions(a, b) {
  const x = versionKey(a);
  const y = versionKey(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.release !== y.release) return x.release ? 1 : -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const FALLBACK_VERSION = '1.3.0';

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

function ownVersion(pluginRoot) {
  for (const dir of ['.claude-plugin', '.codex-plugin']) {
    const found = /"version"\s*:\s*"([^"]+)"/.exec(readText(path.join(pluginRoot, dir, 'plugin.json')) ?? '');
    if (found) return found[1];
  }
  return FALLBACK_VERSION;
}

// The skill folder's newest CHANGELOG heading, else a cache folder name that looks like a version, else null.
function skillVersion(candidate) {
  const heading = /^## (\d+\.\d+\.\d+[^\s]*)/m.exec(readText(path.join(candidate.skillDir, 'CHANGELOG.md')) ?? '');
  if (heading) return heading[1];
  return /^\d+\.\d+/.test(candidate.version ?? '') ? candidate.version : null;
}

// Compatible means major.minor at least this plugin's; an unknown version is not.
function isCompatible(version, pluginRoot) {
  const majorMinor = (v) => v.split('-')[0].split('.').slice(0, 2).join('.');
  return version !== null && compareVersions(majorMinor(version), majorMinor(ownVersion(pluginRoot))) >= 0;
}

// Where the plugin folders of one marketplace sit: the cache layout <market>/<plugin>/<version>, or the repo layout plugins/<plugin>.
function pluginBases(pluginRoot) {
  const bases = [];
  const parent = path.dirname(pluginRoot);
  if (path.basename(parent) === OWN_PLUGIN) bases.push(path.dirname(parent));
  bases.push(parent);
  return bases;
}

function candidatesIn(base, engine) {
  const found = [];
  const flat = path.join(base, engine, 'skills', engine);
  if (isDir(flat)) found.push({ plugin: engine, version: null, skillDir: flat });
  const pluginDir = path.join(base, engine);
  if (!isDir(pluginDir)) return found;
  const versions = readdirSync(pluginDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== 'skills' && !existsSync(path.join(pluginDir, e.name, '.orphaned_at')))
    .map((e) => e.name)
    .sort((a, b) => compareVersions(b, a));
  for (const version of versions) {
    const skillDir = path.join(pluginDir, version, 'skills', engine);
    if (isDir(skillDir)) found.push({ plugin: engine, version, skillDir });
  }
  return found;
}

// A file only the current engine ships; the 1.2.4 cross-review has an unrelated preflight.mjs but not this one.
export const ENGINE_MARKER = 'plan-record.mjs';
export const ROUTES = { cross: 'cross-review', pair: 'pair-review' };

// The working folder is never searched: a planted skills folder there must not become the engine.
export function locateEngine({ need, pluginRoot, home = os.homedir(), env = process.env, route = null }) {
  const engines = route && ROUTES[route] ? [ROUTES[route], ...ENGINES.filter((e) => e !== ROUTES[route])] : ENGINES;
  const candidates = [];
  const override = env.SKILLARRAY_ENGINE_DIR ? path.resolve(env.SKILLARRAY_ENGINE_DIR) : null;
  if (override) candidates.push({ plugin: 'SKILLARRAY_ENGINE_DIR', version: null, skillDir: override });
  const bundleDir = path.join(pluginRoot, BUNDLE_DIR);
  const hasBundle = isDir(bundleDir);
  if (hasBundle && !(override && usableAt(override, need))) {
    const problems = verifyEngine(bundleDir);
    if (problems.length > 0) {
      return { ok: false, need, rejected: [], message: `The engine bundled in the skillarray plugin (${bundleDir}) does not match its ${MANIFEST_NAME}: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}. Reinstall or update the skillarray plugin. It was not used, and no other engine was tried.` };
    }
    candidates.push({ plugin: OWN_PLUGIN, version: null, skillDir: bundleDir, bundled: true });
  }
  if (!hasBundle) {
    for (const engine of engines) {
      for (const base of pluginBases(pluginRoot)) candidates.push(...candidatesIn(base, engine));
    }
    for (const engine of engines) {
      for (const segments of STANDALONE_DIRS) {
        const skillDir = path.join(home, ...segments, engine);
        if (isDir(skillDir)) candidates.push({ plugin: `${engine} (skills folder)`, version: null, skillDir });
      }
    }
  }
  const usable = [];
  const rejected = [];
  const seen = new Set();
  for (const c of candidates) {
    const key = path.resolve(c.skillDir);
    if (seen.has(key)) continue;
    seen.add(key);
    const scriptsDir = path.join(c.skillDir, 'scripts');
    const hasNeed = existsSync(path.join(scriptsDir, need));
    const hasMarker = existsSync(path.join(scriptsDir, ENGINE_MARKER));
    const external = !c.bundled && c.skillDir !== override;
    const version = external ? skillVersion(c) : c.version;
    if (!hasNeed || !hasMarker) rejected.push({ ...c, version, reason: hasNeed ? `scripts/${need} is from an older release (no scripts/${ENGINE_MARKER})` : `no scripts/${need} (older release)` });
    else if (external && !isCompatible(version, pluginRoot)) rejected.push({ ...c, version, reason: `${version ? `version ${version}` : 'version unknown'} is not compatible with this skillarray plugin` });
    else usable.push({ ...c, version, scriptsDir, script: path.join(scriptsDir, need) });
    if (override && c.skillDir === override && usable.length === 0) {
      return { ok: false, need, rejected, message: `SKILLARRAY_ENGINE_DIR is set to ${override}, but that folder has no usable scripts/${need} with scripts/${ENGINE_MARKER}. Fix or unset SKILLARRAY_ENGINE_DIR.` };
    }
  }
  if (usable.length === 0) return { ok: false, need, rejected, message: notFoundMessage(need, rejected, hasBundle) };
  const [chosen, ...others] = usable;
  const warnings = [];
  if (chosen.plugin === 'SKILLARRAY_ENGINE_DIR') warnings.push(`SKILLARRAY_ENGINE_DIR is set: using ${chosen.skillDir}, which is not checked against the bundled ${MANIFEST_NAME}${hasBundle ? '; the bundled engine was skipped' : ''}. Unset it to use the bundled engine.`);
  else if (!chosen.bundled) warnings.push(`the skillarray plugin has no bundled engine; using ${chosen.plugin} ${chosen.version} at ${chosen.skillDir}, not checked against a manifest. Reinstall the skillarray plugin.`);
  if (route && ROUTES[route] && !chosen.bundled) {
    const found = ENGINES.find((e) => chosen.plugin === e || chosen.plugin.startsWith(`${e} `));
    if (found && found !== ROUTES[route]) warnings.push(`--route ${route} asked for ${ROUTES[route]}, but only ${found} was found (${chosen.skillDir}); using ${found}. The engine scripts are the same, the saved reviewer choices are not.`);
  }
  return { ok: true, need, ...chosen, others: others.map((o) => o.skillDir), rejected, warnings };
}

// The phase steps (Phase 1 onward) are not in the bundled engine: they live in the cross-review or pair-review skill.
export const PHASE_STEPS_FILE = 'references/phase-1-independent-passes.md';

export function findPhaseSkill({ pluginRoot, home = os.homedir(), route }) {
  const engine = ROUTES[route];
  const hasSteps = (skillDir) => existsSync(path.join(skillDir, ...PHASE_STEPS_FILE.split('/')));
  const candidates = [];
  for (const base of pluginBases(pluginRoot)) candidates.push(...candidatesIn(base, engine));
  for (const segments of STANDALONE_DIRS) {
    const skillDir = path.join(home, ...segments, engine);
    if (isDir(skillDir)) candidates.push({ plugin: `${engine} (skills folder)`, version: null, skillDir });
  }
  const incompatible = [];
  for (const c of candidates.filter((x) => hasSteps(x.skillDir))) {
    const version = skillVersion(c);
    if (isCompatible(version, pluginRoot)) return { ok: true, plugin: c.plugin, version, skillDir: c.skillDir };
    incompatible.push(`${c.skillDir} (version ${version ?? 'unknown'})`);
  }
  const old = incompatible.length > 0 ? ` Found but not compatible with this skillarray plugin, so update it: ${incompatible.join(', ')}.` : '';
  return { ok: false, message: `The review phases (Phase 1 onward) need the ${engine} plugin, which is not installed, or is too old to carry the phase steps.${old} Install it with /plugin install ${engine}@skillarray (Codex: codex plugin add ${engine}@skillarray), then run /preflight again. The skillarray plugin alone prepares the plan packet but cannot run the two-reviewer review.` };
}

function usableAt(skillDir, need) {
  return existsSync(path.join(skillDir, 'scripts', need)) && existsSync(path.join(skillDir, 'scripts', ENGINE_MARKER));
}

export function notFoundMessage(need, rejected, hasBundle = false) {
  const outside = rejected.filter((r) => !r.bundled);
  const old = outside.length > 0
    ? ` Found but too old for ${need}: ${outside.map((r) => `${r.plugin}${r.version ? ` ${r.version}` : ' (version unknown)'}`).join(', ')}. Update the plugin.`
    : '';
  if (hasBundle) return `No review engine found for ${need}: scripts/${need} is not part of the bundled engine in the skillarray plugin (some scripts stay outside it on purpose). Check the script name, or set SKILLARRAY_ENGINE_DIR to a folder that has it.${old}`;
  return `No review engine found for ${need}: the skillarray plugin has no bundled engine folder (a damaged or old install). Reinstall or update the skillarray plugin, or install the cross-review plugin (/plugin install cross-review@skillarray, or codex plugin add cross-review@skillarray) or the pair-review plugin, or set SKILLARRAY_ENGINE_DIR to a cross-review or pair-review skill folder.${old}`;
}

const USAGE = `usage:
  node locate-engine.mjs --need <script file name, e.g. preflight.mjs or snaptrail.mjs> [--route cross|pair]
  node locate-engine.mjs --phase-skill cross|pair`;

function main(argv) {
  let need = null;
  let route = null;
  let phase = null;
  if (argv.includes('--help') || argv.includes('-h')) { process.stdout.write(`${USAGE}\n`); return 0; }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--need') need = argv[++i] ?? null;
    else if (argv[i] === '--route') route = argv[++i] ?? null;
    else if (argv[i] === '--phase-skill') phase = argv[++i] ?? null;
    else { process.stderr.write(`unknown argument "${argv[i]}"\n`); return 2; }
  }
  if (phase !== null) {
    if (!ROUTES[phase]) { process.stderr.write('--phase-skill must be cross or pair\n'); return 2; }
    const found = findPhaseSkill({ pluginRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), route: phase });
    if (!found.ok) { process.stderr.write(`${found.message}\n`); return 2; }
    process.stdout.write(`${JSON.stringify({ plugin: found.plugin, version: found.version, skillDir: found.skillDir })}\n`);
    return 0;
  }
  if (route !== null && !ROUTES[route]) { process.stderr.write('--route must be cross or pair\n'); return 2; }
  if (!need || need.startsWith('--') || /[\\/]/.test(need)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = locateEngine({ need, pluginRoot, route });
  if (!result.ok) { process.stderr.write(`${result.message}\n`); return 2; }
  for (const w of result.warnings) process.stderr.write(`warning: ${w}\n`);
  process.stdout.write(`${JSON.stringify({ script: result.script, scriptsDir: result.scriptsDir, skillDir: result.skillDir, plugin: result.plugin, version: result.version, bundled: result.bundled === true, others: result.others })}\n`);
  return 0;
}

// Same logic as the engine's isMainModule: compare real paths so a symlinked or junctioned plugin folder still runs.
function isMain() {
  if (!process.argv[1]) return false;
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  try {
    return fold(realpathSync(fileURLToPath(import.meta.url))) === fold(realpathSync(path.resolve(process.argv[1])));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
