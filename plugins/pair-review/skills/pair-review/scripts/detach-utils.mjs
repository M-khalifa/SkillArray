import { appendFileSync, readFileSync, promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { buildChildEnv } from './env-filter.mjs';
import { completedRunRefusal, preserveEarlierResult, processTable, psBinary, stopMarkedProcesses, treeGroups } from './spawn-utils.mjs';

export const DEFAULT_MAX_WAIT_S = 540;
export const START_TOLERANCE_MS = 10000;
const VERIFIED_FOR_MS = 30000;
const verifiedAt = new Map();

// The process state, the first field after the last ")" of /proc/<pid>/stat; null when the text has none.
export function stateFromProcStat(text) {
  const raw = String(text ?? '');
  const close = raw.lastIndexOf(')');
  return close < 0 ? null : (raw.slice(close + 1).trim().split(/\s+/)[0] || null);
}

// A zombie (state Z or X on Linux) still answers kill(pid, 0) until its parent reaps it; in a container whose
// PID 1 never reaps, a killed worker stays one forever, so it does not count as existing.
export function processExists(pid, { kill = (p, sig) => process.kill(p, sig), platform = process.platform, readStat = (p) => readFileSync(`/proc/${p}/stat`, 'utf8') } = {}) {
  try {
    kill(pid, 0);
  } catch (err) {
    if (err.code !== 'EPERM') return false;
  }
  if (platform === 'linux') {
    let state = null;
    try { state = stateFromProcStat(readStat(pid)); } catch { /* no /proc entry: keep the kill(0) answer */ }
    if (state === 'Z' || state === 'X') return false;
  }
  return true;
}

// Start time of a live process in ms since the epoch, or null when the OS cannot say.
export function processStartMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    const powershell = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const ps = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`;
    const res = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const ms = res.status === 0 ? Date.parse((res.stdout || '').trim()) : NaN;
    return Number.isNaN(ms) ? null : ms;
  }
  const res = spawnSync(psBinary(), ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true, env: { ...process.env, LC_ALL: 'C' }, timeout: 20000 });
  const m = res.status === 0 ? /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(res.stdout || '') : null;
  if (!m) return null;
  const seconds = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
  return Date.now() - seconds * 1000;
}

// Field 22 of /proc/<pid>/stat (start time in clock ticks since boot), read after the last ")" because the
// command name in field 2 may hold spaces and parentheses. Null when the text has no such field.
export function startTokenFromProcStat(text) {
  const raw = String(text ?? '');
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  return /^[0-9]+$/.test(fields[19] ?? '') ? `ticks:${fields[19]}` : null;
}

// A start marker the OS stores itself, so a later change of the wall clock cannot move it: clock ticks since boot
// on Linux, ps's recorded start on other POSIX systems. Null on Windows (which reads the stored StartTime) and
// whenever the OS reports nothing; callers then fall back to the wall-clock comparison.
export function processStartToken(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === 'win32') return null;
  if (process.platform === 'linux') {
    try {
      return startTokenFromProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return null;
    }
  }
  // TZ=UTC: lstart is local time text, so a reader in another time zone would see a different start token.
  const res = spawnSync(psBinary(), ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 20000 });
  const text = res.status === 0 ? (res.stdout || '').trim() : '';
  return text ? `lstart:${text}` : null;
}

function taskkillTree(pid) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return spawnSync(exe, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 20000 }).status === 0;
}

// Children of a Windows pid as { pid, startMs }, or null when they could not be listed; they keep it as their parent id after it exits.
function windowsChildren(pid) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ps = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))" }`;
  const res = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (res.status !== 0) return null;
  return (res.stdout || '').split(/\r?\n/).map((l) => /^(\d+) (\S+)$/.exec(l.trim())).filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), startMs: Date.parse(m[2]) })).filter((c) => !Number.isNaN(c.startMs));
}

// A detached worker that dies by SIGKILL (or taskkill /F) cannot stop the seat CLI it started: that CLI keeps going,
// beside whatever dispatches the seat again. The dispatchers record the child's pid, start token and start time in
// result.json; this stops that process tree, but only while the pid is still the process that was recorded (a reused
// pid has a different start token, or on Windows, which has no token, a start time outside the worker tolerance).
export function stopRecordedChild(rec, { kill = (pid, sig) => process.kill(pid, sig), readToken = processStartToken, readStart = processStartMs, killTree = taskkillTree, readChildren = windowsChildren, exists = processExists, readTable = processTable, markedStop = stopMarkedProcesses, platform = process.platform, outcome = {} } = {}) {
  const pid = rec?.childPid;
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (platform === 'win32') {
    const recorded = Date.parse(rec.childStartedAt ?? '');
    if (Number.isNaN(recorded)) return false;
    if (exists(pid)) {
      const start = readStart(pid);
      // A start time that cannot be read (a protected process holding a reused pid) leaves the identity unknown, not failed.
      if (start == null) {
        outcome.unknown = true;
        return false;
      }
      if (Math.abs(start - recorded) > START_TOLERANCE_MS) return false;
      const killed = killTree(pid);
      if (!killed) outcome.failed = true;
      return killed;
    }
    // The cmd.exe shell spawnCli runs the CLI under can end with the worker while the CLI keeps running. Its children are
    // found by the old parent id, and only those started soon after the recorded start (a reused pid's children start later).
    const children = readChildren(pid);
    if (children == null) {
      outcome.failed = true;
      return false;
    }
    const orphans = children.filter((c) => c.startMs >= recorded - START_TOLERANCE_MS && c.startMs <= recorded + START_TOLERANCE_MS);
    const killed = orphans.map((c) => killTree(c.pid));
    if (killed.includes(false)) outcome.failed = true;
    return killed.some(Boolean);
  }
  // Linux and macOS: what the CLI left anywhere carries its run id, unique to that CLI run, so it is stopped whoever holds the pid.
  const marked = rec.childRunId ? markedStop(rec.childRunId, { platform, kill }) : [];
  // Identity from the start token, which a zombie still has: another token means another process holds the pid. No
  // token means nothing is signalled: a live pid is unproven, and once a gone pid's group empties its id can be handed
  // to an unrelated group, which nothing left can tell apart. Tool commands the dead CLI left in its group stay running,
  // except where the run id above found them (Linux and macOS).
  const token = rec.childStartToken ? readToken(pid) : null;
  if (token == null && !marked.includes(pid) && exists(pid)) outcome.unknown = true;
  if (token == null || token !== rec.childStartToken) return marked.length > 0;
  const table = readTable();
  const groups = [...new Set([pid, ...(table ? treeGroups(pid, table) : [])])];
  let stopped = false;
  for (const g of groups) {
    try { kill(-g, 'SIGKILL'); stopped = true; } catch (err) { if (err?.code !== 'ESRCH') outcome.failed = true; }
  }
  return stopped || marked.length > 0;
}

// Whether the recorded worker is still that process: the recorded start token, or where none can be read, the recorded start time.
export function recordedWorkerProven(rec, { readToken = processStartToken, readStart = processStartMs, exists = processExists } = {}) {
  const pid = rec?.workerPid;
  if (!Number.isInteger(pid) || pid <= 1 || !exists(pid)) return false;
  const token = rec.workerStartToken ? readToken(pid) : null;
  if (token != null) return token === rec.workerStartToken;
  const recorded = Date.parse(rec.workerStartedAt ?? '');
  const start = Number.isNaN(recorded) ? null : readStart(pid);
  return start != null && Math.abs(start - recorded) <= START_TOLERANCE_MS;
}

// Whether the recorded seat CLI child may still be that process: false only when the start token or start time proves another process holds the pid.
export function recordedChildMayRun(rec, { readToken = processStartToken, readStart = processStartMs, exists = processExists } = {}) {
  const pid = rec?.childPid;
  if (!Number.isInteger(pid) || pid <= 1 || !exists(pid)) return false;
  const token = rec.childStartToken ? readToken(pid) : null;
  if (token != null) return token === rec.childStartToken;
  const recorded = Date.parse(rec.childStartedAt ?? '');
  const start = Number.isNaN(recorded) ? null : readStart(pid);
  return start == null || Math.abs(start - recorded) <= START_TOLERANCE_MS;
}

// A seat's detached worker still alive (it may not have started the seat CLI yet) is killed with its process tree while proven.
export function stopRecordedWorker(rec, { kill = (pid, sig) => process.kill(pid, sig), readToken = processStartToken, readStart = processStartMs, killTree = taskkillTree, exists = processExists, platform = process.platform } = {}) {
  if (!recordedWorkerProven(rec, { readToken, readStart, exists })) return false;
  const pid = rec.workerPid;
  if (platform === 'win32') return killTree(pid);
  // The worker leads its own process group (it is spawned detached).
  try { kill(-pid, 'SIGKILL'); return true; } catch {
    try { kill(pid, 'SIGKILL'); return true; } catch { return false; }
  }
}

// A pid counts as the recorded worker only while it exists and, when a worker start time was recorded and
// the OS can report the process start time, the two agree. A reused pid started later, so it fails the match.
// A recorded start token, when the OS can read one for the pid, decides on its own and ignores the wall clock.
export function workerIsLive(pid, recordedStart, { readStart = processStartMs, readToken = processStartToken, recordedToken = null, now = Date.now(), toleranceMs = START_TOLERANCE_MS } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !processExists(pid)) return false;
  if (recordedToken) {
    const token = readToken(pid);
    if (token != null) return token === recordedToken;
  }
  const recorded = Date.parse(recordedStart ?? '');
  if (Number.isNaN(recorded)) return true;
  const key = `${pid}|${recordedStart}`;
  if (now - (verifiedAt.get(key) ?? -Infinity) < VERIFIED_FOR_MS) return true;
  const start = readStart(pid);
  if (start == null) return true;
  if (Math.abs(start - recorded) > toleranceMs) return false;
  verifiedAt.set(key, now);
  return true;
}

export const START_WINDOW_MS = 120000;

// A detached worker that left result.json at running: its pid is gone or reused, or it never recorded a pid in the start window.
export function workerGone(record) {
  if (!record || record.status !== 'running') return false;
  if (record.workerPid) return !workerIsLive(record.workerPid, record.workerStartedAt, { recordedToken: record.workerStartToken });
  return Date.now() - Date.parse(record.startedAt) > START_WINDOW_MS;
}

// What the CLIs (or the shell that starts them) print when they refuse a call before running it: a login or key problem, an unknown model, a bad flag, a CLI that is not installed.
// The CLI's own refusals start a line or a reported item (after "error:", "stderr:", "codex reported:" or "claude reported <subtype>:"); loose words and bare status codes are not matched.
const PRE_EXECUTION_REJECTION = /(?:^|\n|\| )[ \t]*(?:(?:error|stderr|codex reported|claude reported(?: [a-z_]+)?)[ \t]*:[ \t]*)*(?:not logged in|please run \/login|invalid api key|invalid x-api-key|not authenticated|authentication[ _](?:failed|error)|unknown model|invalid model|unsupported model|no such model|model\b[^\n]{0,60}(?:not found|does not exist|is not supported)|the '[^'\n]{1,80}' model is not supported|http 40[13]:[ \t]*incorrect api key|api error:[ \t]*401\b[^\n]{0,300}?invalid x-api-key)|is not recognized as an internal or external command|: command not found/i;

// A bad flag counts only as a CLI error line ("error: unknown option ..."), never as bare text that happens to start that way.
const PRE_EXECUTION_OPTION = /(?:^|\n|\| )[ \t]*(?:(?:error|stderr|codex reported|claude reported(?: [a-z_]+)?)[ \t]*:[ \t]*)+(?:unknown (?:option|flag)|unrecognized (?:option|argument)|unexpected argument|invalid value for)/i;

export function preExecutionRejection(text) {
  return typeof text === 'string' && (PRE_EXECUTION_REJECTION.test(text) || PRE_EXECUTION_OPTION.test(text));
}

// How far a dispatch got, from the record its worker left (dispatch.state: intent, spawned, receipt, not-spawned):
// 'never-sent' (no intent was written, or the CLI never started), 'rejected' (the CLI exited before any session or thread
// existed, with a known pre-execution refusal), else 'unknown': the CLI may have run and been charged. A record from before
// the dispatch field counts a session or thread id, a child pid, a cost or usage as evidence the CLI ran.
export function dispatchOutcome(record) {
  const d = record?.dispatch;
  if (record?.status === 'timed-out') return 'unknown';
  const receipt = Boolean(record?.sessionId || record?.threadId || d?.state === 'receipt');
  if (record && (record.costUsd != null || record.usage?.source === 'provider')) return 'unknown';
  if (!d && record && record.childPid != null) return 'unknown';
  // A record from a worker that predates dispatchProtocol 2 and holds only its own pid: its CLI may have started before it died.
  if (!d && record?.workerPid != null && record.dispatchProtocol !== 2) return 'unknown';
  if (!receipt && (!d || d.state === 'not-spawned')) return 'never-sent';
  if (!receipt && record?.status === 'error' && d?.state === 'spawned' && preExecutionRejection(record.error)) return 'rejected';
  return 'unknown';
}

// A usage-limit record that shows the call started (a session or thread id, a receipt, a cost or provider usage): the limit hit
// mid-run, so a new start may be charged again. A limit refused before any receipt is not.
export function rateLimitedStarted(record) {
  return record?.status === 'rate-limited' && Boolean(record.sessionId || record.threadId || record.dispatch?.state === 'receipt' || record.costUsd != null || record.usage?.source === 'provider');
}

// The deadline is the first minute, within 27 hours from `after` (record time) less an hour, or 12 hours before now without
// one, whose local clock shows the reset time, or a spring-skipped time when the clock jumps past it.
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// A day or month name, or its start of three letters or more ("Fri", "Thurs", "Sept"); "Monthly" is neither. A weekday
// ("Fri 9:00 AM", within 8 days) or month and day ("Oct 3rd, 2026 1:51 PM", within 32 days) also requires that date.
const nameIndex = (names, word) => names.findIndex((n) => word.length >= 3 && n.startsWith(word));
export function retryDeadline(text, now = new Date(), { after = null } = {}) {
  const m = /^\s*(?:([a-z]{3,9})\.?(?:\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?)?,?\s+(?:at\s+)?)?(\d{1,2}):(\d{2})\s*([AP])\.?M\.?\s*$/i.exec(text ?? '');
  if (!m || Number(m[4]) < 1 || Number(m[4]) > 12 || Number(m[5]) > 59) return null;
  let onDate = null;
  let days = 27 / 24;
  if (m[1]) {
    const word = m[1].toLowerCase();
    const wd = nameIndex(WEEKDAYS, word);
    const mon = nameIndex(MONTHS, word);
    const day = Number(m[2]);
    const year = m[3] === undefined ? null : Number(m[3]);
    if (m[2] === undefined && wd >= 0) { onDate = (at) => at.getDay() === wd; days = 8; }
    else if (m[2] !== undefined && mon >= 0 && day >= 1 && day <= 31) {
      onDate = (at) => at.getMonth() === mon && at.getDate() === day && (year === null || at.getFullYear() === year);
      days = 32;
    } else return null;
  }
  const target = ((Number(m[4]) % 12) + (m[6].toUpperCase() === 'P' ? 12 : 0)) * 60 + Number(m[5]);
  const written = after == null ? NaN : Date.parse(after);
  const from = Number.isNaN(written) ? new Date(now).getTime() : written;
  // A named day gets 5 minutes of slack, not an hour: "Fri 9am" written Fri 9:00:20 is today, written Fri 9:30 next week.
  const earliest = from - (Number.isNaN(written) ? 12 * 60 : onDate ? 5 : 60) * 60 * 1000;
  // Steps through real time and reads the local clock, so midnight and both daylight-saving changes need no special case;
  // a time the spring change skips is reached when the clock jumps past it.
  const first = Math.ceil(earliest / 60000) * 60000;
  // The minute before the first one, so a jump onto the first minute is seen.
  const before = new Date(first - 60000);
  let prev = before.getHours() * 60 + before.getMinutes();
  for (let t = first; t < earliest + days * 24 * 3600 * 1000; t += 60000) {
    const at = new Date(t);
    const clock = at.getHours() * 60 + at.getMinutes();
    const step = (clock - prev + 1440) % 1440;
    const gap = (target - prev + 1440) % 1440;
    if ((clock === target || (step > 1 && step < 720 && gap > 0 && gap < step)) && (!onDate || onDate(at))) return at;
    prev = clock;
  }
  return null;
}

// Dispatcher callbacks preserve each provider's result schema and error type.
// PowerShell treats U+2018, U+2019, U+201A and U+201B as single quotes too.
export const psQuote = (s) => s.replace(/['\u2018\u2019\u201A\u201B]/g, (c) => c + c);

const runPowerShell = (powershell, ps) => spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 });

export function createDetachHandlers({ scriptPath, dispatch, runningRecord, atomicWriteJson, RelayError, log, workerEnvNames = ['PATH', 'CODEX_HOME'], runRelay = runPowerShell }) {
  const JOB_FILE = 'dispatch-job.json';
  const WORKER_LOG = 'dispatch-worker.log';

  // REVIEW_DETACH_MODE: auto (default) starts the worker through WMI on Windows, which leaves the host's job object,
  // and falls back to a plain detached process when WMI is refused (as it is inside a Codex sandbox); plain skips WMI;
  // wmi never falls back.
  function launchWorker(jobPath, cwd) {
    const script = scriptPath;
    const mode = process.env.REVIEW_DETACH_MODE || 'auto';
    const plain = () => {
      const child = spawn(process.execPath, [script, '--job', jobPath], { cwd, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return child.pid;
    };
    if (process.platform !== 'win32' || mode === 'plain') return plain();
    try {
      return launchThroughWmi(jobPath, cwd);
    } catch (err) {
      if (mode === 'wmi' || err.unknownLaunch || !(err instanceof RelayError)) throw err;
      log(`${err.message}; started the worker as a plain detached process instead (it ends with the host job if the host stops its child processes)`);
      return plain();
    }
  }

  function launchThroughWmi(jobPath, cwd) {
    const script = scriptPath;
    const commandLine = `"${process.execPath}" "${script}" --job "${jobPath}"`;
    const ps = `try { $r = Invoke-CimMethod -ErrorAction Stop -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${psQuote(commandLine)}'; CurrentDirectory = '${psQuote(cwd)}' }; ` +
      '"$($r.ReturnValue) $($r.ProcessId)" } catch { "failed $($_.Exception.Message)" }';
    // REVIEW_DETACH_POWERSHELL names another PowerShell for the WMI call (a test makes it fail this way).
    const powershell = process.env.REVIEW_DETACH_POWERSHELL || (process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe');
    const res = runRelay(powershell, ps);
    const out = (res.stdout || '').trim();
    const m = /^(\d+)(?: (\d+))?$/.exec(out);
    // A reported pid is a launch, however the relay itself ended.
    if (m && m[1] === '0' && m[2]) return Number(m[2]);
    const why = (res.stderr || '').trim() || out || res.error?.message || `exit ${res.status}`;
    const neverRan = Boolean(res.error) && !['ETIMEDOUT', 'ENOBUFS'].includes(res.error.code);
    if (neverRan || out.startsWith('failed ') || (m && m[1] !== '0')) {
      throw new RelayError(`could not start the detached worker through WMI: ${why}`);
    }
    throw Object.assign(new RelayError(`could not tell whether WMI started the detached worker (${why}); nothing else was started. ` +
      'Look for a running worker before dispatching again, which may be charged again (REVIEW_DETACH_MODE=plain skips WMI)'), { unknownLaunch: true });
  }

  async function runDetach(args, argv) {
    const briefDir = path.dirname(path.resolve(args.brief));
    const resultPath = path.join(briefDir, 'result.json');
    if (!args.replaceCompleted) {
      const refusal = await completedRunRefusal(args.finalMessageOut);
      if (refusal) {
        log(refusal);
        process.exit(2);
      }
    }
    const kept = await preserveEarlierResult(resultPath);
    if (kept) log(`kept the earlier result.json as ${path.basename(kept)}`);
    const jobPath = path.join(briefDir, JOB_FILE);
    const workerLog = path.join(briefDir, WORKER_LOG);
    const env = {};
    const filtered = buildChildEnv({ envMode: 'filtered', providerAllowlist: Object.keys(process.env).filter((k) => workerEnvNames.some((name) => name.toLowerCase() === k.toLowerCase())) });
    for (const [k, v] of Object.entries(filtered)) if (workerEnvNames.some((name) => name.toLowerCase() === k.toLowerCase())) env[k] = v;
    await fs.writeFile(jobPath, JSON.stringify({ argv: argv.filter((a) => a !== '--detach'), cwd: process.cwd(), env }, null, 2) + '\n', 'utf8');
    await fs.rm(workerLog, { force: true });
    const startedAt = new Date().toISOString();
    const placeholder = runningRecord(args, { startedAt, worker: { detached: true, workerPid: null, workerLog } });
    await atomicWriteJson(resultPath, placeholder);
    let pid;
    try {
      pid = launchWorker(jobPath, process.cwd());
    } catch (err) {
      // 'intent' makes dispatchOutcome read the record as unknown; a worker that did start overwrites it.
      if (err.unknownLaunch) await atomicWriteJson(resultPath, { ...placeholder, dispatch: { state: 'intent', at: startedAt } });
      throw err;
    }
    process.stdout.write(
      `relay: detached worker pid ${pid} started; its log is ${workerLog}.\n` +
        `relay: wait with: node "${scriptPath}" --wait "${resultPath}"\n`
    );
    process.exit(0);
  }

  function waitExit(line, code) {
    process.stdout.write(line);
    if (code !== 0) process.stderr.write(line);
    process.exit(code);
  }

  async function runWait(argv) {
    const resultPath = argv[0];
    if (!resultPath || resultPath.startsWith('--')) throw new RelayError('--wait requires the path of a result.json');
    let maxWait = DEFAULT_MAX_WAIT_S;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--max-wait' && /^[0-9]+$/.test(argv[i + 1] ?? '')) maxWait = Number(argv[++i]);
      else throw new RelayError(`--wait accepts only --max-wait <seconds>, got "${argv[i]}"`);
    }
    const began = Date.now();
    for (;;) {
      let rec = null;
      try {
        rec = JSON.parse((await fs.readFile(resultPath, 'utf8')).replace(/^\uFEFF/, ''));
      } catch (err) {
        if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw new RelayError(`cannot read ${resultPath}: ${err.message}`);
        // --detach writes result.json before it returns, so a file still missing means no dispatch wrote it.
        if (err.code === 'ENOENT' && (Date.now() - began > 120000 || (maxWait && Date.now() - began > maxWait * 1000))) {
          waitExit(`relay: ${resultPath} does not exist: this seat was never dispatched there (or the path is wrong); dispatch it from its brief\n`, 1);
        }
      }
      if (rec && rec.status !== 'running') {
        // The first line of the error says why (a crash, a timeout, a usage limit), so the caller's FAILED line can tell them apart.
        const why = rec.status !== 'completed' && typeof rec.error === 'string' && rec.error.trim() ? `: ${rec.error.trim().split(/\r?\n/).slice(0, 2).join(' | ').slice(0, 160)}` : '';
        waitExit(`relay: finished with status "${rec.status}"${rec.threadId ? `, threadId ${rec.threadId}` : ''}${why}\n`, rec.status === 'completed' ? 0 : 1);
      }
      if (rec && rec.workerPid && !workerIsLive(rec.workerPid, rec.workerStartedAt, { recordedToken: rec.workerStartToken })) {
        // The worker may have finished between the read and the liveness check; it writes its final record before it exits.
        const again = await fs.readFile(resultPath, 'utf8').then((t) => JSON.parse(t.charCodeAt(0) === 0xfeff ? t.slice(1) : t)).catch(() => null);
        if (again && again.status !== 'running') continue;
        const outcome = {};
        const stopped = stopRecordedChild(rec, { outcome });
        if (outcome.failed || outcome.unknown) {
          waitExit(
            `relay: worker ${rec.workerPid} is gone but result.json still says "running"; the seat process it had started (process ${rec.childPid}) ` +
              (outcome.failed ? 'could not be stopped and may still be running: end it by hand before any new dispatch.' : 'could not be verified: that pid may now belong to another process; check it before any new dispatch.') + `${rec.threadId ? ` Its thread is ${rec.threadId}.` : rec.sessionId ? ` Its session is ${rec.sessionId}.` : ''} Its log: ${rec.workerLog ?? WORKER_LOG}\n`,
            1
          );
        }
        waitExit(
          `relay: worker ${rec.workerPid} is gone but result.json still says "running"` +
            (stopped ? '; the seat process it had started was still running and has been stopped with the process groups it led' + (rec.childRunId && process.platform !== 'win32' ? '' : ' (a process it had moved out of its own tree cannot be found)') : '') +
            (rec.threadId ? `; resume thread ${rec.threadId} with --session` : rec.sessionId ? `; resume session ${rec.sessionId} with --session` : rec.dispatch ? '; the CLI may have been sent the call before the worker stopped, so a new dispatch may be charged again (review-run asks for --redispatch)' : '; no thread was started, so dispatch again') +
            `. Its log: ${rec.workerLog ?? WORKER_LOG}\n`,
          1
        );
      }
      if (rec && !rec.workerPid && Date.now() - Date.parse(rec.startedAt) > 120000) {
        waitExit(`relay: the detached worker never started (no workerPid after 2 minutes); see ${rec.workerLog ?? WORKER_LOG}\n`, 1);
      }
      if (maxWait && Date.now() - began > maxWait * 1000) {
        waitExit('relay: still running; run --wait again\n', 3);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async function runWaitRetry(argv) {
    const resultPath = argv[0];
    if (!resultPath || resultPath.startsWith('--')) throw new RelayError('--wait-retry requires the path of a result.json');
    let maxWait = DEFAULT_MAX_WAIT_S;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--max-wait' && /^[0-9]+$/.test(argv[i + 1] ?? '')) maxWait = Number(argv[++i]);
      else throw new RelayError(`--wait-retry accepts only --max-wait <seconds>, got "${argv[i]}"`);
    }
    let rec;
    try {
      rec = JSON.parse((await fs.readFile(resultPath, 'utf8')).replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new RelayError(`cannot read ${resultPath}: ${err.message}`);
    }
    if (rec.status !== 'rate-limited') throw new RelayError(`${resultPath} has status "${rec.status}", not "rate-limited"; there is no limit to wait for`);
    const deadline = retryDeadline(rec.retryAfter, new Date(), { after: rec.finishedAt ?? rec.startedAt });
    if (!deadline) throw new RelayError(`retryAfter ${JSON.stringify(rec.retryAfter)} is not a time this script can read (such as "3:06 PM" or "Oct 3rd, 2026 1:51 PM"); wait until then yourself`);
    const resume = rec.threadId ? `resume thread ${rec.threadId} with --session, or start a new dispatch` : 'no thread was started, so dispatch again';
    const began = Date.now();
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        process.stdout.write(`relay: the usage limit ended at ${deadline.toLocaleTimeString()}; ${resume}\n`);
        process.exit(0);
      }
      if (maxWait && Date.now() - began >= maxWait * 1000) {
        waitExit(`relay: ${Math.ceil(left / 1000)} s left until ${deadline.toLocaleTimeString()}; run --wait-retry again\n`, 3);
      }
      const untilMax = maxWait ? maxWait * 1000 - (Date.now() - began) : left;
      await new Promise((r) => setTimeout(r, Math.max(50, Math.min(30000, left, untilMax))));
    }
  }

  async function runJob(jobPath) {
    let job;
    try {
      job = JSON.parse(await fs.readFile(jobPath, 'utf8'));
    } catch (err) {
      throw new RelayError(`cannot read job file ${jobPath}: ${err.message}`);
    }
    const logPath = path.join(path.dirname(jobPath), WORKER_LOG);
    const toLog = (chunk, enc, cb) => {
      appendFileSync(logPath, chunk);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    };
    process.stdout.write = toLog;
    process.stderr.write = toLog;
    for (const k of Object.keys(process.env)) if (workerEnvNames.some((name) => name.toLowerCase() === k.toLowerCase())) delete process.env[k];
    Object.assign(process.env, job.env ?? {});
    process.chdir(job.cwd);
    // On Windows no start token exists, so the record holds the start time the OS reports, the one --wait compares with.
    const osStart = process.platform === 'win32' ? processStartMs(process.pid) : null;
    const workerStartedAt = new Date(osStart ?? Date.now() - process.uptime() * 1000).toISOString();
    return dispatch(job.argv, { worker: { detached: true, workerPid: process.pid, workerStartedAt, workerStartToken: processStartToken(process.pid), workerLog: logPath } });
  }

  return { runDetach, runWait, runWaitRetry, runJob };
}
