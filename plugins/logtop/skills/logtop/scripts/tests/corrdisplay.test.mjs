import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanLogs, finalizeDigest, renderMarkdown } from '../digest.mjs';
import { withDir } from './_helpers.mjs';

async function digestWith(dir, repo) {
  const f = path.join(dir, 'a.log');
  await fs.writeFile(f, '2025-03-10 10:00:00 ERROR boom\n');
  const raw = await scanLogs([f], { year: 2025 });
  const id = raw.signatures[0].id;
  const correlation = {
    info: { repo, since: null, until: null, commits_considered: 1, note: null },
    candidates: { [id]: [{ sha: 'a'.repeat(40), author_time: '2025-03-10T00:00:00.000Z', subject: 'fix db01.corp.example.com', matched_files: ['srv/db01.corp.example.com.log', 'src/app.py', 'etc/db01.corp.example.com.conf'], reason: 'time-only' }] },
  };
  return finalizeDigest(raw, correlation);
}

test('the repo path is not in the digest', async () => {
  await withDir(async (dir) => {
    const repo = path.join(os.homedir(), 'db01.corp.example.com', 'repo');
    const d = await digestWith(dir, repo);
    assert.equal('repo' in d.correlation, false);
    const all = `${JSON.stringify(d)}\n${renderMarkdown(d)}`;
    assert.equal(all.includes('db01'), false);
    assert.equal(all.includes(os.homedir()), false);
  });
});

test('candidates carry sha, time, reason and a matched-file count; no file names and no commit subject', async () => {
  await withDir(async (dir) => {
    const c = (await digestWith(dir, '.')).signatures[0].candidates[0];
    assert.deepEqual(Object.keys(c).sort(), ['author_time', 'matched_files', 'reason', 'sha']);
    assert.equal(c.matched_files, 3);
  });
});
