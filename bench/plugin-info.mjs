// Identifies a plugin directory or a target folder by content, so a run can record exactly what it used. No model calls.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const SKIPPED = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache']);

async function listFiles(dir, rel = '') {
  const found = [];
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    if (SKIPPED.has(e.name)) continue;
    const next = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) found.push(...(await listFiles(dir, next)));
    else if (e.isFile()) found.push(next);
  }
  return found.sort();
}

// sha256 over every file's relative path and bytes, in sorted order; .git and node_modules are left out.
export async function hashTree(dir) {
  const files = await listFiles(dir);
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(`${rel}\0`);
    hash.update(await readFile(path.join(dir, rel)));
    hash.update('\0');
  }
  return { sha256: hash.digest('hex'), files: files.length };
}

// Name and version from .claude-plugin/plugin.json plus the content hash. Throws when the folder is not a plugin.
export async function describePlugin(dir) {
  const abs = path.resolve(dir);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(abs, '.claude-plugin', 'plugin.json'), 'utf8'));
  } catch (err) {
    throw new Error(`plugin directory "${abs}" has no readable .claude-plugin/plugin.json: ${err.message}`);
  }
  const { sha256, files } = await hashTree(abs);
  return { path: abs, name: manifest.name ?? null, version: manifest.version ?? null, files, sha256 };
}

// True when child is the same folder as parent or inside it (case-insensitive on Windows).
export function isInside(parent, child) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
