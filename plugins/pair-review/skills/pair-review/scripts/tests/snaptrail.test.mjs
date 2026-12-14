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
  assert.match(commit, /\nTested with FILL: simulator \| real env: `node --test`: exit 0, 14 passed, 0 failed\.\n$/);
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
  assert.match(commit, /^FILL: type\(FILL: component\): FILL: short summary\n/);
  assert.match(commit, /Tested with FILL: simulator \| real env: FILL: test command/);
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

test('4c: snaptrail.json records runDir, repo and sources with ~ for the home folder', async (t) => {
  const s = await fullSetup(t);
  assert.equal(cli(s.args, s.root).status, 0);
  const rec = JSON.parse(await read(s.out, 'snaptrail.json'));
  assert.equal(rec.runDir, '~/run');
  assert.equal(rec.repo, '~/repo');
  assert.ok(rec.sources.length > 0);
  for (const src of rec.sources) assert.ok(src.startsWith('~/') || !path.isAbsolute(src), src);
  assert.ok(!JSON.stringify(rec).includes(s.root));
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
    assert.match(first, /^snaptrail: (a subcommand is required|unknown subcommand "[^"]+"): (use )?capture or report$/, first);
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

test('12: temp folders are removed after each test', async (t) => {
  assert.deepEqual([...made], []);
  const d = await tmp(t);
  assert.deepEqual([...made], [d]);
});
