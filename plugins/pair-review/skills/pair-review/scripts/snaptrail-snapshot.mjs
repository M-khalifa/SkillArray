// SnapTrail snapshots: snapshot, delta, link, check. A snapshot is a manifest (path, size, sha256 per file) and a tree digest; no file contents are stored.
// The store is write-once. Secret-like file names are listed by name only, with no size or digest.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { entrySha256 } from './path-utils.mjs';

export const SNAPSHOT_SCHEMA = 'skillarray-snapshot/1';
export const SNAPSHOT_COMMANDS = ['snapshot', 'delta', 'link', 'check'];
const MAX_FILES = 20000;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_NAME = /(?:^|\/)(?:\.env(?:\..*)?|[^/]*\.(?:pem|key|pfx|p12)|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|credentials[^/]*)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.gradle']);

class SnapUsageError extends Error {}

const USAGE = `Usage: node snaptrail.mjs snapshot --target <dir> --label <name> --out <store dir>
       node snaptrail.mjs delta --from <snapshot file> --to <snapshot file> [--out <file.md>] [--json]
       node snaptrail.mjs link --snapshot <snapshot file> (--run <review run dir> | --plan <plan file>)
       node snaptrail.mjs check --snapshot <snapshot file> --target <dir>
A snapshot stores paths, sizes and sha256 digests only (never file contents) in <store>/<label>.snapshot.json, and is never overwritten.
Secret-like names (.env, *.pem, *.key, id_rsa*, credentials*) are listed by name only. check reports freshness and link validity on separate lines; it exits 1 when the target no longer matches, a linked review was made on other bytes or cannot be tied to the snapshot, or a linked plan changed, is missing or cannot be rechecked.`;

const VALUE_FLAGS = { snapshot: ['--target', '--label', '--out'], delta: ['--from', '--to', '--out'], link: ['--snapshot', '--run', '--plan'], check: ['--snapshot', '--target'] };
const BOOL_FLAGS = { delta: ['--json'] };

function parse(command, argv) {
  const values = {};
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') { flags.add('help'); continue; }
    if ((BOOL_FLAGS[command] ?? []).includes(tok)) { flags.add(tok); continue; }
    if (!VALUE_FLAGS[command].includes(tok)) throw new SnapUsageError(`unknown argument "${tok}"`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new SnapUsageError(`${tok} needs a value`);
    if (values[tok] !== undefined) throw new SnapUsageError(`${tok} was given more than once`);
    values[tok] = v;
  }
  return { values, flags };
}
const need = (a, flag) => { if (a.values[flag] === undefined) throw new SnapUsageError(`${flag} is required`); return a.values[flag]; };
const sha = (data) => createHash('sha256').update(data).digest('hex');
const isDir = (p) => fs.stat(p).then((s) => s.isDirectory(), () => false);
const exists = (p) => fs.stat(p).then(() => true, () => false);

export function treeDigestOf(files) {
  return sha(files.map((f) => `${f.path}\0${f.secretLike ? 'SECRET-LIKE' : f.sha256}`).sort().join('\n'));
}

async function listTarget(dir) {
  try {
    const raw = execFileSync('git', ['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    return { names: [...new Set(raw.toString('utf8').split('\0').filter(Boolean))], source: 'git ls-files' };
  } catch { /* not a git repository */ }
  const names = [];
  const walk = async (abs, rel) => {
    for (const e of await fs.readdir(abs, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name); continue; }
      if (/\.py[co]$/.test(e.name)) continue;
      if (e.isFile() || e.isSymbolicLink()) names.push(rel ? `${rel}/${e.name}` : e.name);
      if (names.length > MAX_FILES) throw new SnapUsageError(`${dir} holds more than ${MAX_FILES} files; snapshot a smaller folder`);
    }
  };
  await walk(dir, '');
  return { names, source: 'folder walk' };
}

export async function buildManifest(dir) {
  const { names, source } = await listTarget(dir);
  if (names.length > MAX_FILES) throw new SnapUsageError(`${dir} holds more than ${MAX_FILES} files; snapshot a smaller folder`);
  const files = [];
  for (const rel of names.sort()) {
    const abs = path.join(dir, rel);
    const st = await fs.lstat(abs).catch(() => null);
    if (st === null || st.isDirectory()) continue;
    if (SECRET_NAME.test(rel)) { files.push({ path: rel, secretLike: true }); continue; }
    files.push({ path: rel, size: st.size, sha256: await entrySha256(abs) });
  }
  return { source, files };
}

async function readSnapshot(file) {
  const resolved = path.resolve(file);
  let doc;
  try { doc = JSON.parse((await fs.readFile(resolved, 'utf8')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '')); } catch (e) { throw new SnapUsageError(`cannot read snapshot ${file}: ${e.message}`); }
  if (doc?.schema !== SNAPSHOT_SCHEMA || !Array.isArray(doc.files)) throw new SnapUsageError(`${file} is not a ${SNAPSHOT_SCHEMA} snapshot`);
  if (treeDigestOf(doc.files) !== doc.treeDigest) throw new SnapUsageError(`snapshot ${file} is damaged: its treeDigest does not match its file list`);
  return { doc, file: resolved };
}

const byPath = (files) => new Map(files.map((f) => [f.path, f]));
export function diffFiles(before, after) {
  const a = byPath(before);
  const b = byPath(after);
  return {
    added: [...b.keys()].filter((k) => !a.has(k)).sort(),
    removed: [...a.keys()].filter((k) => !b.has(k)).sort(),
    changed: [...b.keys()].filter((k) => a.has(k) && !a.get(k).secretLike && !b.get(k).secretLike && a.get(k).sha256 !== b.get(k).sha256).sort(),
    secretLikePresent: [...b.keys()].filter((k) => b.get(k).secretLike && a.get(k)?.secretLike).sort(),
  };
}

async function writeOnce(file, text, { readOnly = false } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' }); } catch (e) {
    if (e.code === 'EEXIST') throw new SnapUsageError(`refusing to overwrite ${file}: the snapshot store is write-once; choose another --label or --out`);
    throw e;
  }
  if (readOnly) await fs.chmod(file, 0o444).catch(() => {});
}

// appendFile follows a link planted at the sidecar name, so refuse one; a missing file is fine.
async function refuseLink(file) {
  const st = await fs.lstat(file).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (st?.isSymbolicLink()) throw new SnapUsageError(`${file} is a link; refusing to write through it`);
}

async function readyHashOf(dir) {
  const { computeSnapshotHash } = await import('./ready.mjs');
  return computeSnapshotHash(dir);
}
// One line with the target and home folders replaced, so no absolute path is stored.
function hashErrorText(err, target) {
  let text = String(err?.message ?? err);
  for (const [dir, mark] of [[target, '<target>'], [os.homedir(), '~']]) {
    for (const form of [dir, dir.replace(/\\/g, '/')]) if (form) text = text.replaceAll(form, mark);
  }
  return text.replace(/\s+/g, ' ').trim();
}
function headOf(dir) {
  try { return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString('utf8').trim(); } catch { return null; }
}

export async function buildSnapshotDoc(target, label, { hashOf = readyHashOf } = {}) {
  let readyHashError;
  const attempt = async () => {
    try { return await hashOf(target); } catch (e) { readyHashError = hashErrorText(e, target); return null; }
  };
  const readyHash = await attempt();
  const { source, files } = await buildManifest(target);
  if ((await attempt()) !== readyHash) throw new SnapUsageError(`${target} changed while the snapshot was taken; run it again on a quiet target`);
  return {
    schema: SNAPSHOT_SCHEMA, label, createdAt: new Date().toISOString(), targetName: path.basename(target), source,
    headCommit: headOf(target), readyHash, ...(readyHashError ? { readyHashError } : {}), fileCount: files.length,
    secretLikeCount: files.filter((f) => f.secretLike).length, treeDigest: treeDigestOf(files), files,
    note: 'Manifest only: paths, sizes and sha256 digests. No file contents. Secret-like names have no digest, so a change inside them is not detected.',
  };
}

async function snapshot(a, io) {
  const target = path.resolve(need(a, '--target'));
  const label = need(a, '--label');
  const store = path.resolve(need(a, '--out'));
  if (!LABEL_RE.test(label)) throw new SnapUsageError('--label must be letters, digits, . _ - (up to 64, starting with a letter or digit)');
  if (!(await isDir(target))) throw new SnapUsageError(`--target ${target} is not a folder`);
  const file = path.join(store, `${label}.snapshot.json`);
  if (await exists(file)) throw new SnapUsageError(`refusing to overwrite ${file}: the snapshot store is write-once; choose another --label or --out`);
  const doc = await buildSnapshotDoc(target, label);
  const { files } = doc;
  await writeOnce(file, `${JSON.stringify(doc, null, 2)}\n`, { readOnly: true });
  io.out(`snaptrail: snapshot ${label}: ${files.length} file(s), tree ${doc.treeDigest.slice(0, 12)}, written to ${file}\n`);
  return 0;
}

const section = (title, list) => (list.length ? [`## ${title} (${list.length})`, ...list.map((p) => `- ${p}`), ''] : []);

async function delta(a, io) {
  const from = await readSnapshot(need(a, '--from'));
  const to = await readSnapshot(need(a, '--to'));
  const d = diffFiles(from.doc.files, to.doc.files);
  const identical = d.added.length + d.removed.length + d.changed.length === 0;
  const doc = { tool: 'snaptrail-delta', version: 1, from: { label: from.doc.label, treeDigest: from.doc.treeDigest }, to: { label: to.doc.label, treeDigest: to.doc.treeDigest }, identical, added: d.added, removed: d.removed, changed: d.changed, unverifiableSecretLike: d.secretLikePresent };
  const md = [`# Delta ${from.doc.label} -> ${to.doc.label}`, '', `From tree ${from.doc.treeDigest}`, `To tree ${to.doc.treeDigest}`, '',
    ...(identical ? ['no differences'] : [...section('Added', d.added), ...section('Removed', d.removed), ...section('Changed', d.changed)]),
    ...(d.secretLikePresent.length ? ['', `${d.secretLikePresent.length} secret-like file(s) present in both are compared by name only: ${d.secretLikePresent.join(', ')}`] : []), ''].join('\n');
  const outFile = a.values['--out'];
  if (outFile) {
    const out = path.resolve(outFile);
    await writeOnce(out, md);
    await writeOnce(/\.md$/i.test(out) ? out.replace(/\.md$/i, '.json') : `${out}.json`, `${JSON.stringify(doc, null, 2)}\n`);
  }
  io.out(a.flags.has('--json') ? `${JSON.stringify(doc, null, 2)}\n` : md);
  return 0;
}

const linksFile = (snapFile) => `${snapFile}.links.jsonl`;
async function readLinks(snapFile) {
  const text = await fs.readFile(linksFile(snapFile), 'utf8').catch(() => '');
  return text.split('\n').filter((l) => l.trim() !== '').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

const unknownReason = (runHash, doc) => [
  ...(runHash === null ? ['the run has no snapshotHash (run.json missing or no fingerprint)'] : []),
  ...(doc.readyHash ? [] : [`the snapshot has no readyHash${doc.readyHashError ? `: ${doc.readyHashError}` : ''}`]),
].join('; ');

// Plan paths are stored relative to the snapshot's folder; the latest link of one plan counts.
async function planProblems(links, snapFile) {
  const latest = new Map();
  for (const l of links.filter((x) => x.kind === 'plan')) {
    // A link with a path replaces an earlier path-less link of the same name.
    if (l.planPath) latest.delete(`\0${l.planName}`);
    latest.set(l.planPath || `\0${l.planName}`, l);
  }
  const lines = [];
  for (const l of latest.values()) {
    const who = `${l.planName} (linked ${l.linkedAt})`;
    if (!l.planPath) { lines.push(`snaptrail: link unknown: plan ${who}: the link has no plan path, so the plan cannot be rechecked`); continue; }
    const bytes = await fs.readFile(path.resolve(path.dirname(snapFile), l.planPath)).catch(() => null);
    if (bytes === null) lines.push(`snaptrail: plan stale: ${who} is missing or unreadable`);
    else if (sha(bytes) !== l.planSha256) lines.push(`snaptrail: plan stale: ${who} changed since it was linked`);
  }
  return lines;
}

async function link(a, io) {
  const snap = await readSnapshot(need(a, '--snapshot'));
  const run = a.values['--run'];
  const plan = a.values['--plan'];
  if ((run === undefined) === (plan === undefined)) throw new SnapUsageError('give exactly one of --run <review run dir> or --plan <plan file>');
  const base = { version: 1, linkedAt: new Date().toISOString(), treeDigest: snap.doc.treeDigest, label: snap.doc.label };
  let rec;
  let line;
  if (run !== undefined) {
    const dir = path.resolve(run);
    if (!(await isDir(dir))) throw new SnapUsageError(`--run ${run} is not a folder`);
    const desc = await fs.readFile(path.join(dir, 'run.json'), 'utf8').then((t) => JSON.parse(t.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''))).catch(() => null);
    const runHash = typeof desc?.fingerprint?.snapshotHash === 'string' ? desc.fingerprint.snapshotHash : null;
    const ours = snap.doc.readyHash ?? null;
    const match = runHash === null || ours === null ? 'unknown' : runHash === ours ? 'match' : 'mismatch';
    rec = { ...base, kind: 'review', runName: path.basename(dir), runSnapshotHash: runHash, snapshotReadyHash: ours, hashMatch: match, ...(match === 'unknown' ? { unknownReason: unknownReason(runHash, snap.doc) } : {}) };
    line = match === 'match' ? 'run snapshotHash matches the snapshot'
      : match === 'mismatch' ? 'MISMATCH: the run snapshotHash does not match this snapshot, so the review may not be of these bytes'
        : `${unknownReason(runHash, snap.doc)}; match unknown`;
  } else {
    const bytes = await fs.readFile(path.resolve(plan)).catch((e) => { throw new SnapUsageError(`cannot read --plan ${plan}: ${e.message}`); });
    const rel = path.relative(path.dirname(snap.file), path.resolve(plan));
    const planPath = path.isAbsolute(rel) ? null : rel.replace(/\\/g, '/');
    rec = { ...base, kind: 'plan', planName: path.basename(plan), planPath, planSha256: sha(bytes) };
    line = planPath === null ? 'plan linked by digest; it is on another drive than the snapshot, so check cannot recheck it' : 'plan linked by digest';
  }
  await refuseLink(linksFile(snap.file));
  await fs.appendFile(linksFile(snap.file),`${JSON.stringify(rec)}\n`, 'utf8');
  io.out(`snaptrail: linked ${rec.kind} to snapshot ${snap.doc.label}: ${line}\n`);
  return 0;
}

const cap = (label, list) => (list.length === 0 ? [] : [`  ${label}: ${list.slice(0, 50).join(', ')}${list.length > 50 ? `, and ${list.length - 50} more` : ''}`]);

async function check(a, io) {
  const snap = await readSnapshot(need(a, '--snapshot'));
  const target = path.resolve(need(a, '--target'));
  if (!(await isDir(target))) throw new SnapUsageError(`--target ${target} is not a folder`);
  const now = await buildManifest(target);
  const d = diffFiles(snap.doc.files, now.files);
  const stale = d.added.length + d.removed.length + d.changed.length > 0;
  const links = await readLinks(snap.file);
  const mismatched = links.filter((l) => l.kind === 'review' && l.hashMatch === 'mismatch');
  const lines = [];
  if (!stale) lines.push(`snaptrail: fresh: ${target} matches snapshot ${snap.doc.label} (${snap.doc.fileCount} files, tree ${snap.doc.treeDigest.slice(0, 12)}); ${links.length} linked record(s)`);
  else {
    lines.push(`snaptrail: stale: ${target} no longer matches snapshot ${snap.doc.label}`, ...cap('added', d.added), ...cap('removed', d.removed), ...cap('changed', d.changed));
    let reviews = 0;
    let plans = 0;
    for (const l of links) {
      const n = l.kind === 'plan' ? ++plans : ++reviews;
      lines.push(`  evidence stale: ${l.kind === 'plan' ? 'plan' : 'review run'} ${n} (${l.runName ?? l.planName ?? 'record'}, linked ${l.linkedAt}) is tied to a snapshot that no longer matches the target`);
    }
  }
  if (mismatched.length) lines.push(`snaptrail: link mismatch: ${mismatched.length} linked review record(s) were made on bytes that differ from this snapshot (${mismatched.map((l) => l.runName ?? 'record').join(', ')}); the review may not be of this snapshot`);
  const unproven = links.filter((l) => l.kind === 'review' && l.hashMatch === 'unknown')
    .map((l) => `snaptrail: link unknown: review run ${l.runName ?? 'record'} (linked ${l.linkedAt}): ${unknownReason(l.runSnapshotHash ?? null, snap.doc)}; the review cannot be tied to this snapshot`);
  unproven.push(...(await planProblems(links, snap.file)));
  lines.push(...unproven);
  if (d.secretLikePresent.length) lines.push(`  note: ${d.secretLikePresent.length} secret-like file(s) are compared by name only`);
  io.out(`${lines.join('\n')}\n`);
  return stale || mismatched.length > 0 || unproven.length > 0 ? 1 : 0;
}

export async function runSnapshotCommand(command, argv, io) {
  try {
    const a = parse(command, argv);
    if (a.flags.has('help')) { io.out(`${USAGE}\n`); return 0; }
    if (command === 'snapshot') return await snapshot(a, io);
    if (command === 'delta') return await delta(a, io);
    if (command === 'link') return await link(a, io);
    return await check(a, io);
  } catch (err) {
    if (!(err instanceof SnapUsageError)) { io.err(`snaptrail: unexpected error: ${err.message}\n`); return 2; }
    io.err(`snaptrail: ${err.message}\n${USAGE}\n`);
    return 2;
  }
}

export { USAGE as SNAPSHOT_USAGE };
