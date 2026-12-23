// Request record and attempt ledger of one run folder: auth.json (the request record, written once before paid work is admitted) and
// attempts.jsonl (append-only; every launch is recorded before it is made). Every launcher asks beginLaunch first.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { allowedRecipients, readRunDescriptor, REAUTHORIZE } from './run-descriptor.mjs';
import { dispatchOutcome, processStartMs, processStartToken, rateLimitedStarted, workerIsLive } from './detach-utils.mjs';

export const AUTH_FILE = 'auth.json';
export const ATTEMPTS_FILE = 'attempts.jsonl';
export const RUN_LOCK_FILE = 'run.lock';

export class GateError extends Error {
  constructor(message, next = null) {
    super(message);
    this.next = next;
  }
}

const sha = (data) => createHash('sha256').update(data).digest('hex');
const cmd = (p) => (/^[A-Za-z0-9_./:\\-]+$/.test(p) ? p : `"${p}"`);

// What the user authorized: the packet, the snapshot, the recipients and any actor on a vendor outside them. A seat moved
// by switch-seat to another model or to a vendor already in the recipients is the same request.
export async function requestDigest(desc) {
  const packet = await fs.readFile(path.join(desc.runDir, 'task-packet.md')).catch(() => Buffer.alloc(0));
  const recipients = Array.isArray(desc.recipients) ? [...desc.recipients].sort() : null;
  const actors = [desc.seatA, desc.seatB, desc.auditor, ...(desc.verifiers ?? [])];
  return sha(JSON.stringify({
    packet: sha(packet),
    snapshot: desc.fingerprint?.snapshotHash ?? null,
    recipients,
    outside: recipients === null ? [] : [...new Set(actors.map((a) => a.provider).filter((p) => !recipients.includes(p)))].sort(),
  }));
}

export async function readAuthorization(runDir) {
  const file = path.join(runDir, AUTH_FILE);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new GateError(`${file} cannot be read (${err.code ?? err.message}), so nothing was dispatched`);
  }
  try {
    const auth = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    if (auth === null || typeof auth !== 'object' || typeof auth.id !== 'string' || typeof auth.digest !== 'string') throw new Error('not a request record');
    return auth;
  } catch (err) {
    throw new GateError(`${file} cannot be read (${err.message}), so nothing was dispatched`);
  }
}

// Writes auth.json with an exclusive create. An existing record for the same request is kept as written.
export async function writeAuthorization(desc, { tokenLimit = null, callLimit = null, nowMs = Date.now() } = {}) {
  const digest = await requestDigest(desc);
  const auth = {
    version: 1, id: randomUUID(), createdAt: new Date(nowMs).toISOString(),
    digest, recipients: [...allowedRecipients(desc)], roles: ['A', 'B'], callLimit, tokenLimit, blindAuditSeed: randomBytes(16).toString('hex'),
    ...(Array.isArray(desc.recipients) ? {} : { legacyRun: true }),
  };
  const file = path.join(desc.runDir, AUTH_FILE);
  try {
    await fs.writeFile(file, `${JSON.stringify(auth, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    return { created: true, auth };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const existing = await readAuthorization(desc.runDir);
  if (existing === null) throw new GateError(`${file} vanished while it was being written; rerun this command`);
  if (existing.digest !== digest) throw new GateError(`${file} was written for another request (request digest differs: the task packet, a seat's vendor, the snapshot or the recipients changed since it was written), so nothing was dispatched`, 'start a new run: review-config seats, then the ready check');
  return { created: false, auth: existing };
}

// The request record every launcher needs: present and for the request as it is now. It has no expiry (an old expiresAt field is ignored).
export async function checkAuthorization(desc) {
  const auth = await readAuthorization(desc.runDir);
  if (auth === null) {
    throw new GateError(`no request record (${path.join(desc.runDir, AUTH_FILE)}), so nothing was dispatched`, `run: review-run phase1 --run-dir ${cmd(desc.runDir)} --start (it writes the request record and starts only what is not started yet)`);
  }
  if (auth.digest !== await requestDigest(desc)) {
    throw new GateError(`the request digest of request record ${auth.id} no longer matches this run (the task packet, a seat's vendor, the snapshot or the recipients changed since it was written), so nothing was dispatched`, 'start a new run: review-config seats, then the ready check');
  }
  return auth;
}

// Where new paid work is admitted: the same check, but a run started before request records existed gets one written now.
export async function ensureAuthorization(desc) {
  if (await readAuthorization(desc.runDir) === null) {
    if (desc.dispatchProtocol === 2) {
      if (!(await readAttempts(desc.runDir)).some((e) => e.event === 'begin')) {
        throw new GateError(`the request record (${path.join(desc.runDir, AUTH_FILE)}) of this run does not exist yet: phase1 --start writes it, and nothing was started, so nothing was dispatched`, `run: review-run phase1 --run-dir ${cmd(desc.runDir)} --start (it writes the request record), then rerun this command`);
      }
      throw new GateError(`the request record (${path.join(desc.runDir, AUTH_FILE)}) of this run is missing or was deleted, and a run made by this release always has one, so nothing was dispatched`, 'start a new run: review-config seats, then the ready check');
    }
    const { auth } = await writeAuthorization(desc);
    return { auth: await checkAuthorization(desc), migrated: auth };
  }
  return { auth: await checkAuthorization(desc), migrated: null };
}

// One run-wide lock for the ledger: a read-check-append, an adoption or a vendor check never interleaves with another process's.
// The sections are short, so a holder that is alive is waited for; a lock whose process is gone is taken over.
let ownStart = null;

// Only one waiter at a time removes a dead holder's lock, and it re-reads the lock first, so it never deletes a lock another waiter just took.
// A guard is removed only by its owner, or, when older than 5 s, by a waiter that moves it aside and finds it unchanged.
export async function takeOver(lock, staleRaw, { onGuard = null } = {}) {
  const guard = `${lock}.takeover`;
  const token = `${process.pid}:${randomUUID()}\n`;
  try {
    await fs.writeFile(guard, token, { flag: 'wx' });
  } catch (err) {
    if (!['EEXIST', 'EPERM', 'EBUSY'].includes(err.code)) throw err;
    const seen = await fs.readFile(guard, 'utf8').catch(() => null);
    const age = Date.now() - ((await fs.stat(guard).catch(() => null))?.mtimeMs ?? Date.now());
    if (seen !== null && age > 5000) {
      const aside = `${guard}.stale-${randomUUID()}`;
      if (await fs.rename(guard, aside).then(() => true, () => false)) {
        if (await fs.readFile(aside, 'utf8').catch(() => null) !== seen) await fs.rename(aside, guard).catch(() => {});
        else await fs.rm(aside, { force: true });
      }
    }
    return err;
  }
  try {
    if (onGuard) await onGuard();
    if ((await fs.readFile(lock, 'utf8').catch(() => null)) === staleRaw) await fs.rm(lock, { force: true });
  } finally {
    if ((await fs.readFile(guard, 'utf8').catch(() => null)) === token) await fs.rm(guard, { force: true });
  }
  return null;
}
export async function withRunLock(runDir, fn, { waitMs = 20000, onGuard = null } = {}) {
  const lock = path.join(runDir, RUN_LOCK_FILE);
  const owner = randomUUID();
  const deadline = Date.now() + waitMs;
  ownStart ??= { startedAt: new Date(processStartMs(process.pid) ?? Date.now() - process.uptime() * 1000).toISOString(), startToken: processStartToken(process.pid) };
  const mine = `${JSON.stringify({ owner, pid: process.pid, ...ownStart, at: new Date().toISOString() })}\n`;
  let lastError = null;
  let deniedSince = null;
  for (;;) {
    try {
      await fs.writeFile(lock, mine, { flag: 'wx' });
      break;
    } catch (err) {
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(err.code)) throw err;
      lastError = err;
      // Windows reports EPERM or EBUSY while a removed lock is still open in another process; with no lock file left to wait for it is a real error.
      if (err.code !== 'EEXIST' && !(await fs.stat(lock).then(() => true, () => false))) {
        deniedSince ??= Date.now();
        if (Date.now() - deniedSince > 2000) throw err;
      } else {
        deniedSince = null;
      }
    }
    const raw = await fs.readFile(lock, 'utf8').catch(() => null);
    let held = null;
    try {
      held = raw === null ? null : JSON.parse(raw);
    } catch {
      held = null;
    }
    const age = Date.now() - ((await fs.stat(lock).catch(() => null))?.mtimeMs ?? Date.now());
    const holderGone = Number.isInteger(held?.pid) ? !workerIsLive(held.pid, held.startedAt, { recordedToken: held.startToken }) && age > 1000 : age > 3000;
    if (raw !== null && holderGone) {
      const guardError = await takeOver(lock, raw, { onGuard });
      if (guardError && !['EEXIST'].includes(guardError.code)) lastError = guardError;
    }
    if (Date.now() > deadline) throw new GateError(`the run lock ${lock} is held${held?.pid ? ` by pid ${held.pid}` : ''}${lastError && lastError.code !== 'EEXIST' ? ` (last error ${lastError.code})` : ''} and did not free in ${Math.round(waitMs / 1000)} s, so nothing was dispatched`, `check that no review-run is stuck, then delete ${lock} and rerun`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  try {
    return await fn();
  } finally {
    const raw = await fs.readFile(lock, 'utf8').catch(() => null);
    if (raw === mine) await fs.rm(lock, { force: true });
  }
}

// The launcher's vendor must be on the run's recipient list, whatever run.json says about the actor.
function checkVendor(desc, role, provider) {
  const actor = [desc.seatA, desc.seatB, desc.auditor, ...(desc.verifiers ?? [])].find((a) => a?.role === role);
  const vendors = [...new Set([provider, actor?.provider].filter((p) => typeof p === 'string'))];
  if (vendors.length === 0) throw new GateError(`${role} has no known vendor (it is not in run.json and the launcher named none), so nothing was dispatched`, 'launch it through the dispatcher with --run-dir');
  const recipients = allowedRecipients(desc);
  for (const vendor of vendors) {
    if (!recipients.includes(vendor)) throw new GateError(`${role} would send the target to provider "${vendor}", which this run was not approved for (recipients: ${recipients.join(', ')}); nothing was dispatched`, `${REAUTHORIZE}, naming ${vendor}`);
  }
}

export async function readAttempts(runDir) {
  const file = path.join(runDir, ATTEMPTS_FILE);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new GateError(`${file} cannot be read (${err.code ?? err.message}), so nothing was dispatched`);
  }
  const events = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    try {
      const event = JSON.parse(lines[i]);
      if (event === null || typeof event !== 'object' || typeof event.event !== 'string') throw new Error('not an event');
      events.push(event);
    } catch (err) {
      throw new GateError(`${file} line ${i + 1} cannot be read (${err.message}), so nothing was dispatched`);
    }
  }
  return events;
}

async function appendEvent(runDir, event) {
  const at = new Date().toISOString();
  await fs.appendFile(path.join(runDir, ATTEMPTS_FILE), `${JSON.stringify({ ...event, at })}\n`, 'utf8');
  return at;
}

// A launch is live from its begin line until a failed line names its key. The next launch of the same actor is a new
// generation once its predecessor was confirmed; an unconfirmed one (the launcher died between the two lines) is the same operation.
// The vendor check, the request record, the call limit and the append happen under one run-wide lock. provider is the launcher's own vendor.
export async function beginLaunch(desc, args) {
  checkVendor(desc, args.role, args.provider ?? null);
  return withRunLock(desc.runDir, () => beginLaunchLocked(desc, args));
}

async function beginLaunchLocked(desc, { phase, role, dir, payload, kind = 'start', redispatch = false }) {
  const { auth, migrated } = await ensureAuthorization(desc);
  const events = await readAttempts(desc.runDir);
  const open = new Map();
  const confirmed = new Set();
  for (const e of events) {
    if (e.event === 'begin') open.set(e.key, e);
    else if (e.event === 'failed') open.delete(e.key);
    else if (e.event === 'launched') confirmed.add(e.key);
  }
  const live = [...open.values()];
  const mine = live.filter((e) => e.phase === phase && e.role === role);
  const last = mine.at(-1);
  let generation = last ? last.generation : 1;
  if (last && (confirmed.has(last.key) || redispatch)) generation = last.generation + 1;
  const key = `${auth.id}:${phase}:${role}:${generation}`;
  const same = mine.find((e) => e.key === key);
  if (same) {
    if (same.payload !== payload) throw new GateError(`operation ${key} was already recorded with a different payload; a changed request is not launched under the same key`, `rerun with --redispatch to open a new generation of ${role}, or start a new run`);
    return { attached: true, key, since: same.at, migrated };
  }
  if (auth.callLimit !== null && live.length >= auth.callLimit) {
    throw new GateError(`the call limit ${auth.callLimit} of request record ${auth.id} is used (${live.length} launches recorded in ${ATTEMPTS_FILE}), so ${role} was not dispatched`, 'start a new run with a higher --max-calls, or report the review incomplete (rule 4: review-run manifest, then report)');
  }
  const at = await appendEvent(desc.runDir, { event: 'begin', key, phase, role, kind, generation, payload, dir: path.basename(dir ?? '') });
  return { attached: false, key, at, migrated };
}

// 'launched' confirms the launch; 'failed' frees its budget and is only for an attempt proven never to have spawned a child;
// anything else ('unproven') stays counted.
export async function endLaunch(desc, key, outcome) {
  const event = outcome === 'launched' ? 'launched' : outcome === 'failed' ? 'failed' : 'unproven';
  await withRunLock(desc.runDir, () => appendEvent(desc.runDir, { event, key }));
}

// A result of an older attempt that arrived after a newer one began: kept beside the attempt, listed, never credited again.
export async function recordLate(desc, { phase, role, dir, record, key, source = null }) {
  let n = 1;
  for (;;) {
    const file = path.join(dir, `result.late-${n}.json`);
    try {
      await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      await appendEvent(desc.runDir, { event: 'late', key, phase, role, file: path.basename(file), ...(source ? { source } : {}) });
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      n += 1;
    }
  }
}

// A dispatcher started by hand for a run (a verifier: --run-dir, its brief in phase3/verifier-<n>/) takes the same gate as review-run's
// own launches. An earlier attempt of the same verifier that did not complete needs consent unless it provably never reached the CLI.
export async function gateHandLaunch({ runDir, brief, model, provider = null, redispatch = false }) {
  const desc = await readRunDescriptor(runDir);
  const dir = path.dirname(path.resolve(brief));
  const role = path.basename(dir);
  const record = await fs.readFile(path.join(dir, 'result.json'), 'utf8').then((t) => JSON.parse(t), () => null);
  if (record?.status === 'running' && Number.isInteger(record.workerPid) && workerIsLive(record.workerPid, record.workerStartedAt, { recordedToken: record.workerStartToken })) {
    throw new GateError(`${role} is still running (worker pid ${record.workerPid}); nothing was dispatched`, 'wait for it: rerun the dispatcher with --wait <result.json>');
  }
  // A recorded attempt whose worker has not written its pid may be running.
  const starting = !record || (record.status === 'running' && !Number.isInteger(record.workerPid));
  if (starting && !redispatch) {
    const events = await readAttempts(desc.runDir);
    const failed = new Set(events.filter((e) => e.event === 'failed').map((e) => e.key));
    if (events.some((e) => e.event === 'begin' && e.phase === 'verify' && e.role === role && !failed.has(e.key))) {
      throw new GateError(`${role} is still starting (a launch is recorded and no worker pid yet); nothing was dispatched`, 'wait a minute and rerun; if no worker is running, rerun with --redispatch (possible duplicate charge)');
    }
  }
  if (record && record.status !== 'completed' && !redispatch && !(record.status === 'rate-limited' && !rateLimitedStarted(record)) && dispatchOutcome(record) === 'unknown') {
    throw new GateError(`${role} has an earlier attempt with an UNKNOWN OUTCOME (status ${record.status}): its CLI may have run and been charged, and a new launch is another paid call (possible duplicate charge); nothing was dispatched`, 'rerun the same command with --redispatch to launch it again');
  }
  const payload = sha(JSON.stringify({ brief: sha(await fs.readFile(brief).catch(() => Buffer.alloc(0))), model }));
  const begun = await beginLaunch(desc, { phase: 'verify', role, dir, payload, kind: 'hand', redispatch, provider });
  if (!begun.attached) await endLaunch(desc, begun.key, 'launched');
  return begun;
}

// A verifier brief inside a run folder, launched without --run-dir, would skip the vendor check and the call limit: it is refused.
export async function ungatedRoleRefusal(brief) {
  const dir = path.dirname(path.resolve(brief));
  const role = path.basename(dir);
  if (!/^verifier-\d+$/.test(role)) return null;
  for (let up = path.dirname(dir), i = 0; i < 4 && up !== path.dirname(up); up = path.dirname(up), i += 1) {
    if (await fs.access(path.join(up, 'run.json')).then(() => true, () => false)) {
      return `${role} belongs to the run folder ${up}, so it needs --run-dir ${up}: without it the vendor check and the call limit would be skipped; nothing was dispatched`;
    }
  }
  return null;
}

// Which installation wrote or last adopted this run folder: the skill name and a digest of the scripts folder. The skill name owns the run.
export function currentOwner(skill, engineDir) {
  return { skill, engine: sha(path.resolve(engineDir).toLowerCase()).slice(0, 16) };
}

export function ownerOf(desc, events) {
  const adopted = events.filter((e) => e.event === 'adopt').at(-1);
  return adopted?.owner ?? desc.owner ?? null;
}

// A run folder belongs to its skill. Another skill is refused (only its switch-seat moves a run); another engine path of the same
// skill (a plugin update, a handoff from Preflight) only returns a warning.
export async function checkOwner(desc, me) {
  const owner = ownerOf(desc, await readAttempts(desc.runDir));
  if (owner === null) return { warning: null };
  if (owner.skill !== me.skill) {
    throw new GateError(`this run folder belongs to ${owner.skill}; this is ${me.skill}, so nothing was dispatched`,
      owner.skill === desc.skill
        ? `run the step with ${owner.skill}'s scripts; only switch-seat, run from ${me.skill} to replace a seat before the exchange starts, moves a run to another skill`
        : `a switch-seat to ${owner.skill} did not finish (run.json still says ${desc.skill}); run switch-seat again from ${owner.skill}'s review-run`);
  }
  return { warning: owner.engine === me.engine ? null : `warning: this run was last used by another ${me.skill} installation (engine ${owner.engine}); this one is engine ${me.engine}; continuing, because a run belongs to its skill, not to an install path` };
}

export async function adoptRun(desc, me) {
  await withRunLock(desc.runDir, () => appendEvent(desc.runDir, { event: 'adopt', owner: me }));
}
