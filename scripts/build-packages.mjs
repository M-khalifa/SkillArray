#!/usr/bin/env node
// Generates plugins/skillarray/engine from the canonical shared review engine, so the skillarray plugin works from one install.
// Canonical source: plugins/cross-review/skills/cross-review, minus tests/. A script is shared when pair-review ships the same bytes.
// usage: node scripts/build-packages.mjs [--check] [--root <repo root>]

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { manifestFromFiles, MANIFEST_NAME } from "../plugins/skillarray/scripts/locate-engine.mjs";

const CANONICAL = "plugins/cross-review/skills/cross-review";
const TWIN = "plugins/pair-review/skills/pair-review";
const TARGET = "plugins/skillarray/engine";
const SKILLS_DIR = "plugins/skillarray/skills";
const TEXT_FILE = /\.(mjs|json|md|txt|yaml|yml)$/;
const USAGE = "usage: node scripts/build-packages.mjs [--check] [--root <repo root>]\n";

function walk(base, rel = "", skip = () => false) {
  const out = [];
  for (const entry of readdirSync(path.join(base, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (skip(next, entry)) continue;
    if (entry.isDirectory()) out.push(...walk(base, next, skip));
    else if (entry.isFile()) out.push(next);
  }
  return out.sort();
}

const lf = (rel, buffer) => (TEXT_FILE.test(rel) ? Buffer.from(buffer.toString("utf8").replace(/\r\n/g, "\n")) : buffer);

// Files of one folder that the twin ships with the same bytes (line endings aside).
function sharedFiles(root, sub, skip) {
  const canonical = path.join(root, CANONICAL);
  const twin = path.join(root, TWIN);
  const shared = new Map();
  const differing = [];
  const canonicalOnly = [];
  for (const rel of walk(path.join(canonical, sub), "", skip)) {
    const file = `${sub}/${rel}`;
    const mine = lf(file, readFileSync(path.join(canonical, file)));
    const theirs = existsSync(path.join(twin, file)) ? lf(file, readFileSync(path.join(twin, file))) : null;
    if (theirs !== null && mine.equals(theirs)) shared.set(file, mine);
    else if (theirs === null) canonicalOnly.push(file);
    else differing.push(file);
  }
  return { shared, differing, canonicalOnly };
}

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// Collects what the shared scripts need at run time and fails when something they name is not shipped.
function traceNeeds(root, files) {
  const problems = [];
  const have = new Set(files.keys());
  for (const [file, buffer] of files) {
    if (!file.startsWith("scripts/") || !file.endsWith(".mjs")) continue;
    const code = stripComments(buffer.toString("utf8"));
    const dir = path.posix.dirname(file);
    for (const m of code.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = path.posix.normalize(path.posix.join(dir, m[1]));
      if (!have.has(target)) problems.push(`${file} imports ${m[1]}, which is not in the shared engine (${target})`);
    }
    const named = new Set();
    for (const m of code.matchAll(/["'`]references\/([A-Za-z0-9_./-]+\.(?:md|json))["'`]/g)) named.add(m[1]);
    for (const m of code.matchAll(/["']references["']\s*,\s*["']([A-Za-z0-9_.-]+\.(?:md|json))["']/g)) named.add(m[1]);
    for (const rel of named) {
      if (!have.has(`references/${rel}`)) problems.push(`${file} reads references/${rel}, which is not in the shared engine`);
    }
  }
  const canonical = path.join(root, CANONICAL);
  for (const file of files.keys()) {
    if (!file.startsWith("scripts/") || !file.endsWith(".mjs")) continue;
    for (const m of readFileSync(path.join(canonical, file), "utf8").matchAll(/new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]));
      if (!have.has(target)) problems.push(`${file} reads ${m[1]} through new URL(), which is not in the shared engine (${target})`);
    }
  }
  const skills = path.join(root, SKILLS_DIR);
  if (existsSync(skills)) {
    for (const rel of walk(skills, "", (_, entry) => entry.name === "scripts" || entry.name === "tests")) {
      if (!rel.endsWith(".md")) continue;
      for (const m of readFileSync(path.join(skills, rel), "utf8").matchAll(/(?<![\w/.-])references\/([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.(?:md|json))/g)) {
        // A skill may ship its own references/ folder next to its SKILL.md.
        const own = path.join(skills, path.dirname(rel), "references", m[1]);
        if (!have.has(`references/${m[1]}`) && !existsSync(own)) problems.push(`${SKILLS_DIR}/${rel} names references/${m[1]}, which is not in the shared engine`);
      }
    }
  }
  return problems;
}

export function buildEngine(root) {
  const scripts = sharedFiles(root, "scripts", (rel, entry) => entry.isDirectory() && rel === "tests");
  const references = sharedFiles(root, "references", () => false);
  const files = new Map([...scripts.shared, ...references.shared]);
  const problems = traceNeeds(root, files);
  for (const file of scripts.differing) problems.push(`${file} differs between cross-review and pair-review, so it would be left out of the bundle; make the twins byte-identical`);
  return { files, problems, left: { scripts: scripts.canonicalOnly, references: [...references.differing, ...references.canonicalOnly].sort() } };
}

function expectedTree(files) {
  const out = new Map(files);
  out.set(MANIFEST_NAME, Buffer.from(`${JSON.stringify(manifestFromFiles(files), null, 2)}\n`));
  return out;
}

function diffTree(expected, targetDir) {
  const diffs = [];
  const actual = existsSync(targetDir) ? walk(targetDir) : [];
  for (const [rel, want] of expected) {
    const file = path.join(targetDir, ...rel.split("/"));
    if (!existsSync(file)) diffs.push(`missing: ${rel}`);
    else if (!readFileSync(file).equals(want)) diffs.push(`differs: ${rel}`);
  }
  for (const rel of actual) if (!expected.has(rel)) diffs.push(`stale: ${rel}`);
  return diffs;
}

function main(argv) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") check = true;
    else if (argv[i] === "--root") root = path.resolve(argv[++i] ?? "");
    else if (argv[i] === "-h" || argv[i] === "--help") { process.stdout.write(USAGE); return 0; }
    else { process.stderr.write(`build-packages: unrecognized argument: ${argv[i]}\n${USAGE}`); return 2; }
  }
  const { files, problems, left } = buildEngine(root);
  if (left.references.length > 0) process.stdout.write(`build-packages: left out of the bundle (the twin differs or lacks them): ${left.references.join(", ")}\n`);
  if (problems.length > 0) {
    process.stderr.write(`build-packages: the shared engine is incomplete:\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    return 1;
  }
  const expected = expectedTree(files);
  const targetDir = path.join(root, TARGET);
  const diffs = diffTree(expected, targetDir);
  if (check) {
    if (diffs.length === 0) { process.stdout.write(`build-packages: ${TARGET} is up to date (${files.size} files)\n`); return 0; }
    process.stderr.write(`build-packages: ${TARGET} is out of date with the shared engine (${diffs.length} difference(s)):\n${diffs.slice(0, 10).map((d) => `  ${d}`).join("\n")}${diffs.length > 10 ? `\n  ... and ${diffs.length - 10} more` : ""}\nRun: node scripts/build-packages.mjs\n`);
    return 1;
  }
  for (const d of diffs) {
    const rel = d.slice(d.indexOf(": ") + 2);
    const file = path.join(targetDir, ...rel.split("/"));
    if (d.startsWith("stale:")) rmSync(file, { force: true });
    else { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, expected.get(rel)); }
  }
  process.stdout.write(`build-packages: ${TARGET} ${diffs.length === 0 ? "already up to date" : `updated (${diffs.length} file(s) changed)`}; ${files.size} engine files\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
