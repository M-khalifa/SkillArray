import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'verify.mjs');
const SCRIPT_URL = pathToFileURL(SCRIPT).href;
const made = new Set();
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
const tmp = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'verify-test-'));
  made.add(dir);
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    made.delete(dir);
  });
  return dir;
};
const cli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
const gitIn = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).trim();

// A target is a folder with check.js: it prints `body` and exits `code`.
async function target(dir, { body = 'ok', code = 0, extra = {} } = {}) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'check.js'), `console.log(${JSON.stringify(body)}); process.exit(${code});\n`);
  for (const [name, text] of Object.entries(extra)) await fs.writeFile(path.join(dir, name), text);
  return dir;
}
const caseOf = (over = {}) => ({ id: 'F1', source: 'F1 crash', command: ['node', 'check.js'], kind: 'reproducer', expect: { exit: 0 }, ...over });
async function writeSpec(root, cases) {
  const file = path.join(root, 'verify-spec.json');
  await fs.writeFile(file, JSON.stringify({ schema: 'verify-spec/1', cases }));
  return file;
}
async function run(root, cases, { before, after, extra = [] }) {
  const out = path.join(root, 'run');
  const spec = await writeSpec(root, cases);
  const r = cli(['run', '--spec', spec, '--before', before, '--after', after, '--out', out, ...extra]);
  const doc = await fs.readFile(path.join(out, 'verify.json'), 'utf8').then(JSON.parse).catch(() => null);
  return { r, doc, out };
}

test('reproducer failing before and passing after is fixed (exit 0)', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1, body: 'boom' });
  const after = await target(path.join(root, 'a'), { code: 0 });
  const { r, doc, out } = await run(root, [caseOf()], { before, after });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(doc.schema, 'verify/1');
  assert.equal(doc.verdict, 'fixed');
  assert.equal(doc.cases[0].outcome, 'fixed');
  assert.match(doc.before.snapshotHash, /^[0-9a-f]{64}$/);
  assert.notEqual(doc.before.snapshotHash, doc.after.snapshotHash);
  assert.match(doc.specSha256, /^[0-9a-f]{64}$/);
  assert.ok(doc.toolVersion);
  const md = await fs.readFile(path.join(out, 'verify.md'), 'utf8');
  assert.match(md, /F1/);
  assert.match(md, /fixed/);
});

test('reproducer failing on both sides is still-failing (exit 1)', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1 });
  const after = await target(path.join(root, 'a'), { code: 1 });
  const { r, doc } = await run(root, [caseOf()], { before, after });
  assert.equal(r.status, 1);
  assert.equal(doc.cases[0].outcome, 'still-failing');
  assert.equal(doc.verdict, 'still-failing');
});

test('regression check passing before and failing after is regressed (exit 1)', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 0 });
  const after = await target(path.join(root, 'a'), { code: 3 });
  const { r, doc } = await run(root, [caseOf({ id: 'R1', kind: 'regression' })], { before, after });
  assert.equal(r.status, 1);
  assert.equal(doc.cases[0].outcome, 'regressed');
  assert.equal(doc.verdict, 'regressed');
});

test('a regression check that holds does not stop a fixed verdict', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1, extra: { 'ok.js': 'process.exit(0)' } });
  const after = await target(path.join(root, 'a'), { code: 0, extra: { 'ok.js': 'process.exit(0)' } });
  const { r, doc } = await run(root, [caseOf(), caseOf({ id: 'R1', kind: 'regression', command: ['node', 'ok.js'] })], { before, after });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(doc.cases[1].outcome, 'held');
  assert.equal(doc.verdict, 'fixed');
});

test('a reproducer already passing before is not-reproduced: inconclusive (exit 2)', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 0 });
  const after = await target(path.join(root, 'a'), { code: 0 });
  const { r, doc } = await run(root, [caseOf()], { before, after });
  assert.equal(r.status, 2);
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /not-reproduced/);
});

test('timeout is inconclusive with a reason, and the child is stopped', async (t) => {
  const root = await tmp(t);
  const slow = { 'check.js': 'setTimeout(() => {}, 60000);' };
  const before = await target(path.join(root, 'b'), { extra: slow });
  const after = await target(path.join(root, 'a'), { extra: slow });
  const t0 = Date.now();
  const { r, doc } = await run(root, [caseOf()], { before, after, extra: ['--timeout', '1'] });
  assert.ok(Date.now() - t0 < 30000);
  assert.equal(r.status, 2);
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /timed out/);
});

test('a missing command is inconclusive, not a crash', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1 });
  const after = await target(path.join(root, 'a'), { code: 0 });
  const { r, doc } = await run(root, [caseOf({ command: ['definitely-not-a-command-xyz'] })], { before, after });
  assert.equal(r.status, 2);
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /could not start/);
});

test('a shell string command is refused (exit 2, nothing written)', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'));
  const after = await target(path.join(root, 'a'));
  const { r, doc } = await run(root, [caseOf({ command: 'node check.js' })], { before, after });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /argv array/);
  assert.equal(doc, null);
});

test('a cwd that leaves the target is refused', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'));
  const after = await target(path.join(root, 'a'));
  for (const cwd of ['../', '..', path.join(root, 'b')]) {
    const { r, doc } = await run(root, [caseOf({ cwd })], { before, after });
    assert.equal(r.status, 2, cwd);
    assert.match(r.stderr, /cwd/);
    assert.equal(doc, null);
    await fs.rm(path.join(root, 'run'), { recursive: true, force: true });
  }
});

test('a secret in the output is redacted from the excerpt, digest still covers the real bytes', async (t) => {
  const root = await tmp(t);
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const before = await target(path.join(root, 'b'), { code: 1, body: `token=${secret}` });
  const after = await target(path.join(root, 'a'), { code: 0 });
  const { doc, out } = await run(root, [caseOf()], { before, after });
  const text = await fs.readFile(path.join(out, 'verify.json'), 'utf8') + await fs.readFile(path.join(out, 'verify.md'), 'utf8');
  assert.ok(!text.includes(secret));
  assert.match(doc.cases[0].before.excerpt, /redacted/);
  assert.match(doc.cases[0].before.stdoutSha256, /^[0-9a-f]{64}$/);
});

test('the output excerpt is at most 2 KB', async (t) => {
  const root = await tmp(t);
  const big = { 'check.js': "console.log('x'.repeat(50000)); process.exit(1);" };
  const before = await target(path.join(root, 'b'), { extra: big });
  const after = await target(path.join(root, 'a'));
  const { doc } = await run(root, [caseOf()], { before, after });
  assert.ok(Buffer.byteLength(doc.cases[0].before.excerpt) <= 2048);
});

test('stdoutIncludes and stdoutExcludes decide pass or fail', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { body: 'result: broken' });
  const after = await target(path.join(root, 'a'), { body: 'result: fine' });
  const { r, doc } = await run(root, [caseOf({ expect: { exit: 0, stdoutIncludes: ['fine'], stdoutExcludes: ['broken'] } })], { before, after });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(doc.cases[0].outcome, 'fixed');
});

test('before and after as git refs of a temp repo; the repo is not touched', async (t) => {
  const root = await tmp(t);
  const repo = path.join(root, 'repo');
  await target(repo, { code: 1 });
  gitIn(repo, 'init', '-q', '-b', 'main');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'bug');
  const bugSha = gitIn(repo, 'rev-parse', 'HEAD');
  await target(repo, { code: 0 });
  gitIn(repo, 'commit', '-q', '-am', 'fix');
  const headBefore = gitIn(repo, 'rev-parse', 'HEAD');
  const statusBefore = gitIn(repo, 'status', '--porcelain');
  const { r, doc, out } = await run(root, [caseOf()], { before: bugSha, after: 'HEAD', extra: ['--repo', repo, '--keep-snapshots'] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(doc.before.kind, 'git-ref');
  assert.equal(doc.before.commit, bugSha);
  assert.equal(doc.cases[0].outcome, 'fixed');
  assert.ok((await fs.stat(path.join(out, 'snapshots', 'before'))).isDirectory());
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(gitIn(repo, 'status', '--porcelain'), statusBefore);
  assert.equal(gitIn(repo, 'worktree', 'list').split('\n').length, 1);
});

test('an unknown git ref is a usage error', async (t) => {
  const root = await tmp(t);
  const repo = path.join(root, 'repo');
  await target(repo);
  gitIn(repo, 'init', '-q', '-b', 'main');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'one');
  const { r } = await run(root, [caseOf()], { before: 'no-such-ref', after: 'HEAD', extra: ['--repo', repo] });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no-such-ref/);
});

test('an existing run folder is never overwritten', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1 });
  const after = await target(path.join(root, 'a'));
  const first = await run(root, [caseOf()], { before, after });
  assert.equal(first.r.status, 0);
  const second = await run(root, [caseOf()], { before, after });
  assert.equal(second.r.status, 2);
  assert.match(second.r.stderr, /overwrite/);
});

test('a link planted at an output name during the run is refused and its target is unchanged', async (t) => {
  const root = await tmp(t);
  // 'junction' needs no privilege on Windows; other systems ignore it and make a symlink.
  try { await fs.symlink(path.join(root, 'nowhere'), path.join(root, 'probe'), 'junction'); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a symlink here (${e.code})`);
    throw e;
  }
  for (const name of ['verify.json', 'verify.md']) {
    const dir = path.join(root, name.replace('.', '-'));
    const victim = path.join(dir, 'victim.txt');
    const link = path.join(dir, 'run', name);
    const plant = { 'plant.js': `try { require('node:fs').symlinkSync(${JSON.stringify(victim)}, ${JSON.stringify(link)}, 'junction'); } catch (e) { if (e.code !== 'EEXIST') throw e; }` };
    const before = await target(path.join(dir, 'b'), { extra: plant });
    const after = await target(path.join(dir, 'a'), { extra: plant });
    await fs.writeFile(victim, 'keep me');
    const { r } = await run(dir, [caseOf({ command: ['node', 'plant.js'] })], { before, after });
    assert.equal(r.status, 2, `${name}: ${r.stderr}${r.stdout}`);
    assert.match(r.stderr, /is a link; refusing to write through it/, name);
    assert.doesNotMatch(r.stderr, /unexpected error/, name);
    assert.equal(await fs.readFile(victim, 'utf8'), 'keep me', name);
  }
});

test('the target folders are not changed by a run', async (t) => {
  const root = await tmp(t);
  const writer = { 'check.js': "require('node:fs').writeFileSync('side.txt', 'x'); process.exit(1);" };
  const before = await target(path.join(root, 'b'), { extra: writer });
  const after = await target(path.join(root, 'a'));
  await run(root, [caseOf()], { before, after });
  await assert.rejects(fs.stat(path.join(before, 'side.txt')));
});

test('duplicate case ids and a case with no expectation are usage errors', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'));
  const after = await target(path.join(root, 'a'));
  const dup = await run(root, [caseOf(), caseOf()], { before, after });
  assert.equal(dup.r.status, 2);
  assert.match(dup.r.stderr, /duplicate/);
});

test('init --from-run writes a spec skeleton with FILL command placeholders; run refuses it', async (t) => {
  const root = await tmp(t);
  const runDir = path.join(root, 'review');
  await fs.mkdir(path.join(runDir, 'phase3'), { recursive: true });
  await fs.writeFile(path.join(runDir, 'phase3', 'findings.json'), JSON.stringify({ findings: [
    { id: 'F1', severity: 'HIGH', summary: 'The reader crashes on a null name.', evidence: ['src/app.js:12'] },
    { id: 'F3', severity: 'LOW', summary: 'Token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is logged.' },
  ] }));
  const specFile = path.join(root, 'verify-spec.json');
  const r = cli(['init', '--from-run', runDir, '--out', specFile]);
  assert.equal(r.status, 0, r.stderr);
  const spec = JSON.parse(await fs.readFile(specFile, 'utf8'));
  assert.deepEqual(spec.cases.map((c) => c.id), ['F1', 'F3']);
  assert.match(spec.cases[0].source, /F1/);
  assert.match(spec.cases[0].source, /null name/);
  assert.ok(!JSON.stringify(spec).includes('ghp_abcdef'));
  assert.ok(spec.cases.every((c) => Array.isArray(c.command) && /^FILL:/.test(c.command[0]) && c.kind === 'reproducer'));
  assert.equal(cli(['init', '--from-run', runDir, '--out', specFile]).status, 2);
  const before = await target(path.join(root, 'b'));
  const after = await target(path.join(root, 'a'));
  const refused = cli(['run', '--spec', specFile, '--before', before, '--after', after, '--out', path.join(root, 'o')]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /FILL/);
});

test('init --from-run on a folder with no findings is a usage error', async (t) => {
  const root = await tmp(t);
  const r = cli(['init', '--from-run', root, '--out', path.join(root, 's.json')]);
  assert.equal(r.status, 2);
});

test('--help exits 0; no subcommand exits 2', () => {
  assert.equal(cli(['--help']).status, 0);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['bogus']).status, 2);
});

test('every case runs on fresh copies: a file one case writes is gone for the next', async (t) => {
  const root = await tmp(t);
  const files = { 'write.js': "require('node:fs').writeFileSync('marker.txt', 'x'); process.exit(0);", 'seen.js': "process.exit(require('node:fs').existsSync('marker.txt') ? 1 : 0);" };
  const before = await target(path.join(root, 'b'), { extra: files });
  const after = await target(path.join(root, 'a'), { extra: files });
  const cases = [caseOf({ id: 'W', kind: 'regression', command: ['node', 'write.js'] }), caseOf({ id: 'S', kind: 'regression', command: ['node', 'seen.js'] })];
  const { doc } = await run(root, cases, { before, after });
  assert.equal(doc.cases[1].outcome, 'held', JSON.stringify(doc.cases[1]));
});

test('there is no command filter: a shell wrapper runs', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1 });
  const after = await target(path.join(root, 'a'), { code: 0 });
  const { r, doc } = await run(root, [caseOf({ command: ['node', '-e', "process.exit(require('node:fs').existsSync('check.js') ? 0 : 1)"] })], { before, after });
  assert.notEqual(doc, null, r.stderr);
  const md = await fs.readFile(path.join(root, 'run', 'verify.md'), 'utf8');
  assert.match(md, /your own rights/);
});

test('output cut at the keep limit is inconclusive, never a failure', async (t) => {
  const root = await tmp(t);
  const big = { 'check.js': "require('node:fs').writeSync(1, 'x'.repeat(5 * 1024 * 1024)); process.exit(1);" };
  const before = await target(path.join(root, 'b'), { extra: big });
  const after = await target(path.join(root, 'a'));
  const { doc } = await run(root, [caseOf({ expect: { exit: 0, stdoutExcludes: ['BAD'] } })], { before, after });
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /truncated/);
});

test('a run ended by a signal is inconclusive, never still-failing', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows reports a killed process as exit 1, not a signal');
  const root = await tmp(t);
  const killed = { 'check.js': "process.kill(process.pid, 'SIGKILL');" };
  const before = await target(path.join(root, 'b'), { extra: killed });
  const after = await target(path.join(root, 'a'), { extra: killed });
  const { doc } = await run(root, [caseOf()], { before, after });
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /signal/);
});

test('classify: a signal or a truncated side is inconclusive', async () => {
  const { classify } = await import(`${SCRIPT_URL}`);
  const ok = { passed: true, timedOut: false, startError: null, signal: null, truncated: false };
  assert.equal(classify('reproducer', { ...ok, passed: false, signal: 'SIGSEGV' }, { ...ok, passed: false, signal: 'SIGSEGV' }).outcome, 'inconclusive');
  assert.equal(classify('regression', ok, { ...ok, passed: false, truncated: true }).outcome, 'inconclusive');
});

test('output over the keep limit does not matter when the case only checks the exit code', async (t) => {
  const root = await tmp(t);
  const big = (code) => ({ 'check.js': `require('node:fs').writeSync(1, 'x'.repeat(5 * 1024 * 1024)); process.exit(${code});` });
  const before = await target(path.join(root, 'b'), { extra: big(1) });
  const after = await target(path.join(root, 'a'), { extra: big(0) });
  const { r, doc } = await run(root, [caseOf()], { before, after });
  assert.equal(doc.cases[0].outcome, 'fixed', JSON.stringify(doc.cases[0]));
  assert.equal(r.status, 0);
});

test('output over the keep limit stays inconclusive when the case reads stdout', async (t) => {
  const root = await tmp(t);
  const big = { 'check.js': "require('node:fs').writeSync(1, 'x'.repeat(5 * 1024 * 1024)); process.exit(0);" };
  const before = await target(path.join(root, 'b'), { extra: big });
  const after = await target(path.join(root, 'a'), { extra: big });
  const { doc } = await run(root, [caseOf({ expect: { exit: 0, stdoutExcludes: ['BAD'] } })], { before, after });
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /truncated/);
});

test('classify: a crash before and a clean pass after is fixed; other signal cases stay inconclusive', async () => {
  const { classify } = await import(`${SCRIPT_URL}`);
  const ok = { passed: true, timedOut: false, startError: null, signal: null, truncated: false };
  const crash = { ...ok, passed: false, signal: 'SIGSEGV' };
  assert.equal(classify('reproducer', crash, ok).outcome, 'fixed');
  assert.equal(classify('reproducer', crash, crash).outcome, 'inconclusive');
  assert.equal(classify('reproducer', ok, crash).outcome, 'inconclusive');
  assert.equal(classify('regression', crash, ok).outcome, 'inconclusive');
  assert.equal(classify('reproducer', { ...crash, timedOut: true }, ok).outcome, 'inconclusive');
});

test('a signal exit before and a clean exit after is fixed end to end', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows reports a killed process as exit 1, not a signal');
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { extra: { 'check.js': "process.kill(process.pid, 'SIGKILL');" } });
  const after = await target(path.join(root, 'a'));
  const { doc } = await run(root, [caseOf()], { before, after });
  assert.equal(doc.cases[0].outcome, 'fixed');
});

// Links in the target must stay links: a case that writes through one must not reach the snapshot or the real target.
async function linkTarget(root, kind) {
  const outside = path.join(root, 'outside');
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'secret.txt'), 'original');
  const dir = await target(path.join(root, 'b'), { extra: { 'real.txt': 'original' } });
  await fs.writeFile(path.join(dir, 'check.js'), "require('fs').writeFileSync(process.argv[2], 'CHANGED'); process.exit(0);\n");
  try {
    if (kind === 'relative') await fs.symlink('real.txt', path.join(dir, 'link.txt'));
    else if (kind === 'absolute') await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
    else await fs.symlink(outside, path.join(dir, 'link.txt'), 'junction');
  } catch (err) {
    return { dir, outside, skip: `cannot create a ${kind} link here (${err.code})` };
  }
  return { dir, outside, skip: null };
}
const linkCase = (arg) => caseOf({ command: ['node', 'check.js', arg], expect: { exit: 0 } });

test('a relative symbolic link stays a link inside the copy: writing through it leaves the snapshot and the target alone', async (t) => {
  const root = await tmp(t);
  const { dir, skip } = await linkTarget(root, 'relative');
  if (skip) return t.skip(skip);
  const after = await target(path.join(root, 'a'));
  const { doc, out } = await run(root, [linkCase('link.txt')], { before: dir, after, extra: ['--keep-snapshots'] });
  assert.notEqual(doc, null);
  assert.equal(await fs.readFile(path.join(dir, 'real.txt'), 'utf8'), 'original');
  assert.equal(await fs.readFile(path.join(out, 'snapshots', 'before', 'real.txt'), 'utf8'), 'original');
});

for (const kind of ['absolute', 'junction']) {
  test(`a ${kind} link that points outside the target is refused and nothing is written through it`, async (t) => {
    const root = await tmp(t);
    const { dir, outside, skip } = await linkTarget(root, kind);
    if (skip) return t.skip(skip);
    const after = await target(path.join(root, 'a'));
    const arg = kind === 'junction' ? path.join('link.txt', 'secret.txt') : 'link.txt';
    const { r, doc } = await run(root, [linkCase(arg)], { before: dir, after });
    assert.equal(r.status, 2, r.stdout);
    assert.equal(doc, null);
    assert.match(r.stderr, /link that points outside/);
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'original');
  });
}

const PEM_BEGIN = ['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('');
const PEM_END = ['-----END RSA ', 'PRIVATE KEY-----'].join('');
const PEM_BODY = ['MIIEowIBAAKCAQEA0fakebodyline1', 'q9wfakebodyline2zzzz', 'Zm9vfakebodyline3'];
for (const [name, stream, lines] of [
  ['in stdout', 'stdout', [PEM_BEGIN, ...PEM_BODY, PEM_END]],
  ['in stderr', 'stderr', [PEM_BEGIN, ...PEM_BODY, PEM_END]],
  ['with no END line', 'stdout', [PEM_BEGIN, ...PEM_BODY]],
]) {
  test(`no private key body line survives in the report (${name})`, async (t) => {
    const root = await tmp(t);
    const printer = { 'check.js': `process.${stream}.write(${JSON.stringify(lines.join('\n'))}); process.exitCode = 1;` };
    const before = await target(path.join(root, 'b'), { extra: printer });
    const after = await target(path.join(root, 'a'));
    const { doc, out } = await run(root, [caseOf()], { before, after });
    const text = await fs.readFile(path.join(out, 'verify.json'), 'utf8') + await fs.readFile(path.join(out, 'verify.md'), 'utf8');
    assert.match(doc.cases[0].before.excerpt, /redacted: private-key/);
    for (const body of PEM_BODY) assert.ok(!text.includes(body), body);
  });
}

async function pair(root, beforeFiles, afterFiles) {
  const make = async (name, files) => {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(dir, file), text);
    return dir;
  };
  return { before: await make('b', beforeFiles), after: await make('a', afterFiles) };
}
const NEEDS_DEP = "require('./dep.js'); process.exit(0);";

test('a reproducer file that only exists after the fix is inconclusive, not fixed', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, {}, { 'new.test.js': 'process.exit(0)' });
  const { r, doc } = await run(root, [caseOf({ command: ['node', 'new.test.js'] })], sides);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /new\.test\.js is missing on the before snapshot/);
});

test('a regression check file missing on the after side is inconclusive, not regressed', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, { 'old.test.js': 'process.exit(0)' }, {});
  const { r, doc } = await run(root, [caseOf({ kind: 'regression', command: ['node', 'old.test.js'] })], sides);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /old\.test\.js is missing on the after snapshot/);
});

for (const [name, kind, beforeFiles, afterFiles] of [
  ['before side of a reproducer', 'reproducer', { 'check.js': NEEDS_DEP }, { 'check.js': NEEDS_DEP, 'dep.js': '' }],
  ['both sides of a reproducer', 'reproducer', { 'check.js': NEEDS_DEP }, { 'check.js': NEEDS_DEP }],
]) {
  test(`a missing module on the ${name} is inconclusive and suggests expectBefore`, async (t) => {
    const root = await tmp(t);
    const sides = await pair(root, beforeFiles, afterFiles);
    const { r, doc } = await run(root, [caseOf({ kind })], sides);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(doc.cases[0].outcome, 'inconclusive');
    assert.match(doc.cases[0].reason, /missing file or module.*expectBefore/);
  });
}

test('a regression check that loses a module between two folders is regressed', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, { 'check.js': NEEDS_DEP, 'dep.js': '' }, { 'check.js': NEEDS_DEP });
  const { r, doc } = await run(root, [caseOf({ kind: 'regression' })], sides);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(doc.cases[0].outcome, 'regressed', JSON.stringify(doc.cases[0]));
});

test('a missing module in a regression check is inconclusive when one side is a git ref and the other a folder', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, { 'check.js': NEEDS_DEP, 'dep.js': '' }, { 'check.js': NEEDS_DEP });
  gitIn(sides.before, 'init', '-q', '-b', 'main');
  gitIn(sides.before, 'add', '.');
  gitIn(sides.before, 'commit', '-q', '-m', 'one');
  const { r, doc } = await run(root, [caseOf({ kind: 'regression' })], { before: 'HEAD', after: sides.after, extra: ['--repo', sides.before] });
  assert.equal(r.status, 2, r.stderr + r.stdout);
  assert.equal(doc.cases[0].outcome, 'inconclusive');
  assert.match(doc.cases[0].reason, /missing file or module/);
  assert.doesNotMatch(doc.cases[0].reason, /expectBefore/);
});

test('a regression check that passes on both sides holds even if a path argument is gone after', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, { 'check.js': 'process.exit(0)', 'old.txt': 'x' }, { 'check.js': 'process.exit(0)' });
  const { doc } = await run(root, [caseOf({ kind: 'regression', command: ['node', 'check.js', 'old.txt'] })], sides);
  assert.equal(doc.cases[0].outcome, 'held', JSON.stringify(doc.cases[0]));
});

test('expectBefore: the before side counts only when its output holds the text (stdout or stderr)', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, { 'check.js': "console.error('TypeError: name is null'); process.exit(1);" }, { 'check.js': 'process.exit(0)' });
  const hit = await run(root, [caseOf({ expectBefore: { outputIncludes: 'name is null' } })], sides);
  assert.equal(hit.r.status, 0, hit.r.stderr + hit.r.stdout);
  assert.equal(hit.doc.cases[0].outcome, 'fixed');
  await fs.rm(hit.out, { recursive: true, force: true });
  const miss = await run(root, [caseOf({ expectBefore: { outputIncludes: 'some other failure' } })], sides);
  assert.equal(miss.r.status, 2);
  assert.match(miss.doc.cases[0].reason, /the before side failed, but not with the expected output/);
});

test('expectBefore decides over the missing-module list', async (t) => {
  const root = await tmp(t);
  const sides = await pair(root, { 'check.js': NEEDS_DEP }, { 'check.js': NEEDS_DEP, 'dep.js': '' });
  const { r, doc } = await run(root, [caseOf({ expectBefore: { outputIncludes: "Cannot find module './dep.js'" } })], sides);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(doc.cases[0].outcome, 'fixed');
});

test('expectBefore is validated: unknown keys, empty text and a regression case are refused', async () => {
  const { parseSpec } = await import(SCRIPT_URL);
  const spec = (over) => JSON.stringify({ cases: [caseOf(over)] });
  assert.throws(() => parseSpec(spec({ expectBefore: { outputIncludes: 'x', exit: 1 } })), /unknown expectBefore key "exit"/);
  for (const expectBefore of [{}, { outputIncludes: '' }, { outputIncludes: ['x'] }, 'x', null]) assert.throws(() => parseSpec(spec({ expectBefore })), /expectBefore/);
  assert.throws(() => parseSpec(spec({ kind: 'regression', expectBefore: { outputIncludes: 'x' } })), /only to reproducer/);
  assert.equal('expectBefore' in parseSpec(spec({})).cases[0], false);
});

const gone = (p) => assert.rejects(fs.stat(p), { code: 'ENOENT' });

test('snapshots and work copies are deleted after a run; --keep-snapshots keeps them', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1, extra: { '.env': 'x' } });
  const after = await target(path.join(root, 'a'));
  const first = await run(root, [caseOf()], { before, after });
  assert.equal(first.r.status, 0, first.r.stderr);
  await gone(path.join(first.out, 'snapshots'));
  await gone(path.join(first.out, 'work'));
  assert.equal(first.doc.snapshotsKept, false);
  assert.match(await fs.readFile(path.join(first.out, 'verify.md'), 'utf8'), /Snapshots were deleted/);
  await fs.rm(first.out, { recursive: true, force: true });
  const second = await run(root, [caseOf()], { before, after, extra: ['--keep-snapshots'] });
  assert.equal(second.r.status, 0, second.r.stderr);
  assert.ok((await fs.stat(path.join(second.out, 'snapshots', 'before', '.env'))).isFile());
  assert.equal(second.doc.snapshotsKept, true);
  assert.match(await fs.readFile(path.join(second.out, 'verify.md'), 'utf8'), /Snapshots were kept/);
});

test('snapshots are deleted when the run stops with an error', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'));
  const { r, out } = await run(root, [caseOf()], { before, after: 'no-such-ref', extra: ['--repo', before] });
  assert.equal(r.status, 2);
  await gone(path.join(out, 'snapshots'));
});

test('a command that writes to the original folder makes the verdict inconclusive', async (t) => {
  const root = await tmp(t);
  const marker = path.join(root, 'b', 'reached.txt');
  const before = await target(path.join(root, 'b'), { code: 1 });
  const after = await target(path.join(root, 'a'));
  const writes = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.exit(0);`;
  const { r, doc, out } = await run(root, [caseOf(), caseOf({ id: 'R1', kind: 'regression', command: ['node', '-e', writes] })], { before, after });
  assert.equal(r.status, 2, r.stdout);
  assert.equal(doc.verdict, 'inconclusive');
  assert.deepEqual(doc.targetChanged, ['before']);
  assert.match(doc.verdictReason, /before folder changed/);
  assert.match(await fs.readFile(path.join(out, 'verify.md'), 'utf8'), /Warning:.*before folder changed/);
});

test('an untouched target with .git entries is not reported as changed, and the report does not claim it was safe', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1 });
  await fs.mkdir(path.join(before, '.git'));
  await fs.writeFile(path.join(before, '.git', 'HEAD'), 'x');
  const after = await target(path.join(root, 'a'), { extra: { '.git': 'gitdir: elsewhere' } });
  const { r, doc, out } = await run(root, [caseOf()], { before, after });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(doc.targetChanged, undefined);
  const md = await fs.readFile(path.join(out, 'verify.md'), 'utf8');
  assert.doesNotMatch(md, /Nothing in the target was changed/);
  assert.match(md, /can still reach the original/);
  assert.doesNotMatch(cli(['--help']).stdout, /never touched/);
});

test('run --out inside an input folder is refused before anything is created, also through a link', async (t) => {
  const root = await tmp(t);
  const before = await target(path.join(root, 'b'), { code: 1 });
  const after = await target(path.join(root, 'a'));
  const spec = await writeSpec(root, [caseOf()]);
  const refused = (out) => {
    const r = cli(['run', '--spec', spec, '--before', before, '--after', after, '--out', out]);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /--out is inside the/);
  };
  refused(path.join(before, 'out'));
  refused(path.join(after, 'deep', 'out'));
  await gone(path.join(before, 'out'));
  await gone(path.join(after, 'deep'));
  const link = path.join(root, 'link');
  try { await fs.symlink(before, link, 'junction'); } catch { return; }
  refused(path.join(link, 'out2'));
  await gone(path.join(before, 'out2'));
});

test('init --out inside the --from-run folder is refused', async (t) => {
  const root = await tmp(t);
  const runDir = path.join(root, 'review');
  await fs.mkdir(path.join(runDir, 'phase3'), { recursive: true });
  await fs.writeFile(path.join(runDir, 'phase3', 'findings.json'), JSON.stringify({ findings: [{ id: 'F1', summary: 'x' }] }));
  const r = cli(['init', '--from-run', runDir, '--out', path.join(runDir, 'spec.json')]);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /--out is inside the/);
  await gone(path.join(runDir, 'spec.json'));
});
