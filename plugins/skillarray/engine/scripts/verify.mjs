#!/usr/bin/env node
// Verify: replays the reproducers and regression checks of a verify spec on a before and an after snapshot and reports
// fixed / still-failing / regressed / inconclusive per case. It makes no model call; commands run in copies with the user's rights.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { hashInventory } from './snapshot-utils.mjs';
import { screenText, screenProblem, redactText } from './secret-screen.mjs';
import { buildChildEnv } from './env-filter.mjs';
import { isInsidePath, realPath, isMainModule } from './path-utils.mjs';
import { generatorInfo } from './build-report.mjs';

const SCHEMA = 'verify/1';
const SPEC_SCHEMA = 'verify-spec/1';
const KINDS = ['reproducer', 'regression'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 3600;
const EXCERPT_BYTES = 2048;
const KEEP_BYTES = 4 * 1024 * 1024;
const RANK = { regressed: 4, 'still-failing': 3, inconclusive: 2, held: 0, fixed: 0 };
const MISSING_RE = /Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|No module named|No such file or directory|ENOENT|can't open file|is not recognized as an internal or external command/;

class UsageError extends Error {}

// writeFile follows a link planted at the output name, so refuse one; a missing file is fine.
async function refuseLink(file) {
  const st = await fs.lstat(file).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (st?.isSymbolicLink()) throw new UsageError(`${file} is a link; refusing to write through it`);
}

const USAGE = `Usage: node verify.mjs run --spec <verify-spec.json> --before <dir|git ref> --after <dir|git ref> --out <new run dir>
                          [--repo <git repo, for refs; default: current folder>] [--timeout <seconds, default ${DEFAULT_TIMEOUT_SEC}>] [--keep-snapshots]
       node verify.mjs init --from-run <review run dir> --out <new spec file>
run replays each case on a fresh copy of both snapshots and writes verify.json and verify.md into --out.
There is no command filter: commands start in the copies but run with your own rights, so read the spec before you run it.
On Windows, start a program in the case folder with a path such as ./tool.exe.
An absolute path, a shared cache or a database can still reach the original. A --before/--after folder that changed makes the verdict inconclusive.
The copies (untracked and ignored files included) are deleted after the run; --keep-snapshots keeps them under --out/snapshots.
A reproducer case may set "expectBefore": {"outputIncludes": "<text>"}: the before side then counts as failing only if its output holds that text.
--out must not be inside a --before/--after folder or the --from-run folder.
A run ended by a signal, a timeout or cut output is inconclusive, never a failure.
A --before/--after value that is an existing folder is copied; anything else is read as a git ref of --repo.
Exit 0: fixed. 1: still-failing or regressed. 2: inconclusive, or a usage error.
init writes a spec skeleton (ids and labels from the review's findings; every command is a "FILL:" placeholder you must replace).`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const flat = (text) => String(text ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command, spec: null, before: null, after: null, out: null, repo: null, timeout: DEFAULT_TIMEOUT_SEC, fromRun: null, keepSnapshots: false, help: false };
  const flags = { '--spec': 'spec', '--before': 'before', '--after': 'after', '--out': 'out', '--repo': 'repo', '--timeout': 'timeout', '--from-run': 'fromRun' };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--keep-snapshots') { args.keepSnapshots = true; continue; }
    const key = flags[rest[i]];
    if (!key) throw new UsageError(`unknown argument "${rest[i]}"`);
    const value = rest[++i];
    if (value === undefined || (value.startsWith('--') && key !== 'before' && key !== 'after')) throw new UsageError(`${rest[i - 1]} needs a value`);
    args[key] = value;
  }
  if (command === 'run') {
    for (const [flag, key] of [['--spec', 'spec'], ['--before', 'before'], ['--after', 'after'], ['--out', 'out']]) if (!args[key]) throw new UsageError(`${flag} is required`);
    const t = Number(args.timeout);
    if (!Number.isFinite(t) || t <= 0 || t > MAX_TIMEOUT_SEC) throw new UsageError(`--timeout must be a number of seconds from 1 to ${MAX_TIMEOUT_SEC}`);
    args.timeout = t;
  } else if (command === 'init') {
    if (!args.fromRun) throw new UsageError('--from-run <review run dir> is required');
    if (!args.out) throw new UsageError('--out <new spec file> is required');
  }
  return args;
}

function lexicallyInside(cwd) {
  if (typeof cwd !== 'string') return false;
  if (path.isAbsolute(cwd) || /^[A-Za-z]:/.test(cwd) || cwd.startsWith('\\\\')) return false;
  const rel = path.relative('/x', path.resolve('/x', cwd.replace(/\\/g, '/')));
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
}

// Checks the spec text; returns { spec, sha256 }. Every problem is a UsageError naming the case.
export function parseSpec(text) {
  let doc;
  try { doc = JSON.parse(text); } catch (err) { throw new UsageError(`the spec is not valid JSON: ${err.message}`); }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw new UsageError('the spec must be a JSON object with a "cases" list');
  if (doc.schema !== undefined && doc.schema !== SPEC_SCHEMA) throw new UsageError(`the spec schema must be "${SPEC_SCHEMA}"`);
  if (!Array.isArray(doc.cases) || doc.cases.length === 0) throw new UsageError('the spec needs a non-empty "cases" list');
  const seen = new Set();
  const placeholders = [];
  const cases = doc.cases.map((raw, i) => {
    const where = `case ${i + 1}`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new UsageError(`${where} must be an object`);
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) throw new UsageError(`${where}: id must be letters, digits, ".", "_" or "-" (for example F3)`);
    if (seen.has(raw.id)) throw new UsageError(`duplicate case id "${raw.id}"`);
    seen.add(raw.id);
    const label = `case ${raw.id}`;
    const kind = raw.kind ?? 'reproducer';
    if (!KINDS.includes(kind)) throw new UsageError(`${label}: kind must be ${KINDS.join(' or ')}`);
    if (!Array.isArray(raw.command)) throw new UsageError(`${label}: command must be an argv array such as ["node", "test.js"], never a shell string`);
    if (raw.command.length === 0 || raw.command.some((a) => typeof a !== 'string' || a === '')) throw new UsageError(`${label}: command must be a non-empty argv array of non-empty strings`);
    if (raw.command.some((a) => a.startsWith('FILL:'))) placeholders.push(raw.id);
    const cwd = raw.cwd ?? '.';
    if (!lexicallyInside(cwd)) throw new UsageError(`${label}: cwd must be a relative folder inside the target, got "${cwd}"`);
    const expect = raw.expect ?? { exit: 0 };
    if (expect === null || typeof expect !== 'object' || Array.isArray(expect)) throw new UsageError(`${label}: expect must be an object`);
    for (const key of Object.keys(expect)) if (!['exit', 'stdoutIncludes', 'stdoutExcludes'].includes(key)) throw new UsageError(`${label}: unknown expect key "${key}"`);
    if (expect.exit !== undefined && !Number.isInteger(expect.exit)) throw new UsageError(`${label}: expect.exit must be an integer`);
    for (const key of ['stdoutIncludes', 'stdoutExcludes']) {
      if (expect[key] !== undefined && (!Array.isArray(expect[key]) || expect[key].some((s) => typeof s !== 'string' || s === ''))) throw new UsageError(`${label}: expect.${key} must be a list of non-empty strings`);
    }
    const { expectBefore } = raw;
    if (expectBefore !== undefined) {
      if (kind !== 'reproducer') throw new UsageError(`${label}: expectBefore applies only to reproducer cases`);
      if (expectBefore === null || typeof expectBefore !== 'object' || Array.isArray(expectBefore)) throw new UsageError(`${label}: expectBefore must be an object`);
      for (const key of Object.keys(expectBefore)) if (key !== 'outputIncludes') throw new UsageError(`${label}: unknown expectBefore key "${key}"`);
      if (typeof expectBefore.outputIncludes !== 'string' || expectBefore.outputIncludes === '') throw new UsageError(`${label}: expectBefore.outputIncludes must be a non-empty string`);
    }
    return { id: raw.id, source: flat(raw.source ?? ''), kind, command: raw.command, cwd, ...(expectBefore ? { expectBefore } : {}), expect: { exit: expect.exit ?? 0, stdoutIncludes: expect.stdoutIncludes ?? [], stdoutExcludes: expect.stdoutExcludes ?? [] } };
  });
  if (placeholders.length > 0) throw new UsageError(`replace the "FILL:" command placeholders first (case ${placeholders.join(', ')}); Verify never invents a command`);
  const problem = screenProblem(JSON.stringify(cases), 'the spec');
  if (problem) throw new UsageError(problem);
  return { cases, sha256: sha256(Buffer.from(text)) };
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { code: r.status, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

// Copies a tree and keeps links as links. A link that points outside the tree (or is absolute) is refused, so a case can never write through it.
async function copyTree(src, dest, keep = () => true) {
  const root = path.resolve(src);
  const links = [];
  await fs.cp(root, dest, {
    recursive: true,
    filter: async (file) => {
      if (!keep(file)) return false;
      if (!(await fs.lstat(file)).isSymbolicLink()) return true;
      links.push(file);
      return false;
    },
  });
  for (const file of links) {
    const target = await fs.readlink(file);
    const rel = path.relative(root, file);
    if (path.isAbsolute(target) || !isInsidePath(path.resolve(path.dirname(file), target), root)) {
      throw new UsageError(`${root} has a link that points outside it (${rel.replace(/\\/g, '/')} -> ${target}); Verify will not copy it, because a case could write through it. Remove the link or run on a copy without it`);
    }
    const isDir = await fs.stat(file).then((s) => s.isDirectory()).catch(() => false);
    await fs.symlink(target, path.join(dest, rel), isDir ? 'dir' : 'file').catch((err) => {
      throw new UsageError(`cannot recreate the link ${rel.replace(/\\/g, '/')} in the copy (${err.code}); creating links may need extra rights on this system`);
    });
  }
}

// Copies a folder (without .git) or checks a git ref out of a clone of --repo into dest; the source is only read.
async function materialize(input, dest, repo) {
  const asDir = await fs.stat(input).then((s) => s.isDirectory()).catch(() => false);
  if (asDir) {
    await copyTree(path.resolve(input), dest, (src) => path.basename(src) !== '.git');
    return { kind: 'directory', input };
  }
  if (input.startsWith('-')) throw new UsageError(`"${input}" is neither a folder nor a git ref`);
  const repoDir = path.resolve(repo ?? '.');
  const top = git(['rev-parse', '--show-toplevel'], repoDir);
  if (top.code !== 0) throw new UsageError(`"${input}" is not a folder, and ${repoDir} is not a git repository to read it from (use --repo)`);
  const commit = git(['rev-parse', '--verify', '--end-of-options', `${input}^{commit}`], repoDir);
  if (commit.code !== 0) throw new UsageError(`"${input}" is neither a folder nor a git ref of ${repoDir}`);
  const clone = git(['clone', '--quiet', '--no-checkout', top.stdout, dest], path.dirname(dest));
  if (clone.code !== 0) throw new Error(`git clone failed: ${clone.stderr}`);
  const checkout = git(['checkout', '--quiet', '--detach', commit.stdout], dest);
  if (checkout.code !== 0) throw new Error(`git checkout failed: ${checkout.stderr}`);
  await fs.rm(path.join(dest, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return { kind: 'git-ref', input, commit: commit.stdout };
}

function excerptOf(stdout, stderr) {
  const parts = [];
  if (stdout) parts.push(redactText(stdout));
  if (stderr) parts.push(`[stderr]\n${redactText(stderr)}`);
  const buf = Buffer.from(parts.join('\n'), 'utf8');
  if (buf.length <= EXCERPT_BYTES) return buf.toString('utf8');
  return `${buf.subarray(0, EXCERPT_BYTES - 16).toString('utf8').replace(/�+$/, '')}...[cut]`;
}

function killTree(child) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

function runCommand(command, cwd, timeoutSec) {
  return new Promise((resolve) => {
    const started = Date.now();
    const exe = command[0] === 'node' ? process.execPath : command[0];
    const out = { exit: null, signal: null, timedOut: false, truncated: false, startError: null, durationMs: 0, stdout: '', stderr: '', stdoutSha256: sha256(''), stderrSha256: sha256('') };
    let child;
    try {
      child = spawn(exe, command.slice(1), { cwd, env: buildChildEnv({ envMode: 'filtered' }), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      out.startError = err.message;
      resolve(out);
      return;
    }
    const sinks = { stdout: { hash: createHash('sha256'), chunks: [], size: 0, seen: 0 }, stderr: { hash: createHash('sha256'), chunks: [], size: 0, seen: 0 } };
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        const s = sinks[name];
        s.hash.update(chunk);
        if (s.size < KEEP_BYTES) { s.chunks.push(chunk); s.size += chunk.length; }
        s.seen += chunk.length;
        if (s.seen > KEEP_BYTES) out.truncated = true;
      });
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      out.durationMs = Date.now() - started;
      for (const name of ['stdout', 'stderr']) {
        out[name] = Buffer.concat(sinks[name].chunks).subarray(0, KEEP_BYTES).toString('utf8');
        out[`${name}Sha256`] = sinks[name].hash.digest('hex');
      }
      resolve(out);
    };
    const timer = setTimeout(() => {
      out.timedOut = true;
      killTree(child);
      setTimeout(finish, 2000).unref();
    }, timeoutSec * 1000);
    child.on('error', (err) => { out.startError = err.code === 'ENOENT' ? `${command[0]} was not found` : err.message; finish(); });
    child.on('close', (code, signal) => { out.exit = code; out.signal = signal; finish(); });
  });
}

function passes(res, expect) {
  if (res.timedOut || res.startError !== null || res.exit !== expect.exit) return false;
  if (expect.stdoutIncludes.some((s) => !res.stdout.includes(s))) return false;
  return !expect.stdoutExcludes.some((s) => res.stdout.includes(s));
}

// facts: { missing: { side, arg }, expectedBefore: boolean, noModule: { before, after }, mixedKinds: boolean }; each can only turn an answer into inconclusive.
function doubt(kind, outcome, { missing, expectedBefore, noModule, mixedKinds }) {
  if (missing && (kind === 'reproducer' ? missing.side === 'before' : missing.side === 'after' && outcome === 'regressed')) return `${missing.arg} is missing on the ${missing.side} snapshot, so the two sides did not run the same check`;
  if (expectedBefore === false) return 'the before side failed, but not with the expected output';
  if (expectedBefore === true || !noModule) return null;
  const side = outcome === 'fixed' ? 'before' : outcome === 'still-failing' || outcome === 'regressed' ? 'after' : null;
  // Two snapshots of the same kind hold dependencies alike, so there a regression check that lost a module did regress.
  if (side === null || !noModule[side] || (kind === 'regression' && !mixedKinds)) return null;
  const next = kind === 'reproducer' ? 'add "expectBefore" to the case to say how the bug fails' : 'one side is a git ref and the other a folder, so check that the after side has the dependencies the check needs';
  return `the ${side} side output names a missing file or module, so it may have failed for another reason; ${next}`;
}

export function classify(kind, before, after, expect = null, facts = {}) {
  const readsOutput = expect === null || expect.stdoutIncludes.length > 0 || expect.stdoutExcludes.length > 0;
  const crashFixed = kind === 'reproducer' && before.signal && !before.timedOut && before.startError === null && after.passed && !after.signal && !after.timedOut && after.startError === null;
  const trouble = (side, r) => (r.timedOut ? `${side}: timed out`
    : r.startError !== null ? `${side}: could not start (${r.startError})`
      : r.signal ? (side === 'before' && crashFixed ? null : `${side}: ended by signal ${r.signal}`)
        : r.truncated && readsOutput ? `${side}: output truncated (over ${KEEP_BYTES} bytes kept)` : null);
  const why = [trouble('before', before), trouble('after', after)].filter(Boolean);
  if (why.length > 0) return { outcome: 'inconclusive', reason: why.join('; ') };
  const b = before.passed;
  const a = after.passed;
  if (kind === 'reproducer' && b) return { outcome: 'inconclusive', reason: 'not-reproduced: the reproducer already passes on the before snapshot' };
  if (kind !== 'reproducer' && !b) return { outcome: 'inconclusive', reason: 'the regression check already fails on the before snapshot' };
  const outcome = kind === 'reproducer' ? (a ? 'fixed' : 'still-failing') : (a ? 'held' : 'regressed');
  const reason = doubt(kind, outcome, facts);
  return reason === null ? { outcome } : { outcome: 'inconclusive', reason };
}

// The first relative path argument that exists under the case folder of one snapshot only: { side: the side lacking it, arg }.
async function missingPath(snapshots, c) {
  for (const arg of c.command.slice(1)) {
    if (arg.startsWith('-') || path.isAbsolute(arg)) continue;
    const has = {};
    for (const side of ['before', 'after']) {
      const file = path.resolve(snapshots[side], c.cwd, arg);
      has[side] = !path.relative(snapshots[side], file).startsWith('..') && await fs.stat(file).then(() => true, () => false);
    }
    if (has.before !== has.after) return { side: has.before ? 'after' : 'before', arg };
  }
  return null;
}

async function factsFor(snapshots, c, before, after) {
  const output = (r) => `${r.stdout}\n${r.stderr}`;
  return {
    missing: await missingPath(snapshots, c),
    ...(c.expectBefore ? { expectedBefore: output(before).includes(c.expectBefore.outputIncludes) } : {}),
    noModule: { before: MISSING_RE.test(output(before)), after: MISSING_RE.test(output(after)) },
  };
}

export function overall(cases) {
  let worst = 'fixed';
  for (const c of cases) if (RANK[c.outcome] > RANK[worst]) worst = c.outcome;
  if (worst === 'held') worst = 'fixed';
  if (worst === 'fixed' && !cases.some((c) => c.kind === 'reproducer')) return { verdict: 'inconclusive', reason: 'the spec has no reproducer case' };
  return { verdict: worst };
}

const cell = (text) => flat(text).replace(/\|/g, '\\|');
const WORDS = {
  fixed: 'The reproducer failed before and passes now.',
  'still-failing': 'The reproducer fails on both snapshots: the problem is still there.',
  regressed: 'The check passed before and fails now: the change broke it.',
  held: 'The check passes on both snapshots.',
  inconclusive: 'No answer.',
};
const changedReason = (sides) => `the ${sides.join(' and ')} folder changed during the run, so the result cannot be trusted`;

function renderMarkdown(doc) {
  const lines = [
    '# Verify result', '',
    `Verdict: **${doc.verdict}**${doc.verdictReason ? ` (${doc.verdictReason})` : ''}`, '',
    `Before: ${cell(doc.before.input)}${doc.before.commit ? ` (commit ${doc.before.commit.slice(0, 12)})` : ''}, snapshot ${doc.before.snapshotHash.slice(0, 12)}`,
    `After: ${cell(doc.after.input)}${doc.after.commit ? ` (commit ${doc.after.commit.slice(0, 12)})` : ''}, snapshot ${doc.after.snapshotHash.slice(0, 12)}`,
    `Spec: ${doc.specSha256.slice(0, 12)}. Per-case time limit: ${doc.timeoutSec} s.`, '',
    '| Case | Source | Kind | Before | After | Outcome | What it means |',
    '|---|---|---|---|---|---|---|',
  ];
  const side = (r) => (r.timedOut ? 'timed out' : r.startError !== null ? 'did not start' : r.signal ? `signal ${r.signal}` : `${r.passed ? 'passed' : 'failed'} (exit ${r.exit})${r.truncated ? ', output cut' : ''}`);
  for (const c of doc.cases) {
    lines.push(`| ${cell(c.id)} | ${cell(c.source)} | ${c.kind} | ${side(c.before)} | ${side(c.after)} | ${c.outcome} | ${cell(c.reason ?? WORDS[c.outcome])} |`);
  }
  if (doc.targetChanged) lines.push('', `**Warning:** ${changedReason(doc.targetChanged)}. Check it for unwanted changes.`);
  lines.push(
    '',
    'Each case started in a fresh copy, but the commands ran with your own rights: an absolute path, a shared cache or a database can still reach the original. There is no command filter.',
    'Output excerpts (secrets removed, 2 KB at most) and output digests are in verify.json.',
    doc.snapshotsKept ? 'Snapshots were kept in the snapshots folder next to this file; they hold every file of both sides, untracked and ignored ones included.' : 'Snapshots were deleted after the run.',
    '',
  );
  return lines.join('\n');
}

const trim = (r, passed) => ({ passed, exit: r.exit, signal: r.signal, timedOut: r.timedOut, truncated: r.truncated === true, startError: r.startError, durationMs: r.durationMs, stdoutSha256: r.stdoutSha256, stderrSha256: r.stderrSha256, excerpt: excerptOf(r.stdout, r.stderr) });

async function replay(snapshotDir, workDir, c, timeoutSec) {
  await fs.rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    await copyTree(snapshotDir, workDir);
    const root = realPath(workDir);
    const cwd = path.resolve(workDir, c.cwd);
    const stat = await fs.stat(cwd).catch(() => null);
    if (stat === null || !stat.isDirectory() || !isInsidePath(realPath(cwd), root)) {
      return { exit: null, signal: null, timedOut: false, truncated: false, startError: `cwd "${c.cwd}" is not a folder inside the snapshot`, durationMs: 0, stdout: '', stderr: '', stdoutSha256: sha256(''), stderrSha256: sha256('') };
    }
    return await runCommand(c.command, cwd, timeoutSec);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// Refuses an --out that resolves (links included) inside a folder the command reads.
function refuseInside(out, folder, flag) {
  if (isInsidePath(out, folder)) throw new UsageError(`--out is inside the ${flag} folder (${path.resolve(folder)}); choose a folder outside it`);
}

// Deletes the source copies; returns true when they may still be there.
async function dropCopies(out, io) {
  try {
    for (const name of ['snapshots', 'work']) await fs.rm(path.join(out, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return false;
  } catch (err) {
    io.err(`verify: could not delete the copies under ${out} (${err.message}); delete them by hand\n`);
    return true;
  }
}

async function runMain(args, io) {
  const specText = await fs.readFile(args.spec, 'utf8').catch((err) => { throw new UsageError(`cannot read --spec: ${err.message}`); });
  const { cases, sha256: specSha256 } = parseSpec(specText);
  const out = path.resolve(args.out);
  const folders = {};
  for (const name of ['before', 'after']) {
    if (!(await fs.stat(args[name]).then((s) => s.isDirectory(), () => false))) continue;
    refuseInside(out, args[name], `--${name}`);
    folders[name] = path.resolve(args[name]);
  }
  const existing = await fs.readdir(out).catch(() => null);
  if (existing !== null && existing.length > 0) throw new UsageError(`refusing to overwrite ${out}: it is not empty; choose another --out`);
  // The original folders are hashed before and after the cases, to notice a command that reached them.
  const original = {};
  for (const [name, dir] of Object.entries(folders)) original[name] = (await hashInventory(dir)).snapshotHash;
  const snapshots = { before: path.join(out, 'snapshots', 'before'), after: path.join(out, 'snapshots', 'after') };
  const sides = {};
  const results = [];
  let kept = true;
  try {
    await fs.mkdir(path.join(out, 'snapshots'), { recursive: true });
    for (const name of ['before', 'after']) {
      const info = await materialize(args[name], snapshots[name], args.repo);
      const inv = await hashInventory(snapshots[name]);
      sides[name] = { ...info, snapshotHash: inv.snapshotHash, fileCount: Object.keys(inv.files).length };
    }
    for (const [i, c] of cases.entries()) {
      io.out(`verify: case ${c.id} (${i + 1} of ${cases.length})\n`);
      const b = await replay(snapshots.before, path.join(out, 'work', 'before'), c, args.timeout);
      const a = await replay(snapshots.after, path.join(out, 'work', 'after'), c, args.timeout);
      const before = trim(b, passes(b, c.expect));
      const after = trim(a, passes(a, c.expect));
      const facts = { ...await factsFor(snapshots, c, b, a), mixedKinds: sides.before.kind !== sides.after.kind };
      const outcome = classify(c.kind, before, after, c.expect, facts);
      results.push({ id: c.id, source: c.source, kind: c.kind, command: c.command, cwd: c.cwd, expect: c.expect, ...(c.expectBefore ? { expectBefore: c.expectBefore } : {}), ...outcome, before, after });
    }
  } finally {
    if (!args.keepSnapshots) kept = await dropCopies(out, io);
  }
  const targetChanged = [];
  for (const [name, dir] of Object.entries(folders)) {
    const now = await hashInventory(dir).then((inv) => inv.snapshotHash, () => null);
    if (now !== original[name]) targetChanged.push(name);
  }
  const { verdict, reason } = targetChanged.length > 0 ? { verdict: 'inconclusive', reason: changedReason(targetChanged) } : overall(results);
  const doc = { schema: SCHEMA, toolVersion: generatorInfo().version, createdAt: new Date().toISOString(), specSha256, timeoutSec: args.timeout, before: sides.before, after: sides.after, snapshotsKept: kept, ...(targetChanged.length > 0 ? { targetChanged } : {}), verdict, ...(reason ? { verdictReason: reason } : {}), cases: results };
  await refuseLink(path.join(out, 'verify.json'));
  await fs.writeFile(path.join(out, 'verify.json'), `${JSON.stringify(doc, null, 2)}\n`);
  await refuseLink(path.join(out, 'verify.md'));
  await fs.writeFile(path.join(out, 'verify.md'), renderMarkdown(doc));
  io.out(`verify: ${verdict}${reason ? ` (${reason})` : ''}\n${results.map((c) => `  ${c.id} ${c.kind}: ${c.outcome}${c.reason ? ` - ${c.reason}` : ''}`).join('\n')}\nverify: wrote verify.json and verify.md in ${out}\n`);
  return verdict === 'fixed' ? 0 : verdict === 'inconclusive' ? 2 : 1;
}

async function initMain(args, io) {
  refuseInside(args.out, args.fromRun, '--from-run');
  const findingsFile = path.join(path.resolve(args.fromRun), 'phase3', 'findings.json');
  const text = await fs.readFile(findingsFile, 'utf8').catch(() => { throw new UsageError(`no phase3/findings.json in ${path.resolve(args.fromRun)}: is it a finished review run folder?`); });
  let findings;
  try { findings = JSON.parse(text).findings; } catch (err) { throw new UsageError(`findings.json is not valid JSON: ${err.message}`); }
  if (!Array.isArray(findings)) throw new UsageError('findings.json has no findings list');
  const cases = findings.filter((f) => f && typeof f.id === 'string' && ID_RE.test(f.id)).map((f) => {
    const summary = flat(f.summary ?? f.title ?? '');
    const label = screenText(summary).length > 0 ? '(text withheld: the secret screen matched)' : summary.slice(0, 120);
    return { id: f.id, source: label ? `${f.id}: ${label}` : f.id, kind: 'reproducer', command: ['FILL: program', 'FILL: arguments'], cwd: '.', expect: { exit: 0 } };
  });
  if (cases.length === 0) throw new UsageError('the review has no findings to build cases from');
  const doc = { schema: SPEC_SCHEMA, note: 'Replace every FILL: command with the argv of the reproducer; expect describes the correct (fixed) behavior. Use kind "regression" for a check that must keep passing. A reproducer may add "expectBefore": {"outputIncludes": "<text the bug prints>"} so the before side counts only when it fails that way.', cases };
  const target = path.resolve(args.out);
  try {
    await fs.writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new UsageError(`refusing to overwrite ${target}; choose another --out`);
    throw err;
  }
  io.out(`verify: wrote a skeleton with ${cases.length} case(s) to ${target}; fill in each command, nothing was invented\n`);
  return 0;
}

export async function main(argv, io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }) {
  try {
    if (argv.includes('-h') || argv.includes('--help')) { io.out(`${USAGE}\n`); return 0; }
    const [first] = argv;
    if (first !== 'run' && first !== 'init') throw new UsageError(first === undefined ? 'a subcommand is required: run or init' : `unknown subcommand "${first}": use run or init`);
    const args = parseArgs(argv);
    return args.command === 'run' ? await runMain(args, io) : await initMain(args, io);
  } catch (err) {
    io.err(`verify: ${err instanceof UsageError ? '' : 'unexpected error: '}${err.message}\n${err instanceof UsageError ? `${USAGE}\n` : ''}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
