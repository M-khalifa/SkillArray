// Rank candidate git commits for each error signature. Deterministic: only
// `git log` (argument arrays, no shell) and string matching. Design: ../README.md.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { validMs, isoOf } from './formats.mjs';

// Windows starts a bare "git" from the child's working folder unless this process has the variable set.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

class CorrelateError extends Error {}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 5;
const NO_TIME_COMMIT_CAP = 500;
const FIELD = '\x1f';
const IGNORED_FRAME_PARTS = ['/site-packages/', '/dist-packages/', '/node_modules/', '/lib/python'];

function runGit(repo, args) {
  const res = spawnSync('git', ['--no-optional-locks', '-c', 'log.showSignature=false', '-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error) {
    throw new CorrelateError(`cannot run git (${/^E[A-Z]{2,15}$/.test(String(res.error.code)) ? res.error.code : 'failed'})`);
  }
  return res;
}

// Messages name the option, never its value, and never pass git's own stderr through.
function assertGitRepo(repo) {
  const res = runGit(repo, ['rev-parse', '--is-inside-work-tree']);
  if (res.status !== 0 || res.stdout.trim() !== 'true') throw new CorrelateError('the --repo folder is not a git repository');
}

function toIso(ms) {
  return isoOf(ms);
}

const FULL_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// --since: a full ISO time (no zone means UTC), a date (UTC midnight), or else a git ref; returns epoch ms.
function resolveSince(repo, since) {
  if (typeof since !== 'string' || since === '' || since.startsWith('-')) {
    throw new CorrelateError('invalid --since value (empty or starting with -)');
  }
  const iso = FULL_ISO_RE.exec(since);
  if (iso || DATE_ONLY_RE.test(since)) {
    const [y, mo, d, h = 0, mi = 0, sec = 0] = (/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(since) ?? []).slice(1).map(Number);
    const day = new Date(Date.UTC(y, mo - 1, d));
    if (mo < 1 || mo > 12 || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) {
      throw new CorrelateError('--since is not a valid time');
    }
    let text = since.replace(' ', 'T');
    if (!iso) text += 'T00:00:00Z';
    else if (!iso[1]) text += 'Z';
    text = text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const ms = Date.parse(text);
    if (Number.isNaN(ms)) throw new CorrelateError('--since is not a valid time');
    return ms;
  }
  const res = runGit(repo, ['log', '-1', '--format=%ct', since, '--']);
  const secs = Number(res.stdout.trim());
  if (res.status !== 0 || !validMs(secs * 1000) || res.stdout.trim() === '') {
    throw new CorrelateError('--since is neither an ISO time nor a commit in the --repo folder');
  }
  return secs * 1000;
}

function parseCommits(stdout, marker) {
  const commits = [];
  for (const chunk of stdout.split(marker)) {
    if (!chunk.trim()) continue;
    const nl = chunk.indexOf('\n');
    const header = nl === -1 ? chunk : chunk.slice(0, nl);
    const rest = nl === -1 ? '' : chunk.slice(nl + 1);
    const [sha, at, ct, ...subject] = header.split(FIELD);
    if (!sha || !/^[0-9a-f]{7,64}$/.test(sha) || !validMs(Number(at) * 1000) || !validMs(Number(ct) * 1000)) continue;
    const files = rest.split('\n').map((s) => s.trim()).filter(Boolean);
    commits.push({
      sha,
      author_ms: Number(at) * 1000,
      commit_ms: Number(ct) * 1000,
      subject: subject.join(FIELD),
      files,
    });
  }
  return commits;
}

// Commits whose committer time is in [sinceMs, untilMs] (both optional).
function readCommits(repo, { sinceMs = null, untilMs = null } = {}) {
  assertGitRepo(repo);
  const marker = `@@${randomUUID()}@@`;
  const args = ['-c', 'core.quotepath=off', '-c', 'log.showSignature=false', 'log', '--no-merges', '--name-only', `--format=${marker}%H${FIELD}%at${FIELD}%ct${FIELD}%s`];
  if (sinceMs !== null) args.push(`--since=${toIso(sinceMs)}`);
  if (untilMs !== null) args.push(`--until=${toIso(untilMs)}`);
  if (sinceMs === null && untilMs === null) args.push(`-n${NO_TIME_COMMIT_CAP}`);
  args.push('--');
  const res = runGit(repo, args);
  if (res.status !== 0) {
    // An empty repository has no HEAD; that is "no commits", not a failure.
    if (/does not have any commits|unknown revision|bad default revision/i.test(res.stderr)) return [];
    throw new CorrelateError(`git log failed (exit ${Number.isInteger(res.status) ? res.status : 'unknown'})`);
  }
  return parseCommits(res.stdout, marker);
}

function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isWin32Style(p) {
  return /^[A-Za-z]:/.test(p) || p.includes('\\');
}

function segmentSuffix(longer, shorter) {
  return longer === shorter || longer.endsWith(`/${shorter}`);
}

// Case-insensitive only when either path is Windows-style (drive letter or backslash).
function pathsMatch(commitFile, frameFile) {
  let a = normPath(commitFile);
  let b = normPath(frameFile);
  if (!a || !b) return false;
  if (isWin32Style(String(commitFile)) || isWin32Style(String(frameFile))) {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  return segmentSuffix(a, b) || segmentSuffix(b, a);
}

function usableFrameFiles(files) {
  return (files || []).filter((f) => {
    const n = normPath(f);
    if (!n || n.startsWith('<') || n.startsWith('node:')) return false;
    return !IGNORED_FRAME_PARTS.some((part) => n.includes(part));
  });
}

function basename(p) {
  const n = normPath(p);
  return n.slice(n.lastIndexOf('/') + 1);
}

function appearsIn(text, name) {
  if (!name || name.length < 3 || !text) return false;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w.-])${esc}(?![\\w])`).test(text);
}

function toCandidate(commit, reason, files) {
  return {
    sha: commit.sha,
    author_time: toIso(commit.author_ms),
    subject: commit.subject,
    matched_files: files,
    reason,
  };
}

function byRecencyDesc(a, b) {
  return b.commit.commit_ms - a.commit.commit_ms || (a.commit.sha < b.commit.sha ? -1 : 1);
}

function byRecencyAsc(a, b) {
  return a.commit.commit_ms - b.commit.commit_ms || (a.commit.sha < b.commit.sha ? -1 : 1);
}

// Stack match: strong when a frame path has a directory, or a bare name (Foo.java) is unique in the commit; weak otherwise.
function stackMatch(commit, frameFiles) {
  const strong = new Set();
  const weak = new Set();
  for (const ff of frameFiles) {
    const hits = commit.files.filter((cf) => pathsMatch(cf, ff));
    if (hits.length === 0) continue;
    const bare = !normPath(ff).includes('/');
    for (const h of hits) (bare && hits.length > 1 ? weak : strong).add(h);
  }
  if (strong.size) return { files: [...strong], weak: false };
  if (weak.size) return { files: [...weak], weak: true };
  return null;
}

// signature: { source_files, match_text, first_seen_ms }
function rankCandidates(signature, commits, max = MAX_CANDIDATES) {
  const out = [];
  const used = new Set();
  const firstSeenMs = signature.first_seen_ms ?? null;
  const frameFiles = usableFrameFiles(signature.source_files);
  const isBefore = (c) => firstSeenMs === null || c.commit_ms <= firstSeenMs;

  const stackStrong = [];
  const stackWeak = [];
  const message = [];
  for (const commit of commits) {
    const hit = stackMatch(commit, frameFiles);
    if (hit) (hit.weak ? stackWeak : stackStrong).push({ commit, files: hit.files });
    else {
      const files = commit.files.filter((cf) => appearsIn(signature.match_text, basename(cf)));
      if (files.length) message.push({ commit, files });
    }
  }
  const timeOnly = firstSeenMs === null ? [] : commits
    .filter((c) => c.commit_ms <= firstSeenMs && c.commit_ms >= firstSeenMs - DAY_MS)
    .map((commit) => ({ commit, files: [] }));

  const tiers = [['file-in-stack', stackStrong], ['file-in-stack-weak', stackWeak], ['file-in-message', message], ['time-only', timeOnly]];
  for (const after of [false, true]) {
    for (const [reason, entries] of tiers) {
      const group = entries.filter((e) => isBefore(e.commit) !== after && !used.has(e.commit.sha));
      group.sort(after ? byRecencyAsc : byRecencyDesc);
      for (const e of group) {
        if (out.length >= max) return out;
        used.add(e.commit.sha);
        out.push(toCandidate(e.commit, after ? `${reason}-after-first-seen` : reason, e.files));
      }
    }
  }
  return out;
}

function correlate(signatures, { repo, since = null } = {}) {
  if (!repo) throw new CorrelateError('repo is required');
  assertGitRepo(repo);
  const firsts = signatures.map((s) => s.first_seen_ms).filter((v) => typeof v === 'number');
  const lasts = signatures.map((s) => s.last_seen_ms).filter((v) => typeof v === 'number');
  let sinceMs = null;
  let untilMs = null;
  let note = null;
  if (since !== null && since !== undefined) sinceMs = resolveSince(repo, since);
  else if (firsts.length) sinceMs = Math.min(...firsts) - 7 * DAY_MS;
  if (lasts.length) untilMs = Math.max(...lasts);
  // a log time past now plus a day (a wrong clock) ends the window there: git reads a year past 2099 as no date
  const untilCap = Date.now() + DAY_MS;
  if (untilMs !== null && untilMs > untilCap) {
    untilMs = untilCap;
    if (sinceMs !== null && (since === null || since === undefined)) sinceMs = Math.min(sinceMs, untilMs - 7 * DAY_MS);
  }
  if (sinceMs === null && untilMs === null) {
    note = `no timestamps in the logs and no --since: using the latest ${NO_TIME_COMMIT_CAP} commits`;
  }
  const commits = readCommits(repo, { sinceMs, untilMs });
  const candidates = {};
  for (const sig of signatures) candidates[sig.id] = rankCandidates(sig, commits);
  return {
    info: {
      repo,
      since: sinceMs === null ? null : toIso(sinceMs),
      until: untilMs === null ? null : toIso(untilMs),
      commits_considered: commits.length,
      note,
    },
    candidates,
  };
}

export { correlate, readCommits, rankCandidates, resolveSince, pathsMatch, CorrelateError, MAX_CANDIDATES };
