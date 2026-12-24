// Per-run, per-seat Codex permission profile: read the machine, deny the run folder, the peer seat's folders and secrets, no network.
// The file is <codex home>/<name>.config.toml; a seat starts with `codex -p <name> exec ...` instead of --sandbox read-only.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { processStartMs, processStartToken, workerIsLive } from './detach-utils.mjs';
import { comparablePath, isInsidePath, realPath } from './path-utils.mjs';
import { isDriveOrUncPath } from './spawn-utils.mjs';

const RECORD_FILE = 'profile-record.json';
const LOCK_FILE = 'profile-record.lock';
const ROLE = /^[A-Za-z0-9_-]+$/;
const PROFILE_FILE = /^skillarray-[0-9a-f]{12}-[A-Za-z0-9_-]+\.config\.toml$/;

export class ProfileError extends Error {}

// Two Codex CLI seats (with the Codex CLI auditor that follows seat A) are refused on Windows: the sandbox leaves each deny as a shared ACL.
export const SHARED_DENY_ACL = 'the Codex Windows sandbox leaves each profile deny behind as a deny ACL on the folder, shared by every Codex seat, so one seat denying its peer\'s folder locks the peer out of its own folder';
const TWO_CODEX_NEXT = 'give the auditor to Claude with --auditor opus (any Claude model: review-config seats --auditor <claude model>; for Preflight pick a Claude model other than the writer, for example fable or sonnet); this adds anthropic to the recipients, the vendors that may receive any part of the target. Or make seat A a Claude seat (review-config setup), or run on a non-Windows host where Codex seats keep --sandbox read-only';
const codexCli = (seat) => seat?.runtime === 'codex' && seat?.transport === 'cli';

// Why a seat layout cannot run, or null: on Windows two Codex CLI seats lock a Codex CLI auditor out.
// seats is { A, B, auditor } of { runtime, transport }; a missing auditor follows seat A. allowLayout is a test seam, never set by the CLI.
// the same test serves route selection, seat building, start, switch-seat and launch.
export function seatLayoutProblem({ platform = process.platform, seats, preflight = false, allowLayout = false } = {}) {
  if (platform === 'win32' && codexCli(seats?.A) && codexCli(seats?.B) && codexCli(seats?.auditor ?? seats?.A) && (preflight || !allowLayout)) {
    const what = preflight ? 'a Preflight run with two Codex CLI seats' : 'a review with two Codex CLI seats and a Codex CLI auditor';
    return { kind: 'two-codex', message: `${what} is refused on Windows: ${SHARED_DENY_ACL}, so the shared CodexSandboxUsers deny ACEs lock the auditor out of the run's audit folders`, next: TWO_CODEX_NEXT };
  }
  return null;
}

// The run-folder path as the key sees it: real path, case folded on Windows, one separator style.
export function canonicalRunDir(runDir) {
  return comparablePath(runDir);
}

export function runKey(runDir) {
  return createHash('sha256').update(canonicalRunDir(runDir)).digest('hex').slice(0, 12);
}

function checkRole(role) {
  if (typeof role !== 'string' || !ROLE.test(role)) throw new ProfileError(`a profile role is letters, digits, _ and - only, got ${JSON.stringify(role)}`);
}

export function profileName(runDir, role) {
  checkRole(role);
  return `skillarray-${runKey(runDir)}-${role}`;
}

const peerOf = (role) => (role === 'A' ? 'B' : 'A');

// On Windows a rooted path without a drive follows the current drive, so two processes can read it as different folders.
function checkDrive(what, value) {
  if (process.platform === 'win32' && !isDriveOrUncPath(value)) throw new ProfileError(`${what} is ${JSON.stringify(value)}, a path without a drive letter; set it to a full path such as C:\\...`);
}

export function codexHomeFor({ env = process.env, homeDir = os.homedir() } = {}) {
  if (!env.CODEX_HOME) {
    checkDrive('the home folder (USERPROFILE)', homeDir);
    return path.join(homeDir, '.codex');
  }
  if (!path.isAbsolute(env.CODEX_HOME)) throw new ProfileError(`CODEX_HOME is the relative path ${JSON.stringify(env.CODEX_HOME)}, which each seat would resolve from its own working folder; set CODEX_HOME to an absolute path`);
  checkDrive('CODEX_HOME', env.CODEX_HOME);
  return path.resolve(env.CODEX_HOME);
}

// The Claude config folder when CLAUDE_CONFIG_DIR sets one (the default ~/.claude is always denied), else null.
export function claudeConfigDirFor({ env = process.env } = {}) {
  if (!env.CLAUDE_CONFIG_DIR) return null;
  if (!path.isAbsolute(env.CLAUDE_CONFIG_DIR)) throw new ProfileError(`CLAUDE_CONFIG_DIR is the relative path ${JSON.stringify(env.CLAUDE_CONFIG_DIR)}, which each seat would resolve from its own working folder; set CLAUDE_CONFIG_DIR to an absolute path`);
  checkDrive('CLAUDE_CONFIG_DIR', env.CLAUDE_CONFIG_DIR);
  return path.resolve(env.CLAUDE_CONFIG_DIR);
}

const sameText = (a, b, platform = process.platform) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const sameOrNull = (a, b, platform) => (a === null || b === null ? a === b : sameText(a, b, platform));

const DENY_GROUP = 'CodexSandboxUsers';
const DENY_ACE = new RegExp(`${DENY_GROUP}:(?:\\([^)]*\\))*?\\(DENY\\)`, 'i');
const LOCK_STALE_MS = 10 * 60 * 1000;
const LOCK_DEAD_MIN_AGE_MS = 60 * 1000;

// Runs the system icacls with an argv array and no shell: { code, stdout, stderr }, or null when REVIEW_ICACLS=off (tests).
export function systemIcacls(args) {
  if (process.env.REVIEW_ICACLS === 'off') return null;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return r.error ? { code: null, stdout: '', stderr: r.error.message } : { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

async function runIcacls(icacls, args) {
  try {
    return (await icacls(args)) ?? { code: null, stdout: '', stderr: 'icacls is switched off' };
  } catch (err) {
    return { code: null, stdout: '', stderr: err.message };
  }
}

// Whether the path already carries a CodexSandboxUsers deny ACE: true, false (also for a path that does not exist yet), or null when unknown.
async function denyAclState(p, icacls) {
  if (!(await fs.access(p).then(() => true, () => false))) return false;
  const r = await runIcacls(icacls, [p]);
  return r.code === 0 ? DENY_ACE.test(String(r.stdout)) : null;
}

// A TOML literal string cannot hold an apostrophe, so such a path is an escaped basic string; control characters are refused.
function tomlKey(p) {
  const bad = /[\u0000-\u0008\u000A-\u001F\u007F]/.exec(p);
  if (bad) throw new ProfileError(`the path ${JSON.stringify(p)} holds a control character (U+${bad[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}) and cannot be written into a Codex profile`);
  return p.includes("'") ? `"${p.replace(/[\\"]/g, '\\$&')}"` : `'${p}'`;
}

// Every path the profile denies a seat; a home-directory deny reached through a link is denied under both spellings.
export function denyPaths({ runDir, role, preflight = false, codexHome, homeDir, claudeConfigDir = null, platform = process.platform }) {
  checkDrive('the home folder (USERPROFILE)', homeDir);
  const run = realPath(runDir);
  const peer = peerOf(role);
  const spellings = (p) => {
    const real = realPath(p);
    return sameText(path.resolve(p), real, platform) ? [p] : [p, real];
  };
  const all = [
    run,
    `${run}-audit-input`,
    `${run}-audit-dispatch`,
    `${run}-scratch-kept`,
    path.join(`${run}-worktrees`, peer),
    ...(preflight ? [path.join(`${run}-stage`, `seat-${peer}`)] : []),
    ...[path.join(codexHome, 'sessions'), path.join(codexHome, 'auth.json'), path.join(homeDir, '.claude'), ...(claudeConfigDir === null ? [] : [claudeConfigDir]), path.join(homeDir, '.ssh')].flatMap(spellings),
  ];
  const seen = new Set();
  return all.filter((p) => {
    const key = platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The refusals before a profile is written: each named path (target, working folder, packet path) that equals or lies inside a deny of the seat's profile.
export function denyConflicts({ runDir, role, preflight = false, env = process.env, homeDir = os.homedir(), platform = process.platform, paths = [] } = {}) {
  const denies = denyPaths({ runDir, role, preflight, codexHome: codexHomeFor({ env, homeDir }), homeDir, claudeConfigDir: claudeConfigDirFor({ env }), platform });
  const out = [];
  for (const { what, path: p } of paths) {
    if (typeof p !== 'string' || p === '') continue;
    const hit = denies.find((d) => isInsidePath(p, d, { platform }));
    if (hit) out.push(`${what} ${p} equals or lies inside ${hit}, which the Codex profile for seat ${role} denies`);
  }
  return out;
}

// writableWorkspace is only for qualification's positive control; a review seat never gets it.
function profileText({ name, runDir, role, writableWorkspace = false, preflight, codexHome, homeDir, claudeConfigDir = null }) {
  const run = realPath(runDir);
  const denies = denyPaths({ runDir, role, preflight, codexHome, homeDir, claudeConfigDir });
  return [
    `# skillarray profile for run folder ${run.replace(/[\r\n]/g, ' ')}`,
    `default_permissions = "${name}"`,
    '',
    `[permissions.${name}.filesystem]`,
    '":root" = "read"',
    ...(writableWorkspace ? ['":workspace_roots" = "write"'] : []),
    ...denies.map((d) => `${tomlKey(d)} = "deny"`),
    '',
    `[permissions.${name}.network]`,
    'enabled = false',
    '',
  ].join('\n');
}

// True when real differs from resolved only by short (8.3) names of parent folders. The run folder's own name must match:
// the sibling folders ("<run>-worktrees") are named from the spelling given, the denies from the real one.
async function onlyShortParents(resolved, real) {
  const [given, full] = [resolved, real].map((p) => p.split(path.sep));
  if (given.length !== full.length) return false;
  for (let i = 0; i < given.length; i += 1) {
    if (sameText(given[i], full[i], 'win32')) continue;
    if (i === given.length - 1 || !given[i].includes('~') || (await fs.lstat(given.slice(0, i + 1).join(path.sep))).isSymbolicLink()) return false;
  }
  return true;
}

// A run folder that is itself a junction or symlink would get denies for the link target's siblings, not the folders the sequencer uses.
export async function assertPlainRunDir(runDir) {
  const resolved = path.resolve(runDir);
  const info = await fs.lstat(resolved).catch(() => null);
  const real = await fs.realpath(resolved).catch(() => null);
  if (info?.isSymbolicLink() || (real !== null && !sameText(real, resolved, 'win32') && !(await onlyShortParents(resolved, real)))) {
    throw new ProfileError(`the run folder ${resolved} is itself a junction or symlink${real ? ` (to ${real})` : ''}; use the real folder as --run-dir and start again; no profile file was written`);
  }
}

const recordPath = (runDir) => path.join(runDir, RECORD_FILE);

async function readRecord(runDir) {
  try {
    return JSON.parse(await fs.readFile(recordPath(runDir), 'utf8'));
  } catch {
    return null;
  }
}

const readText = (file) => fs.readFile(file, 'utf8').catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)));

// A role's recorded profile: the per-role home and file when the record has them, else the one home an older record holds for every role.
function entryOf(record, role) {
  const name = record?.profiles?.[role];
  if (typeof name !== 'string' || name === '') return null;
  const own = record.entries?.[role];
  const home = typeof own?.codexHome === 'string' && own.codexHome ? own.codexHome : typeof record.codexHome === 'string' && record.codexHome ? record.codexHome : null;
  const claudeConfigDir = typeof own?.claudeConfigDir === 'string' && own.claudeConfigDir ? own.claudeConfigDir : null;
  if (home === null) return { name, codexHome: null, claudeConfigDir, file: null, denyAcl: [] };
  const canonical = path.join(home, `${name}.config.toml`);
  const given = typeof own?.file === 'string' && own.file ? own.file : canonical;
  const denyAcl = (Array.isArray(own?.denyAcl) ? own.denyAcl : []).filter((d) => typeof d?.path === 'string' && d.path !== '').map((d) => ({ path: d.path, preExisting: typeof d.preExisting === 'boolean' ? d.preExisting : null }));
  return { name, codexHome: home, claudeConfigDir, file: sameText(given, canonical) ? given : null, denyAcl };
}

// A damaged entry keeps its recorded file text, so a rewrite of the record never turns it into the canonical path.
const entriesOf = (record) => Object.fromEntries(Object.keys(record?.profiles ?? {}).map((role) => {
  const e = entryOf(record, role);
  return [role, e?.codexHome && e.file === null ? { ...e, file: record.entries?.[role]?.file ?? null } : e];
}).filter(([, e]) => e?.codexHome));

function recordWith(record, { runDir, role, name, codexHome, claudeConfigDir, file, denyAcl }) {
  const entries = Object.fromEntries(Object.entries({ ...entriesOf(record), [role]: { name, codexHome, claudeConfigDir, file, denyAcl } })
    .map(([r, { claudeConfigDir: dir, ...rest }]) => [r, dir === null ? rest : { ...rest, claudeConfigDir: dir }]));
  return { codexHome, runDir: realPath(runDir), profiles: { ...(record.profiles ?? {}), [role]: name }, entries };
}

// The line of a top-level sandbox_mode key (before the first table, outside strings and arrays), or null.
function sandboxModeLine(text) {
  const token = /\\.|"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|#|[[\]]/g;
  let multi = null;
  let depth = 0;
  for (const [i, line] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    if (multi === null && depth === 0) {
      if (/^\s*\[/.test(line)) return null;
      if (/^\s*(?:sandbox_mode|"sandbox_mode"|'sandbox_mode')\s*=/.test(line)) return i + 1;
    }
    for (let at = 0; at < line.length;) {
      if (multi !== null) {
        const end = line.indexOf(multi, at);
        if (end < 0) break;
        at = end + 3;
        multi = null;
        continue;
      }
      token.lastIndex = at;
      const m = token.exec(line);
      if (m === null || m[0] === '#') break;
      at = token.lastIndex;
      if (m[0] === '"""' || m[0] === "'''") multi = m[0];
      else if (m[0] === '[') depth += 1;
      else if (m[0] === ']') depth -= 1;
    }
  }
  return null;
}

// Why a profile seat cannot start (a Codex home or project config sets sandbox_mode, which may override the profile), else null.
export async function legacySandboxProblem({ env = process.env, homeDir = os.homedir(), cwd }) {
  const start = path.resolve(cwd);
  const chain = [];
  let inRepo = false;
  for (let at = start; !inRepo; at = path.dirname(at)) {
    chain.push(at);
    inRepo = await fs.access(path.join(at, '.git')).then(() => true, () => false);
    if (path.dirname(at) === at) break;
  }
  const files = [path.join(codexHomeFor({ env, homeDir }), 'config.toml'), ...(inRepo ? chain : [start]).map((dir) => path.join(dir, '.codex', 'config.toml'))];
  for (const file of files) {
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
      return `${file} cannot be read (${err.code ?? err.message}), so the permission profile cannot be guaranteed; no seat was started`;
    }
    const line = sandboxModeLine(text);
    if (line !== null) return `${file} line ${line} sets sandbox_mode, so the permission profile cannot be guaranteed (the legacy setting may override it); remove that line or use a Codex home without it. No seat was started`;
  }
  return null;
}

let ownStart = null;
const ownProcessStart = () => (ownStart ??= { startedAt: new Date((process.platform === 'win32' ? processStartMs(process.pid) : null) ?? Date.now() - process.uptime() * 1000).toISOString(), startToken: processStartToken(process.pid) });

// A lock whose process is gone and that is older than a minute, or an unreadable one older than ten minutes, is removed; true when the caller should try again.
async function breakStaleLock(lock) {
  let raw;
  let mtimeMs;
  try {
    raw = await fs.readFile(lock, 'utf8');
    mtimeMs = (await fs.stat(lock)).mtimeMs;
  } catch (err) {
    return err.code === 'ENOENT';
  }
  let pid = null;
  let owner = null;
  try {
    owner = JSON.parse(raw);
    if (Number.isInteger(owner?.pid) && owner.pid > 0) pid = owner.pid;
  } catch {
    // an unreadable lock is judged by its age
  }
  const age = Date.now() - mtimeMs;
  if (pid !== null ? workerIsLive(pid, owner.startedAt, { recordedToken: owner.startToken }) || age <= LOCK_DEAD_MIN_AGE_MS : age <= LOCK_STALE_MS) return false;
  try {
    await fs.rm(lock, { force: true });
  } catch {
    return false;
  }
  process.stderr.write(`removed the stale lock ${lock} (${pid !== null ? `process ${pid} is not running` : 'unreadable and older than 10 minutes'})\n`);
  return true;
}

// A run-level lock around every change to the profile files and the record; the holder removes it when done.
async function withRunLock(runDir, fn) {
  const lock = path.join(runDir, LOCK_FILE);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.writeFile(lock, `${JSON.stringify({ pid: process.pid, ...ownProcessStart(), at: new Date().toISOString() })}\n`, { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code === 'ENOENT') return fn();
      if (err.code !== 'EEXIST') throw err;
      if (attempt === 0 && (await breakStaleLock(lock))) continue;
      throw new ProfileError(`${lock} exists: another command is preparing or removing this run's Codex profiles; wait for it and rerun, or delete the file when no review-run is working on this run`);
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lock, { force: true }).catch(() => {});
  }
}

// Per deny path of the seat's profile: whether it carried the deny ACE before this run; a path another seat of this run already recorded keeps that answer.
async function denyAclStates({ runDir, role, preflight, codexHome, homeDir, claudeConfigDir, record, icacls }) {
  const known = new Map();
  for (const e of Object.values(entriesOf(record))) for (const d of e.denyAcl ?? []) known.set(d.path.toLowerCase(), d.preExisting);
  const out = [];
  for (const p of denyPaths({ runDir, role, preflight, codexHome, homeDir, claudeConfigDir, platform: 'win32' })) {
    out.push({ path: p, preExisting: known.has(p.toLowerCase()) ? known.get(p.toLowerCase()) : await denyAclState(p, icacls) });
  }
  return out;
}

// The profile file is created exclusively. An existing file is reused only when the run's record names it and its content is
// what would be written now; any other existing file is not ours and is refused untouched.
// The record is written before the file: a kill between the two leaves a record that cleanup follows (removal tolerates a
// missing file), never a profile file no record names. `created` tells the caller whether this call made the file.
async function writeOne({ runDir, role, writableWorkspace = false, preflight = false, platform = process.platform, env = process.env, homeDir = os.homedir(), writeFile = fs.writeFile, icacls = systemIcacls } = {}) {
  if (platform !== 'win32') throw new ProfileError('a Codex permission profile is generated on Windows only; on this platform a Codex seat keeps --sandbox read-only');
  const name = profileName(runDir, role);
  const codexHome = codexHomeFor({ env, homeDir });
  const claudeConfigDir = claudeConfigDirFor({ env });
  const text = profileText({ name, runDir, role, writableWorkspace, preflight, codexHome, homeDir, claudeConfigDir });
  const file = path.join(codexHome, `${name}.config.toml`);
  await fs.mkdir(codexHome, { recursive: true });
  const rawBefore = await readText(recordPath(runDir));
  const record = (await readRecord(runDir)) ?? {};
  const other = Object.values(entriesOf(record)).find((e) => !sameText(e.codexHome, codexHome, platform));
  if (other) throw new ProfileError(`this run's profiles were written for the Codex home ${other.codexHome} but the current Codex home is ${codexHome}; set CODEX_HOME back to the first, or run review-run cleanup and start a new run`);
  const otherClaude = Object.values(entriesOf(record)).find((e) => !sameOrNull(e.claudeConfigDir, claudeConfigDir, platform));
  if (otherClaude) throw new ProfileError(`this run's profiles were written with CLAUDE_CONFIG_DIR ${otherClaude.claudeConfigDir ?? '(unset)'} but it is now ${claudeConfigDir ?? '(unset)'}; set CLAUDE_CONFIG_DIR back to the first, or run review-run cleanup and start a new run`);
  const existing = await readText(file);
  if (existing !== null) {
    if (record.profiles?.[role] !== name) throw new ProfileError(`the profile file ${file} already exists and this run's record does not name it; it was left untouched (delete it if it is a leftover, then rerun)`);
    if (existing !== text) throw new ProfileError(`the profile file ${file} already exists and its content changed since this run wrote it; it was left untouched (delete it, then rerun)`);
    return { name, file, created: false };
  }
  const denyAcl = await denyAclStates({ runDir, role, preflight, codexHome, homeDir, claudeConfigDir, record, icacls });
  await fs.writeFile(recordPath(runDir), `${JSON.stringify(recordWith(record, { runDir, role, name, codexHome, claudeConfigDir, file, denyAcl }), null, 2)}\n`, 'utf8');
  try {
    await writeFile(file, text, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (err?.code === 'EEXIST') {
      if (rawBefore === null) await fs.rm(recordPath(runDir), { force: true });
      else await fs.writeFile(recordPath(runDir), rawBefore, 'utf8');
      throw new ProfileError(`the profile file ${file} appeared while it was being written; it was left untouched`);
    }
    await fs.rm(file, { force: true }).catch(() => {});
    throw err;
  }
  return { name, file, created: true };
}

export async function writeProfile(options = {}) {
  if ((options.platform ?? process.platform) !== 'win32') return writeOne(options);
  await assertPlainRunDir(options.runDir);
  return withRunLock(options.runDir, () => writeOne(options));
}

// Both seats' profiles or none: a failed write removes the files this call created and puts the record back as it was.
export async function writeProfiles({ runDir, seats, ...rest }) {
  if ((rest.platform ?? process.platform) === 'win32') await assertPlainRunDir(runDir);
  return withRunLock(runDir, async () => {
    const before = await readText(recordPath(runDir));
    const written = [];
    try {
      for (const seat of seats) {
        written.push(await writeOne({ runDir, ...rest, ...seat }));
      }
      return written;
    } catch (err) {
      for (const made of written) if (made.created) await removeFile(made.file);
      if (before === null) await removeFile(recordPath(runDir));
      else await fs.writeFile(recordPath(runDir), before, 'utf8');
      throw err;
    }
  });
}

async function removeFile(file) {
  await fs.rm(file, { force: true });
}

// Whether the seat's profile file is on disk (the record can name a profile whose write was cut short).
export async function profileFileExists({ runDir, role, env = process.env, homeDir = os.homedir() } = {}) {
  const entry = entryOf(await readRecord(runDir), role);
  const file = entry?.file ?? path.join(codexHomeFor({ env, homeDir }), `${profileName(runDir, role)}.config.toml`);
  return fs.access(file).then(() => true, () => false);
}

// Why the Codex home now in effect is not the one the run's profiles were written for, or null (also null when no record names a profile).
// A seat is launched with the current CODEX_HOME, so a different one would run it under another home's profile or none.
export async function profileHomeProblem({ runDir, role = null, env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const record = await readRecord(runDir);
  if (record === null) return null;
  const current = codexHomeFor({ env, homeDir });
  const currentClaude = claudeConfigDirFor({ env });
  for (const [r, entry] of Object.entries(entriesOf(record))) {
    if (role !== null && r !== role) continue;
    if (!sameText(entry.codexHome, current, platform)) return `this run's profile for seat ${r} is in the Codex home ${entry.codexHome} but the Codex home now in effect is ${current} (CODEX_HOME); set CODEX_HOME as it was when the run started`;
    if (!sameOrNull(entry.claudeConfigDir, currentClaude, platform)) return `this run's profile for seat ${r} was written with CLAUDE_CONFIG_DIR ${entry.claudeConfigDir ?? '(unset)'} but it is now ${currentClaude ?? '(unset)'}; set CLAUDE_CONFIG_DIR as it was when the run started`;
  }
  return null;
}

// Why a resumed seat cannot run under its profile, or null when the record names it and the file on disk is what would be written now.
// Read-only: a missing or changed profile is never regenerated for a resume.
export async function profileProblem({ runDir, role, preflight = false, homeDir = os.homedir() } = {}) {
  const name = profileName(runDir, role);
  const record = await readRecord(runDir);
  if (record === null) return `${RECORD_FILE} in the run folder is missing or not valid JSON`;
  if (record.profiles?.[role] !== name) return `${RECORD_FILE} does not name the profile ${name}`;
  const entry = entryOf(record, role);
  if (entry.codexHome === null) return `${RECORD_FILE} names no Codex home`;
  if (entry.file === null) return `${RECORD_FILE} names a profile file for seat ${role} that is not <Codex home>/${name}.config.toml`;
  const { file } = entry;
  let text;
  try {
    text = await readText(file);
  } catch (err) {
    return `the profile file ${file} cannot be read (${err.code ?? err.message})`;
  }
  if (text === null) return `the profile file ${file} is missing`;
  if (text !== profileText({ name, runDir, role, preflight, codexHome: entry.codexHome, homeDir, claudeConfigDir: entry.claudeConfigDir })) return `the profile file ${file} is not what this run wrote (it changed)`;
  return null;
}

// The record is read for removal: a missing one is null, an unreadable one stops the removal with everything left in place.
async function readRecordStrict(runDir) {
  let raw;
  try {
    raw = await fs.readFile(recordPath(runDir), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new ProfileError(`${RECORD_FILE} in the run folder is unreadable (${err.code ?? err.message}); it and the profile files were left in place`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // reported below
  }
  throw new ProfileError(`${RECORD_FILE} in the run folder is unreadable (not valid JSON); it and the profile files were left in place`);
}

// An entry is this run's when its name is this folder's, the record was written for this folder, or that folder is gone (a moved run).
async function ownsEntry(record, entry, role, runDir) {
  if (entry.name === profileName(runDir, role)) return true;
  const stored = typeof record.runDir === 'string' && record.runDir !== '' ? record.runDir : null;
  if (stored === null) return false;
  if (sameText(canonicalRunDir(stored), canonicalRunDir(runDir))) return true;
  return fs.access(stored).then(() => false, () => true);
}

// A file is removed only when the run's record names it (by the path the record holds) and it is a profile file of this tool.
// Returns { role, file, problem } when a named file could not be removed.
async function removeNamed(record, role, runDir) {
  const entry = entryOf(record, role);
  if (entry === null) return null;
  if (entry.file === null || !PROFILE_FILE.test(path.basename(entry.file))) return { role, file: entry.file ?? '(none)', problem: 'the record names this profile but holds no usable Codex home or file path for it' };
  if (!(await ownsEntry(record, entry, role, runDir))) return { role, file: entry.file, problem: `the record was written for another run folder (${record.runDir ?? 'unknown'}) that still exists, so the file may be that run's` };
  try {
    await removeFile(entry.file);
  } catch (err) {
    return { role, file: entry.file, problem: err.code ?? err.message };
  }
  return null;
}

// One seat's file only; the record stays for the other seat.
export async function removeProfile({ runDir, role } = {}) {
  const record = await readRecordStrict(runDir);
  const failed = record === null ? null : await removeNamed(record, role, runDir);
  if (failed) throw new ProfileError(`the profile file ${failed.file} was not removed (${failed.problem}); the record still names it`);
}

// True for the run folder, a path inside it, or a path inside a sibling folder named <run folder name>-<suffix>.
export function runOwnedPath(p, runDir, platform = process.platform) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return false;
  const fold = (s) => (platform === 'win32' ? s.toLowerCase() : s);
  const target = fold(path.resolve(p));
  return [...new Set([path.resolve(runDir), realPath(runDir)])].some((run) => {
    const rel = path.relative(fold(path.dirname(run)), target);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const [first] = rel.split(path.sep);
    const base = fold(path.basename(run));
    return first === base || first.startsWith(`${base}-`);
  });
}

// Removes the CodexSandboxUsers deny ACE from each run-owned path this run's record says had none before the run (ACL saved first);
// a shared path, one that had an ACE, or one whose state is unknown is kept; a run path that no longer exists has no line.
// A failure is reported in a line and flagged, never thrown. Returns { lines, failed, failedPaths } (failedPaths: lower-cased).
async function removeDenyAcls({ runDir, record, roles, platform, icacls }) {
  if (platform !== 'win32') return { lines: [], failed: false, failedPaths: [] };
  const realRun = realPath(runDir);
  const failedPaths = [];
  const byPath = new Map();
  for (const role of roles) {
    const entry = entryOf(record, role);
    if (entry === null || !(await ownsEntry(record, entry, role, runDir))) continue;
    for (const d of entry.denyAcl) {
      const key = d.path.toLowerCase();
      if (!byPath.has(key)) byPath.set(key, { path: d.path, states: [] });
      byPath.get(key).states.push(d.preExisting);
    }
  }
  const lines = [];
  let failed = false;
  let n = 0;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const { path: p, states } of byPath.values()) {
    const label = `Codex deny ACL ${p}`;
    if (!runOwnedPath(p, runDir, platform) || !runOwnedPath(realPath(p), realRun, platform)) lines.push(`${label}: kept (shared folder; remove by hand if no Codex run is active)`);
    else if (states.includes(true)) lines.push(`${label}: kept (existed before this run)`);
    else if (states.some((s) => s !== false)) lines.push(`${label}: kept (unknown before this run)`);
    else if (await fs.access(p).then(() => true, () => false)) {
      let backup;
      do {
        n += 1;
        backup = path.join(runDir, `acl-backup-${stamp}-${n}.acl`);
      } while (await fs.access(backup).then(() => true, () => false));
      const saved = await runIcacls(icacls, [p, '/save', backup]);
      if (saved.code !== 0) {
        failed = true;
        failedPaths.push(p.toLowerCase());
        lines.push(`${label}: failed (could not save the ACL first: ${String(saved.stderr || saved.stdout).trim()}); the ACE was left in place`);
        continue;
      }
      const removed = await runIcacls(icacls, [p, '/remove:d', DENY_GROUP]);
      if (removed.code !== 0) {
        failed = true;
        failedPaths.push(p.toLowerCase());
      }
      lines.push(removed.code === 0 ? `${label}: removed (ACL saved to ${backup})` : `${label}: failed (${String(removed.stderr || removed.stdout).trim()})`);
    }
  }
  return { lines, failed, failedPaths };
}

// Every seat's file the record names, then the record: a killed run is cleaned by running this again.
// A file that cannot be removed stays named in the record, and so does each deny path whose ACL save or removal failed, so a rerun finds them.
// Returns { lines, failed }: one line per deny path the run's own record names (Windows only); failed is true when an ACL save or removal failed.
export async function removeProfiles({ runDir, roles = ['A', 'B'], platform = process.platform, icacls = systemIcacls } = {}) {
  return withRunLock(runDir, async () => {
    const record = (await readRecordStrict(runDir)) ?? {};
    const { lines, failed: aclFailed, failedPaths } = await removeDenyAcls({ runDir, record, roles, platform, icacls });
    const failed = [];
    for (const role of roles) {
      const one = await removeNamed(record, role, runDir);
      if (one) failed.push(one);
    }
    const aclRoles = new Set(roles.filter((role) => (entryOf(record, role)?.denyAcl ?? []).some((d) => failedPaths.includes(d.path.toLowerCase()))));
    if (failed.length === 0 && aclRoles.size === 0) {
      await removeFile(recordPath(runDir));
      return { lines, failed: aclFailed };
    }
    const fileRoles = new Set(failed.map((f) => f.role));
    const keep = new Set([...fileRoles, ...aclRoles]);
    const kept = Object.fromEntries(Object.entries(record.profiles ?? {}).filter(([role]) => keep.has(role)));
    const entries = Object.fromEntries(Object.entries(record.entries ?? {}).filter(([role]) => keep.has(role)).map(([role, e]) => [role, fileRoles.has(role) ? e : { ...e, denyAcl: (e.denyAcl ?? []).filter((d) => failedPaths.includes(String(d?.path).toLowerCase())) }]));
    await fs.writeFile(recordPath(runDir), `${JSON.stringify({ ...record, profiles: kept, entries }, null, 2)}\n`, 'utf8');
    if (failed.length === 0) return { lines, failed: aclFailed };
    throw new ProfileError(`the Codex profile file(s) ${failed.map((f) => `${f.file} (${f.problem})`).join(', ')} were not removed; ${RECORD_FILE} still names them, so run cleanup again once they can be removed${lines.length > 0 ? `; ${lines.join('; ')}` : ''}`);
  });
}
