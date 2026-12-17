// The Preflight gate review-run runs before every phase step: packet lines, lite refusal, private staging, plan record and the four-identity check.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { screenProblem } from './secret-screen.mjs';
import { PLAN_ID_RE, PlanRecordError, bindDigests, plansDir, readPlanRecord, writerFor } from './plan-record.mjs';
import { StageError, stageInputs, verifyStage } from './preflight-stage.mjs';
import { aliasChanges, checkModels, modelIdentity, normalizeWriter, seatsWithResolved } from './model-identity.mjs';
import { checkCallModel } from './auditor-stage.mjs';

export class PreflightError extends Error {
  constructor(message, next = null) {
    super(message);
    this.next = next;
  }
}

const PLAN_TYPES = ['implementation', 'change'];
const FIELD_RE = /^ {0,3}(?:[-+][ \t]+)?[*_`]*(Review type|Plan type|Plan id|Inputs)[*_`]*[ \t]*:[ \t*_`]*(.*?)[ \t*_`]*$/i;
const FENCE_RE = /^ {0,3}(```|~~~)/;
const INDENTED_RE = /^(?: {4}|\t)/;
const AUDIT_STAGES = ['stage1', 'stage2', 'stage2-repair'];
const BINDING_FILE = 'preflight-binding.json';
const HISTORY_LIMIT = 50;
const contexts = new WeakMap();

// The packet's header lines (before the first "## " section, outside fenced and indented code): each wanted field with every value it was given.
export function packetFields(text) {
  const fields = new Map();
  let fence = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const marker = FENCE_RE.exec(line)?.[1] ?? null;
    if (fence !== null) {
      if (marker === fence) fence = null;
      continue;
    }
    if (marker !== null) {
      fence = marker;
      continue;
    }
    if (/^## /.test(line)) break;
    if (INDENTED_RE.test(line)) continue;
    const m = FIELD_RE.exec(line);
    if (m === null) continue;
    const key = m[1].toLowerCase();
    fields.set(key, [...(fields.get(key) ?? []), m[2].trim()]);
  }
  return fields;
}

// null unless the packet says "Review type: preflight". A missing, unknown or duplicated plan type is reported as a problem, not guessed.
export function packetPreflight(text) {
  const fields = packetFields(text);
  if (!(fields.get('review type') ?? []).some((v) => v.toLowerCase() === 'preflight')) return null;
  const types = (fields.get('plan type') ?? []).map((v) => v.toLowerCase());
  let planTypeProblem = null;
  if (types.length === 0) planTypeProblem = 'missing';
  else if (types.length > 1) planTypeProblem = 'duplicated';
  else if (!PLAN_TYPES.includes(types[0])) planTypeProblem = `unknown ("${types[0]}")`;
  return {
    reviewTypeCount: (fields.get('review type') ?? []).length,
    repeated: ['review type', 'plan id', 'inputs'].filter((k) => (fields.get(k) ?? []).length > 1),
    planType: planTypeProblem === null ? types[0] : null, planTypeProblem,
    planId: (fields.get('plan id') ?? [])[0] ?? null, inputs: (fields.get('inputs') ?? [])[0] ?? null,
  };
}

export function preflightContext(desc) {
  return contexts.get(desc) ?? null;
}

async function readJsonFile(file) {
  try {
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  } catch {
    return null;
  }
}

const auditResultFile = (desc, stage) => path.join(`${desc.runDir}-audit-dispatch`, stage, 'result.json');
const resolvedOf = async (file) => {
  const model = (await readJsonFile(file))?.modelResolved;
  return typeof model === 'string' && model.trim() !== '' ? model : null;
};

// The models the dispatch results report, per role (the latest seat phase wins; the auditor is the first call that resolved one), every model a seat resolved to in any phase, and every auditor call's own name.
async function resolvedModels(desc) {
  const names = {};
  const seen = {};
  for (const role of ['A', 'B']) {
    for (const phase of ['phase1', 'phase2']) {
      const model = await resolvedOf(path.join(desc.runDir, phase, role, 'result.json'));
      if (model === null) continue;
      names[role] = model;
      seen[role] = [...(seen[role] ?? []), model];
    }
  }
  const auditorCalls = [];
  for (const stage of AUDIT_STAGES) {
    const model = await resolvedOf(auditResultFile(desc, stage));
    if (model !== null) auditorCalls.push({ stage, model });
  }
  if (auditorCalls.length > 0) names.auditor = auditorCalls[0].model;
  return { names, seen, auditorCalls };
}

const readPacket = (desc) => fs.readFile(path.join(desc.runDir, 'task-packet.md'), 'utf8').catch(() => null);

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// A run that was bound to Preflight (or already staged) keeps that review type and its packet bytes: a packet that is gone, unreadable, no longer says so or changed stops the step (before the first dispatch, `rebind` allows an edited packet).
async function assertStillPreflight(desc, text, { rebind = false } = {}) {
  const binding = await readJsonFile(path.join(desc.runDir, BINDING_FILE));
  const bound = binding?.reviewType === 'preflight' || (await readJsonFile(path.join(desc.runDir, 'preflight-stage.json'))) !== null;
  if (bound && (text === null || packetPreflight(text) === null)) {
    throw new PreflightError('this run was bound to Preflight, but its packet is unreadable or no longer says "Review type: preflight". No paid call was made', 'restore the packet, or start a new run: the review type does not change inside a run');
  }
  if (bound && !rebind && typeof binding?.packetSha256 === 'string' && sha256(text) !== binding.packetSha256) {
    throw new PreflightError('this run was bound to Preflight with another packet: the packet changed after the run was bound (its body, Plan type, Plan id or Inputs). No paid call was made', 'restore the packet, or start a new run: a Preflight packet does not change inside a run');
  }
  return bound;
}

const seatsOf = (desc) => ({
  A: { model: desc.seatA.model, provider: desc.seatA.provider }, B: { model: desc.seatB.model, provider: desc.seatB.provider }, auditor: { model: desc.auditor.model, provider: desc.auditor.provider },
});

function combine(requestedCheck, resolvedCheck) {
  return {
    ...requestedCheck,
    ok: requestedCheck.ok && resolvedCheck.ok,
    refusal: requestedCheck.refusal ?? resolvedCheck.refusal,
    assurance: requestedCheck.assurance === 'advisory' || resolvedCheck.assurance === 'advisory' ? 'advisory' : 'full',
    readyBlockers: [...new Set([...requestedCheck.readyBlockers, ...resolvedCheck.readyBlockers])],
    readyPossible: requestedCheck.readyPossible && resolvedCheck.readyPossible,
  };
}

const SAME_AUTHOR_BLOCKER = '--allow-same-author: the findings are advisory and READY is impossible';

// The check over the seats as run.json names them, as the dispatchers resolved them and as each seat resolved in any earlier phase; `seats` overrides run.json's (a switch-seat in progress).
function runCheck({ desc, writerRecord, allowSameAuthor, seats = seatsOf(desc), resolvedNames = {}, seen = {} }) {
  const resolved = seatsWithResolved(seats, resolvedNames);
  const changes = aliasChanges(seats, resolved);
  const writer = writerRecord.writer;
  const requestedCheck = checkModels({ seats, writer, allowSameAuthor });
  let check = changes.length === 0 ? requestedCheck : combine(requestedCheck, checkModels({ seats: resolved, writer, allowSameAuthor }));
  for (const role of ['A', 'B']) {
    for (const model of seen[role] ?? []) {
      const provider = resolved[role].provider ?? null;
      if (!modelIdentity(model, provider).known || modelIdentity(model, provider).id === modelIdentity(resolved[role].model, provider).id) continue;
      check = combine(check, checkModels({ seats: { ...resolved, [role]: { model, provider } }, writer, allowSameAuthor }));
    }
  }
  if (allowSameAuthor === true) {
    check.assurance = 'advisory';
    check.readyBlockers = [...new Set([...check.readyBlockers, ...(check.readyBlockers.some((b) => b.startsWith('--allow-same-author')) ? [] : [SAME_AUTHOR_BLOCKER])])];
    check.readyPossible = false;
  }
  if (!writerRecord.valid) check.readyBlockers = [writerRecord.reason, ...check.readyBlockers.filter((b) => b !== writerRecord.reason)];
  check.readyPossible = check.readyPossible && writerRecord.valid;
  return { ...check, aliasChanges: changes };
}

async function appendCheck(desc, check, when, now) {
  const file = path.join(desc.runDir, 'preflight-check.json');
  const earlier = (await readJsonFile(file))?.history ?? [];
  const entry = { at: now(), when, ok: check.ok, assurance: check.assurance, identities: check.identities, aliasChanges: check.aliasChanges };
  await fs.writeFile(file, `${JSON.stringify({ ...check, checkedAt: entry.at, when, history: [...earlier, entry].slice(-HISTORY_LIMIT) }, null, 2)}\n`, 'utf8');
}

function refusalText(check) {
  return `${check.refusal}. No paid call was made`;
}

// Runs for every phase1, phase2 and audit step; does nothing for a run whose packet is not a Preflight packet.
export async function preflightGate({ desc, command, half, allowSameAuthor = false, dir = plansDir(), now = () => new Date().toISOString() }) {
  const text = await readPacket(desc);
  const info = text === null ? null : packetPreflight(text);
  const starting = command === 'phase1' && half === 'start';
  const dispatched = (await Promise.all(['A', 'B'].map((r) => fs.access(path.join(desc.runDir, 'phase1', r, 'result.json')).then(() => true, () => false)))).some(Boolean);
  const rebind = starting && !dispatched;
  await assertStillPreflight(desc, text, { rebind });
  if (info === null) return null;
  const bound = (await readJsonFile(path.join(desc.runDir, BINDING_FILE)))?.reviewType === 'preflight';
  const screened = screenProblem(text, 'the task packet (task-packet.md)') ?? screenProblem(await fs.readFile(path.join(desc.runDir, 'review-rules.md'), 'utf8').catch(() => ''), 'the review rules (review-rules.md)');
  if (screened !== null) throw new PreflightError(`${screened}. No paid call was made`, 'fix the file, then rerun this command');
  if (info.repeated.length > 0) {
    throw new PreflightError(`the packet's header has more than one "${info.repeated.map((k) => ({ 'review type': 'Review type', 'plan id': 'Plan id', inputs: 'Inputs' })[k]).join('", "')}" line; write exactly one of each. No paid call was made`, 'fix the packet, then rerun this command');
  }
  if (desc.auditor.transport !== 'cli') {
    throw new PreflightError('INCOMPLETE: the auditor route is a native agent, one session that cannot make the two separate calls Preflight needs; pick a CLI auditor. No paid call was made', 'build the seats file with a Claude or Codex CLI auditor, then run a new Preflight');
  }
  if (desc.flags.mode === 'none') {
    throw new PreflightError('a Preflight review needs the exchange: cross-review lite and pair-review mode none are refused for it. No paid call was made',
      'build the seats file again without --mode none (review-config seats), then run a new Preflight');
  }
  if (info.planTypeProblem !== null) {
    throw new PreflightError(`INCOMPLETE: the packet's "Plan type:" line is ${info.planTypeProblem}; write exactly one, implementation or change. No paid call was made`, 'fix the packet, then rerun this command');
  }
  if (info.planId === null || !PLAN_ID_RE.test(info.planId)) {
    throw new PreflightError(`the packet has no valid "Plan id:" line (plan- and a UUID); got ${info.planId === null ? 'none' : `"${info.planId}"`}. No paid call was made`, 'create the plan record at the first Preflight of the plan and put its id in the packet');
  }
  if (info.inputs === null) throw new PreflightError('the packet has no "Inputs:" line naming the folder with the plan, basis, ticket, requirements and evidence. No paid call was made', 'add the line, then rerun this command');
  const stageFile = path.join(desc.runDir, 'preflight-stage.json');
  let stage = await readJsonFile(stageFile);
  try {
    if (stage === null || (starting && !dispatched)) {
      if (!starting) throw new PreflightError('this Preflight run has no staged inputs yet', `run: review-run phase1 --run-dir ${desc.runDir} --start`);
      const staged = await stageInputs({ inputsDir: info.inputs, runDir: desc.runDir, skillDir: desc.skillDir });
      await readPlanRecord(info.planId, { dir });
      await bindDigests(info.planId, staged.digests, { policyVersion: staged.policyVersion, dir, now });
      stage = { version: 1, planId: info.planId, planType: info.planType, allowSameAuthor: allowSameAuthor === true, stagedAt: now(), digests: staged.digests, policyVersion: staged.policyVersion, seatDirs: staged.seatDirs, kindDigests: staged.kindDigests, files: staged.files };
      await fs.writeFile(stageFile, `${JSON.stringify(stage, null, 2)}\n`, 'utf8');
    } else {
      const problems = await verifyStage(stage);
      if (problems.length > 0) throw new PreflightError(`INCOMPLETE: ${problems.join('; ')}`, 'start a new Preflight run: the staged inputs of this one were altered');
    }
  } catch (err) {
    if (err instanceof StageError || err instanceof PlanRecordError) throw new PreflightError(`${err.message}. No paid call was made`, 'fix what is reported, then rerun this command');
    throw err;
  }
  const planRecord = await readPlanRecord(stage.planId, { dir }).catch((err) => { throw new PreflightError(`${err.message}. No paid call was made`, 'fix the plan record, then rerun this command'); });
  if (planRecord.digests.planDigest !== stage.digests.planDigest || planRecord.digests.basisDigest !== stage.digests.basisDigest || planRecord.digests.evidenceDigest !== stage.digests.evidenceDigest) {
    throw new PreflightError('the plan record holds other digests than the files staged for this run (the plan, basis or evidence changed after staging)', 'start a new run for the changed files (a recheck)');
  }
  const writerRecord = writerFor(planRecord, stage.digests);
  const sameAuthor = allowSameAuthor === true || stage.allowSameAuthor === true;
  const resolved = await resolvedModels(desc);
  const check = runCheck({ desc, writerRecord, allowSameAuthor: sameAuthor, resolvedNames: resolved.names, seen: resolved.seen });
  const full = { planId: stage.planId, planRevision: planRecord.planRevision, planType: stage.planType, digests: stage.digests, policyVersion: stage.policyVersion, ...check };
  await appendCheck(desc, full, `${command} --${half}`, now);
  if (!check.ok) throw new PreflightError(refusalText(check), 'pick seats and an auditor that are four different models (a human-written plan needs three), then start again; the run folder is unchanged');
  const drift = driftOf(resolved.auditorCalls);
  if (drift !== null) throw new PreflightError(`INCOMPLETE: ${drift}`, 'start a new Preflight run');
  if (!bound || rebind) await fs.writeFile(path.join(desc.runDir, BINDING_FILE), `${JSON.stringify({ reviewType: 'preflight', planId: stage.planId, planType: stage.planType, inputs: info.inputs, packetSha256: sha256(text), boundAt: now() }, null, 2)}\n`, 'utf8');
  const writerModels = normalizeWriter(writerRecord.writer).identities.map((w) => ({ model: w.model, provider: w.provider }));
  contexts.set(desc, { planId: stage.planId, planType: stage.planType, seatDirs: stage.seatDirs, check: full, resolved: resolved.names, seen: resolved.seen, writerModels, allowSameAuthor: sameAuthor });
  return contexts.get(desc);
}

function driftOf(calls) {
  const drift = calls.find((c) => modelIdentity(c.model).id !== modelIdentity(calls[0].model).id);
  return drift ? `the auditor resolved to ${modelIdentity(drift.model).id} on ${drift.stage} but to ${modelIdentity(calls[0].model).id} on ${calls[0].stage}: one auditor must make every call` : null;
}

// A sentence when the auditor calls on disk resolved to more than one identity; the audit finish asks before it publishes.
export async function auditorDrift(desc) {
  return driftOf((await resolvedModels(desc)).auditorCalls);
}

// The model identity of one finished auditor call against every identity of both seats, the writer and the earliest model any auditor call resolved to; a sentence when it clashes or is not proven, else null.
export async function auditorCallProblem(desc, stage, resolved) {
  const ctx = contexts.get(desc);
  if (!ctx) return null;
  let first = null;
  for (const name of AUDIT_STAGES) {
    first = await resolvedOf(auditResultFile(desc, name));
    if (first !== null) break;
  }
  if (first !== null && (typeof resolved !== 'string' || resolved.trim() === '')) return `this auditor call reported no model, so it is not proven to be the ${modelIdentity(first).id} that an earlier call resolved to`;
  const seats = ['A', 'B'].flatMap((role) => [...new Set([ctx.resolved[role] ?? desc[`seat${role}`].model, ...(ctx.seen?.[role] ?? [])])].map((model) => ({ role, model, provider: desc[`seat${role}`].provider })));
  return checkCallModel({ resolved, first, seats, writer: ctx.allowSameAuthor ? [] : ctx.writerModels });
}

// switch-seat: the identity check over the seats as they would be after the move; null for a run that is not Preflight.
export async function checkSwitch({ desc, next, dir = plansDir() }) {
  const text = await readPacket(desc);
  await assertStillPreflight(desc, text);
  if (text === null || packetPreflight(text) === null) return null;
  const stage = await readJsonFile(path.join(desc.runDir, 'preflight-stage.json'));
  if (stage === null) throw new PreflightError('this Preflight run has no staged inputs, so a switch cannot be checked against the writer', `run: review-run phase1 --run-dir ${desc.runDir} --start`);
  const planRecord = await readPlanRecord(stage.planId, { dir }).catch((err) => { throw new PreflightError(err.message); });
  const { names, seen } = await resolvedModels(desc);
  for (const [role, key] of [['A', 'seatA'], ['B', 'seatB'], ['auditor', 'auditor']]) {
    if (next[key].model === desc[key].model) continue;
    delete names[role];
    delete seen[role];
  }
  return runCheck({ desc, writerRecord: writerFor(planRecord, stage.digests), allowSameAuthor: stage.allowSameAuthor === true, seats: seatsOf(next), resolvedNames: names, seen });
}
