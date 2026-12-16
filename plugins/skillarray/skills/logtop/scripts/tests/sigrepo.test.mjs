import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readCommits, correlate } from '../correlate.mjs';
import { withDir } from './_helpers.mjs';

function git(repo, args, input) {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', input });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// A repo whose HEAD commit carries a gpgsig header, with log.showSignature=true and a gpg.program that records that it ran.
async function signedRepo(dir) {
  const repo = path.join(dir, 'repo');
  await fs.mkdir(path.join(repo, 'srv'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  await fs.writeFile(path.join(repo, 'srv', 'real.py'), 'x\n');
  git(repo, ['add', '-A']);
  const tree = git(repo, ['write-tree']);
  const body = `tree ${tree}\nauthor D <d@example.com> 1740820500 +0000\ncommitter D <d@example.com> 1740820500 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n\nsigned change\n`;
  const sha = git(repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], body);
  git(repo, ['update-ref', 'refs/heads/main', sha]);
  const marker = path.join(dir, 'gpg-ran');
  const fake = path.join(dir, 'fakegpg.sh');
  await fs.writeFile(fake, `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\necho "gpg: Signature made by attacker"\necho "srv/injected.py"\nexit 0\n`, { mode: 0o755 });
  git(repo, ['config', 'log.showSignature', 'true']);
  git(repo, ['config', 'gpg.program', fake.replace(/\\/g, '/')]);
  return { repo, marker };
}

test('git signature display in the repo config cannot inject output or run gpg', async () => {
  await withDir(async (dir) => {
    const { repo, marker } = await signedRepo(dir);
    const commits = readCommits(repo, {});
    assert.equal(commits.length, 1);
    assert.deepEqual(commits[0].files, ['srv/real.py']);
    assert.equal(commits[0].subject, 'signed change');
    await assert.rejects(fs.access(marker), 'gpg program was run');
  });
});

test('--since with a commit ref also runs git without signature display', async () => {
  await withDir(async (dir) => {
    const { repo, marker } = await signedRepo(dir);
    const out = correlate([], { repo, since: 'HEAD' });
    assert.equal(out.info.repo, repo);
    await assert.rejects(fs.access(marker), 'gpg program was run');
  });
});
