// Preflight plan record: <config dir>/preflight/plans/<planId>.json, outside every run folder and every seat's reach.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { configPath } from './review-config.mjs';
import { renameRetry } from './path-utils.mjs';

export class PlanRecordError extends Error {}

export const PLAN_ID_RE = /^plan-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WRITER_KINDS = ['ai', 'human', 'mixed', 'unknown'];
const MAX_FILES = 5000;
const MAX_BYTES = 64 * 1024 * 1024;

export function plansDir(env = process.env, home = os.homedir()) {
  return path.join(path.dirname(configPath('cross-review', env, home)), 'preflight', 'plans');
}

export function newPlanId() {
  return `plan-${randomUUID()}`;
}

export function planRecordPath(planId, dir = plansDir()) {
  if (!PLAN_ID_RE.test(String(planId))) throw new PlanRecordError(`"${planId}" is not a plan id (plan- and a UUID)`);
  return path.join(dir, `${planId}.json`);
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

// One digest over named file hashes: the same files at the same relative paths give the same digest, whatever the order.
export function digestOf(files) {
  const lines = files.map((f) => `${f.path}\0${f.sha256}`).sort();
  return sha256(lines.join('\n'));
}

// Every regular file under dir with its hash; a link or any other entry is refused, so a digest never covers a file the seat cannot be sent.
export async function digestFolder(dir) {
  const files = [];
  let bytes = 0;
  const walk = async (current, prefix) => {
    for (const entry of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(current, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) { await walk(full, rel); continue; }
      if (!entry.isFile()) throw new PlanRecordError(`${full} is not a regular file (a link or other entry is not staged)`);
      const data = await fs.readFile(full);
      bytes += data.length;
      if (files.length >= MAX_FILES || bytes > MAX_BYTES) throw new PlanRecordError(`${dir} holds more than ${MAX_FILES} files or ${MAX_BYTES} bytes`);
      files.push({ path: rel, sha256: sha256(data), bytes: data.length });
    }
  };
  await walk(dir, '');
  return { digest: digestOf(files), files };
}

// Tickets and change numbers are metadata only: a { system, id } list, never a storage key.
export function validateExternalRefs(refs) {
  if (refs === undefined) return [];
  if (!Array.isArray(refs) || refs.some((r) => r === null || typeof r !== 'object' || typeof r.system !== 'string' || typeof r.id !== 'string' || r.system === '' || r.id === '' || Object.keys(r).some((k) => k !== 'system' && k !== 'id'))) {
    throw new PlanRecordError('externalRefs must be a list of { "system": "<name>", "id": "<value>" } strings');
  }
  return refs.map(({ system, id }) => ({ system, id }));
}

function validDigests(d) {
  return d !== null && typeof d === 'object' && ['planDigest', 'basisDigest', 'evidenceDigest'].every((k) => /^[0-9a-f]{64}$/.test(d[k] ?? ''));
}

async function writeRecord(file, record, { create = false } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (create) {
    try {
      await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') throw new PlanRecordError(`${file} already exists; a plan id is never reused`);
      throw err;
    }
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await renameRetry(temp, file);
}

export async function readPlanRecord(planId, { dir = plansDir() } = {}) {
  const file = planRecordPath(planId, dir);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    throw new PlanRecordError(err.code === 'ENOENT' ? `no plan record ${file}; create it at the first Preflight of the plan` : `cannot read ${file}: ${err.code ?? err.message}`);
  }
  let record;
  try { record = JSON.parse(text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '')); } catch (err) { throw new PlanRecordError(`${file} is not valid JSON: ${err.message}`); }
  if (record?.planId !== planId || !Number.isInteger(record.planRevision) || !validDigests(record.digests)) throw new PlanRecordError(`${file} is not a plan record for ${planId}`);
  return record;
}

export async function createPlanRecord({ digests, policyVersion = null, externalRefs, dir = plansDir(), now = () => new Date().toISOString() }) {
  if (!validDigests(digests)) throw new PlanRecordError('createPlanRecord needs planDigest, basisDigest and evidenceDigest (SHA-256 hex)');
  const planId = newPlanId();
  const at = now();
  const record = {
    version: 1, planId, planRevision: 1, createdAt: at, updatedAt: at,
    digests: { planDigest: digests.planDigest, basisDigest: digests.basisDigest, evidenceDigest: digests.evidenceDigest, policyVersion },
    externalRefs: validateExternalRefs(externalRefs),
    revisions: [{ planRevision: 1, planDigest: digests.planDigest, at }],
    writer: null,
  };
  await writeRecord(planRecordPath(planId, dir), record, { create: true });
  return record;
}

// The runs of one plan: one entry per run id, newest state last; the headline is filled in when the run's result is published.
export function withRun(record, { runId, planRevision = record.planRevision, headline = null, resultSha256 = null, at }) {
  const runs = Array.isArray(record.runs) ? record.runs : [];
  const earlier = runs.find((r) => r.runId === runId);
  const sha = resultSha256 ?? earlier?.resultSha256 ?? null;
  const entry = { runId, planRevision, startedAt: earlier?.startedAt ?? at, ...(headline !== null ? { headline, finishedAt: at } : earlier?.headline ? { headline: earlier.headline, finishedAt: earlier.finishedAt } : {}), ...(sha !== null ? { resultSha256: sha } : {}) };
  return { ...record, runs: [...runs.filter((r) => r.runId !== runId), entry] };
}

export async function recordRun(planId, run, { dir = plansDir(), now = () => new Date().toISOString() } = {}) {
  if (typeof run?.runId !== 'string' || run.runId.trim() === '') throw new PlanRecordError('a run record needs a runId');
  const record = await readPlanRecord(planId, { dir });
  const at = now();
  const next = { ...withRun(record, { ...run, at }), updatedAt: at };
  await writeRecord(planRecordPath(planId, dir), next);
  return next;
}

// New digests for the files actually sent: planRevision rises only when the plan digest changes. A runId names the run these digests are for.
export async function bindDigests(planId, digests, { policyVersion = null, runId = null, dir = plansDir(), now = () => new Date().toISOString() } = {}) {
  if (!validDigests(digests)) throw new PlanRecordError('bindDigests needs planDigest, basisDigest and evidenceDigest (SHA-256 hex)');
  const record = await readPlanRecord(planId, { dir });
  const revisionChanged = record.digests.planDigest !== digests.planDigest;
  const changed = revisionChanged || record.digests.basisDigest !== digests.basisDigest || record.digests.evidenceDigest !== digests.evidenceDigest || record.digests.policyVersion !== policyVersion;
  const knowsRun = runId === null || (record.runs ?? []).some((r) => r.runId === runId);
  if (!changed && knowsRun) return { record, revisionChanged: false, changed: false };
  const at = now();
  const next = {
    ...(runId === null ? record : withRun(record, { runId, planRevision: revisionChanged ? record.planRevision + 1 : record.planRevision, at })), updatedAt: at,
    planRevision: revisionChanged ? record.planRevision + 1 : record.planRevision,
    digests: { planDigest: digests.planDigest, basisDigest: digests.basisDigest, evidenceDigest: digests.evidenceDigest, policyVersion },
    revisions: revisionChanged ? [...record.revisions, { planRevision: record.planRevision + 1, planDigest: digests.planDigest, at }] : record.revisions,
  };
  await writeRecord(planRecordPath(planId, dir), next);
  return { record: next, revisionChanged, changed };
}

// The writer record, bound to the plan and basis digests current when it was written.
export async function setWriter(planId, writer, { dir = plansDir(), now = () => new Date().toISOString() } = {}) {
  if (writer === null || typeof writer !== 'object' || !WRITER_KINDS.includes(writer.kind)) throw new PlanRecordError(`writer.kind must be one of ${WRITER_KINDS.join(', ')}`);
  const models = Array.isArray(writer.models) ? writer.models : [];
  if (models.some((m) => typeof m?.model !== 'string' || m.model.trim() === '')) throw new PlanRecordError('writer.models must be a list of { model, provider? }');
  const record = await readPlanRecord(planId, { dir });
  const bound = {
    kind: writer.kind, models: models.map((m) => ({ model: m.model, ...(typeof m.provider === 'string' ? { provider: m.provider } : {}) })),
    ...(writer.attestation ? { attestation: writer.attestation } : {}),
    boundTo: { planDigest: record.digests.planDigest, basisDigest: record.digests.basisDigest }, recordedAt: now(),
  };
  const next = { ...record, updatedAt: bound.recordedAt, writer: bound };
  await writeRecord(planRecordPath(planId, dir), next);
  return next;
}

// The writer record and whether it was written for these digests. A stale record is still returned: its models keep counting
// against the reviewers, but READY needs the authorship recorded again.
export function writerFor(record, digests) {
  const w = record?.writer ?? null;
  if (w === null) return { writer: null, valid: false, reason: 'no writer record: the plan\'s authorship is unknown' };
  if (w.boundTo?.planDigest !== digests.planDigest || w.boundTo?.basisDigest !== digests.basisDigest) {
    return { writer: w, valid: false, reason: 'the writer record belongs to an earlier plan or basis digest: record the authorship again' };
  }
  return { writer: w, valid: true, reason: null };
}
