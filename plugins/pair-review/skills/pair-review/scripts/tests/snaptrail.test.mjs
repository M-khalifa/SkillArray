import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatorLine, generatorInfo } from '../build-report.mjs';
import * as lb from '../snaptrail.mjs';

const { parseArgs, testCounts } = lb;

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'snaptrail.mjs');
const made = new Set();
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
const tmp = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'snaptrail-test-'));
  made.add(dir);
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    made.delete(dir);
  });
  return dir;
};
const cliRaw = (args, home = null) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: home ? { ...process.env, HOME: home, USERPROFILE: home } : process.env });
const cli = (args, home = null) => cliRaw(['report', ...args], home);
const gitIn = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).trim();

async function fakeRun(root, { notes = true, notesText = null, findings = null, manifest = true, runJson = null } = {}) {
  const run = path.join(root, 'run');
  await fs.mkdir(path.join(run, 'phase3'), { recursive: true });
  await fs.mkdir(path.join(run, 'phase3-private'), { recursive: true });
  await fs.writeFile(path.join(run, 'phase3-private', 'seat-to-audit-label.json'), '{"A":"SECRET-LABEL"}');
  const finding = (over) => ({ id: 'F1', origins: ['A1'], severity: 'HIGH', basis: 'EXECUTED', evidence_strength: 'REPRODUCED', final_state: 'settled-agree', auditor_check: { result: 'CONFIRMED' }, ...over });
  await fs.writeFile(path.join(run, 'phase3', 'findings.json'), JSON.stringify({ audit_depth: 'full', findings: findings ? findings(finding) : [
    finding({ id: 'F1', evidence: ['src/app.js:12 crashes on a null name'], summary: 'The reader crashes with a TypeError when name is null | not absent.' }),
    finding({ id: 'F2', severity: 'LOW', origins: ['B1'], evidence: ['see origin'], summary: 'A nit about wording.' }),
    finding({ id: 'F3', severity: 'MEDIUM', origins: ['B2'], evidence: ['lib/x.js:7 drops a record'], summary: 'Records are dropped.' }),
  ] }));
  if (manifest) await fs.writeFile(path.join(run, 'manifest.json'), JSON.stringify({ status: 'completed', skill_version: '9.9.9', reviewers: [{ role: 'A' }, { role: 'B' }], exchange: { blinded: true, auditor: 'fresh-context', audit_depth: 'full' }, ...(typeof manifest === 'object' ? manifest : {}) }));
  if (runJson) await fs.writeFile(path.join(run, 'run.json'), JSON.stringify(runJson));
  if (notes) await fs.writeFile(path.join(run, 'phase3', 'report-notes.md'), notesText ?? '## Finding status\n- F1: fixed: null guard added\n- F2: wrong: style only\n');
  return run;
}

async function fakeRepo(root) {
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  await fs.writeFile(path.join(repo, 'src', 'app.js'), 'a\nb\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  const base = gitIn(repo, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(repo, 'src', 'app.js'), 'a\nb\nc\nd\n');
  await fs.writeFile(path.join(repo, 'src', 'new.js'), 'x\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'change');
  return { repo, base, head: gitIn(repo, 'rev-parse', 'HEAD') };
}

const evidenceDoc = () => ({
  tier1: { changedFiles: ['src/app.js'], base: 'abc' },
  tier2: { results: [{ command: 'node --test', exitCode: 0, stdout: { summary: ['ℹ tests 14', 'ℹ pass 14', 'ℹ fail 0'], tail: [] } }] },
});

async function fullSetup(t) {
  const root = await tmp(t);
  const run = await fakeRun(root);
  const { repo, base, head } = await fakeRepo(root);
  const evidence = path.join(root, 'evidence.json');
  await fs.writeFile(evidence, JSON.stringify(evidenceDoc()));
  const out = path.join(root, 'out');
  const args = ['--run-dir', run, '--evidence', evidence, '--repo', repo, '--base', base, '--ticket', '6103', '--component', 'Parser', '--type', 'fix', '--out', out];
  return { root, run, repo, base, head, evidence, out, args };
}
const read = (dir, name) => fs.readFile(path.join(dir, name), 'utf8');

test('full run writes all five files from the run, git diff and evidence', async (t) => {
  const s = await fullSetup(t);
  const r = cli(s.args, s.root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '', 'no warning when every input is given');
  const commit = await read(s.out, 'commit-message.txt');
  assert.match(commit, /^fix\(Parser\): The reader crashes with a TypeError when name is null \| not absent\.\n\n- F1: /);
  assert.match(commit, /- Changed src\/app\.js \(\+2\/-0\)\n- Changed src\/new\.js \(\+1\/-0\)\n/);
  assert.match(commit, /\nTested with FILL: simulator \| real env \(you write: [^)]+\): `node --test`: exit 0, 14 passed, 0 failed\.\n$/);
  assert.doesNotMatch(commit, /FILL: (type|component|short summary)/);
  const pr = await read(s.out, 'pr.md');
  for (const h of ['## Root cause', '## Fix summary', '## Testing evidence', '## Files changed', '## Review', '## Work item']) assert.ok(pr.includes(h), h);
  assert.match(pr, /^# Parser - /);
  assert.match(pr, /## Work item\n\n- 6103\n/);
  assert.match(pr, /Author outcomes: 1 fixed, 1 no outcome recorded, 1 wrong\./);
  const ado = await read(s.out, 'ado-comment.md');
  assert.match(ado, /Tested: `node --test`: exit 0/);
  assert.match(ado, /PR: FILL: PR link/);
  const ba = await read(s.out, 'before-after.md');
  assert.match(ba, /\| F1 \| src\/app\.js:12 \| The reader crashes with a TypeError when name is null \\\| not absent\. \| fixed \(null guard added\); tests: `node --test`: exit 0, 14 passed, 0 failed \|/);
  assert.doesNotMatch(ba, /\| F2 \|/, 'only fixed findings get a row');
  const rec = JSON.parse(await read(s.out, 'snaptrail.json'));
  assert.equal(rec.schema, 'skillarray-snaptrail/1');
  assert.equal(rec.base, s.base);
  assert.equal(rec.head, 'working tree');
  assert.equal(rec.headCommit, s.head);
  assert.equal(rec.range, `${s.base}..working tree`);
  assert.equal(rec.runDir, '~/run');
  assert.ok(rec.sources.some((x) => x.includes('evidence.json')));
  assert.ok(rec.fields.commit_message.source.length > 0);
  assert.deepEqual(rec.findings.map((f) => f.outcome), ['fixed', null, 'wrong']);
});

test('attribution line is copied exactly as the report prints it; Co-Authored-By never appears; private folders are not copied', async (t) => {
  const s = await fullSetup(t);
  assert.equal(cli(s.args).status, 0);
  const line = generatorLine(generatorInfo('9.9.9'));
  assert.ok((await read(s.out, 'pr.md')).includes(`- ${line}\n`), line);
  for (const f of await fs.readdir(s.out)) {
    const text = await read(s.out, f);
    assert.doesNotMatch(text, /co-authored-by/i, f);
    assert.ok(!text.includes('SECRET-LABEL'), f);
    assert.ok(!text.includes('phase3-private'), f);
  }
});

test('missing inputs give FILL: lines and warnings on stderr, exit 0', async (t) => {
  const root = await tmp(t);
  const run = await fakeRun(root, { notes: false });
  const out = path.join(root, 'out');
  const r = cli(['--run-dir', run, '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  for (const w of ['no --evidence', 'no --ticket', 'no --type', 'no --component', 'no finding is marked fixed|no outcome is recorded|report-notes']) assert.match(r.stderr, new RegExp(w), w);
  const commit = await read(out, 'commit-message.txt');
  assert.match(commit, /^FILL: type\(FILL: component\): FILL: short summary \(you write: one line on what the change does\)\n/);
  assert.match(commit, /Tested with FILL: simulator \| real env \(you write: which one the tests ran against\): FILL: test command/);
  assert.match(commit, /- FILL: what changed[^\n]*\(you write: one line per change\)/);
  assert.match(await read(out, 'ado-comment.md'), /Commit: FILL: commit link \(you write: [^)]+\)\n- PR: FILL: PR link \(you write: [^)]+\)/);
  assert.match(await read(out, 'pr.md'), /## Work item\n\n- FILL: work item id/);
  assert.match(await read(out, 'before-after.md'), /FILL: rows/);
  const rec = JSON.parse(await read(out, 'snaptrail.json'));
  assert.equal(rec.head, null);
  assert.equal(rec.headCommit, null);
});

test('refuses to overwrite and writes nothing new', async (t) => {
  const s = await fullSetup(t);
  await fs.mkdir(s.out);
  await fs.writeFile(path.join(s.out, 'pr.md'), 'mine');
  const r = cli(s.args);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refusing to overwrite .*pr\.md/);
  assert.equal(await read(s.out, 'pr.md'), 'mine');
  assert.deepEqual(await fs.readdir(s.out), ['pr.md']);
  assert.equal(cli(s.args.map((a) => (a === s.out ? path.join(s.root, 'out2') : a))).status, 0);
});

test('byte-identical copies under one name are listed as one file with their copies; different content stays separate', async (t) => {
  const s = await fullSetup(t);
  for (const d of ['a', 'b', 'c']) await fs.mkdir(path.join(s.repo, 'plugins', d), { recursive: true });
  await fs.writeFile(path.join(s.repo, 'plugins', 'a', 'tool.mjs'), 'same\n');
  await fs.writeFile(path.join(s.repo, 'plugins', 'b', 'tool.mjs'), 'same\n');
  await fs.writeFile(path.join(s.repo, 'plugins', 'c', 'tool.mjs'), 'different\n');
  const r = cli(s.args, s.root);
  assert.equal(r.status, 0, r.stderr);
  const commit = await read(s.out, 'commit-message.txt');
  assert.match(commit, /- Changed plugins\/a\/tool\.mjs \(new, untracked\) \(\+ 1 identical copy: plugins\/b\/tool\.mjs\)\n/);
  assert.match(commit, /- Changed plugins\/c\/tool\.mjs \(new, untracked\)\n/);
  assert.doesNotMatch(commit, /- Changed plugins\/b\/tool\.mjs/);
  const rec = JSON.parse(await read(s.out, 'snaptrail.json'));
  assert.deepEqual(rec.fields.files.value.find((x) => x.file === 'plugins/a/tool.mjs').copies, ['plugins/b/tool.mjs']);
});

test('without --evidence, the ready-check result named in the run task packet supplies the test line', async (t) => {
  const s = await fullSetup(t);
  s.evidence = path.join(s.root, 'ready.json');
  await fs.writeFile(s.evidence, JSON.stringify(evidenceDoc()));
  await fs.writeFile(path.join(s.run, 'task-packet.md'), `## Evidence\nResult file \`${s.evidence.replaceAll('\\', '/')}\`.\n`);
  const args = s.args.filter((a, i) => a !== '--evidence' && s.args[i - 1] !== '--evidence');
  const r = cli(args, s.root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /task packet names/);
  assert.doesNotMatch(r.stderr, /FILL: placeholder\n/);
  assert.match(await read(s.out, 'commit-message.txt'), /`node --test`: exit 0, 14 passed, 0 failed\.\n$/);
  const rec = JSON.parse(await read(s.out, 'snaptrail.json'));
  assert.ok(rec.sources.some((x) => x.includes('ready.json')));
});

test('evidence named in the task packet is refused when its snapshotHash is not the run\'s', async (t) => {
  const s = await fullSetup(t);
  s.evidence = path.join(s.root, 'ready.json');
  await fs.writeFile(s.evidence, JSON.stringify({ ...evidenceDoc(), snapshotHash: 'aaa' }));
  await fs.writeFile(path.join(s.run, 'run.json'), JSON.stringify({ fingerprint: { snapshotHash: 'bbb' } }));
  await fs.writeFile(path.join(s.run, 'task-packet.md'), `Result file \`${s.evidence.replaceAll('\\', '/')}\`\n`);
  const args = s.args.filter((a, i) => a !== '--evidence' && s.args[i - 1] !== '--evidence');
  const r = cli(args, s.root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /not usable[^\n]*snapshotHash differs/);
  assert.match(await read(s.out, 'commit-message.txt'), /FILL: test command/);
});

test('exit 2: missing --run-dir, unreadable run, bad --type, bad evidence JSON', async (t) => {
  const root = await tmp(t);
  const out = path.join(root, 'out');
  assert.equal(cli(['--out', out]).status, 2);
  assert.match(cli(['--out', out]).stderr, /--run-dir/);
  const missing = cli(['--run-dir', path.join(root, 'nope'), '--out', out]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /not readable/);
  await fs.mkdir(path.join(root, 'empty'));
  const noFindings = cli(['--run-dir', path.join(root, 'empty'), '--out', out]);
  assert.equal(noFindings.status, 2);
  assert.match(noFindings.stderr, /cannot read the review run/);
  assert.equal(cli(['--run-dir', root, '--out', out, '--type', 'bogus']).status, 2);
  const run = await fakeRun(root);
  const bad = path.join(root, 'bad.json');
  await fs.writeFile(bad, '{nope');
  const r = cli(['--run-dir', run, '--evidence', bad, '--out', out]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not valid JSON/);
  await assert.rejects(fs.stat(out), 'nothing written on an error');
});

test('testCounts reads node:test, pytest and string output; parseArgs rejects unknown flags', () => {
  assert.deepEqual(testCounts({ stdout: { summary: ['ℹ pass 5', 'ℹ fail 1'] } }), { pass: 5, fail: 1 });
  assert.deepEqual(testCounts({ stdout: '3 passed, 2 failed in 0.4s' }), { pass: 3, fail: 2 });
  assert.deepEqual(testCounts({ stdout: { summary: [], tail: ['done'] } }), { pass: null, fail: null });
  assert.throws(() => parseArgs(['--wat']), /unknown argument/);
  assert.throws(() => parseArgs(['--run-dir']), /needs a value/);
});

const allText = async (dir) => (await Promise.all(['commit-message.txt', 'pr.md', 'ado-comment.md', 'before-after.md', 'snaptrail.json'].map((n) => read(dir, n)))).join('\n=====\n');
const fixedNotes = (...ids) => `## Finding status\n${ids.map((id) => `- ${id}: fixed: done`).join('\n')}\n`;

test('1: untracked files are listed as new, untracked; the range is base..working tree', async (t) => {
  const s = await fullSetup(t);
  await fs.writeFile(path.join(s.repo, 'src', 'brand-new.js'), 'n\n');
  const r = cli(s.args, s.root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(await read(s.out, 'commit-message.txt'), /- Changed src\/brand-new\.js \(new, untracked\)/);
  const pr = await read(s.out, 'pr.md');
  assert.match(pr, /- src\/brand-new\.js \(new, untracked\)/);
  assert.match(pr, new RegExp(`Diff range: ${s.base}\\.\\.working tree \\(HEAD ${s.head}\\)`));
  const rec = JSON.parse(await read(s.out, 'snaptrail.json'));
  assert.equal(rec.head, 'working tree');
  assert.equal(rec.headCommit, s.head);
  assert.equal(rec.range, `${s.base}..working tree`);
});

test('2: the fixed set is the report grouping: withdrawn never counts, free-text fixed counts, negated does not', async (t) => {
  const root = await tmp(t);
  const run = await fakeRun(root, {
    findings: (f) => [
      f({ id: 'F1', evidence: ['a.js:1 x'], summary: 'Refuted one.', final_state: 'settled-refuted' }),
      f({ id: 'F2', severity: 'MEDIUM', evidence: ['b.js:2 y'], summary: 'Free text one.' }),
      f({ id: 'F3', severity: 'MEDIUM', evidence: ['c.js:3 z'], summary: 'Negated one.' }),
      f({ id: 'F4', severity: 'MEDIUM', evidence: ['d.js:4 w'], summary: 'Marked wrong but notes say fixed.' }),
    ],
    notesText: '## Finding status\n- F1: fixed: guard added\n- F2: guard added and fixed in commit abc\n- F3: not yet fixed\n- F4: wrong: it is intended\n',
  });
  const out = path.join(root, 'out');
  assert.equal(cli(['--run-dir', run, '--out', out], root).status, 0);
  const rec = JSON.parse(await read(out, 'snaptrail.json'));
  assert.deepEqual(rec.fixed, ['F2']);
  const ba = await read(out, 'before-after.md');
  assert.match(ba, /\| F2 \|/);
  for (const id of ['F1', 'F3', 'F4']) assert.doesNotMatch(ba, new RegExp(`\\| ${id} \\|`), id);
  const pr = await read(out, 'pr.md');
  assert.match(pr, /1 fixed/);
  assert.doesNotMatch(pr, /- F1: /);
});

test('3: a failure while moving files removes what was moved and leaves no temp folder; a rerun works', async (t) => {
  const s = await fullSetup(t);
  await fs.mkdir(path.join(s.out, 'pr.md'), { recursive: true });
  const r = cli(s.args, s.root);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(await fs.readdir(s.out), ['pr.md'], 'only the blocker stays, nothing half-written');
  assert.deepEqual((await fs.readdir(s.root)).filter((n) => n.includes('snaptrail-tmp')), []);
  await fs.rm(path.join(s.out, 'pr.md'), { recursive: true });
  assert.equal(cli(s.args, s.root).status, 0);
  assert.equal((await fs.readdir(s.out)).length, 5);
});

const SECRET_COMMAND = 'API_TOKEN=hunter2value AWS_X="two words" node --test --key sk-abcdefghijklmnopqrstuvwx ghp_abcdefghijklmnopqrstuvwxyz0123456789 xoxb-1234567890-abcdefghij AKIAABCDEFGHIJKLMNOP Authorization: Bearer abcdef0123456789.xyz password=deadbeefdeadbeefdeadbeef12';

test('4a: secrets in commands and text are masked with <redacted>', async (t) => {
  const s = await fullSetup(t);
  await fs.writeFile(s.evidence, JSON.stringify({ tier1: { changedFiles: ['src/app.js'], base: 'abc' }, tier2: { results: [{ command: SECRET_COMMAND, exitCode: 0, stdout: 'ℹ pass 1\nℹ fail 0' }] } }));
  assert.equal(cli(s.args, s.root).status, 0);
  const text = await allText(s.out);
  for (const secret of ['hunter2value', 'two words', 'sk-abcdefghijklmnopqrstuvwx', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'xoxb-1234567890-abcdefghij', 'AKIAABCDEFGHIJKLMNOP', 'abcdef0123456789.xyz', 'deadbeefdeadbeefdeadbeef12']) assert.ok(!text.includes(secret), secret);
  assert.match(await read(s.out, 'commit-message.txt'), /API_TOKEN=<redacted>/);
  assert.match(await read(s.out, 'commit-message.txt'), /node --test/);
});

test('4b: file paths are shown relative to the repo, else with ~ for the home folder', async (t) => {
  const s = await fullSetup(t);
  const outside = path.join(s.root, 'elsewhere', 'z.js');
  const inside = path.join(s.repo, 'src', 'app.js');
  const run = await fakeRun(await tmp(t), {
    findings: (f) => [f({ id: 'F1', evidence: [`${inside}:12 crashes`], summary: 'In repo.' }), f({ id: 'F3', severity: 'MEDIUM', evidence: [`${outside}:3 drops`], summary: 'Outside repo.' })],
    notesText: fixedNotes('F1', 'F3'),
  });
  const args = s.args.map((a) => (a === s.run ? run : a));
  assert.equal(cli(args, s.root).status, 0);
  const ba = await read(s.out, 'before-after.md');
  assert.match(ba, /\| F1 \| src[\\/]app\.js:12 \|/);
  assert.match(ba, /\| F3 \| ~[\\/]elsewhere[\\/]z\.js:3 \|/);
  assert.ok(!(await allText(s.out)).includes(s.root));
});

test('a path under the home folder spelled with its Windows short name also shows as ~, so no user name is printed', { skip: process.platform !== 'win32' && '8.3 short names are Windows-only' }, async (t) => {
  const s = await fullSetup(t);
  const stem = path.basename(s.root).replace(/[ .]/g, '').slice(0, 6).toUpperCase();
  const short = path.join(path.dirname(s.root), `${stem}~1`, 'elsewhere', 'z.js');
  const run = await fakeRun(await tmp(t), { findings: (f) => [f({ id: 'F1', evidence: [`${short}:3 drops`], summary: 'Outside repo.' })], notesText: fixedNotes('F1') });
  assert.equal(cli(s.args.map((a) => (a === s.run ? run : a)), s.root).status, 0);
  assert.match(await read(s.out, 'before-after.md'), /\| F1 \| ~[\\/]elsewhere[\\/]z\.js:3 \|/);
  assert.ok(!(await allText(s.out)).includes(stem), 'the short name of the home folder is not printed');
});

test('a short home folder name does not eat the front of its own Windows short name', { skip: process.platform !== 'win32' && '8.3 short names are Windows-only' }, async (t) => {
  const s = await fullSetup(t);
  const short = path.join(s.root, 'RUNNER~1', 'z.js');
  const run = await fakeRun(await tmp(t), { findings: (f) => [f({ id: 'F1', evidence: [`${short}:3 drops`], summary: 'Outside repo.' })], notesText: fixedNotes('F1') });
  assert.equal(cli(s.args.map((a) => (a === s.run ? run : a)), path.join(s.root, 'Runner')).status, 0);
  assert.match(await read(s.out, 'before-after.md'), /\| F1 \| ~[\\/]z\.js:3 \|/);
});

test('a folder named as the repo plus "~..." is not taken for the repo', async (t) => {
  const s = await fullSetup(t);
  const sibling = path.join(`${s.repo}~old`, 'z.js');
  const run = await fakeRun(await tmp(t), { findings: (f) => [f({ id: 'F1', evidence: [`${sibling}:3 drops`], summary: 'Sibling folder.' })], notesText: fixedNotes('F1') });
  assert.equal(cli(s.args.map((a) => (a === s.run ? run : a)), s.root).status, 0);
  assert.match(await read(s.out, 'before-after.md'), /\| F1 \| ~[\\/]repo~old[\\/]z\.js:3 \|/);
});

test('4c: snaptrail.json records runDir, repo and sources with ~ for the home folder', async (t) => {
  const s = await fullSetup(t);
  assert.equal(cli(s.args, s.root).status, 0);
  const rec = JSON.parse(await read(s.out, 'snaptrail.json'));
  assert.equal(rec.runDir, '~/run');
  assert.equal(rec.repo, '~/repo');
  assert.ok(rec.sources.length > 0);
  for (const src of rec.sources) assert.ok(src.startsWith('~/') || !path.isAbsolute(src), src);
  const text = JSON.stringify(rec);
  for (const form of [s.root, JSON.stringify(s.root).slice(1, -1), s.root.replace(/\\/g, '/')]) assert.ok(!text.includes(form), `absolute path ${form} in the record`);
  assert.ok(rec.homeNote);
});

test('5: non-ASCII names and renames are read from NUL-separated git output', async (t) => {
  const root = await tmp(t);
  const run = await fakeRun(root);
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  execFileSync('git', ['init', '-q', repo]);
  await fs.writeFile(path.join(repo, 'old.js'), 'l1\nl2\nl3\nl4\nl5\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  const base = gitIn(repo, 'rev-parse', 'HEAD');
  gitIn(repo, 'mv', 'old.js', 'ré nommé.js');
  await fs.writeFile(path.join(repo, '日本語.md'), 'a\n');
  gitIn(repo, 'add', '-A');
  await fs.writeFile(path.join(repo, 'ünträcked.txt'), 'u\n');
  const out = path.join(root, 'out');
  const r = cli(['--run-dir', run, '--repo', repo, '--base', base, '--out', out], root);
  assert.equal(r.status, 0, r.stderr);
  const pr = await read(out, 'pr.md');
  assert.ok(pr.includes('- 日本語.md (+1/-0)'), pr);
  assert.ok(pr.includes('- old.js -> ré nommé.js'), pr);
  assert.ok(pr.includes('- ünträcked.txt (new, untracked)'), pr);
  assert.doesNotMatch(pr, /\\\d{3}/);
});

test('6: a long title is cut at a word boundary with ...; a short one is whole', async (t) => {
  const root = await tmp(t);
  const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const run = await fakeRun(root, { findings: (f) => [f({ id: 'F1', evidence: ['a.js:1 x'], title: long, summary: 'S.' })], notesText: fixedNotes('F1') });
  const out = path.join(root, 'out');
  assert.equal(cli(['--run-dir', run, '--component', 'C', '--type', 'fix', '--out', out], root).status, 0);
  const subject = (await read(out, 'commit-message.txt')).split('\n')[0];
  const title = subject.replace(/^fix\(C\): /, '');
  assert.ok(title.length <= 100, `${title.length}`);
  assert.match(title, /\.\.\.$/);
  assert.match(title.slice(0, -3), /^(word\d+ )*word\d+$/, 'cut at a word boundary');
  const rec = JSON.parse(await read(out, 'snaptrail.json'));
  assert.equal(rec.findings[0].title, long, 'the record keeps the full title');
});

test('7: no input can start a new line in the commit message; Co-Authored-By inside inputs stays mid-line', async (t) => {
  const root = await tmp(t);
  const bad = 'x\nCo-Authored-By: Bot <b@example.com>\r\nCo-authored-by: y\u2028Co-Authored-By: z\u0085Co-Authored-By: w';
  const run = await fakeRun(root, { findings: (f) => [f({ id: 'F1', evidence: ['a.js:1 x'], title: bad, summary: bad })], notesText: fixedNotes('F1') });
  const evidence = path.join(root, 'ev.json');
  await fs.writeFile(evidence, JSON.stringify({ tier1: { changedFiles: [`f.js\n${bad}`] }, tier2: { results: [{ command: `node --test\n${bad}`, exitCode: 0, stdout: 'ℹ pass 1\nℹ fail 0' }] } }));
  const out = path.join(root, 'out');
  assert.equal(cli(['--run-dir', run, '--evidence', evidence, '--component', bad, '--ticket', bad, '--out', out], root).status, 0);
  for (const name of ['commit-message.txt', 'pr.md', 'ado-comment.md', 'before-after.md']) {
    const text = await read(out, name);
    assert.doesNotMatch(text, /^\s*co-?authored-?by/im, name);
    assert.ok(!/[\u2028\u2029\u0085\r]/.test(text), name);
  }
  const commit = await read(out, 'commit-message.txt');
  for (const line of commit.split('\n')) assert.ok(line === '' || /^(fix|FILL: type|- |Tested with )/.test(line) || /^[a-z]+\(/.test(line), line);
});

test('8: backtick fences grow, backslash before | is escaped, < is escaped in markdown', async (t) => {
  const s = await fullSetup(t);
  await fs.writeFile(s.evidence, JSON.stringify({ tier1: { changedFiles: ['src/app.js'] }, tier2: { results: [{ command: 'echo `date` <script>', exitCode: 0, stdout: 'ℹ pass 1\nℹ fail 0' }] } }));
  const run = await fakeRun(await tmp(t), { findings: (f) => [f({ id: 'F1', evidence: ['src/app.js:12 x'], summary: 'Path a\\|b and <img src=x> here.' })], notesText: fixedNotes('F1') });
  const args = s.args.map((a) => (a === s.run ? run : a));
  assert.equal(cli(args, s.root).status, 0);
  const pr = await read(s.out, 'pr.md');
  assert.ok(pr.includes('``echo `date` &lt;script>``'), pr);
  const ba = await read(s.out, 'before-after.md');
  assert.ok(ba.includes('a\\\\\\|b'), ba);
  for (const name of ['pr.md', 'ado-comment.md', 'before-after.md']) assert.doesNotMatch(await read(s.out, name), /<(script|img)/, name);
});

test('9: sources lists only files that exist', async (t) => {
  const root = await tmp(t);
  const run = await fakeRun(root, { notes: false });
  const out = path.join(root, 'out');
  assert.equal(cli(['--run-dir', run, '--out', out], root).status, 0);
  const rec = JSON.parse(await read(out, 'snaptrail.json'));
  assert.ok(rec.sources.length > 0);
  for (const src of rec.sources) {
    const file = src.startsWith('~/') ? path.join(root, src.slice(2)) : path.resolve(src);
    await fs.stat(file);
  }
  assert.ok(!rec.sources.some((x) => x.includes('report-notes.md')));
  assert.ok(!rec.sources.some((x) => x.includes('(review run')));
});

test('10: caveats reach pr.md and ado-comment.md; a run that is not final warns on stderr', async (t) => {
  const root = await tmp(t);
  const run = await fakeRun(root, { manifest: false, notesText: fixedNotes('F1') });
  const out = path.join(root, 'out');
  const r = cli(['--run-dir', run, '--out', out], root);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /not final/i);
  for (const name of ['pr.md', 'ado-comment.md']) {
    const text = await read(out, name);
    assert.match(text, /Caveats/, name);
    assert.match(text, /NOT FINAL/, name);
    assert.match(text, /not re-reviewed/i, name);
    assert.match(text, /manifest\.json is not built yet/, name);
  }
  const stale = await fakeRun(await tmp(t), { manifest: { hashes: { findings_json: 'deadbeef' } } });
  const out2 = path.join(root, 'out2');
  const r2 = cli(['--run-dir', stale, '--out', out2], root);
  assert.match(r2.stderr, /not final/i);
  assert.match(await read(out2, 'pr.md'), /stale/);
});

test('10: caveatLines names open blockers, NO GO tickets and the not final status from the report model', () => {
  const report = {
    status: 'NOT FINAL', caveats: ['manifest.json is not built yet.', 'Changes made after the reviewed snapshot were not re-reviewed (F9).'], blockers: ['F1'], changeDiffs: [],
    findings: [{ id: 'F1', severity: 'HIGH', state: 'settled-agree', status: null, blocker: true, title: 't' }, { id: 'F9', severity: 'LOW', state: 'settled-agree', status: 'fixed: yes', blocker: false, title: 'u' }],
    criteria: { tickets: [{ id: '6048', verdict: 'NO GO', seats: { A: 'NO GO' }, findings: [] }] },
  };
  const text = lb.caveatLines(report).join('\n');
  assert.match(text, /NOT FINAL/);
  assert.match(text, /Open blockers: F1/);
  assert.match(text, /Ticket 6048: NO GO/);
  assert.match(text, /Fixed but not re-reviewed: F9/);
  assert.match(text, /manifest\.json is not built yet/);
});

test('11: a location path with spaces is kept whole', async (t) => {
  const s = await fullSetup(t);
  await fs.mkdir(path.join(s.repo, 'my dir'), { recursive: true });
  await fs.writeFile(path.join(s.repo, 'my dir', 'a b.js'), 'x\n');
  const run = await fakeRun(await tmp(t), { findings: (f) => [f({ id: 'F1', evidence: ['my dir/a b.js:7 drops a record', 'plain.js:1 y'], summary: 'Spaces.' }), f({ id: 'F3', severity: 'MEDIUM', evidence: ['`dir x/q.js:9` quoted'], summary: 'Quoted.' })], notesText: fixedNotes('F1', 'F3') });
  assert.equal(cli(s.args.map((a) => (a === s.run ? run : a)), s.root).status, 0);
  const ba = await read(s.out, 'before-after.md');
  assert.match(ba, /\| F1 \| my dir\/a b\.js:7 \|/);
  assert.match(ba, /\| F3 \| dir x\/q\.js:9 \|/);
});

test('13: capture writes only snaptrail.json', async (t) => {
  const s = await fullSetup(t);
  const r = cliRaw(['capture', ...s.args], s.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await fs.readdir(s.out), ['snaptrail.json']);
  assert.equal(JSON.parse(await read(s.out, 'snaptrail.json')).schema, 'skillarray-snaptrail/1');
  assert.match(r.stdout, /snaptrail: wrote snaptrail\.json/);
});

test('13b: capture refuses to overwrite snaptrail.json but ignores other files in --out', async (t) => {
  const s = await fullSetup(t);
  await fs.mkdir(s.out);
  await fs.writeFile(path.join(s.out, 'pr.md'), 'mine');
  assert.equal(cliRaw(['capture', ...s.args], s.root).status, 0);
  const again = cliRaw(['capture', ...s.args], s.root);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /refusing to overwrite .*snaptrail\.json/);
});

test('13c: report writes all five files and the record matches capture', async (t) => {
  const s = await fullSetup(t);
  const r = cliRaw(['report', ...s.args], s.root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await fs.readdir(s.out)).sort(), ['ado-comment.md', 'before-after.md', 'commit-message.txt', 'pr.md', 'snaptrail.json']);
  const out2 = path.join(s.root, 'out2');
  assert.equal(cliRaw(['capture', ...s.args.map((a) => (a === s.out ? out2 : a))], s.root).status, 0);
  assert.equal(await read(s.out, 'snaptrail.json'), await read(out2, 'snaptrail.json'));
});

test('13d: missing or unknown subcommand is a usage error naming capture and report', async (t) => {
  const s = await fullSetup(t);
  for (const argv of [s.args, ['record', ...s.args], ['wat', ...s.args], []]) {
    const r = cliRaw(argv, s.root);
    assert.equal(r.status, 2, argv[0]);
    const first = r.stderr.split('\n')[0];
    assert.match(first, /^snaptrail: (a subcommand is required|unknown subcommand "[^"]+"): (use )?capture, report, compare, history, changes or export$/, first);
  }
  await assert.rejects(fs.stat(s.out));
});

test('13e: --help works with and without a subcommand and exits 0', () => {
  for (const argv of [['--help'], ['-h'], ['capture', '--help'], ['report', '-h'], ['--help', 'capture'], ['--run-dir', 'x', '--help']]) {
    const r = cliRaw(argv);
    assert.equal(r.status, 0, argv.join(' '));
    assert.match(r.stdout, /Usage: node snaptrail\.mjs/);
    assert.match(r.stdout, /capture/);
    assert.match(r.stdout, /report/);
  }
});

const rec = (over = {}) => ({
  schema: 'skillarray-snaptrail/1', runDir: '~/runs/r1', repo: null, base: 'abc1234', head: null, headCommit: 'def5678', range: null,
  ticket: '6103', component: 'Parser', type: 'fix', reviewStatus: 'FINAL', fixed: ['F1'],
  findings: [{ id: 'F1', severity: 'HIGH', title: 'Null crash', outcome: 'fixed' }, { id: 'F2', severity: 'LOW', title: 'Nit', outcome: 'wrong' }],
  fields: { files: { value: [{ file: 'src/a.js', from: null, added: 2, deleted: 1, note: null }], source: [] }, tests: { value: ['`node --test`: exit 0, 14 passed, 0 failed'], source: [] } },
  sources: ['~/private/run/findings.json'], ...over,
});
async function putRec(root, name, over, when = null) {
  const dir = path.join(root, 'trail', name);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'snaptrail.json');
  await fs.writeFile(file, JSON.stringify(rec(over)));
  if (when) await fs.utimes(file, when, when);
  return dir;
}
const viewer = (cmd, args) => cliRaw([cmd, ...args]);

test('14: history lists records newest first with relative paths; --oldest-first, --limit and filters work', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'a-old', { ticket: '100', component: 'Pure' }, new Date('2026-12-01T10:00:00Z'));
  await putRec(root, 'b-new', { ticket: '200', component: 'Unity', reviewStatus: 'NOT FINAL' }, new Date('2026-12-10T10:00:00Z'));
  const dir = path.join(root, 'trail');
  const r = viewer('history', ['--dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^2026-12-10 10:00  200  Unity  fix  NOT FINAL  fixed 1  files 1  b-new$/);
  assert.match(lines[1], /^2026-12-01 10:00  100  Pure  fix  FINAL  fixed 1  files 1  a-old$/);
  assert.ok(!r.stdout.includes(root), 'no absolute path');
  assert.match(viewer('history', ['--dir', dir, '--oldest-first']).stdout.split('\n')[0], /a-old$/);
  assert.equal(viewer('history', ['--dir', dir, '--limit', '1']).stdout.trim().split('\n').length, 1);
  assert.match(viewer('history', ['--dir', dir, '--ticket', '100']).stdout, /^2026-12-01.*a-old\n$/);
  assert.match(viewer('history', ['--dir', dir, '--component', 'Unity']).stdout, /b-new\n$/);
});

test('14b: history skips a bad or foreign record with a warning and exits 2 for a missing --dir', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'good', {});
  const bad = path.join(root, 'trail', 'bad');
  await fs.mkdir(bad);
  await fs.writeFile(path.join(bad, 'snaptrail.json'), '{"schema":"other/1"}');
  const broken = path.join(root, 'trail', 'broken');
  await fs.mkdir(broken);
  await fs.writeFile(path.join(broken, 'snaptrail.json'), '{nope');
  const r = viewer('history', ['--dir', path.join(root, 'trail')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.match(r.stderr, /warning: bad[\\/]snaptrail\.json: not a skillarray-snaptrail\/1 record/);
  assert.match(r.stderr, /warning: broken[\\/]snaptrail\.json: not valid JSON/);
  assert.equal(viewer('history', ['--dir', path.join(root, 'nope')]).status, 2);
  assert.equal(viewer('history', []).status, 2);
  assert.equal(viewer('history', ['--dir', root, '--limit', 'x']).status, 2);
});

test('14c: history prints "no records" for an empty folder and masks secrets in a hand-edited record', async (t) => {
  const root = await tmp(t);
  await fs.mkdir(path.join(root, 'trail'));
  assert.match(viewer('history', ['--dir', path.join(root, 'trail')]).stdout, /^no snaptrail records under /);
  await putRec(root, 'x', { component: 'Parser sk-abcdefghijklmnopqrstuvwxyz\nLine2', ticket: 'token=abcdefghijklmnopqrstuvwxyz1234' });
  const r = viewer('history', ['--dir', path.join(root, 'trail')]);
  assert.doesNotMatch(r.stdout, /abcdefghijklmnop/);
  assert.match(r.stdout, /<redacted>/);
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

test('15: compare shows what moved between two records', async (t) => {
  const root = await tmp(t);
  const a = await putRec(root, 'a', {});
  const b = await putRec(root, 'b', {
    reviewStatus: 'NOT FINAL', headCommit: '9999999', fixed: ['F1', 'F3'],
    findings: [{ id: 'F1', severity: 'HIGH', title: 'Null crash', outcome: 'fixed' }, { id: 'F2', severity: 'LOW', title: 'Other thing', outcome: 'fixed' }, { id: 'F3', severity: 'MEDIUM', title: 'Drops', outcome: 'fixed' }],
    fields: { files: { value: [{ file: 'src/a.js', from: null, added: 5, deleted: 1, note: null }, { file: 'src/new.js', from: null, added: 1, deleted: 0, note: null }], source: [] }, tests: { value: ['`node --test`: exit 1, 10 passed, 4 failed'], source: [] } },
  });
  const r = viewer('compare', ['--a', a, '--b', path.join(b, 'snaptrail.json')]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^review status: FINAL -> NOT FINAL$/m);
  assert.match(r.stdout, /^head commit: def5678 -> 9999999$/m);
  assert.match(r.stdout, /^base: abc1234 \(same\)$/m);
  assert.match(r.stdout, /^fixed: \+F3$/m);
  assert.match(r.stdout, /^F2: probably a different finding \(title changed: "Nit" -> "Other thing"\)$/m);
  assert.match(r.stdout, /^F3: added \(fixed\)$/m);
  assert.match(r.stdout, /^files: \+src\/new\.js$/m);
  assert.match(r.stdout, /^src\/a\.js: \+2\/-1 -> \+5\/-1$/m);
  assert.match(r.stdout, /^tests: .*exit 0.*->.*exit 1/m);
  assert.ok(!r.stdout.includes(root));
  const same = viewer('compare', ['--a', a, '--b', a]);
  assert.match(same.stdout, /^no differences$/m);
});

test('15b: compare needs two valid records', async (t) => {
  const root = await tmp(t);
  const a = await putRec(root, 'a', {});
  const foreign = path.join(root, 'f.json');
  await fs.writeFile(foreign, '{"schema":"x"}');
  for (const argv of [[], ['--a', a], ['--a', a, '--b', path.join(root, 'missing')], ['--a', a, '--b', foreign]]) {
    const r = viewer('compare', argv);
    assert.equal(r.status, 2, argv.join(' '));
    assert.match(r.stderr, /^snaptrail: /);
  }
});

test('16: changes ranks files by how many records touched them', async (t) => {
  const root = await tmp(t);
  const f = (file, added, deleted) => ({ file, from: null, added, deleted, note: null });
  const mk = (files) => ({ fields: { files: { value: files, source: [] }, tests: { value: [], source: [] } } });
  await putRec(root, 'r1', mk([f('conf/a.yaml', 2, 1), f('src/b.js', 1, 0)]));
  await putRec(root, 'r2', mk([f('conf/a.yaml', 3, 0)]));
  await putRec(root, 'r3', { fields: { files: { value: null, source: [] }, tests: { value: [], source: [] } } });
  const r = viewer('changes', ['--dir', path.join(root, 'trail')]);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], '2 records  +5/-1  conf/a.yaml');
  assert.equal(lines[1], '1 record  +1/-0  src/b.js');
  assert.match(lines[2], /3 records scanned, 1 without a file list/);
  assert.equal(viewer('changes', ['--dir', path.join(root, 'trail'), '--top', '1']).stdout.trim().split('\n').length, 2);
});

test('17: export csv has fixed columns, guards formulas, masks secrets and leaves out run folders and sources', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'a', { component: '=cmd|calc', ticket: 'gh' + 'p_' + 'a'.repeat(30), runDir: 'C:/Users/secret/run' });
  const out = path.join(root, 'out', 'trail.csv');
  const r = viewer('export', ['--dir', path.join(root, 'trail'), '--format', 'csv', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const text = await fs.readFile(out, 'utf8');
  const [head, row] = text.trim().split(/\r?\n/);
  assert.equal(head, 'path,recorded,ticket,component,type,review_status,base,head_commit,fixed,fixed_ids,files,tests');
  assert.match(row, /^a,2\d{3}-\d\d-\d\dT[\d:]+Z,<redacted>,'=cmd\|calc,fix,FINAL,abc1234,def5678,1,F1,1,/);
  assert.doesNotMatch(text, /secret|private|runDir|a{30}/);
  const again = viewer('export', ['--dir', path.join(root, 'trail'), '--format', 'csv', '--out', out]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /refusing to overwrite/);
});

test('17b: export json and md use the same columns; bad format is a usage error', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'a', {});
  const dir = path.join(root, 'trail');
  const j = path.join(root, 'o.json');
  assert.equal(viewer('export', ['--dir', dir, '--format', 'json', '--out', j]).status, 0);
  const rows = JSON.parse(await fs.readFile(j, 'utf8'));
  assert.deepEqual(Object.keys(rows[0]), ['path', 'recorded', 'ticket', 'component', 'type', 'review_status', 'base', 'head_commit', 'fixed', 'fixed_ids', 'files', 'tests']);
  assert.ok(!('sources' in rows[0]) && !('runDir' in rows[0]));
  const m = path.join(root, 'o.md');
  assert.equal(viewer('export', ['--dir', dir, '--format', 'md', '--out', m]).status, 0);
  const md = await fs.readFile(m, 'utf8');
  assert.match(md, /^\| path \| recorded \|/);
  assert.match(md, /\| a \| /);
  const bad = viewer('export', ['--dir', dir, '--format', 'xml', '--out', path.join(root, 'o.xml')]);
  assert.equal(bad.status, 2);
  await assert.rejects(fs.stat(path.join(root, 'o.xml')));
});

test('18: --help lists every subcommand', () => {
  const r = cliRaw(['--help']);
  for (const c of ['capture', 'report', 'compare', 'history', 'changes', 'export']) assert.ok(r.stdout.includes(c), c);
  const h = cliRaw(['history', '--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /Usage: node snaptrail\.mjs/);
});

const filesField = (value) => ({ fields: { files: { value, source: [] }, tests: { value: [], source: [] } } });
const fl = (file, added, deleted) => ({ file, from: null, added, deleted, note: null });
const trailOf = (root) => path.join(root, 'trail');

test('19: changes counts unknown line numbers apart and ignores string counts', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'r1', filesField([fl('img/logo.png', null, null), fl('src/mix.js', 5, 1), fl('src/str.js', '5', '1')]));
  await putRec(root, 'r2', filesField([fl('src/mix.js', null, null), fl('src/str.js', 2, 0)]));
  const lines = viewer('changes', ['--dir', trailOf(root)]).stdout.trim().split('\n');
  assert.ok(lines.includes('1 record  +?/-?  img/logo.png'), lines.join('|'));
  assert.ok(lines.includes('2 records  +5(+?)/-1(-?)  src/mix.js'), lines.join('|'));
  assert.ok(lines.includes('2 records  +2(+?)/-0(-?)  src/str.js'), lines.join('|'));
});

test('20: compare warns on duplicate or missing finding ids, survives null entries, and flags a changed title', async (t) => {
  const root = await tmp(t);
  const f = (id, severity, title, outcome) => ({ id, severity, title, outcome });
  const a = await putRec(root, 'a', { findings: [f('F1', 'HIGH', 'crash', 'fixed'), f('F1', 'LOW', 'typo', 'wrong')] });
  const b = await putRec(root, 'b', { findings: [f('F1', 'LOW', 'typo', 'wrong')] });
  const dup = viewer('compare', ['--a', a, '--b', b]);
  assert.equal(dup.status, 0, dup.stderr);
  assert.match(dup.stdout, /warning: .*duplicate/);
  assert.match(dup.stdout, /findings: 2 -> 1/);
  assert.doesNotMatch(dup.stdout, /no differences/);
  const n1 = await putRec(root, 'n1', { findings: [{ severity: 'LOW', title: 'x' }, { severity: 'LOW', title: 'y' }] });
  const n2 = await putRec(root, 'n2', { findings: [{ severity: 'LOW', title: 'x' }] });
  const noid = viewer('compare', ['--a', n1, '--b', n2]);
  assert.match(noid.stdout, /warning: .*without an id/);
  assert.match(noid.stdout, /findings: 2 -> 1/);
  const nul = await putRec(root, 'nul', { findings: [null, 7, f('F1', 'HIGH', 'crash', 'fixed')] });
  const nr = viewer('compare', ['--a', nul, '--b', nul]);
  assert.equal(nr.status, 0, nr.stderr);
  assert.match(nr.stdout, /no differences/);
  const c = await putRec(root, 'c', { findings: [f('F2', 'LOW', 'Nit', 'wrong')] });
  const d = await putRec(root, 'd', { findings: [f('F2', 'LOW', 'Other', 'fixed')] });
  assert.match(viewer('compare', ['--a', c, '--b', d]).stdout, /^F2: probably a different finding \(title changed: "Nit" -> "Other"\)$/m);
  const e = await putRec(root, 'e', { findings: [f('F2', 'LOW', 'Nit', 'fixed')] });
  assert.match(viewer('compare', ['--a', c, '--b', e]).stdout, /^F2: wrong -> fixed$/m);
});

test('21: the walk reads --dir and 3 levels below it, and warns once about deeper folders', async (t) => {
  const root = await tmp(t);
  const dir = trailOf(root);
  for (const sub of ['l1', 'l1/l2', 'l1/l2/l3', 'l1/l2/l3/l4', 'm1/m2/m3', 'm1/m2/m3/m4']) {
    await fs.mkdir(path.join(dir, sub), { recursive: true });
    await fs.writeFile(path.join(dir, sub, 'snaptrail.json'), JSON.stringify(rec()));
  }
  await fs.writeFile(path.join(dir, 'snaptrail.json'), JSON.stringify(rec()));
  const r = viewer('history', ['--dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  const paths = r.stdout.trim().split('\n').map((l) => l.split('  ').pop()).sort();
  assert.deepEqual(paths, ['.', 'l1', 'l1/l2', 'l1/l2/l3', 'm1/m2/m3']);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  assert.match(r.stderr, /warning: .*deeper than 3 levels/);
});

test('22: export leaves one file, never overwrites even in a race, falls back when links fail, and hides paths', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'a', {});
  const out = path.join(root, 'ex', 'o.csv');
  assert.equal(viewer('export', ['--dir', trailOf(root), '--format', 'csv', '--out', out]).status, 0);
  assert.deepEqual(await fs.readdir(path.join(root, 'ex')), ['o.csv']);
  const dest = path.join(root, 'w', 'x.txt');
  await fs.mkdir(path.dirname(dest));
  await fs.writeFile(dest, 'mine');
  await assert.rejects(lb.writeNoOverwrite(dest, 'theirs'), /refusing to overwrite/);
  assert.equal(await fs.readFile(dest, 'utf8'), 'mine');
  assert.deepEqual(await fs.readdir(path.dirname(dest)), ['x.txt']);
  const noLink = { link: async () => { throw Object.assign(new Error('EPERM: nope'), { code: 'EPERM' }); }, copyFile: fs.copyFile };
  await assert.rejects(lb.writeNoOverwrite(dest, 'theirs', noLink), /refusing to overwrite/);
  assert.equal(await fs.readFile(dest, 'utf8'), 'mine');
  const fresh = path.join(path.dirname(dest), 'y.txt');
  await lb.writeNoOverwrite(fresh, 'hello', noLink);
  assert.equal(await fs.readFile(fresh, 'utf8'), 'hello');
  assert.deepEqual((await fs.readdir(path.dirname(dest))).sort(), ['x.txt', 'y.txt']);
  const broken = { link: async (a, b) => { throw Object.assign(new Error(`EACCES: denied, link '${a}' -> '${b}'`), { code: 'EACCES' }); }, copyFile: fs.copyFile };
  await assert.rejects(lb.writeNoOverwrite(path.join(path.dirname(dest), 'z.txt'), 'x', broken), (err) => !err.message.includes(root) && /EACCES/.test(err.message));
  assert.deepEqual((await fs.readdir(path.dirname(dest))).sort(), ['x.txt', 'y.txt']);
});

test('23: more than 5000 records warn once and stop; a record over 5 MB is skipped with a warning', async (t) => {
  const root = await tmp(t);
  const dir = trailOf(root);
  const body = JSON.stringify(rec());
  const names = [...Array.from({ length: 5000 }, (_, i) => `r${String(i).padStart(5, '0')}`), 'z1', 'z2', 'z3'];
  for (let i = 0; i < names.length; i += 250) {
    await Promise.all(names.slice(i, i + 250).map(async (n) => { await fs.mkdir(path.join(dir, n), { recursive: true }); await fs.writeFile(path.join(dir, n, 'snaptrail.json'), body); }));
  }
  const warnings = [];
  const records = await lb.loadRecords(dir, (m) => warnings.push(m));
  assert.equal(records.length, 5000);
  assert.equal(warnings.length, 1, warnings.join('|'));
  assert.match(warnings[0], /more than 5000 records/);
  const big = path.join(root, 'big');
  await fs.mkdir(big);
  await fs.writeFile(path.join(big, 'snaptrail.json'), 'x'.repeat(5 * 1024 * 1024 + 1));
  const w2 = [];
  assert.equal((await lb.loadRecords(big, (m) => w2.push(m))).length, 0);
  assert.match(w2.join('|'), /larger than/);
});

test('24: csv guards every formula start character', () => {
  for (const c of ['=', '+', '-', '@', '\t', '\r']) assert.ok(lb.csvCell(`${c}1`).startsWith("'"), JSON.stringify(c));
  assert.equal(lb.csvCell('plain'), 'plain');
  assert.equal(lb.csvCell('a,b'), '"a,b"');
});

test('25: object values print as nothing, never as [object Object]; csv has no BOM and joins tests with "; "', async (t) => {
  const root = await tmp(t);
  await putRec(root, 'o', { ticket: { a: 1 }, fixed: [{ id: 'F9' }, 'F1'], fields: { files: { value: [], source: [] }, tests: { value: ['t1', 't2'], source: [] } } });
  const h = viewer('history', ['--dir', trailOf(root)]);
  assert.doesNotMatch(h.stdout, /object Object/);
  const out = path.join(root, 'o.csv');
  assert.equal(viewer('export', ['--dir', trailOf(root), '--format', 'csv', '--out', out]).status, 0);
  const text = await fs.readFile(out, 'utf8');
  assert.doesNotMatch(text, /object Object/);
  assert.ok(text.startsWith('path,'), 'no BOM');
  assert.match(text, /t1; t2/);
});

test('26: a view command prints its own usage line on a bad option', () => {
  const h = viewer('history', ['--bogus']);
  assert.equal(h.status, 2);
  assert.match(h.stderr, /history --dir/);
  assert.doesNotMatch(h.stderr, /<capture\|report>|compare --a|export --dir/);
  const c = viewer('compare', ['--bogus']);
  assert.match(c.stderr, /compare --a/);
  assert.doesNotMatch(c.stderr, /history --dir|<capture\|report>/);
  assert.match(cliRaw(['report', '--bogus']).stderr, /<capture\|report>/);
});

test('27: read errors show the error code and no absolute path', async (t) => {
  assert.equal(lb.errText(Object.assign(new Error("EPERM: denied, open 'D:\\customers\\acme\\snaptrail.json'"), { code: 'EPERM' })), 'EPERM');
  assert.equal(lb.errText(new Error('not valid JSON')), 'not valid JSON');
  const root = await tmp(t);
  const other = await tmp(t);
  const r = cliRaw(['compare', '--a', path.join(root, 'missing'), '--b', path.join(root, 'missing')], other);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ENOENT/);
  assert.doesNotMatch(r.stderr, /no such file or directory/);
});

test('28: links and junctions are not followed', async (t) => {
  const root = await tmp(t);
  const dir = trailOf(root);
  await putRec(root, 'real', {});
  try { await fs.symlink(dir, path.join(dir, 'loop'), 'junction'); } catch (err) { t.skip(`cannot create a junction: ${err.code}`); return; }
  const r = viewer('history', ['--dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

const pemBegin = (kind) => `-----BEGIN ${kind}PRIVATE ${'KEY'}-----`;
const pemEnd = (kind) => `-----END ${kind}PRIVATE ${'KEY'}-----`;
const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'c2lnbmF0dXJlLXBhcnQ'].join('.');

test('29: private key blocks are masked, to the end of the text when unterminated', () => {
  for (const kind of ['', 'RSA ', 'OPENSSH ', 'ENCRYPTED ']) {
    assert.equal(lb.redact(`a ${pemBegin(kind)}\nMIIEfakebody\n${pemEnd(kind)}\nz`), 'a <redacted>\nz', kind);
    assert.equal(lb.redact(`a ${pemBegin(kind)}\nMIIEfakebody\nmorefake`), 'a <redacted>', kind);
  }
});

test('30: JWTs are masked, also behind a key= name', () => {
  assert.equal(lb.redact(`got ${fakeJwt} back`), 'got <redacted> back');
  assert.equal(lb.redact(`token=${fakeJwt}`), 'token=<redacted>');
});

test('31: URL passwords are masked, the scheme, user and host stay', () => {
  assert.equal(lb.redact(`postgres://svc:${'hunter2'}@db.local:5432/x`), 'postgres://svc:<redacted>@db.local:5432/x');
  assert.equal(lb.redact(`redis://:${'p@ss#w?rd'}@cache/0`), 'redis://:<redacted>@cache/0');
  assert.equal(lb.redact('see https://host:8443/a@b and https://user@host/'), 'see https://host:8443/a@b and https://user@host/');
});

test('32: finding text copied into the paperwork carries no key block, JWT or URL password', async (t) => {
  const root = await tmp(t);
  const summary = `Leaks ${fakeJwt} and ftp://bob:${'s3cretpw'}@nas/share then ${pemBegin('RSA ')}\nMIIEfakebody`;
  const run = await fakeRun(root, { findings: (f) => [f({ id: 'F1', evidence: ['see origin'], summary })], notesText: '## Finding status\n- F1: fixed: masked\n' });
  const out = path.join(root, 'out');
  const r = cli(['--run-dir', run, '--out', out], root);
  assert.equal(r.status, 0, r.stderr);
  const text = await allText(out);
  assert.match(await read(out, 'pr.md'), /Leaks <redacted>/);
  for (const secret of [fakeJwt, 's3cretpw', 'MIIEfakebody']) assert.ok(!text.includes(secret), secret);
});

test('33: an --out inside the run folder is refused before anything is created there', async (t) => {
  const root = await tmp(t);
  const run = await fakeRun(root);
  const before = (await fs.readdir(run, { recursive: true })).sort();
  const outs = [run, path.join(run, 'trail'), path.join(run, 'phase3', 'deep', 'trail')];
  const alias = path.join(root, 'alias');
  try { await fs.symlink(run, alias, 'junction'); outs.push(path.join(alias, 'trail')); } catch (err) { t.diagnostic(`no junction: ${err.code}`); }
  for (const command of ['report', 'capture']) {
    for (const out of outs) {
      const r = cliRaw([command, '--run-dir', run, '--out', out]);
      assert.equal(r.status, 2, `${command} ${out}: ${r.stderr}`);
      assert.match(r.stderr, /--out must be outside the run folder/);
    }
  }
  assert.deepEqual((await fs.readdir(run, { recursive: true })).sort(), before);
  assert.equal(cliRaw(['capture', '--run-dir', run, '--out', path.join(root, 'run-trail')]).status, 0, 'a sibling with the same prefix is fine');
});

test('12: temp folders are removed after each test', async (t) => {
  assert.deepEqual([...made], []);
  const d = await tmp(t);
  assert.deepEqual([...made], [d]);
});
