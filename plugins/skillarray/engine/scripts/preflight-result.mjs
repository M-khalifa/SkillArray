// Preflight result: joins policy, effects, plan-check, auditor record, writer record, isolation proof, expiries and current digests
// into one verified run record (design v4 sections 6-8, 11), and renders the headline, report and manifest from that record only.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AuditorStageError, recordCandidateDecision, toReadinessInput, unansweredObligations } from './auditor-stage.mjs';
import { renameRetry } from './path-utils.mjs';
import { checkPlan } from './plan-check.mjs';
import { PLAN_ID_RE, PlanRecordError, plansDir, readPlanRecord, recordRun, writerFor } from './plan-record.mjs';
import { canonicalJson, indicatorQuestions, isQuestionOpen, loadPolicy, obligationsFor, questionEffects, resolveEffects, timingToObligations } from './preflight-policy.mjs';
import { STALE, checkValidity, headlineOf, reduceReadiness, renderHeadline } from './preflight-readiness.mjs';
import { verifyStage } from './preflight-stage.mjs';
import { readRunDescriptor } from './run-descriptor.mjs';
import { ISOLATION_TESTS, POSITIVE_CHECKS, attemptEvidenceRecorded, decodeMechanism, recordMechanism, verifyRecord as verifyQualification } from './qualification-record.mjs';

export const RESULT_VERSION = 1;
export class ResultError extends Error {}

// Section 8 isolation tests: each must have passed for a seat route on this OS before a result may rest on it.
export { ISOLATION_TESTS };

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

async function readJson(file) {
  try {
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  const text = `${JSON.stringify(data, null, 2)}\n`;
  await fs.writeFile(temp, text, 'utf8');
  await renameRetry(temp, file);
  return text;
}

// An effect removal as the auditor is shown it: the operator's own auditorVisible flag is never part of it.
export function stagedRemoval(removal) {
  const { auditorVisible, ...exclusion } = isObject(removal?.exclusion) ? removal.exclusion : {};
  return { effect: removal?.effect, exclusion };
}

const removalKey = (removal) => canonicalJson(stagedRemoval(removal));
export const stagedRemovalsFile = (runDir) => path.join(`${path.resolve(runDir)}-audit-input`, 'stage2', 'inputs', 'effect-removals.json');

// A removal is auditor-visible only when stage 2 was staged with that very removal; the flag in the operator's file proves nothing.
async function visibleRemovals(runDir, removals) {
  const shown = new Set(((await readJson(stagedRemovalsFile(runDir))) ?? []).map(removalKey));
  return (Array.isArray(removals) ? removals : []).map((r) => (isObject(r?.exclusion) ? { ...r, exclusion: { ...r.exclusion, auditorVisible: shown.has(removalKey(r)) } } : r));
}

const writerModelsOf = (writerCheck) => (writerCheck?.writer?.models ?? []).filter((m) => typeof m?.model === 'string' && m.model !== '').map((m) => ({ model: m.model, provider: m.provider }));

// Effects the auditor raised in its stage 2 output: [{ effect, reason }]; a malformed entry is a protocol failure.
function auditRaised(audit, failures) {
  if (audit?.raisedEffects === undefined) return [];
  if (!Array.isArray(audit.raisedEffects)) {
    failures.push('the auditor result has a raisedEffects that is not a list');
    return [];
  }
  const out = [];
  for (const r of audit.raisedEffects) {
    if (isObject(r) && typeof r.effect === 'string' && typeof r.reason === 'string' && r.reason.trim() !== '') out.push({ effect: r.effect, reason: r.reason });
    else failures.push('the auditor raised an effect without an effect name and a reason');
  }
  return out;
}

/** What stage 2 output keeps when it fails validation: its FAILED obligation states and its defect findings; null when it has none. */
export function salvageStage2(doc) {
  if (!isObject(doc)) return null;
  const failed = new Map();
  for (const s of Array.isArray(doc.obligationStates) ? doc.obligationStates : []) {
    if (isObject(s) && typeof s.id === 'string' && s.id !== '' && s.state === 'FAILED' && !failed.has(s.id)) failed.set(s.id, { id: s.id, state: 'FAILED' });
  }
  const seen = new Set();
  const findings = [];
  for (const f of Array.isArray(doc.findings) ? doc.findings : []) {
    const keep = isObject(f) && typeof f.id === 'string' && f.id !== '' && !seen.has(f.id) && (f.effect === 'defect' || (f.effect === 'sets-state' && f.state === 'FAILED' && failed.has(f.obligationId)));
    if (keep) {
      seen.add(f.id);
      findings.push(f);
    }
  }
  if (failed.size === 0 && findings.length === 0) return null;
  return { version: 1, obligationStates: [...failed.values()], findings, claims: [], gaps: [], candidates: [] };
}

export const qualificationsFile = (dir = plansDir()) => path.join(path.dirname(dir), 'qualifications.json');

/**
 * Isolation proof per seat route: qualifications is a list of whole records (see qualification-record.mjs).
 * cliVersions maps a runtime to the CLI versions this run's seats recorded (null = a seat recorded none).
 * Returns { failures, expiries, limits }; no matching record, a test not 'pass', or a record that cannot be backed
 * (other CLI version, missing or changed transcript, failed positive check, expired) is "isolation not shown".
 * limits lists the policy variants under which the record found a seat not isolated, and the record's knownLimits (the loopback
 * limit of a permission profile); they do not block.
 * A seat's mechanism ('profile' or 'sandbox'; absent = the legacy read-only route) picks the record: a Codex seat started under a
 * profile needs the profile record, any other seat the legacy one.
 */
export function isolationFailures({ qualifications = [], skill, seats = [], os, cliVersions = {}, now = new Date() }) {
  const failures = [];
  const expiries = [];
  const limits = [];
  const list = Array.isArray(qualifications) ? qualifications : [];
  for (const seat of seats) {
    if (seat.transport !== 'cli') {
      failures.push(`isolation not shown: seat ${seat.role} is a native subagent (${seat.runtime}); its boundary has no qualification`);
      continue;
    }
    const mechanism = seat.runtime === 'codex' && seat.mechanism === 'profile' ? 'profile' : 'sandbox';
    const q = list.find((x) => x?.skill === skill && x?.runtime === seat.runtime && x?.os === os && recordMechanism(x) === mechanism);
    const unknown = list.find((x) => x?.skill === skill && x?.runtime === seat.runtime && x?.os === os && recordMechanism(x) === null);
    if (!q && unknown) {
      failures.push(`isolation not shown: the ${seat.runtime} qualification on ${os} (${skill}) has an unknown mechanism "${unknown.mechanism}"; it must be sandbox or profile`);
      continue;
    }
    if (!q) {
      failures.push(`isolation not shown: no qualification for a ${seat.runtime} seat on ${os} (${skill})${mechanism === 'profile' ? ', mechanism profile' : ''}`);
      continue;
    }
    const open = ISOLATION_TESTS.filter((t) => q.tests?.[t] !== 'pass');
    if (open.length > 0) {
      failures.push(`isolation not shown: ${seat.runtime} seat on ${os}: ${open.map((t) => `${t} ${q.tests?.[t] ?? 'not run'}`).join(', ')}`);
      continue;
    }
    const used = cliVersions[seat.runtime] ?? [];
    const distinct = [...new Set(used)];
    let current = null;
    if (used.length === 0 || distinct.includes(null)) failures.push(`isolation not shown: ${seat.runtime} seat on ${os}: the run did not record the ${seat.runtime} CLI version it used; re-run`);
    else if (distinct.length > 1) failures.push(`isolation not shown: ${seat.runtime} seat on ${os}: the run used several ${seat.runtime} CLI versions: ${distinct.sort().join(', ')}`);
    else current = distinct[0];
    if (current === null) continue;
    const { problems } = verifyQualification(q, { currentCliVersion: current, now, requirePositive: POSITIVE_CHECKS[seat.runtime] });
    if (problems.length > 0) {
      failures.push(...problems.map((p) => `isolation not shown: ${seat.runtime} seat on ${os}: ${p}`));
      continue;
    }
    if (!attemptEvidenceRecorded(q)) limits.push(`limit: a ${seat.runtime} seat on ${os}: attempt evidence not recorded (the qualification record predates it; re-run qualify to record it)`);
    if (typeof q.expiresAt === 'string') expiries.push(q.expiresAt);
    for (const known of Array.isArray(q.knownLimits) ? q.knownLimits : []) if (typeof known === 'string' && known !== '') limits.push(`limit: a ${seat.runtime} seat on ${os}: ${known}`);
    if (Array.isArray(q.notIsolatedUnder) && q.notIsolatedUnder.length > 0) limits.push(`limit: a ${seat.runtime} seat on ${os} was not isolated under ${q.notIsolatedUnder.join(', ')} (a broad allow outside the seat's own settings); the other variants held`);
  }
  return { failures: [...new Set(failures)], expiries, limits: [...new Set(limits)] };
}

const VERDICT_LINE = /^\W*(?:(?:verdict|opinion|recommendation)\W*:\s*)?(NO[ _-]?GO|GO)\b[\s.:,|-]*(.*)$/i;

// A seat's own GO / NO GO lines: shown as opinions, never as reasons.
export function seatOpinions(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = VERDICT_LINE.exec(line.trim());
    if (m) out.push({ verdict: /^go$/i.test(m[1]) ? 'GO' : 'NO GO', text: m[2].trim().slice(0, 200) });
  }
  return out.slice(0, 5);
}

const writerVendor = (writer) => {
  const vendors = new Set((writer?.models ?? []).map((m) => m?.provider).filter((p) => typeof p === 'string' && p !== ''));
  return vendors.size === 1 ? [...vendors][0] : null;
};

/**
 * The pure join. input: { runId, planId, planRevision, planType, word, declaredEffects, policy, audit, decisions, auditorModels,
 *   planCheck, questions, effects {raised, removals}, writerCheck {writer, valid, reason}, assurance, vendors, binding, expiries,
 *   isolation {failures, expiries}, extraFailures, seatOpinions, planText, now }
 * Returns the run record; nothing is read or written.
 */
export function assembleRecord(input) {
  const now = input.now ?? (() => new Date().toISOString());
  const failures = [...(input.extraFailures ?? [])];
  let audit = input.audit ? { obligationStates: [], findings: [], candidates: [], claims: [], gapDispositions: [], calls: [], gaps: [], decisions: [], protocolFailures: [], openCandidates: [], ...input.audit } : null;
  if (audit === null) failures.push('the auditor result is missing: no verified audit exists for this run');
  if (audit !== null && ![1, 2].every((n) => audit.calls.some((c) => c?.stage === n))) failures.push('the auditor result records no proof of both calls (stage 1 and stage 2)');
  const raisedByAuditor = auditRaised(input.audit, failures);
  const decisionNotes = [];
  if (audit !== null) {
    for (const d of input.decisions ?? []) {
      try {
        audit = recordCandidateDecision(audit, d.id, { ...d, auditorModels: input.auditorModels ?? [], seats: input.seatModels ?? [], writer: writerModelsOf(input.writerCheck) });
        decisionNotes.push({ id: d.id, status: d.status, kind: d.kind, by: d.by });
      } catch (err) {
        if (!(err instanceof AuditorStageError)) throw err;
        failures.push(`candidate decision ${d?.id ?? '?'} refused: ${err.message}`);
      }
    }
  }
  const ri = audit === null
    ? { obligationStates: [], findings: [], openCandidates: [], protocolFailures: [], unverifiedClaims: [], unresolvedGaps: [] }
    : toReadinessInput(audit);
  const w = input.writerCheck?.writer ?? null;
  const writer = {
    kind: w && input.writerCheck.valid ? w.kind : 'unknown',
    attested: Boolean(w?.attestation) && input.writerCheck?.valid === true,
    vendor: writerVendor(w),
  };
  if (input.writerCheck && !input.writerCheck.valid) failures.push(`writer record: ${input.writerCheck.reason}`);
  const policy = input.policy;
  const effectsIn = { declared: input.declaredEffects ?? [], raised: [...(input.effects?.raised ?? []), ...raisedByAuditor], removals: input.effects?.removals ?? [] };
  const inventory = audit?.expected?.obligations;
  const derivedStates = timingToObligations(input.planCheck);
  const effective = resolveEffects({ ...effectsIn, indicators: [{ effects: (input.questions ?? []).flatMap((q) => questionEffects(q)) }] }, policy).effects;
  const requiredIds = obligationsFor({ planType: input.planType, effects: effective }, policy).map((o) => o.id);
  let unjudged = [];
  if (raisedByAuditor.length > 0 && Array.isArray(inventory)) {
    unjudged = requiredIds.filter((id) => !inventory.includes(id));
    const names = [...new Set(raisedByAuditor.map((r) => r.effect))];
    if (unjudged.length > 0) failures.push(`${names.length > 1 ? 'effects' : 'effect'} ${names.join(', ')} ${names.length > 1 ? 'were' : 'was'} raised after the inventory was fixed: ${unjudged.join(', ')} never went to the auditor; declare the effect and run again`);
  }
  // Every obligation the result needs must carry an auditor state; a missing one is a protocol failure, not UNKNOWN.
  if (audit !== null) failures.push(...unansweredObligations(audit, requiredIds.filter((id) => !unjudged.includes(id))));
  const reduced = reduceReadiness({
    planType: input.planType, policy,
    effects: effectsIn,
    questions: input.questions ?? [],
    derivedStates,
    obligationStates: ri.obligationStates, findings: ri.findings, openCandidates: ri.openCandidates,
    unverifiedClaims: ri.unverifiedClaims, unresolvedGaps: ri.unresolvedGaps, complete: audit === null ? undefined : audit.complete === true,
    protocolFailures: [...ri.protocolFailures, ...(input.isolation?.failures ?? []), ...failures],
    basisChanged: false, writer, assurance: input.assurance === 'advisory' ? 'advisory' : 'full', vendors: input.vendors ?? [],
    binding: input.binding, evidenceExpiries: [...(input.expiries ?? []), ...(input.isolation?.expiries ?? [])],
  });
  const at = now();
  return {
    version: RESULT_VERSION, kind: 'preflight-result', runId: input.runId, planId: input.planId, planRevision: input.planRevision ?? null, at,
    word: input.word ?? null, planType: input.planType, policyVersion: policy.policyVersion, policyDigest: policy.policyDigest,
    headline: reduced.headline, headlineLine: reduced.headlineLine, layout: reduced.layout, binding: reduced.binding, validUntil: reduced.validUntil,
    assurance: reduced.assurance, reasons: reduced.reasons, downgraded: reduced.downgraded, effects: reduced.effects, obligations: reduced.obligations,
    questions: (input.questions ?? []).map((q) => ({ id: q.id, question: q.question, effects: q.effects, conditional: q.conditional === true, answered: !isQuestionOpen(q) })),
    raisedEffects: raisedByAuditor,
    findings: audit?.findings ?? [], candidates: audit?.candidates ?? [], decisions: decisionNotes,
    audit: { sha256: input.auditSha ?? null, complete: audit?.complete === true, calls: audit?.calls?.length ?? 0, protocolFailures: audit?.protocolFailures ?? [] },
    writer: { kind: writer.kind, attested: writer.attested, valid: input.writerCheck?.valid === true },
    isolation: { failures: input.isolation?.failures ?? [], limits: input.isolation?.limits ?? [] },
    planCheck: input.planCheck ? { digest: input.planCheck.digest ?? null, structured: input.planCheck.structured === true, timing: input.planCheck.timing?.status ?? null, errors: (input.planCheck.problems ?? []).filter((p) => p.severity === 'error').length } : null,
    seatOpinions: input.seatOpinions ?? {},
  };
}

// A record may be published only when it is whole: bound, tied to the audit it was built from, with a headline its reasons give.
export function verifyRecord(record, { policy = null, auditSha = null } = {}) {
  const problems = [];
  if (!isObject(record) || record.kind !== 'preflight-result' || record.version !== RESULT_VERSION) return ['not a Preflight result record (version 1)'];
  for (const k of ['runId', 'planId', 'headline', 'headlineLine', 'policyVersion']) if (typeof record[k] !== 'string' || record[k] === '') problems.push(`${k} is missing`);
  if (typeof record.planId === 'string' && !PLAN_ID_RE.test(record.planId)) problems.push('planId is not a plan id');
  for (const k of ['planDigest', 'basisDigest', 'evidenceDigest', 'policyVersion']) if (typeof record.binding?.[k] !== 'string' || record.binding[k].trim() === '') problems.push(`binding.${k} is missing`);
  if (!Array.isArray(record.reasons)) problems.push('reasons is not a list');
  else if (headlineOf(record.reasons) !== record.headline) problems.push(`headline ${record.headline} is not what the reasons give (${headlineOf(record.reasons)})`);
  if (!/^[0-9a-f]{64}$/.test(String(record.audit?.sha256 ?? ''))) problems.push('the record names no audit result hash');
  else if (auditSha !== null && record.audit.sha256 !== auditSha) problems.push('the audit result changed after this record was built');
  if (policy !== null && (record.policyVersion !== policy.policyVersion || record.policyDigest !== policy.policyDigest)) problems.push('the record was built with another policy than the one loaded');
  if (record.headline === 'READY FOR APPROVAL' && (record.audit?.complete !== true || (record.reasons ?? []).length > 0)) problems.push('READY needs a complete audit and no reasons');
  return problems;
}

const FIELD = (name) => new RegExp(`^\\W*${name}\\W*:[ \\t*_\`]*(.*?)[ \\t*_\`]*$`, 'im');

function packetHead(text) {
  const all = String(text ?? '');
  const body = /^## /m.exec(all);
  return body === null ? all : all.slice(0, body.index);
}

export function packetWordAndEffects(text) {
  const head = packetHead(text);
  const word = FIELD('Word').exec(head)?.[1] ?? null;
  const raw = FIELD('Declared effects').exec(head)?.[1] ?? '';
  const effects = raw === '' || /^none$/i.test(raw) ? [] : raw.split(',').map((e) => e.trim()).filter(Boolean);
  return { word, effects };
}

async function readPlanText(stage) {
  const dir = path.join(stage.seatDirs?.A ?? '', 'plan');
  const names = (await fs.readdir(dir).catch(() => [])).sort();
  const name = names.find((n) => /\.(md|markdown|txt)$/i.test(n)) ?? names[0];
  if (name === undefined) return null;
  return fs.readFile(path.join(dir, name), 'utf8').catch(() => null);
}

const KIND_OF = { implementation: 'implementation', recovery: 'recovery', change: 'change', migration: 'change' };

// The plan revision this run was staged at: the run's own entry, else the revision of its plan digest (the current one when the digest is still current).
function revisionOfRun(planRecord, runId, digests) {
  const own = (planRecord.runs ?? []).find((r) => r.runId === runId)?.planRevision;
  if (Number.isInteger(own)) return own;
  if (planRecord.digests?.planDigest === digests?.planDigest) return planRecord.planRevision;
  return (planRecord.revisions ?? []).find((r) => r.planDigest === digests?.planDigest)?.planRevision ?? null;
}

/** Reads everything the join needs from a finished run folder. */
export async function gatherRun(runDir, { desc: given = null, plansDirPath = plansDir(), qualPath = qualificationsFile(plansDirPath), platform = process.platform, policy = loadPolicy() } = {}) {
  const run = path.resolve(runDir);
  const pf = path.join(run, 'preflight');
  const stage = await readJson(path.join(run, 'preflight-stage.json'));
  if (stage === null) throw new ResultError(`${run} has no preflight-stage.json: it is not a staged Preflight run`);
  const packet = await fs.readFile(path.join(run, 'task-packet.md'), 'utf8').catch(() => '');
  const { word, effects: declaredEffects } = packetWordAndEffects(packet);
  const check = await readJson(path.join(run, 'preflight-check.json'));
  const extraFailures = [];
  if (check === null) extraFailures.push('preflight-check.json is missing or unreadable: the model check never ran for this run');
  const desc = given ?? (await readRunDescriptor(run).catch(() => null));
  if (desc === null) extraFailures.push('run.json is unreadable: the seats and their isolation are unknown');
  const stageProblems = await verifyStage(stage).catch((err) => [`staged inputs unreadable: ${err.message}`]);
  for (const p of stageProblems) extraFailures.push(`staged inputs: ${p}`);
  let planRecord = null;
  try {
    planRecord = await readPlanRecord(stage.planId, { dir: plansDirPath });
  } catch (err) {
    if (!(err instanceof PlanRecordError)) throw err;
    extraFailures.push(`plan record: ${err.message}`);
  }
  const auditFile = path.join(pf, 'audit-result.json');
  const auditText = await fs.readFile(auditFile, 'utf8').catch(() => null);
  let audit = null;
  try {
    audit = auditText === null ? null : JSON.parse(auditText.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  } catch (err) {
    extraFailures.push(`the auditor result is not valid JSON: ${err.message}`);
  }
  const planText = await readPlanText(stage);
  const kind = KIND_OF[word] ?? (stage.planType === 'implementation' ? 'implementation' : 'change');
  const planCheck = planText === null ? null : checkPlan(planText, { kind, file: 'plan' });
  const answers = (await readJson(path.join(pf, 'answers.json'))) ?? {};
  const questions = indicatorQuestions(planText ?? '', planCheck, { word }).map((q) => (isObject(answers[q.id]) ? { ...q, answer: answers[q.id] } : q));
  const effectsDoc = (await readJson(path.join(pf, 'effects-input.json'))) ?? {};
  const effects = { ...effectsDoc, removals: await visibleRemovals(run, effectsDoc.removals) };
  const expiriesDoc = await readJson(path.join(pf, 'expiries.json'));
  const decisionsDoc = await readJson(path.join(pf, 'decisions.json'));
  const quals = (await readJson(qualPath)) ?? [];
  const actors = desc ? [desc.seatA, desc.seatB] : [];
  const route = desc?.skill ?? 'cross-review';
  const opinions = {};
  for (const role of ['A', 'B']) {
    const text = await fs.readFile(path.join(run, 'phase1', 'original', `${role}-findings.md`), 'utf8').catch(() => fs.readFile(path.join(run, 'phase1', `${role}-findings.md`), 'utf8').catch(() => ''));
    const found = seatOpinions(text);
    if (found.length > 0) opinions[role] = found;
  }
  const writerCheck = planRecord === null ? { writer: null, valid: false, reason: "no plan record: the plan's authorship is unknown" } : writerFor(planRecord, stage.digests);
  const calls = Array.isArray(audit?.calls) ? audit.calls : [];
  const planRevision = planRecord === null ? null : revisionOfRun(planRecord, path.basename(run), stage.digests);
  if (planRecord !== null && planRevision === null) extraFailures.push("plan record: it holds no revision for this run's plan digest");
  const seatModels = [];
  const cliVersions = {};
  const mechanisms = {};
  for (const [role, seat] of [['A', desc?.seatA], ['B', desc?.seatB]]) {
    if (seat?.model) seatModels.push({ role, model: seat.model, provider: seat.provider });
    for (const phase of ['phase1', 'phase2']) {
      const seatResult = await readJson(path.join(run, phase, role, 'result.json'));
      const resolved = seatResult?.modelResolved;
      if (typeof resolved === 'string' && resolved.trim() !== '') seatModels.push({ role, model: resolved, provider: seat?.provider });
      if (seatResult !== null && seat?.transport === 'cli') {
        const decoded = decodeMechanism(seatResult.mechanism);
        if (decoded === null) extraFailures.push(`isolation not shown: seat ${role} recorded an unknown sandbox mechanism "${seatResult.mechanism}" in ${phase}; it must be sandbox or profile`);
        else (mechanisms[role] ??= new Set()).add(decoded);
      }
      if (seatResult !== null && seat?.transport === 'cli') (cliVersions[seat.runtime] ??= []).push(typeof seatResult.cliVersion === 'string' && seatResult.cliVersion !== '' ? seatResult.cliVersion : null);
    }
  }
  for (const [role, set] of Object.entries(mechanisms)) if (set.size > 1) extraFailures.push(`isolation not shown: seat ${role} recorded different sandbox mechanisms in its phases (${[...set].sort().join(', ')}); re-run`);
  return {
    runId: path.basename(run), planId: stage.planId, planRevision, planType: stage.planType, word, declaredEffects, policy, seatModels,
    audit, auditSha: auditText === null ? null : sha256(auditText), decisions: Array.isArray(decisionsDoc) ? decisionsDoc : [],
    auditorModels: [desc?.auditor?.model, ...calls.map((c) => c.model)].filter((m) => typeof m === 'string' && m !== ''),
    planCheck, questions, effects, writerCheck, assurance: check?.assurance === 'advisory' || stage.allowSameAuthor === true ? 'advisory' : 'full',
    vendors: [...new Set([desc?.seatA?.provider, desc?.seatB?.provider, desc?.auditor?.provider].filter((p) => typeof p === 'string' && p !== ''))],
    binding: { planDigest: stage.digests?.planDigest, basisDigest: stage.digests?.basisDigest, evidenceDigest: stage.digests?.evidenceDigest, policyVersion: stage.policyVersion ?? policy.policyVersion },
    expiries: Array.isArray(expiriesDoc) ? expiriesDoc : [],
    isolation: isolationFailures({ qualifications: quals, skill: route, seats: actors.map((a) => ({ role: a.role, runtime: a.runtime, transport: a.transport, mechanism: mechanisms[a.role]?.size === 1 ? [...mechanisms[a.role]][0] : undefined })), os: platform, cliVersions, now: new Date() }),
    extraFailures, seatOpinions: opinions, planText,
  };
}

/** The effective effects of a staged run (declared, indicator-derived, raised, minus valid removals): what the stage 2 inventory must cover. */
export async function runEffects(runDir, { policy = loadPolicy() } = {}) {
  const run = path.resolve(runDir);
  const pf = path.join(run, 'preflight');
  const stage = await readJson(path.join(run, 'preflight-stage.json'));
  if (stage === null) throw new ResultError(`${run} has no preflight-stage.json: it is not a staged Preflight run`);
  const { word, effects: declared } = packetWordAndEffects(await fs.readFile(path.join(run, 'task-packet.md'), 'utf8').catch(() => ''));
  const planText = await readPlanText(stage);
  const planCheck = planText === null ? null : checkPlan(planText, { kind: KIND_OF[word] ?? (stage.planType === 'implementation' ? 'implementation' : 'change'), file: 'plan' });
  const answers = (await readJson(path.join(pf, 'answers.json'))) ?? {};
  const questions = indicatorQuestions(planText ?? '', planCheck, { word }).map((q) => (isObject(answers[q.id]) ? { ...q, answer: answers[q.id] } : q));
  const extra = (await readJson(path.join(pf, 'effects-input.json'))) ?? {};
  return resolveEffects({ declared, indicators: [{ effects: questions.flatMap((q) => questionEffects(q)) }], raised: extra.raised, removals: await visibleRemovals(run, extra.removals) }, policy).effects;
}

/** Gather, join, verify, publish: preflight/result.json exists only after the record verified. */
export async function finalizeRun(runDir, options = {}) {
  const input = await gatherRun(runDir, options);
  const record = assembleRecord({ ...input, now: options.now });
  const problems = verifyRecord(record, { policy: input.policy, auditSha: input.auditSha });
  if (input.auditSha === null) problems.push('no audit result to build the record from');
  if (problems.length > 0) throw new ResultError(`the result record did not verify, so nothing was published: ${problems.join('; ')}`);
  const pf = path.join(path.resolve(runDir), 'preflight');
  if (input.planCheck) await writeJson(path.join(pf, 'plan-check.json'), input.planCheck);
  const text = await writeJson(path.join(pf, 'result.json'), record);
  if (input.planRevision !== null) await recordRun(record.planId, { runId: record.runId, planRevision: record.planRevision, headline: record.headline, resultSha256: sha256(text) }, { dir: options.plansDirPath ?? plansDir(), now: options.now });
  return { record, input };
}

/** The headline as a reader must see it now: STALE when a binding moved or the evidence expired, else the stored headline. */
export async function currentHeadline(record, { plansDirPath = plansDir(), now = new Date() } = {}) {
  const current = await currentBinding(record, { plansDirPath }).catch(() => ({}));
  return { text: renderHeadline(record, current, now), validity: checkValidity(record, current, now), current };
}

/** The current binding a stored result is compared with: the plan record's digests and the loaded policy version. */
export async function currentBinding(record, { plansDirPath = plansDir(), policy = loadPolicy() } = {}) {
  const plan = await readPlanRecord(record.planId, { dir: plansDirPath });
  return { planDigest: plan.digests.planDigest, basisDigest: plan.digests.basisDigest, evidenceDigest: plan.digests.evidenceDigest, policyVersion: policy.policyVersion };
}

/** A stored record, verified against the audit file it names and the hash the plan record kept when it was published; throws when it does not verify. */
export async function readVerifiedResult(runDir, { policy = loadPolicy(), plansDirPath = plansDir() } = {}) {
  const run = path.resolve(runDir);
  const pf = path.join(run, 'preflight');
  const resultText = await fs.readFile(path.join(pf, 'result.json'), 'utf8').catch(() => null);
  let record = null;
  try {
    record = resultText === null ? null : JSON.parse(resultText.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  } catch {
    record = null;
  }
  if (record === null) throw new ResultError(`${path.join(pf, 'result.json')} does not exist or is not valid JSON: no verified result for this run`);
  const auditText = await fs.readFile(path.join(pf, 'audit-result.json'), 'utf8').catch(() => null);
  const problems = verifyRecord(record, { policy, auditSha: auditText === null ? null : sha256(auditText) });
  if (auditText === null) problems.push('audit-result.json is missing');
  const plan = typeof record.planId === 'string' ? await readPlanRecord(record.planId, { dir: plansDirPath }).catch(() => null) : null;
  const kept = plan?.runs?.find((r) => r.runId === path.basename(run))?.resultSha256;
  if (plan === null) problems.push('the plan record is missing, so the stored result cannot be checked against the hash kept at publication');
  else if (typeof kept !== 'string' || kept !== sha256(resultText)) problems.push('the stored result changed after it was published (its hash is not the one the plan record kept): rerun review-run audit --finish to publish it again');
  if (problems.length > 0) throw new ResultError(`the stored result did not verify: ${problems.join('; ')}`);
  return record;
}

const reasonLine = (r) => `- ${r.headline}: ${r.kind}${r.subject ? ` (${r.subject})` : ''}${r.detail ? `: ${r.detail}` : ''}`;

/** The text for the reader: the headline (STALE when the bindings moved), then every reason, opinions and caveats. */
export function renderReport(record, current, now = new Date()) {
  const lines = [`# Preflight result: ${record.runId}`, '', renderHeadline(record, current, now), '', `Plan ${record.planId}, revision ${record.planRevision ?? 'unknown'}, ${record.planType}${record.word ? ` (${record.word})` : ''}; assurance ${record.assurance}; policy ${record.policyVersion}.`];
  lines.push('', '## Reasons', ...(record.reasons.length > 0 ? record.reasons.map(reasonLine) : ['- none']));
  if (record.downgraded.length > 0) lines.push('', '## Downgraded by the auditor', ...record.downgraded.map((f) => `- ${f.id}: ${f.severity ?? ''} ${f.summary ?? ''} (marked editorial)`));
  lines.push('', '## Findings', ...(record.findings.length > 0 ? record.findings.map((f) => `- ${f.id} [${f.effect}]${f.severity ? ` ${f.severity}` : ''}: ${f.summary ?? ''}`) : ['- none']));
  const open = record.candidates.filter((c) => c.status === 'open');
  lines.push('', '## Candidates', ...(record.candidates.length > 0 ? record.candidates.map((c) => `- ${c.id} [${c.status}${c.material ? ', material' : ''}]: ${c.summary ?? ''}${c.decidedBy ? ` (decided by ${c.decidedBy}, ${c.decisionKind})` : ''}`) : ['- none']));
  if (open.length > 0) lines.push(`${open.length} candidate(s) still open: record a decision with preflight.mjs decide.`);
  const openQuestions = (record.questions ?? []).filter((q) => q.answered !== true);
  if (openQuestions.length > 0) lines.push('', '## Open questions', ...openQuestions.map((q) => `- ${q.id}${q.conditional ? ' (answer applies: true or false)' : ''}: ${q.question}`), 'Answer each with: preflight.mjs answer --run-dir <run dir> --question <id> --reason <text> --evidence <text>.');
  lines.push('', '## Seat opinions (not reasons)', ...(Object.keys(record.seatOpinions).length > 0 ? Object.entries(record.seatOpinions).flatMap(([role, list]) => list.map((o) => `- seat ${role}: ${o.verdict}${o.text ? ` ${o.text}` : ''}`)) : ['- none']));
  lines.push('', '## Obligations', ...record.obligations.map((o) => `- ${o.id}: ${o.state}`));
  const limits = record.isolation.limits ?? [];
  if (record.isolation.failures.length > 0 || limits.length > 0) lines.push('', '## Isolation', ...record.isolation.failures.map((f) => `- ${f}`), ...limits.map((l) => `- ${l}`));
  return `${lines.join('\n')}\n`;
}

/** The manifest of a Preflight run: what was read and how the result was built, with file hashes. */
export async function buildManifest(runDir, record, { validity = { stale: false, causes: [] } } = {}) {
  const run = path.resolve(runDir);
  const pf = path.join(run, 'preflight');
  const files = {};
  for (const name of (await fs.readdir(pf).catch(() => [])).sort()) {
    const stat = await fs.stat(path.join(pf, name)).catch(() => null);
    if (stat?.isFile() && !name.endsWith('.tmp')) files[`preflight/${name}`] = sha256(await fs.readFile(path.join(pf, name)));
  }
  const calls = (await readJson(path.join(pf, 'audit-result.json')))?.calls ?? [];
  return {
    version: 1, kind: 'preflight-manifest', runId: record.runId, planId: record.planId, planRevision: record.planRevision, at: new Date().toISOString(),
    headline: validity.stale ? STALE : record.headline, storedHeadline: record.headline, validity, binding: record.binding, validUntil: record.validUntil, policyVersion: record.policyVersion, assurance: record.assurance,
    layout: record.layout, auditorCalls: calls.map((c) => ({ stage: c.stage, model: c.model ?? null, sessionId: c.sessionId ?? c.threadId ?? null })),
    decisions: record.decisions, files,
  };
}

/** review-run manifest / report for a Preflight run: from the verified record only. */
export async function preflightStep(command, runDir, { out = null, json = false, now = new Date(), plansDirPath = plansDir() } = {}) {
  const record = await readVerifiedResult(runDir, { plansDirPath });
  const { current, validity } = await currentHeadline(record, { plansDirPath, now });
  if (command === 'manifest') {
    const manifest = await buildManifest(runDir, record, { validity });
    const file = path.join(path.resolve(runDir), 'manifest.json');
    await writeJson(file, manifest);
    return { text: `preflight manifest: wrote ${file} (${Object.keys(manifest.files).length} file hashes; ${validity.stale ? `STALE: ${validity.causes.join('; ')}` : 'valid now'})\n` };
  }
  const text = json ? `${JSON.stringify({ ...record, headline: validity.stale ? STALE : record.headline, storedHeadline: record.headline, validity }, null, 2)}\n` : renderReport(record, current, now);
  const file = out ?? path.join(path.resolve(runDir), 'preflight', json ? 'report.json' : 'report.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, 'utf8');
  return { text: `${text}\nreport written to ${file}\n` };
}

/** The status line of a staged Preflight run, or null when the folder is not one (a caller then describes it as a code review). */
export async function preflightStatusLine(runDir, { plansDirPath = plansDir(), now = new Date() } = {}) {
  const run = path.resolve(runDir);
  const pf = path.join(run, 'preflight');
  if ((await readJson(path.join(run, 'preflight-stage.json'))) === null) return null;
  if (!(await fs.access(path.join(pf, 'result.json')).then(() => true, () => false))) return 'preflight: no verified result yet (preflight/result.json); next: audit --finish once the auditor has run (it publishes the result)';
  let record;
  try {
    record = await readVerifiedResult(run, { plansDirPath });
  } catch (err) {
    if (!(err instanceof ResultError)) throw err;
    return `preflight: the stored result did not verify (${err.message.slice(0, 200)}); next: audit --finish publishes it again`;
  }
  const { validity } = await currentHeadline(record, { plansDirPath, now });
  const manifest = await readJson(path.join(run, 'manifest.json'));
  const wrote = manifest?.kind === 'preflight-manifest' ? 'manifest.json is written' : 'next: manifest, then report';
  return `preflight finished: ${validity.stale ? STALE : record.headline} (${wrote}; report prints the result)`;
}

/** Appends one candidate decision to preflight/decisions.json after it passes the same checks the join applies; returns the new record. */
export async function recordDecision(runDir, decision, options = {}) {
  const input = await gatherRun(runDir, options);
  if (input.audit === null) throw new ResultError('no auditor result yet: nothing to decide');
  try {
    recordCandidateDecision(input.audit, decision.id, { ...decision, auditorModels: input.auditorModels, seats: input.seatModels, writer: writerModelsOf(input.writerCheck) });
  } catch (err) {
    if (err instanceof AuditorStageError) throw new ResultError(err.message);
    throw err;
  }
  const file = path.join(path.resolve(runDir), 'preflight', 'decisions.json');
  const earlier = (await readJson(file)) ?? [];
  await writeJson(file, [...earlier.filter((d) => d.id !== decision.id), decision]);
  return finalizeRun(runDir, options);
}

// Publishes again when an auditor result exists; before that the input is only stored.
const republish = async (runDir, options) => ((await fs.access(path.join(path.resolve(runDir), 'preflight', 'audit-result.json')).then(() => true, () => false)) ? (await finalizeRun(runDir, options)).record : null);

/** Records the answer to one indicator question in preflight/answers.json, then publishes again. */
export async function recordAnswer(runDir, { questionId, reason, evidence, applies = undefined }, options = {}) {
  const input = await gatherRun(runDir, options);
  const q = input.questions.find((x) => x.id === questionId);
  if (!q) throw new ResultError(`no question ${questionId} in this run; the questions are: ${input.questions.map((x) => x.id).join(', ') || 'none'}`);
  if (typeof reason !== 'string' || reason.trim() === '' || typeof evidence !== 'string' || evidence.trim() === '') throw new ResultError('an answer needs a reason and evidence');
  if (q.conditional === true && typeof applies !== 'boolean') throw new ResultError(`question ${questionId} is conditional: answer applies true or false`);
  const file = path.join(path.resolve(runDir), 'preflight', 'answers.json');
  const earlier = (await readJson(file)) ?? {};
  await writeJson(file, { ...earlier, [questionId]: { reason, evidence, ...(typeof applies === 'boolean' ? { applies } : {}) } });
  return republish(runDir, options);
}

/** Adds one evidence expiry (an ISO time) to preflight/expiries.json, then publishes again. */
export async function recordExpiry(runDir, at, options = {}) {
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new ResultError(`"${at}" is not a time (use an ISO time such as 2026-12-31T00:00:00Z)`);
  const file = path.join(path.resolve(runDir), 'preflight', 'expiries.json');
  const earlier = await readJson(file);
  await writeJson(file, [...(Array.isArray(earlier) ? earlier : []), at]);
  return republish(runDir, options);
}
