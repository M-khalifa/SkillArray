// Authorization and attempt ledger of one run folder: auth.json (written once before any launcher starts) and attempts.jsonl
// (append-only; every launch is recorded before it is made). Every launcher asks beginLaunch first.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { allowedRecipients, readRunDescriptor } from './run-descriptor.mjs';
import { dispatchOutcome, rateLimitedStarted, workerIsLive } from './detach-utils.mjs';

export const AUTH_FILE = 'auth.json';
export const ATTEMPTS_FILE = 'attempts.jsonl';
export const DEFAULT_EXPIRY_HOURS = 168;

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
    if (auth === null || typeof auth !== 'object' || typeof auth.id !== 'string' || typeof auth.digest !== 'string') throw new Error('not an authorization record');
    return auth;
  } catch (err) {
    throw new GateError(`${file} cannot be read (${err.message}), so nothing was dispatched`);
  }
}

// Writes auth.json with an exclusive create. An existing record for the same request is kept as written.
export async function writeAuthorization(desc, { tokenLimit = null, callLimit = null, expiresHours = DEFAULT_EXPIRY_HOURS, nowMs = Date.now() } = {}) {
  const digest = await requestDigest(desc);
  const auth = {
    version: 1, id: randomUUID(), createdAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + expiresHours * 3600 * 1000).toISOString(),
    digest, recipients: [...allowedRecipients(desc)], roles: ['A', 'B'], callLimit, tokenLimit, blindAuditSeed: randomBytes(16).toString('hex'),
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

// The record every launcher needs: present, unexpired, and for the request as it is now.
export async function checkAuthorization(desc, { nowMs = Date.now() } = {}) {
  const auth = await readAuthorization(desc.runDir);
  if (auth === null) {
    throw new GateError(`no authorization record (${path.join(desc.runDir, AUTH_FILE)}), so nothing was dispatched`, `run: review-run phase1 --run-dir ${cmd(desc.runDir)} --start (it records the authorization and starts only what is not started yet)`);
  }
  const expires = Date.parse(auth.expiresAt ?? '');
  if (Number.isNaN(expires) || nowMs > expires) throw new GateError(`the authorization ${auth.id} expired at ${auth.expiresAt ?? 'an unknown time'}, so nothing was dispatched`, 'start a new run: review-config seats, then the ready check');
  if (auth.digest !== await requestDigest(desc)) {
    throw new GateError(`the request digest of authorization ${auth.id} no longer matches this run (the task packet, a seat's vendor, the snapshot or the recipients changed since it was written), so nothing was dispatched`, 'start a new run: review-config seats, then the ready check');
  }
  return auth;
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
  await fs.appendFile(path.join(runDir, ATTEMPTS_FILE), `${JSON.stringify({ ...event, at: new Date().toISOString() })}\n`, 'utf8');
}

// A launch is live from its begin line until a failed line names its key. The next launch of the same actor is a new
// generation once its predecessor was confirmed; an unconfirmed one (the launcher died between the two lines) is the same operation.
export async function beginLaunch(desc, { phase, role, dir, payload, kind = 'start', redispatch = false, nowMs = Date.now() }) {
  const auth = await checkAuthorization(desc, { nowMs });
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
    return { attached: true, key, since: same.at };
  }
  if (auth.callLimit !== null && live.length >= auth.callLimit) {
    throw new GateError(`the call limit ${auth.callLimit} of authorization ${auth.id} is used (${live.length} launches recorded in ${ATTEMPTS_FILE}), so ${role} was not dispatched`, 'start a new run with a higher --max-calls, or report the review incomplete (rule 4: review-run manifest, then report)');
  }
  await appendEvent(desc.runDir, { event: 'begin', key, phase, role, kind, generation, payload, dir: path.basename(dir ?? '') });
  return { attached: false, key };
}

export async function endLaunch(desc, key, outcome) {
  await appendEvent(desc.runDir, { event: outcome === 'launched' ? 'launched' : 'failed', key });
}

// A result of an older attempt that arrived after a newer one began: kept beside the attempt, listed, never credited again.
export async function recordLate(desc, { phase, role, dir, record, key }) {
  let n = 1;
  for (;;) {
    const file = path.join(dir, `result.late-${n}.json`);
    try {
      await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      await appendEvent(desc.runDir, { event: 'late', key, phase, role, file: path.basename(file) });
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      n += 1;
    }
  }
}

// A dispatcher started by hand for a run (a verifier: --run-dir, its brief in phase3/verifier-<n>/) takes the same gate as review-run's
// own launches. An earlier attempt of the same verifier that did not complete needs consent unless it provably never reached the CLI.
export async function gateHandLaunch({ runDir, brief, model, redispatch = false }) {
  const desc = await readRunDescriptor(runDir);
  const dir = path.dirname(path.resolve(brief));
  const role = path.basename(dir);
  const record = await fs.readFile(path.join(dir, 'result.json'), 'utf8').then((t) => JSON.parse(t), () => null);
  if (record?.status === 'running' && Number.isInteger(record.workerPid) && workerIsLive(record.workerPid, record.workerStartedAt, { recordedToken: record.workerStartToken })) {
    throw new GateError(`${role} is still running (worker pid ${record.workerPid}); nothing was dispatched`, 'wait for it: rerun the dispatcher with --wait <result.json>');
  }
  if (record && record.status !== 'completed' && !redispatch && !(record.status === 'rate-limited' && !rateLimitedStarted(record)) && dispatchOutcome(record) === 'unknown') {
    throw new GateError(`${role} has an earlier attempt with an UNKNOWN OUTCOME (status ${record.status}): its CLI may have run and been charged, and a new launch is another paid call (possible duplicate charge); nothing was dispatched`, 'rerun the same command with --redispatch to launch it again');
  }
  const payload = sha(JSON.stringify({ brief: sha(await fs.readFile(brief).catch(() => Buffer.alloc(0))), model }));
  const begun = await beginLaunch(desc, { phase: 'verify', role, dir, payload, kind: 'hand', redispatch });
  if (!begun.attached) await endLaunch(desc, begun.key, 'launched');
  return begun;
}

// Which engine installation wrote or last adopted this run folder: the skill name and a digest of the scripts folder.
export function currentOwner(skill, engineDir) {
  return { skill, engine: sha(path.resolve(engineDir).toLowerCase()).slice(0, 16) };
}

export function ownerOf(desc, events) {
  const adopted = events.filter((e) => e.event === 'adopt').at(-1);
  return adopted?.owner ?? desc.owner ?? null;
}

// An old run folder (no owner field) belongs to the canonical skill and any engine of that skill may run it; otherwise only the owning engine may.
export async function checkOwner(desc, me) {
  const owner = ownerOf(desc, await readAttempts(desc.runDir));
  if (owner === null || (owner.skill === me.skill && owner.engine === me.engine)) return 'ok';
  throw new GateError(`this run folder was created by another installation (${owner.skill}, engine ${owner.engine}); this one is ${me.skill}, engine ${me.engine}, so nothing was dispatched; --adopt takes the run over`,
    'rerun the same command with --adopt (the other installation then needs --adopt to continue it)');
}

export async function adoptRun(desc, me) {
  await appendEvent(desc.runDir, { event: 'adopt', owner: me });
}
