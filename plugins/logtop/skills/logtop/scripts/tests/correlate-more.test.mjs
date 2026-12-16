process.env.TZ = 'America/Chicago';
const { test } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { promises: fs } = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const { spawnSync } = await import('node:child_process');
const { rankCandidates, pathsMatch, resolveSince, readCommits, CorrelateError } = await import('../correlate.mjs');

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

async function withRepo(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const commit = async (date, subject, files) => {
    for (const f of files) {
      await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
      await fs.appendFile(path.join(dir, f), `${subject}\n`);
    }
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', subject], date);
    return git(dir, ['rev-parse', 'HEAD']);
  };
  try {
    return await fn(dir, commit);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const T = Date.UTC(2025, 2, 10, 12, 0, 0);
const mk = (sha, hours, files) => ({ sha, author_ms: T + hours * 3600e3, commit_ms: T + hours * 3600e3, subject: sha, files });

test('--since: a time without a zone is UTC whatever the local zone is', () => {
  assert.equal(resolveSince('.', '2025-03-08T00:00:00'), Date.UTC(2025, 2, 8));
  assert.equal(resolveSince('.', '2025-03-08 10:30'), Date.UTC(2025, 2, 8, 10, 30));
  assert.equal(resolveSince('.', '2025-03-08T00:00:00+02:00'), Date.UTC(2025, 2, 7, 22));
  assert.equal(resolveSince('.', '2025-03-08'), Date.UTC(2025, 2, 8));
  assert.throws(() => resolveSince('.', '2025-13-45T00:00'), /not a valid time/);
});

test('--since: anything that is not a full ISO time is a git ref (2025-03-08-hotfix)', async () => {
  await withRepo(async (dir, commit) => {
    await commit('2025-03-05T10:00:00Z', 'one', ['a.txt']);
    await commit('2025-03-06T10:00:00Z', 'two', ['a.txt']);
    git(dir, ['tag', '2025-03-08-hotfix', 'HEAD~1']);
    assert.equal(resolveSince(dir, '2025-03-08-hotfix'), Date.UTC(2025, 2, 5, 10));
    assert.throws(() => resolveSince(dir, '2025-03-09-nope'), CorrelateError);
  });
});

test('path matching is case-insensitive only for Windows-style paths', () => {
  assert.ok(pathsMatch('src/orders/billing.py', 'C:\\App\\Src\\Orders\\Billing.py'));
  assert.ok(pathsMatch('src/orders/billing.py', 'app\\SRC\\orders\\billing.py'));
  assert.ok(!pathsMatch('src/orders/billing.py', '/srv/src/Orders/billing.py'));
});

test('a subject containing record and field separators does not break parsing', async () => {
  await withRepo(async (dir, commit) => {
    await commit('2025-03-09T21:00:00Z', 'sep\x1ein\x1fsubject', ['src/pricing.py']);
    await commit('2025-03-09T22:00:00Z', 'plain', ['src/db.py']);
    const commits = readCommits(dir, { sinceMs: Date.UTC(2025, 2, 1), untilMs: Date.UTC(2025, 2, 11) });
    assert.equal(commits.length, 2);
    const sep = commits.find((c) => c.subject.startsWith('sep'));
    assert.equal(sep.subject, 'sep\x1ein\x1fsubject');
    assert.deepEqual(sep.files, ['src/pricing.py']);
  });
});

test('commits after first_seen are listed below every earlier commit with an after-first-seen reason', () => {
  const commits = [mk('after', 5, ['src/a.py']), mk('b1', -1, ['n']), mk('b2', -2, ['n']), mk('b3', -3, ['n']), mk('b4', -4, ['n']), mk('b5', -5, ['n'])];
  const sig = { source_files: ['/x/src/a.py'], match_text: '', first_seen_ms: T };
  assert.deepEqual(rankCandidates(sig, commits, 6).map((c) => [c.sha, c.reason]), [
    ['b1', 'time-only'], ['b2', 'time-only'], ['b3', 'time-only'], ['b4', 'time-only'], ['b5', 'time-only'], ['after', 'file-in-stack-after-first-seen'],
  ]);
  assert.deepEqual(rankCandidates(sig, commits).map((c) => c.sha), ['b1', 'b2', 'b3', 'b4', 'b5']);
  const only = rankCandidates(sig, [commits[0]]);
  assert.deepEqual(only.map((c) => c.reason), ['file-in-stack-after-first-seen']);
});

test('a bare frame basename matches strongly only when unique in the commit, else it is labelled weak', () => {
  const commits = [
    mk('weak', -1, ['a/index.js', 'b/index.js']),
    mk('strong', -2, ['web/other/index.js']),
  ];
  const out = rankCandidates({ source_files: ['index.js'], match_text: '', first_seen_ms: T }, commits);
  assert.deepEqual(out.map((c) => [c.sha, c.reason]), [['strong', 'file-in-stack'], ['weak', 'file-in-stack-weak']]);
  assert.deepEqual(out[1].matched_files, ['a/index.js', 'b/index.js']);
  const dir = rankCandidates({ source_files: ['/srv/app/src/api/index.js'], match_text: '', first_seen_ms: T }, [mk('w2', -1, ['src/api/index.js', 'x/index.js'])]);
  assert.equal(dir[0].reason, 'file-in-stack');
  assert.deepEqual(dir[0].matched_files, ['src/api/index.js']);
});
