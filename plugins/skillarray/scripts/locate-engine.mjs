#!/usr/bin/env node
// Finds the installed cross-review or pair-review skill folder that holds a needed engine script. No model call, no network.
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const ENGINES = ['cross-review', 'pair-review'];
const OWN_PLUGIN = 'skillarray';
const STANDALONE_DIRS = [['.claude', 'skills'], ['.agents', 'skills'], ['.codex', 'skills']];

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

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

export function locateEngine({ need, pluginRoot, home = os.homedir(), cwd = process.cwd(), env = process.env, route = null }) {
  const engines = route && ROUTES[route] ? [ROUTES[route], ...ENGINES.filter((e) => e !== ROUTES[route])] : ENGINES;
  const candidates = [];
  const override = env.SKILLARRAY_ENGINE_DIR ? path.resolve(env.SKILLARRAY_ENGINE_DIR) : null;
  if (override) candidates.push({ plugin: 'SKILLARRAY_ENGINE_DIR', version: null, skillDir: override });
  for (const engine of engines) {
    for (const base of pluginBases(pluginRoot)) candidates.push(...candidatesIn(base, engine));
  }
  for (const engine of engines) {
    for (const root of [home, cwd]) {
      for (const segments of STANDALONE_DIRS) {
        const skillDir = path.join(root, ...segments, engine);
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
    if (hasNeed && hasMarker) usable.push({ ...c, scriptsDir, script: path.join(scriptsDir, need) });
    else rejected.push({ ...c, reason: hasNeed ? `scripts/${need} is from an older release (no scripts/${ENGINE_MARKER})` : `no scripts/${need} (older release)` });
    if (override && c.skillDir === override && usable.length === 0) {
      return { ok: false, need, rejected, message: `SKILLARRAY_ENGINE_DIR is set to ${override}, but that folder has no usable scripts/${need} with scripts/${ENGINE_MARKER}. Fix or unset SKILLARRAY_ENGINE_DIR.` };
    }
  }
  if (usable.length === 0) return { ok: false, need, rejected, message: notFoundMessage(need, rejected) };
  const [chosen, ...others] = usable;
  return { ok: true, need, ...chosen, others: others.map((o) => o.skillDir), rejected };
}

export function notFoundMessage(need, rejected) {
  const old = rejected.length > 0
    ? ` Found but too old for ${need}: ${rejected.map((r) => `${r.plugin}${r.version ? ` ${r.version}` : ''}`).join(', ')}. Update the plugin.`
    : '';
  return `No review engine found for ${need}. Install the cross-review plugin (/plugin install cross-review@skillarray, or codex plugin add cross-review@skillarray) or the pair-review plugin, or set SKILLARRAY_ENGINE_DIR to a cross-review or pair-review skill folder.${old}`;
}

function main(argv) {
  let need = null;
  let route = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--need') need = argv[++i] ?? null;
    else if (argv[i] === '--route') route = argv[++i] ?? null;
    else { process.stderr.write(`unknown argument "${argv[i]}"\n`); return 2; }
  }
  if (route !== null && !ROUTES[route]) { process.stderr.write('--route must be cross or pair\n'); return 2; }
  if (!need || need.startsWith('--') || /[\\/]/.test(need)) {
    process.stderr.write('usage: node locate-engine.mjs --need <script file name, e.g. preflight.mjs or snaptrail.mjs> [--route cross|pair]\n');
    return 2;
  }
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = locateEngine({ need, pluginRoot, route });
  if (!result.ok) { process.stderr.write(`${result.message}\n`); return 2; }
  process.stdout.write(`${JSON.stringify({ script: result.script, scriptsDir: result.scriptsDir, skillDir: result.skillDir, plugin: result.plugin, version: result.version, others: result.others })}\n`);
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
