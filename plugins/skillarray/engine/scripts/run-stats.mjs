// Read-only statistics over finished review runs: per skill and per seat model, what the findings turned into.
// It prints counts, ids and run folder names only, never finding text or code.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { OUTCOMES, compactTokens, costRowsOf } from './build-report.mjs';
import { notesOutcomes } from './build-recheck-packet.mjs';
import { modelIdentity } from './model-identity.mjs';
import { isInsidePath } from './path-utils.mjs';
import { stripCtl } from './seat-file.mjs';

export const MIN_OUTCOMES = 20;
export const MIN_RUNS = 5;
const STANDING_GONE = ['settled-refuted', 'dropped-speculative'];
// Non-overlapping stage categories; a finding counts in the first that applies.
const STAGES = ['auditor-refuted', 'peer-disputed', 'both seats', 'one seat only'];
const DECIDERS = ['owner', 'agent', 'unrecorded'];

const stageOf = (f) => (f.final_state === 'settled-refuted' ? 'auditor-refuted'
  : (Array.isArray(f.peer_responses) ? f.peer_responses : []).some((p) => String(p?.response ?? '').startsWith('disputed')) ? 'peer-disputed'
    : f.independently_discovered === true ? 'both seats' : 'one seat only');

const countOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

async function readJsonFile(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function readJsonOptional(file) {
  try {
    return await readJsonFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

const sum = (a, b) => (a === null || b === null ? null : a + b);
const rowTokens = (row) => (row && Number.isFinite(row.newInput) ? row.newInput + (Number.isFinite(row.output) ? row.output : 0) : null);

// What the manifest says about the exchange (Phase 2); "not recorded" when the manifest has no usable record.
export function exchangeOf(manifest) {
  const ex = manifest?.exchange;
  if (ex === null || typeof ex !== 'object') return { recorded: false, text: 'not recorded' };
  const ran = typeof ex.ran === 'boolean' ? ex.ran : typeof ex.blinded === 'boolean' ? ex.blinded : null;
  if (ran === null) return { recorded: false, text: 'not recorded' };
  if (!ran) return { recorded: true, ran: false, concessions: null, withoutNewEvidence: null, text: 'not run' };
  const concessions = Number.isInteger(ex.changed) ? ex.changed : Number.isInteger(ex.flips?.concede) ? ex.flips.concede : null;
  const bare = Array.isArray(ex.flips?.without_new_evidence) ? ex.flips.without_new_evidence.length : null;
  const text = concessions === null ? 'ran; what it changed is not recorded'
    : `ran; ${concessions} concession(s)${bare === null ? '' : `, ${bare} without new evidence`}`;
  return { recorded: true, ran: true, concessions, withoutNewEvidence: bare, text };
}

function seatKey(manifest, desc, role) {
  const r = (manifest?.reviewers ?? []).find((x) => x?.role === role);
  const seat = desc?.[`seat${role}`];
  const provider = r?.provider ?? seat?.provider ?? 'unknown';
  const model = r?.model_resolved ?? r?.model_requested ?? seat?.model ?? 'unknown';
  return `${provider}/${model}`;
}

const modelOf = (actor) => (typeof actor?.model === 'string' && actor.model.trim() !== '' ? actor.model : null);

// Which seat's model the auditor ran on (run.json auditor against the manifest's resolved seat models): 'A', 'B', 'none' or 'unknown'.
export function auditorSameAs(manifest, desc) {
  const auditor = modelOf(desc?.auditor);
  if (auditor === null) return 'unknown';
  const seats = ['A', 'B'].map((role) => {
    const r = (manifest?.reviewers ?? []).find((x) => x?.role === role);
    const model = r?.model_resolved ?? r?.model_requested ?? modelOf(desc?.[`seat${role}`]);
    return typeof model === 'string' && model.trim() !== '' ? model : null;
  });
  const id = (m, p) => modelIdentity(m, p).id;
  const own = id(auditor, desc.auditor.provider);
  if (seats[0] !== null && id(seats[0], desc.seatA?.provider) === own) return 'A';
  if (seats[1] !== null && id(seats[1], desc.seatB?.provider) === own) return 'B';
  return seats[0] === null || seats[1] === null ? 'unknown' : 'none';
}

// One run folder as plain data; null when run.json or findings.json cannot be used (the caller names it).
export async function readRunRecord(dir, rel) {
  const desc = await readJsonFile(path.join(dir, 'run.json'));
  const doc = await readJsonFile(path.join(dir, 'phase3', 'findings.json'));
  const list = Array.isArray(doc) ? doc : doc?.findings;
  if (!Array.isArray(list)) throw new Error('findings.json has no findings list');
  const manifest = await readJsonOptional(path.join(dir, 'manifest.json'));
  const notes = await fs.readFile(path.join(dir, 'phase3', 'report-notes.md'), 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
  const outcomes = notesOutcomes(notes);
  const findings = list.filter((f) => f && typeof f.id === 'string').map((f) => {
    const result = String(f.auditor_check?.result ?? '').toUpperCase();
    return {
      id: stripCtl(f.id),
      seats: [...new Set((Array.isArray(f.origins) ? f.origins : []).map((o) => /^([AB])\d+$/.exec(String(o))?.[1]).filter(Boolean))],
      audit: result === 'CONFIRMED' ? 'confirmed' : result === 'REFUTED' ? 'refuted' : 'other',
      standing: !STANDING_GONE.includes(f.final_state),
      outcome: outcomes.get(f.id)?.word ?? null,
      stage: stageOf(f),
      decidedBy: outcomes.get(f.id)?.by ?? 'unrecorded',
    };
  });
  const rows = manifest ? costRowsOf(manifest) : [];
  const seatTokens = {};
  const seatLower = {};
  for (const role of ['A', 'B']) {
    const row = rows.find((r) => r.seat === `seat ${role}`);
    seatTokens[role] = rowTokens(row);
    seatLower[role] = !row || !Number.isFinite(row.output);
  }
  const total = rows.length === 0 ? null : rows.map(rowTokens).reduce((a, b) => (a === null || b === null ? null : a + b), 0);
  const lowerBound = rows.some((r) => !Number.isFinite(r.newInput) || !Number.isFinite(r.output));
  return {
    run: rel,
    skill: String(desc?.skill ?? 'unknown'),
    targetDirs: [desc?.targetDir, ...(Array.isArray(desc?.extraRepos) ? desc.extraRepos.map((r) => r?.dir) : [])].filter((d) => typeof d === 'string' && d !== ''),
    seatModels: { A: seatKey(manifest, desc, 'A'), B: seatKey(manifest, desc, 'B') },
    findings,
    auditorSameAs: auditorSameAs(manifest, desc),
    tokens: { total, seats: seatTokens, seatLower, lowerBound },
    exchange: exchangeOf(manifest),
    hasManifest: manifest !== null,
    step0Ran: typeof manifest?.step0?.ran === 'boolean' ? manifest.step0.ran : null,
    interventions: countOrNull(manifest?.interventions),
  };
}

const blankGroup = () => ({ runs: 0, runsWithoutOutcome: 0, findings: 0, confirmed: 0, refuted: 0, otherAudit: 0, awaitingOutcome: 0, withOutcome: 0, outcomes: Object.fromEntries(OUTCOMES.map((w) => [w, 0])), tokens: 0, tokenRunsKnown: 0, tokenLowerBound: false });

function addFindings(group, list) {
  for (const f of list) {
    group.findings++;
    if (f.audit === 'confirmed') group.confirmed++;
    else if (f.audit === 'refuted') group.refuted++;
    else group.otherAudit++;
    if (f.outcome) {
      group.withOutcome++;
      group.outcomes[f.outcome]++;
    } else if (f.standing) group.awaitingOutcome++;
  }
}

function addTokens(group, n, lowerBound) {
  if (n === null) return;
  group.tokens += n;
  group.tokenRunsKnown++;
  if (lowerBound) group.tokenLowerBound = true;
}

const ratio = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);

function finish(group) {
  const real = group.outcomes.fixed + group.outcomes.decided;
  return {
    ...group,
    precision: ratio(real, group.withOutcome),
    fixRate: group.withOutcome > 0 ? ratio(group.outcomes.fixed, group.findings) : null,
    tokensPerConfirmed: group.tokenRunsKnown > 0 && group.confirmed > 0 ? Math.round(group.tokens / group.confirmed) : null,
    tokensPerFixed: group.tokenRunsKnown > 0 && group.outcomes.fixed > 0 ? Math.round(group.tokens / group.outcomes.fixed) : null,
    tooSmall: group.withOutcome < MIN_OUTCOMES,
  };
}

const AUDITOR_CLASSES = ['A', 'B', 'none', 'unknown'];

function stageTable(records) {
  const stages = Object.fromEntries(STAGES.map((s) => [s, { findings: 0, outcomes: Object.fromEntries(OUTCOMES.map((w) => [w, 0])) }]));
  const decidedBy = Object.fromEntries(DECIDERS.map((d) => [d, 0]));
  for (const f of records.flatMap((r) => r.findings)) {
    stages[f.stage].findings++;
    if (!f.outcome) continue;
    stages[f.stage].outcomes[f.outcome]++;
    decidedBy[f.decidedBy]++;
  }
  return { stages, decidedBy };
}

export function buildStats(records) {
  const skills = {};
  const models = {};
  const auditorModel = Object.fromEntries(AUDITOR_CLASSES.map((c) => [c, { runs: 0, onlyA: { findings: 0, confirmed: 0 }, onlyB: { findings: 0, confirmed: 0 } }]));
  for (const r of records) {
    const cls = auditorModel[r.auditorSameAs] ?? auditorModel.unknown;
    cls.runs++;
    for (const f of r.findings) {
      if (f.seats.length !== 1) continue;
      const bucket = f.seats[0] === 'A' ? cls.onlyA : cls.onlyB;
      bucket.findings++;
      if (f.audit === 'confirmed') bucket.confirmed++;
    }
    const g = (skills[r.skill] ??= blankGroup());
    g.runs++;
    if (!r.findings.some((f) => f.outcome)) g.runsWithoutOutcome++;
    addFindings(g, r.findings);
    addTokens(g, r.tokens.total, r.tokens.lowerBound);
    for (const role of ['A', 'B']) {
      const key = r.seatModels[role];
      const m = (models[key] ??= blankGroup());
      const own = r.findings.filter((f) => f.seats.includes(role));
      m.runs++;
      if (!own.some((f) => f.outcome)) m.runsWithoutOutcome++;
      addFindings(m, own);
      addTokens(m, r.tokens.seats[role], r.tokens.seatLower[role]);
    }
  }
  const totalOutcomes = records.reduce((n, r) => n + r.findings.filter((f) => f.outcome).length, 0);
  const reasons = [];
  if (records.length < MIN_RUNS) reasons.push(`${records.length} run(s), fewer than ${MIN_RUNS}`);
  if (totalOutcomes < MIN_OUTCOMES) reasons.push(`${totalOutcomes} finding(s) with an author outcome, fewer than ${MIN_OUTCOMES}`);
  const done = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, finish(v)]));
  return {
    runs: records.length,
    sample: { tooSmall: reasons.length > 0, reasons, minRuns: MIN_RUNS, minOutcomes: MIN_OUTCOMES, outcomesRecorded: totalOutcomes },
    skills: done(skills),
    seatModels: done(models),
    auditorSameAs: Object.fromEntries(Object.entries(auditorModel).map(([c, v]) => [c, { runs: v.runs, onlyA: { ...v.onlyA, confirmRate: ratio(v.onlyA.confirmed, v.onlyA.findings) }, onlyB: { ...v.onlyB, confirmRate: ratio(v.onlyB.confirmed, v.onlyB.findings) } }])),
    ...stageTable(records),
    step0: { recorded: records.filter((r) => r.step0Ran !== null).length, ran: records.filter((r) => r.step0Ran === true).length },
    interventions: { recorded: records.filter((r) => r.interventions !== null).length, total: records.reduce((n, r) => n + (r.interventions ?? 0), 0) },
    perRun: records.map((r) => ({
      run: r.run,
      skill: r.skill,
      findings: r.findings.length,
      confirmed: r.findings.filter((f) => f.audit === 'confirmed').length,
      refuted: r.findings.filter((f) => f.audit === 'refuted').length,
      outcomesRecorded: r.findings.filter((f) => f.outcome).length,
      tokens: r.tokens.total,
      tokensLowerBound: r.tokens.lowerBound,
      exchange: r.exchange,
    })),
  };
}

// Run folders under the root that belong to the repository (all of them without one); unreadable folders are named on errOut.
export async function collectRecords({ root, repo, dirs, errOut }) {
  const records = [];
  const skipped = [];
  const repoDir = repo ? path.resolve(repo) : null;
  for (const dir of dirs) {
    const rel = path.relative(root, dir).split(path.sep).join('/');
    try {
      const rec = await readRunRecord(dir, rel);
      if (repoDir !== null && !rec.targetDirs.some((d) => isInsidePath(path.resolve(d), repoDir))) continue;
      records.push(rec);
    } catch (err) {
      skipped.push(rel);
      errOut.write(`review-run: skipping ${rel}: ${err.message}\n`);
    }
  }
  return { records, skipped };
}

const pct = (v) => (v === null ? 'n/a' : `${Math.round(v * 1000) / 10}%`);
const tokenText = (g, n) => (n === null ? 'n/a' : `${compactTokens(n)}${g.tokenLowerBound ? '+' : ''}`);

function groupLines(name, g) {
  const small = g.tooSmall ? ` (only ${g.withOutcome} outcome(s): too few to read)` : '';
  const words = OUTCOMES.filter((w) => g.outcomes[w] > 0).map((w) => `${w} ${g.outcomes[w]}`).join(', ') || 'none recorded';
  return [
    `  ${name}: ${g.runs} run(s), ${g.runsWithoutOutcome} with no outcome yet; ${g.findings} finding(s), auditor confirmed ${g.confirmed} / refuted ${g.refuted} / other ${g.otherAudit}`,
    `    author outcomes: ${words}; awaiting ${g.awaitingOutcome}`,
    `    precision ${pct(g.precision)} (${g.outcomes.fixed + g.outcomes.decided} of ${g.withOutcome} with an outcome), fix rate ${pct(g.fixRate)} (${g.outcomes.fixed} of ${g.findings} raised)${small}`,
    `    tokens ${tokenText(g, g.tokenRunsKnown > 0 ? g.tokens : null)}${g.tokenRunsKnown < g.runs ? ` (known for ${g.tokenRunsKnown} of ${g.runs} run(s))` : ''}; per confirmed ${tokenText(g, g.tokensPerConfirmed)}, per fixed ${tokenText(g, g.tokensPerFixed)}`,
  ];
}

export function renderStatsText(stats, { root, repo, skipped }) {
  const lines = [`review-run stats: ${stats.runs} finished run(s) under ${root}${repo ? ` for ${path.resolve(repo)}` : ''}${skipped.length > 0 ? `; ${skipped.length} skipped (unreadable)` : ''}`];
  if (stats.sample.tooSmall) lines.push(`SAMPLE TOO SMALL to mean anything: ${stats.sample.reasons.join('; ')}. Treat every rate below as an anecdote; record outcomes with review-run outcome after each review.`);
  lines.push('precision = (fixed + decided) / findings with an author outcome; fix rate = fixed / findings raised; a finding by both seats counts for each seat; tokens = new input + output of the seat (skill rows: the whole run); a trailing + marks a lower bound (a native seat or the orchestrator reports no output).');
  if (stats.runs === 0) {
    lines.push('no finished run found (a run folder holds run.json and phase3/findings.json)');
    return lines;
  }
  lines.push('by skill:');
  for (const [name, g] of Object.entries(stats.skills)) lines.push(...groupLines(name, g));
  lines.push('by seat model:');
  for (const [name, g] of Object.entries(stats.seatModels)) lines.push(...groupLines(name, g));
  lines.push('auditor model against the seats (confirm rate of findings raised only by seat A / only by seat B):');
  const only = (b) => `${b.confirmed} of ${b.findings} (${pct(b.confirmRate)})`;
  for (const [cls, v] of Object.entries(stats.auditorSameAs)) {
    lines.push(`  auditor same as ${cls === 'none' || cls === 'unknown' ? cls : `seat ${cls}`}: ${v.runs} run(s); only seat A ${only(v.onlyA)}, only seat B ${only(v.onlyB)}`);
  }
  const outcomesRecorded = stats.sample.outcomesRecorded;
  lines.push(`by review stage (a finding counts once, in the first that applies)${outcomesRecorded < MIN_OUTCOMES ? ` (only ${outcomesRecorded} outcome(s): too few to read)` : ''}:`);
  for (const [name, s] of Object.entries(stats.stages)) {
    const words = OUTCOMES.filter((w) => s.outcomes[w] > 0).map((w) => `${w} ${s.outcomes[w]}`).join(', ') || 'no outcome recorded';
    lines.push(`  ${name}: ${s.findings} finding(s); ${words}`);
  }
  lines.push(`outcomes decided by: ${DECIDERS.map((d) => `${d} ${stats.decidedBy[d]}`).join(', ')}`);
  lines.push(`step 0 (host code review first): ran in ${stats.step0.ran} of ${stats.step0.recorded} run(s) that recorded it; manual interventions: ${stats.interventions.total} in ${stats.interventions.recorded} run(s) that recorded them`);
  lines.push('per run (exchange = Phase 2):');
  for (const r of stats.perRun) {
    lines.push(`  ${r.run}: ${r.skill}, ${r.findings} finding(s), confirmed ${r.confirmed}, refuted ${r.refuted}, outcomes ${r.outcomesRecorded}; exchange ${r.exchange.text}`);
  }
  return lines;
}
