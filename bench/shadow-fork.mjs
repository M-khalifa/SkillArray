#!/usr/bin/env node
// Forks a finished full review run into a lite run (no exchange), or with --repeat into a second full-run audit, for
// the shadow audit of docs/design/shadow-audit.md. Reads the source, writes only the new folder, and starts nothing:
// the printed commands are run by a person.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InputError, UsageError, inside, realish } from './evolution.mjs';
import { runDirNamedIn } from '../plugins/cross-review/skills/cross-review/scripts/build-brief.mjs';
import { readAttempts, readAuthorization } from '../plugins/cross-review/skills/cross-review/scripts/dispatch-gate.mjs';
import { computeSnapshotHash, snapshotMatches } from '../plugins/cross-review/skills/cross-review/scripts/ready.mjs';
import { readRunDescriptor } from '../plugins/cross-review/skills/cross-review/scripts/run-descriptor.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEATS = ['A', 'B'];
const LABEL = path.join('phase3-private', 'seat-to-audit-label.json');
// Only what the audit and the manifest read. A finished run folder also holds reports of the full run's results.
const COPIED = ['run.json', 'task-packet.md', 'review-rules.md', 'auth.json', 'attempts.jsonl', 'phase1-done.json', 'fingerprint-files.json', 'seat-switches.json', 'phase1'];
const SIBLINGS = ['', '-audit-input', '-audit-dispatch', '-worktrees'];
const HELP = 'Usage: node bench/shadow-fork.mjs --from <full review run> --out <new run folder> [--repeat]\n       node bench/shadow-fork.mjs --check <forked run folder>\nForks the run into a lite run for one more audit with no exchange, or with --repeat into a second audit of the same\ninput (the noise floor); --check compares the two auditor inputs after audit --prepare. Makes no call and starts\nnothing.\n';
// The files audit-prep stages for the auditor; audit --finish adds its brief and answer beside them.
const STAGED = ['X-findings.md', 'Y-findings.md', 'task-packet.md', 'review-protocol.md'];

const check = (ok, message) => { if (!ok) throw new InputError(message); };

// The same string with every path under `from` (the run folder or a sibling named after it) moved to `to`.
function moved(value, from, to) {
  if (Array.isArray(value)) return value.map((v) => moved(v, from, to));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, moved(v, from, to)]));
  if (typeof value !== 'string') return value;
  const fold = (s) => (process.platform === 'win32' ? s.replaceAll('/', '\\').toLowerCase() : s);
  if (!fold(value).startsWith(fold(from))) return value;
  const rest = value.slice(from.length);
  return rest === '' || /^[\\/-]/.test(rest) ? to + rest : value;
}

// The launches the gate counts against the call limit: begun and not recorded as failed.
async function callLimit(runDir) {
  const auth = await readAuthorization(runDir);
  const live = new Set();
  for (const e of await readAttempts(runDir)) {
    if (e.event === 'begin') live.add(e.key);
    else if (e.event === 'failed') live.delete(e.key);
  }
  return { limit: auth?.callLimit ?? null, used: live.size };
}

export async function forkRun(from, out, { repoRoot = REPO_ROOT, repeat = false } = {}) {
  const source = path.resolve(from);
  const dest = path.resolve(out);
  const desc = await readRunDescriptor(source);
  check(desc.flags.mode === 'adversarial', `${source} ran in mode ${desc.flags.mode}; only a full adversarial run is forked`);
  const phase3 = await readdir(path.join(source, 'phase3')).catch(() => []);
  const manifest = await readFile(path.join(source, 'manifest.json'), 'utf8').then((t) => JSON.parse(t.replace(/^\uFEFF/, ''))).catch(() => null);
  check(phase3.includes('findings.json') && manifest?.status === 'completed', `${source} is not a finished review (phase3/findings.json and a completed manifest.json)`);
  check(desc.flags.falsification !== true && !phase3.some((f) => /^verification-.+\.md$/.test(f)), `${source} had a falsification pass; the two audits would not read the same inputs`);
  check(!phase3.includes('drift-accepted.json'), `${source} accepted a target drift; the two audits would not read the same target`);
  const redaction = phase3.find((f) => f.startsWith('redact-'));
  check(!redaction, `${source} had a redaction round (phase3/${redaction}); the two audits would not read the same text`);
  check(existsSync(path.join(source, LABEL)), `${source} has no ${LABEL}; a new coin flip would differ between the arms`);
  const repos = [{ dir: desc.targetDir, snapshotHash: desc.fingerprint?.snapshotHash }, ...(desc.extraRepos ?? [])];
  for (const repo of repos) {
    // Asked first: git run in a missing folder reports that git itself was not found.
    check(existsSync(repo.dir), `the target ${repo.dir} no longer exists; a fork needs the reviewed target`);
    check(repo.snapshotHash, `${source} recorded no snapshot of ${repo.dir}, so the target cannot be shown unchanged`);
    check(await snapshotMatches(repo.dir, repo.snapshotHash) || await computeSnapshotHash(repo.dir, null, { legacy: true }) === repo.snapshotHash, `${repo.dir} changed since the review; a fork would audit another target`);
  }
  const digest = createHash('sha256');
  for (const seat of SEATS) {
    const file = path.join(source, 'phase1', 'original', `${seat}-findings.md`);
    check(existsSync(file), `${file} is missing`);
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    // The exchange only appends. Any other difference is a later edit, such as a redaction that left no folder.
    const current = path.join(source, 'phase1', `${seat}-findings.md`);
    check(existsSync(current), `${current} is missing`);
    const now = (await readFile(current, 'utf8')).trimStart();
    const kept = text.trim();
    // The seat copies are scrubbed by audit-prep; any other mention of the run folder would reach the fork's auditor.
    const staged = repeat ? now : text;
    const named = runDirNamedIn(staged.replaceAll(`${source}-worktrees`, '').replaceAll(`${source}-worktrees`.replaceAll('\\', '/'), ''), source, desc.targetDir);
    check(!named, `${repeat ? current : file} names the run folder (${named?.leaked}); the fork's auditor would see where the full results are`);
    check(now.startsWith(kept) && /^\s*(?:$|## Rebuttals \(from [AB]\) of )/.test(now.slice(kept.length)), `${current} was changed after the exchange (a redaction?); the two audits would not read the same text`);
    digest.update(seat === 'B' ? '\0' : '').update(text);
  }
  const realDest = await realish(dest);
  check(!inside(realDest, await realish(repoRoot)), `--out ${dest} is inside the SkillArray repository; write the fork elsewhere`);
  for (const other of [source, desc.targetDir]) {
    const real = await realish(other);
    check(!inside(realDest, real) && !inside(real, realDest), `--out ${dest} overlaps ${other}`);
  }
  for (const suffix of SIBLINGS) {
    const present = await readdir(`${dest}${suffix}`).catch((err) => { if (err.code === 'ENOENT') return []; throw new InputError(`cannot list ${dest}${suffix}: ${err.message}`); });
    check(present.length === 0, `${dest}${suffix} is not empty; the fork needs a new run folder`);
  }

  await mkdir(dest, { recursive: true });
  for (const name of repeat ? [...COPIED, 'phase2'] : COPIED) {
    if (existsSync(path.join(source, name))) await cp(path.join(source, name), path.join(dest, name), { recursive: true });
  }
  if (!repeat) {
    for (const seat of SEATS) await cp(path.join(dest, 'phase1', 'original', `${seat}-findings.md`), path.join(dest, 'phase1', `${seat}-findings.md`));
    await rm(path.join(dest, 'phase1', 'original'), { recursive: true });
  }
  await mkdir(path.join(dest, 'phase3-private'), { recursive: true });
  await cp(path.join(source, LABEL), path.join(dest, LABEL));
  const run = moved(JSON.parse((await readFile(path.join(source, 'run.json'), 'utf8')).replace(/^\uFEFF/, '')), source, dest);
  if (!repeat) Object.assign(run.flags, { mode: 'none', exchange: false, exchangeSource: 'lite' });
  run.auditor.outputDir = `${dest}-audit-input`;
  await writeFile(path.join(dest, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  const label = createHash('sha256').update(await readFile(path.join(source, LABEL))).digest('hex');
  await writeFile(path.join(dest, 'shadow-source.json'), `${JSON.stringify({ kind: repeat ? 'repeat' : 'lite', source_run: source, phase1_digest: `sha256:${digest.digest('hex')}`, label_sha256: label }, null, 2)}\n`);
  return { source, dest, desc, repeat, gate: await callLimit(dest) };
}

function nextSteps({ source, dest, desc, repeat, gate }) {
  const run = `node "${path.join(desc.skillDir, 'scripts', 'review-run.mjs')}"`;
  // A native auditor's prompt would otherwise attach to the full run's launch and leave none of its own.
  const own = desc.auditor.transport === 'native' ? ' --redispatch' : '';
  const lines = [`shadow fork written: ${dest} (nothing was started)`];
  if (gate.limit !== null && gate.used >= gate.limit) lines.push(`WARNING: the call limit ${gate.limit} is used (${gate.used} launches recorded), so the auth gate will refuse the shadow audit; the fork does not raise it`);
  lines.push(
    `1. ${run} audit --run-dir "${dest}" --prepare`,
    `2. node bench/shadow-fork.mjs --check "${dest}"   (${repeat ? 'the staged files must be byte-identical' : 'only the exchange text may differ'}; stop if it does not pass)`,
    `3. ${run} audit --run-dir "${dest}" --finish${own}   (one paid auditor run)`,
    `4. ${run} manifest --run-dir "${dest}"`,
    repeat ? `5. compare phase3/findings.json of "${source}" and "${dest}" by hand (import refuses a repeat fork)`
      : `5. node bench/evolution.mjs import --run-dir "${source}" --run-dir "${dest}" --out <new experiment dir>`,
  );
  return `${lines.join('\n')}\n`;
}

// Staged inputs: a lite fork may differ only by the rebuttals appended to the source's files, a repeat not at all.
export async function checkFork(dir) {
  const fork = path.resolve(dir);
  const record = await readFile(path.join(fork, 'shadow-source.json'), 'utf8').catch(() => null);
  check(record, `${fork} has no shadow-source.json; it was not written by this script`);
  const { source_run: sourceRun, kind } = JSON.parse(record);
  const inputs = [];
  for (const run of [sourceRun, fork]) inputs.push((await readRunDescriptor(run)).auditor.outputDir);
  check((await readdir(inputs[1]).catch(() => [])).length > 0, `${inputs[1]} is empty or missing; run audit --prepare on the fork first`);
  for (const name of STAGED) {
    const [full, forked] = await Promise.all(inputs.map((input) => readFile(path.join(input, name)).catch((err) => {
      throw new InputError(err.code === 'ENOENT' ? `${name} is missing from ${input}` : `cannot read ${path.join(input, name)}: ${err.message}`);
    })));
    if (kind === 'repeat') check(full.equals(forked), `${name} is not byte-identical (${inputs[0]} against ${inputs[1]})`);
    else check(String(full).split(/^## Rebuttals /m)[0].trimEnd() === String(forked).trimEnd(), `${name} differs by more than the exchange text (${inputs[0]} against ${inputs[1]})`);
  }
  return `the auditor inputs ${kind === 'repeat' ? 'are byte-identical' : 'differ only by the exchange text'} (${STAGED.length} files)\n`;
}

export async function main(argv) {
  if (argv.includes('--help')) return HELP;
  if (argv[0] === '--check' && argv.length === 2) return checkFork(argv[1]);
  const args = {};
  const pairs = argv.filter((a) => a !== '--repeat');
  for (let i = 0; i < pairs.length; i += 2) {
    if (!['--from', '--out'].includes(pairs[i]) || pairs[i + 1] === undefined || pairs[i + 1].startsWith('--')) throw new UsageError(`unknown or incomplete argument ${pairs[i]}`);
    args[pairs[i].slice(2)] = pairs[i + 1];
  }
  if (!args.from || !args.out) throw new UsageError('--from and --out are required');
  return nextSteps(await forkRun(args.from, args.out, { repeat: pairs.length < argv.length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (text) => process.stdout.write(text),
    (err) => {
      process.stderr.write(`shadow-fork: ${err.message}\n${err instanceof UsageError ? HELP : ''}`);
      process.exitCode = err instanceof UsageError ? 2 : 1;
    },
  );
}
