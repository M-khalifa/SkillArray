import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rankCandidates, pathsMatch, correlate, CorrelateError } from '../correlate.mjs';
import { buildDigest } from '../digest.mjs';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const PY = path.join(FIX, 'python-service.log');

function git(repo, args, date) {
  const env = { ...process.env };
  if (date) {
    env.GIT_AUTHOR_DATE = date;
    env.GIT_COMMITTER_DATE = date;
  }
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

async function commit(repo, date, subject, files) {
  for (const f of files) {
    const p = path.join(repo, f);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.appendFile(p, `${subject}\n`);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', subject], date);
  return git(repo, ['rev-parse', 'HEAD']);
}

async function makeRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const sha = {};
  sha.c0 = await commit(dir, '2025-02-01T10:00:00Z', 'ancient billing change', ['src/orders/billing.py']);
  sha.c1 = await commit(dir, '2025-03-05T10:00:00Z', 'initial orders', ['src/orders/billing.py', 'src/orders/pricing.py']);
  sha.c2 = await commit(dir, '2025-03-08T12:00:00Z', 'change rates', ['src/orders/pricing.py']);
  sha.c3 = await commit(dir, '2025-03-09T09:45:00Z', 'docs update', ['docs/README.md']);
  sha.c4 = await commit(dir, '2025-03-09T22:00:00Z', 'db tweak', ['src/orders/db.py']);
  sha.c5 = await commit(dir, '2025-03-11T10:00:00Z', 'after the incident', ['src/orders/billing.py']);
  const names = { c0: 'ancient billing change', c1: 'initial orders', c2: 'change rates', c3: 'docs update', c4: 'db tweak', c5: 'after the incident' };
  for (const [k, v] of Object.entries(sha)) SUBJECT.set(v, names[k]);
  return { dir, sha, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

const find = (d, text) => d.signatures.find((s) => s.message.includes(text));
// the digest has no commit subjects (free text); tests map each candidate sha back to its subject
const SUBJECT = new Map();
const subjects = (s) => s.candidates.map((c) => `${SUBJECT.get(c.sha)}:${c.reason}`);

test('path suffix matching works on segment boundaries both ways', () => {
  assert.ok(pathsMatch('src/orders/billing.py', '/srv/app/src/orders/billing.py'));
  assert.ok(pathsMatch('src/main/java/com/x/Foo.java', 'Foo.java'));
  assert.ok(pathsMatch('src\\orders\\billing.py', '/srv/app/src/orders/billing.py'));
  assert.ok(!pathsMatch('src/orders/xbilling.py', '/srv/app/src/orders/billing.py'));
});

test('rankCandidates: stack, then message, then time-only; max 5; no duplicates', () => {
  const T = Date.UTC(2025, 2, 10, 12, 0, 0);
  const mk = (sha, hoursBefore, files) => ({ sha, author_ms: T - hoursBefore * 3600e3, commit_ms: T - hoursBefore * 3600e3, subject: sha, files });
  const commits = [
    mk('a1', 100, ['lib/a.py']),
    mk('b2', 50, ['x/helper.py']),
    mk('c3', 30, ['notes.txt']),
    mk('d4', 10, ['lib/a.py']),
    mk('e5', 5, ['notes.txt']),
    mk('f6', 3, ['notes.txt']),
    mk('g7', 2, ['notes.txt']),
    mk('h8', 1, ['notes.txt']),
  ];
  const out = rankCandidates({ source_files: ['/app/lib/a.py'], match_text: 'failed in helper.py line 3', first_seen_ms: T }, commits);
  assert.deepEqual(out.map((c) => [c.sha, c.reason]), [
    ['d4', 'file-in-stack'], ['a1', 'file-in-stack'], ['b2', 'file-in-message'], ['h8', 'time-only'], ['g7', 'time-only'],
  ]);
  assert.deepEqual(out[2].matched_files, ['x/helper.py']);
  assert.equal(out.length, 5);
  assert.equal(new Set(out.map((c) => c.sha)).size, 5);
});

test('rankCandidates: third-party frames never match; no first_seen means no time-only', () => {
  const commits = [{ sha: 'z', author_ms: 1, commit_ms: 1, subject: 'z', files: ['__init__.py'] }];
  const out = rankCandidates({ source_files: ['/usr/lib/python3.11/site-packages/psycopg2/__init__.py'], match_text: '', first_seen_ms: null }, commits);
  assert.deepEqual(out, []);
});

test('git repo: candidates per signature are ranked and windowed', async () => {
  const repo = await makeRepo();
  try {
    const d = await buildDigest([PY], { repo: repo.dir });
    const key = find(d, 'charge failed');
    assert.deepEqual(subjects(key), ['change rates:file-in-stack', 'initial orders:file-in-stack', 'db tweak:time-only', 'docs update:time-only']);
    assert.equal(key.candidates[0].matched_files, 1);
    assert.equal(key.candidates[0].sha, repo.sha.c2);
    assert.equal(key.candidates[0].author_time, '2025-03-08T12:00:00.000Z');
    const db = find(d, 'could not connect');
    assert.deepEqual(subjects(db), ['db tweak:file-in-stack', 'docs update:time-only']);
    assert.deepEqual(find(d, 'lost heartbeat').candidates, []);
    const shas = JSON.stringify(d.signatures);
    assert.ok(!shas.includes(repo.sha.c0) && !shas.includes(repo.sha.c5));
    assert.equal(d.correlation.since, '2025-03-03T09:15:02.123Z');
    assert.equal(d.correlation.until, '2025-03-10T09:31:00.222Z');
    assert.equal(d.correlation.commits_considered, 4);
  } finally {
    await repo.cleanup();
  }
});

test('--since as a time and as a commit narrows the window', async () => {
  const repo = await makeRepo();
  try {
    const byTime = await buildDigest([PY], { repo: repo.dir, since: '2025-03-08T00:00:00Z' });
    assert.ok(!subjects(find(byTime, 'charge failed')).some((s) => s.startsWith('initial orders')));
    assert.equal(byTime.correlation.commits_considered, 3);
    const byCommit = await buildDigest([PY], { repo: repo.dir, since: repo.sha.c3 });
    assert.deepEqual(subjects(find(byCommit, 'charge failed')), ['db tweak:time-only', 'docs update:time-only']);
    await assert.rejects(buildDigest([PY], { repo: repo.dir, since: 'no-such-ref' }), CorrelateError);
    await assert.rejects(buildDigest([PY], { repo: repo.dir, since: '--output=x' }), /invalid --since/);
  } finally {
    await repo.cleanup();
  }
});

test('a folder that is not a git repository is a clear error', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
  try {
    await assert.rejects(buildDigest([PY], { repo: dir }), { message: /^the --repo folder is not a git repository$/ });
    assert.throws(() => correlate([], { repo: dir }), CorrelateError);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a git.exe in the working folder is not the git that runs', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-git-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const planted = path.join(dir, 'git.exe');
  await fs.link(process.execPath, planted).catch(() => fs.copyFile(process.execPath, planted));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'nodefaultcurrentdirectoryinexepath') delete env[key];
  const script = "const { spawnSync } = await import('node:child_process'); await import(process.argv[1]); process.stdout.write(spawnSync('git', ['--version'], { cwd: process.argv[2], encoding: 'utf8' }).stdout);";
  const url = new URL('../correlate.mjs', import.meta.url).href;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, url, dir], { env, encoding: 'utf8' });
  assert.match(res.stdout, /git version/, res.stderr);
});
