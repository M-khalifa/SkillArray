import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanLogs, finalizeDigest } from '../digest.mjs';
import { withDir } from './_helpers.mjs';

async function digestWith(dir, repo, options = {}) {
  const f = path.join(dir, 'a.log');
  await fs.writeFile(f, '2025-03-10 10:00:00 ERROR boom\n');
  const raw = await scanLogs([f], { year: 2025, ...options });
  const id = raw.signatures[0].id;
  const correlation = {
    info: { repo, since: null, until: null, commits_considered: 1, note: null },
    candidates: { [id]: [{ sha: 'a'.repeat(40), author_time: '2025-03-10T00:00:00.000Z', subject: 'x', matched_files: ['srv/db01.corp.example.com.log', 'src/app.py', 'etc/db01.corp.example.com.conf'], reason: 'time-only' }] },
  };
  return finalizeDigest(raw, correlation);
}

test('correlation.repo is shown relative to the working folder or with ~, never as an absolute home path', async () => {
  await withDir(async (dir) => {
    const inCwd = path.resolve('logtop');
    assert.equal((await digestWith(dir, inCwd)).correlation.repo, 'logtop');
    assert.equal((await digestWith(dir, path.resolve('.'))).correlation.repo, '.');
    const home = path.join(os.homedir(), 'elsewhere', 'repo');
    if (!path.relative(process.cwd(), home).startsWith('..')) return;
    assert.equal((await digestWith(dir, home)).correlation.repo, '~/elsewhere/repo');
  });
});

test('--no-mask keeps the repo path as given', async () => {
  await withDir(async (dir) => {
    const abs = path.resolve('logtop');
    assert.equal((await digestWith(dir, abs, { mask: false })).correlation.repo, abs);
  });
});

test('matched_files are host-masked', async () => {
  await withDir(async (dir) => {
    const d = await digestWith(dir, '.');
    const c = d.signatures[0].candidates[0];
    assert.deepEqual(c.matched_files, ['srv/<masked:hostname>.log', 'src/app.py', 'etc/<masked:hostname>.conf']);
  });
});

test('--repo path: host-shaped parts are masked and an absolute path outside home shows as <path>/name', async () => {
  await withDir(async (dir) => {
    const outside = path.join(path.parse(os.homedir()).root, 'srv', 'db01.corp.example.com', 'repo');
    assert.equal((await digestWith(dir, outside)).correlation.repo, '<path>/repo');
    const inHome = path.join(os.homedir(), 'db01.corp.example.com', 'repo');
    if (path.relative(process.cwd(), inHome).startsWith('..')) {
      assert.equal((await digestWith(dir, inHome)).correlation.repo, '~/<masked:hostname>/repo');
    }
    assert.equal((await digestWith(dir, path.resolve('db01.corp.example.com'))).correlation.repo, '<masked:hostname>');
    assert.equal((await digestWith(dir, outside, { mask: false })).correlation.repo, outside);
  });
});
