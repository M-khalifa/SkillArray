// A log time far in the future must not move the git window past every commit; the digest warns about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildDigest } from '../digest.mjs';
import { digestOfText } from './_helpers.mjs';

function git(repo, args, date) {
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

// git reads an --until past 2099 as a date early in the current year, so the commit and the log line are recent.
const isoAgo = (h) => new Date(Date.now() - h * 3600000).toISOString().slice(0, 19);

async function withRepo(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
  try {
    const at = `${isoAgo(3)}Z`;
    git(dir, ['init', '-q', '-b', 'main'], at);
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'billing.py'), 'x\n');
    git(dir, ['add', '-A'], at);
    git(dir, ['commit', '-q', '-m', 'change'], at);
    const log = path.join(dir, 'app.log');
    await fs.writeFile(log, [
      `${isoAgo(1).replace('T', ' ')} ERROR charge failed`,
      '2100-01-01 00:00:00 ERROR disk full',
    ].join('\n'));
    return await fn(dir, log);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('a log line dated 2100 does not empty the git window', async () => {
  await withRepo(async (dir, log) => {
    const d = await buildDigest([log], { repo: dir, year: 2025 });
    assert.equal(d.correlation.commits_considered, 1, JSON.stringify(d.correlation));
    assert.ok(Date.parse(d.correlation.until) <= Date.now() + 2 * 86400000, d.correlation.until);
    const charge = d.signatures.find((s) => s.message.includes('charge'));
    assert.equal(charge.candidates.length, 1);
    assert.ok(d.warnings.some((w) => w.type === 'future-time'), JSON.stringify(d.warnings));
    assert.equal(d.privacy.suppressed.invalid_fields, 0);
  });
});

test('log times in the future are warned about without --repo; past times are not', async () => {
  const future = await digestOfText(['2025-03-10 10:00:00 ERROR charge failed', '3000-01-01 00:00:00 ERROR disk full'].join('\n'));
  const w = future.warnings.find((x) => x.type === 'future-time');
  assert.ok(w, JSON.stringify(future.warnings));
  assert.equal(w.signatures, 1);
  const past = await digestOfText('2025-03-10 10:00:00 ERROR charge failed');
  assert.ok(!past.warnings.some((x) => x.type === 'future-time'));
});

test('the future-time text mentions the git window only with --repo', async () => {
  const { renderMarkdown } = await import('../digest.mjs');
  const noRepo = await digestOfText(['2025-03-10 10:00:00 ERROR charge failed', '3000-01-01 00:00:00 ERROR disk full'].join('\n'));
  const mdNo = renderMarkdown(noRepo);
  assert.ok(mdNo.includes('future-time'), mdNo);
  assert.ok(!/git window/.test(mdNo) && !/git window/.test(JSON.stringify(noRepo.warnings)), mdNo);
  await withRepo(async (dir, log) => {
    const d = await buildDigest([log], { repo: dir, year: 2025 });
    assert.ok(/git window/.test(renderMarkdown(d)));
  });
});

test('the future-time JSON warning flags the git window only with --repo', async () => {
  const noRepo = await digestOfText(['2025-03-10 10:00:00 ERROR charge failed', '3000-01-01 00:00:00 ERROR disk full'].join('\n'));
  assert.equal(noRepo.warnings.find((x) => x.type === 'future-time').git_window, false);
  await withRepo(async (dir, log) => {
    const d = await buildDigest([log], { repo: dir, year: 2025 });
    assert.equal(d.warnings.find((x) => x.type === 'future-time').git_window, true);
  });
});
