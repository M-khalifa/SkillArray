#!/usr/bin/env node
// Preflight front door: word and inputs in; secret screen, plan record, writer record, route choice and the packet header out.
// It makes no model call and runs no review (only `qualify --yes-paid` starts seats); the chosen skill's review-run does that.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { configPath, readConfig } from './review-config.mjs';
import { PROVIDERS } from './provider-catalog.mjs';
import { checkModels, enoughDistinctModels } from './model-identity.mjs';
import { PLAN_ID_RE, PlanRecordError, bindDigests, createPlanRecord, plansDir, readPlanRecord, setWriter } from './plan-record.mjs';
import { digestInputs, INPUT_KINDS } from './preflight-stage.mjs';
import { declaredEffectsForWord, loadPolicy, PolicyError } from './preflight-policy.mjs';
import { formatScreen, screenClean, screenFolder, SecretScreenError } from './secret-screen.mjs';
import { packetFields } from './preflight-gate.mjs';
import { ResultError, currentBinding, currentHeadline, readVerifiedResult, recordAnswer, recordDecision, recordExpiry, renderReport } from './preflight-result.mjs';
import { isMainModule } from './path-utils.mjs';
import { seatLayoutProblem } from './codex-profile.mjs';
import { runStep as recheckStep, splitSections } from './build-recheck-packet.mjs';

class UsageError extends Error {}

const WRITER_KINDS = ['ai', 'human', 'mixed', 'unknown'];
const ROUTES = ['auto', 'cross', 'pair'];
const SKILL_OF_ROUTE = { cross: 'cross-review', pair: 'pair-review' };
const REFUSED_FLAGS = new Set(['--quick', '--lite', '--no-exchange']);

export const USAGE = `usage:
  node preflight.mjs prepare <implementation|change|migration|recovery> --inputs <folder> --header-out <file> [--writer human|ai|mixed|unknown] [--writer-model <model>]... [--attest-by <name> [--attest-at <ISO time>]] [--external-ref <system>=<id>]... [--plan-id <plan-id>] [--sync-data] [--route auto|cross|pair] [--allow-same-author]
  node preflight.mjs recheck --from-run <earlier run dir> --inputs <folder> --out <new run dir>/task-packet.md [--route auto|cross|pair] [writer options as for prepare] [any review-run recheck option]
  node preflight.mjs secret-screen <folder>
  node preflight.mjs show --run-dir <run dir>
  node preflight.mjs decide --run-dir <run dir> --candidate <id> --status confirmed|refuted --kind human|verifier --by <name> --evidence <text> [--effect <effect> --obligation <id> --state <state>] [--verifier-model <model>]
  node preflight.mjs answer --run-dir <run dir> --question <question id> --reason <text> --evidence <text> [--applies true|false]
  node preflight.mjs expiry --run-dir <run dir> --at <ISO time>
  node preflight.mjs qualify --route cross|pair --runtime claude|codex [--dry-run | --yes-paid --model <model> [--effort <level>]] [--ttl-days <n>] [--os <platform>] [--mechanism profile|sandbox]
For the setup check (reviewer seats ready), run ready.mjs instead.`;

const OWN_VALUE_FLAGS = new Set(['--run-dir', '--candidate', '--status', '--kind', '--by', '--evidence', '--effect', '--obligation', '--state', '--verifier-model', '--inputs', '--header-out', '--writer', '--writer-model', '--attest-by', '--attest-at', '--external-ref', '--plan-id', '--route', '--from-run', '--out', '--question', '--reason', '--applies', '--at', '--runtime', '--os', '--model', '--effort', '--ttl-days', '--mechanism']);
const OWN_BOOL_FLAGS = new Set(['--sync-data', '--allow-same-author', '--dry-run', '--yes-paid']);

function parseArgs(argv) {
  const args = { positional: [], values: {}, flags: new Set(), pass: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (REFUSED_FLAGS.has(tok)) throw new UsageError(`${tok} is not allowed for Preflight: it needs the exchange. No paid call was made`);
    if (tok === '--mode' && ['none', 'lite', 'quick'].includes(argv[i + 1])) {
      throw new UsageError(`--mode ${argv[i + 1]} is not allowed for Preflight: it needs the exchange. No paid call was made`);
    }
    if (OWN_VALUE_FLAGS.has(tok)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${tok} requires a value`);
      (args.values[tok] ??= []).push(v);
    } else if (OWN_BOOL_FLAGS.has(tok)) args.flags.add(tok);
    else if (tok.startsWith('--')) {
      // Not ours: passed on to the recheck drafter with the values that follow it.
      args.pass.push(tok);
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args.pass.push(argv[++i]);
    } else args.positional.push(tok);
  }
  return args;
}

const one = (args, flag) => {
  const v = args.values[flag] ?? [];
  if (v.length > 1) throw new UsageError(`${flag} was given more than once`);
  return v[0] ?? null;
};

function writerFromArgs(args, now) {
  const kind = one(args, '--writer') ?? 'unknown';
  if (!WRITER_KINDS.includes(kind)) throw new UsageError(`--writer must be one of ${WRITER_KINDS.join(', ')}`);
  const writer = { kind, models: (args.values['--writer-model'] ?? []).map((model) => ({ model })) };
  const by = one(args, '--attest-by');
  if (by !== null) writer.attestation = { by, at: one(args, '--attest-at') ?? now() };
  return writer;
}

function externalRefs(args) {
  return (args.values['--external-ref'] ?? []).map((v) => {
    const at = v.indexOf('=');
    if (at <= 0 || at === v.length - 1) throw new UsageError(`--external-ref "${v}" must look like <system>=<id>`);
    return { system: v.slice(0, at), id: v.slice(at + 1) };
  });
}

// Seats as saved, and the first catalog model of seat A's provider that keeps seat A, seat B, the auditor and the writer distinct as the auditor.
export function routeFor(skill, config, { writer, allowSameAuthor, platform = process.platform }) {
  if (config === null) return { skill, viable: false, reason: `${skill} has no saved reviewer choices: run /${skill} setup` };
  const { A, B } = config.reviewers;
  // A Preflight seat runs as a CLI seat, so two Codex reviewers are the layout the start refuses on Windows.
  const layout = seatLayoutProblem({ platform, preflight: true, seats: { A: { runtime: A.runtime, transport: 'cli' }, B: { runtime: B.runtime, transport: 'cli' } } });
  if (layout !== null) return { skill, viable: false, layout: true, reason: `${skill} cannot run Preflight with these reviewers: ${layout.message}` };
  const catalogModels = PROVIDERS[A.provider]?.models.map((m) => ({ model: m.id, provider: A.provider })) ?? [];
  const candidates = [{ model: A.model, provider: A.provider }, { model: B.model, provider: B.provider }, ...catalogModels];
  if (!enoughDistinctModels(candidates, writer) && !allowSameAuthor) {
    return { skill, viable: false, reason: `${skill} offers too few distinct models for this plan's writer: seat A, seat B, the auditor and the writer must be different models` };
  }
  let firstRefusal = null;
  let advisory = null;
  for (const cand of catalogModels) {
    const seats = { A: { model: A.model, provider: A.provider }, B: { model: B.model, provider: B.provider }, auditor: cand };
    const check = checkModels({ seats, writer, allowSameAuthor });
    if (check.ok) {
      const found = { skill, viable: true, seats, auditor: cand.model, mode: config.mode, readyPossible: check.readyPossible, readyBlockers: check.readyBlockers, assurance: check.assurance };
      if (check.assurance === 'full') return found;
      advisory ??= found;
    } else firstRefusal ??= check.refusal;
  }
  if (advisory) return advisory;
  return { skill, viable: false, reason: firstRefusal ?? `${skill} has no auditor model that keeps the identities distinct` };
}

// Cross-review when two vendors give enough distinct identities, else pair-review, else refuse; a forced route runs the same check.
export function chooseRoute({ configs, writer, allowSameAuthor = false, force = 'auto', platform = process.platform }) {
  const routes = { cross: routeFor('cross-review', configs['cross-review'], { writer, allowSameAuthor, platform }), pair: routeFor('pair-review', configs['pair-review'], { writer, allowSameAuthor, platform }) };
  const order = force === 'auto' ? ['cross', 'pair'] : [force];
  const chosen = order.find((k) => routes[k].viable);
  if (chosen) return { ok: true, route: chosen, ...routes[chosen], considered: routes };
  const prefix = order.some((k) => routes[k].layout === true) ? 'no route can run Preflight here: ' : 'not enough distinct models: ';
  const layoutHint = prefix.startsWith('no route') ? ' (two Codex seats on Windows: build the seats with review-config seats --preflight --auditor <claude model other than the writer> and pass that file)' : '';
  return { ok: false, refusal: `${prefix}${order.map((k) => routes[k].reason).join('; ')}${layoutHint}. No paid call was made`, considered: routes };
}

async function loadConfigs(env) {
  const out = {};
  for (const skill of ['cross-review', 'pair-review']) {
    try {
      out[skill] = await readConfig(configPath(skill, env), skill);
    } catch {
      out[skill] = null;
    }
  }
  return out;
}

async function screenOrStop(inputs, io) {
  let result;
  try {
    result = await screenFolder(inputs);
  } catch (err) {
    if (err instanceof SecretScreenError) throw new UsageError(err.message);
    throw err;
  }
  if (!screenClean(result)) {
    io.stderr.write(`preflight: secret screen stopped the run (${result.hits.length} hit(s), ${result.skipped.length} not scanned):\n${formatScreen(result)}; no paid call was made\n`);
    return false;
  }
  io.stdout.write(`preflight: secret screen clean (${result.files} file(s) scanned)\n`);
  return true;
}

function needFolder(inputsArg) {
  if (inputsArg === null) throw new UsageError('--inputs <folder> is required');
  return path.resolve(inputsArg);
}

async function digestsOrStop(inputs) {
  for (const kind of ['plan', 'basis']) {
    const names = await fs.readdir(path.join(inputs, kind)).catch(() => []);
    if (names.length === 0) throw new UsageError(`the inputs folder has no ${kind}/ folder with files in it (folders: ${INPUT_KINDS.join(', ')})`);
  }
  return digestInputs(inputs);
}

// The assurance choice, written once so later steps read it from the packet: advisory when --allow-same-author met a reviewer sharing the writer's model.
function assuranceLines(choice, allowSameAuthor) {
  return [`Allow same author: ${allowSameAuthor ? 'yes' : 'no'}`, `Assurance: ${choice.assurance === 'advisory' ? 'advisory' : 'full'}`];
}

function headerText({ word, planType, planId, inputs, effects, choice, allowSameAuthor }) {
  return [
    `# Task packet: Preflight ${word}`,
    'Review type: preflight',
    `Plan type: ${planType}`,
    `Plan id: ${planId}`,
    `Inputs: ${inputs}`,
    ...assuranceLines(choice, allowSameAuthor),
    `Word: ${word}`,
    `Declared effects: ${effects.length === 0 ? 'none' : effects.join(', ')}`,
    '',
  ].join('\n');
}

// The earlier Preflight result of a run: its result.json, else the auditor's audit-result.json, both in the run's preflight folder.
async function readEarlierResult(runDir, plansDirPath, io) {
  for (const name of ['result.json', 'audit-result.json']) {
    const text = await fs.readFile(path.join(runDir, 'preflight', name), 'utf8').catch(() => null);
    if (text === null) continue;
    let doc;
    try {
      doc = JSON.parse(text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
    } catch (err) {
      throw new UsageError(`${path.join(runDir, 'preflight', name)} is not valid JSON: ${err.message}`);
    }
    const findings = doc?.findings ?? doc?.audit?.findings;
    if (!Array.isArray(findings)) throw new UsageError(`${path.join(runDir, 'preflight', name)} has no "findings" list`);
    // A published result.json must verify against the audit file it names; a damaged one is not carried into a recheck.
    if (name === 'result.json') await readVerifiedResult(runDir, { plansDirPath }).catch((err) => { throw new UsageError(err.message); });
    else io.stdout.write(`preflight: the earlier findings come from ${path.join(runDir, 'preflight', name)}: that run has no published result.json, so they are not verified\n`);
    return { file: name, findings };
  }
  throw new UsageError(`${runDir} has no Preflight result (preflight/result.json): a recheck needs a finished review`);
}

function reportRoute(choice, io) {
  const skill = SKILL_OF_ROUTE[choice.route];
  io.stdout.write(`preflight: route: ${skill}${choice.assurance === 'advisory' ? ' (advisory)' : ''}\n`);
  io.stdout.write(`preflight: seats: A ${choice.seats.A.model}, B ${choice.seats.B.model}, auditor ${choice.auditor} (start with --auditor ${choice.auditor}; it is not saved)\n`);
  if (choice.mode === 'none') io.stdout.write('preflight: note: the saved mode is none; build the seats file with an exchange mode (review-config seats --preflight --mode adversarial, or collaborate for pair-review): Preflight refuses mode none\n');
  io.stdout.write(`preflight: READY ${choice.readyPossible ? 'is possible' : `is impossible until this is fixed: ${choice.readyBlockers.join('; ')}`}\n`);
}

async function inputsFolderExists(inputs) {
  const stat = await fs.stat(inputs).catch(() => null);
  if (stat === null || !stat.isDirectory()) throw new UsageError(`the inputs folder ${inputs} does not exist`);
}

async function prepare(args, io) {
  const word = args.positional[1];
  if (word === 'recheck') throw new UsageError('use "preflight.mjs recheck --from-run <earlier run dir> ..." for a recheck');
  if (word === undefined) throw new UsageError('give a word: implementation, change, migration or recovery');
  const declared = declaredEffectsForWord(word, { syncsData: args.flags.has('--sync-data') });
  const inputs = needFolder(one(args, '--inputs'));
  const headerOut = one(args, '--header-out');
  if (headerOut === null) throw new UsageError('--header-out <file> is required');
  const route = one(args, '--route') ?? 'auto';
  if (!ROUTES.includes(route)) throw new UsageError(`--route must be one of ${ROUTES.join(', ')}`);
  const writer = writerFromArgs(args, io.now);
  const refs = externalRefs(args);
  const planIdArg = one(args, '--plan-id');
  if (planIdArg !== null && !PLAN_ID_RE.test(planIdArg)) throw new UsageError(`"${planIdArg}" is not a plan id (plan- and a UUID)`);

  await inputsFolderExists(inputs);
  if (!(await screenOrStop(inputs, io))) return 3;
  const digests = await digestsOrStop(inputs);
  const choice = chooseRoute({ configs: await loadConfigs(io.env), writer, allowSameAuthor: args.flags.has('--allow-same-author'), force: route, platform: io.platform });
  if (!choice.ok) {
    io.stderr.write(`preflight: ${choice.refusal}\n`);
    return 1;
  }
  const policyVersion = loadPolicy().policyVersion;
  const dir = plansDir(io.env);
  const record = planIdArg === null
    ? await createPlanRecord({ digests, policyVersion, externalRefs: refs, dir, now: io.now })
    : (await bindDigests(planIdArg, digests, { policyVersion, dir, now: io.now })).record;
  await setWriter(record.planId, writer, { dir, now: io.now });
  await fs.mkdir(path.dirname(path.resolve(headerOut)), { recursive: true });
  await fs.writeFile(headerOut, headerText({ word, planType: declared.planType, planId: record.planId, inputs, effects: declared.effects, choice, allowSameAuthor: args.flags.has('--allow-same-author') }), 'utf8');
  io.stdout.write(`preflight: plan ${record.planId} revision ${record.planRevision}; header written to ${path.resolve(headerOut)}\n`);
  reportRoute(choice, io);
  io.stdout.write(`next: write task-packet.md as that header plus the packet sections, then run /${SKILL_OF_ROUTE[choice.route]} phase1 for it; the model check and the staging run at phase1 --start, before any paid call\n`);
  return 0;
}

async function recheck(args, io) {
  const from = one(args, '--from-run');
  const out = one(args, '--out');
  if (from === null || out === null) throw new UsageError('--from-run <earlier run dir> and --out <new run dir>/task-packet.md are required');
  const inputs = needFolder(one(args, '--inputs'));
  const route = one(args, '--route') ?? 'auto';
  if (!ROUTES.includes(route)) throw new UsageError(`--route must be one of ${ROUTES.join(', ')}`);
  const oldPacket = await fs.readFile(path.join(path.resolve(from), 'task-packet.md'), 'utf8').catch(() => null);
  if (oldPacket === null) throw new UsageError(`${from} has no task-packet.md`);
  const fields = packetFields(oldPacket);
  if (!(fields.get('review type') ?? []).some((v) => v.toLowerCase() === 'preflight')) throw new UsageError(`${from} is not a Preflight run (its packet has no "Review type: preflight" line)`);
  const planId = (fields.get('plan id') ?? [])[0] ?? null;
  if (planId === null || !PLAN_ID_RE.test(planId)) throw new UsageError(`${from}'s packet has no valid "Plan id:" line`);
  const dir = plansDir(io.env);
  const earlier = await readPlanRecord(planId, { dir }).catch((err) => { throw new UsageError(err.message); });

  await inputsFolderExists(inputs);
  if (!(await screenOrStop(inputs, io))) return 3;
  const digests = await digestsOrStop(inputs);
  // The earlier writer stands unless this call names one; an attestation belongs to the plan it was given for.
  const given = ['--writer', '--writer-model', '--attest-by'].some((f) => args.values[f] !== undefined);
  const unchanged = earlier.digests.planDigest === digests.planDigest && earlier.digests.basisDigest === digests.basisDigest;
  const writer = given
    ? writerFromArgs(args, io.now)
    : { kind: earlier.writer?.kind ?? 'unknown', models: earlier.writer?.models ?? [], ...(unchanged && earlier.writer?.attestation ? { attestation: earlier.writer.attestation } : {}) };
  if (!given && !unchanged && earlier.writer?.attestation) io.stdout.write('preflight: the plan or basis changed: the authorship attestation is dropped; attest again with --attest-by\n');
  const choice = chooseRoute({ configs: await loadConfigs(io.env), writer, allowSameAuthor: args.flags.has('--allow-same-author'), force: route, platform: io.platform });
  if (!choice.ok) {
    io.stderr.write(`preflight: ${choice.refusal}\n`);
    return 1;
  }
  await readEarlierResult(path.resolve(from), dir, io);
  // The drafter reads the earlier run's Preflight result itself (preflight/result.json, else audit-result.json).
  const draft = await recheckStep(['--from-run', path.resolve(from), '--out', path.resolve(out), ...args.pass]);
  io.stdout.write(draft.stdout);
  io.stderr.write(draft.stderr);
  if (draft.code !== 0) return draft.code;
  const recordFile = path.join(path.dirname(path.resolve(out)), 'previous-run.json');
  await fs.writeFile(recordFile, `${JSON.stringify({ ...JSON.parse(await fs.readFile(recordFile, 'utf8')), previousRun: path.resolve(from) }, null, 2)}\n`, 'utf8');

  const bound = await bindDigests(planId, digests, { policyVersion: loadPolicy().policyVersion, dir, now: io.now });
  await setWriter(planId, writer, { dir, now: io.now });
  io.stdout.write(`preflight: plan ${planId} revision ${bound.record.planRevision}${bound.revisionChanged ? ' (the plan changed)' : ''}\n`);

  // Earlier findings go to auditor stage 2 only: they leave the packet the seats read and are kept beside it.
  const packetFile = path.resolve(out);
  const { preamble, sections } = splitSections(await fs.readFile(packetFile, 'utf8'));
  const isFindings = (s) => s.title.toLowerCase().startsWith('hypotheses');
  const headLines = preamble.split('\n')
    .filter((l) => !/^This is a re-review of\b/.test(l) && !/^FILL: the lines above are from the previous packet/.test(l) && !/^\W*(?:Allow same author|Assurance)\W*:/i.test(l))
    .map((l) => (/^\W*Inputs\W*:/i.test(l) ? `Inputs: ${inputs}` : l));
  const at = headLines.findIndex((l) => /^Inputs:/.test(l));
  headLines.splice(at < 0 ? headLines.length : at + 1, 0, ...assuranceLines(choice, args.flags.has('--allow-same-author')));
  const head = headLines.join('\n').replace(/\s+$/, '');
  const intro = `This is a recheck of an earlier Preflight review of this plan (plan revision ${bound.record.planRevision}). Review the plan as given; earlier findings are not shown to you.`;
  // The drafter's input-edge-values hypothesis is code review text, not an earlier finding.
  const notFinding = (l) => /^- \[H\d+\] Not a previous finding:/.test(l);
  // A decided finding (--skip, notes) is written by the drafter as "- Previous finding ..." in any section, Known deviations included.
  const earlierLine = (l) => /^\W*(?:\[H\d+\]\s*)?Previous finding\b/i.test(l);
  const decidedLines = [];
  const clean = (s) => ({ ...s, body: s.body.split('\n').filter((l) => !notFinding(l)).join('\n').replace(/ The last (?:hypothesis is a check on input edge values|two hypotheses are checks on input edge values and on the cheapest passing fix), not (?:a previous finding|previous findings)\./, '') });
  const seatSide = (s) => {
    const body = clean(s).body.split('\n').filter((l) => {
      if (!earlierLine(l)) return true;
      decidedLines.push(l);
      return false;
    }).join('\n');
    return { ...s, body };
  };
  const render = (list) => list.map(clean).map((s) => `## ${s.title}\n${s.body}`).join('\n\n');
  const seatSections = sections.filter((s) => !isFindings(s)).map(seatSide);
  await fs.writeFile(packetFile, `${head}\n\n${intro}\n\n${seatSections.map((s) => `## ${s.title}\n${s.body}`).join('\n\n')}\n`, 'utf8');
  const findingsFile = path.join(path.dirname(packetFile), 'preflight', 'earlier-findings.md');
  await fs.mkdir(path.dirname(findingsFile), { recursive: true });
  const decided = decidedLines.length > 0 ? `\n\n## Decided findings (not re-checked)\n${decidedLines.join('\n')}` : '';
  await fs.writeFile(findingsFile, `# Earlier findings to re-check (auditor stage 2 only)\n\n${render(sections.filter(isFindings))}${decided}\n`, 'utf8');
  reportRoute(choice, io);
  io.stdout.write('preflight: packet only, not reviewed: no headline exists for this recheck until the review runs\n');
  io.stdout.write(`next: complete the FILL lines in ${packetFile}, keep ${findingsFile} out of the seats' reach (auditor stage 2 reads it), then run /${SKILL_OF_ROUTE[choice.route]} phase1; the earlier run folder is unchanged\n`);
  return 0;
}

// Prints a stored result as the reader must see it now: STALE when a digest, the policy version or the expiry moved.
async function showCommand(args, io) {
  const runDir = one(args, '--run-dir');
  if (runDir === null) throw new UsageError('--run-dir <run dir> is required');
  const record = await readVerifiedResult(runDir, { plansDirPath: plansDir(io.env) }).catch((err) => { throw new UsageError(err.message); });
  const current = await currentBinding(record, { plansDirPath: plansDir(io.env) }).catch((err) => { throw new UsageError(err.message); });
  io.stdout.write(renderReport(record, current, new Date(io.now())));
  return 0;
}

// Records a human's or a distinct verifier's decision on one auditor candidate, then publishes the result again.
async function decideCommand(args, io) {
  const runDir = one(args, '--run-dir');
  const need = (flag) => {
    const v = one(args, flag);
    if (v === null) throw new UsageError(`${flag} is required`);
    return v;
  };
  if (runDir === null) throw new UsageError('--run-dir <run dir> is required');
  const decision = {
    id: need('--candidate'), status: need('--status'), kind: need('--kind'), by: need('--by'), evidence: need('--evidence'),
    ...(one(args, '--effect') !== null ? { effect: one(args, '--effect') } : {}), ...(one(args, '--obligation') !== null ? { obligationId: one(args, '--obligation') } : {}),
    ...(one(args, '--state') !== null ? { state: one(args, '--state') } : {}), ...(one(args, '--verifier-model') !== null ? { verifierModel: one(args, '--verifier-model') } : {}),
  };
  try {
    const { record } = await recordDecision(runDir, decision, { plansDirPath: plansDir(io.env), now: io.now });
    io.stdout.write(`preflight: decision on ${decision.id} recorded; result republished: ${(await currentHeadline(record, { plansDirPath: plansDir(io.env), now: new Date(io.now()) })).text}\n`);
  } catch (err) {
    if (err instanceof ResultError) throw new UsageError(err.message);
    throw err;
  }
  return 0;
}

// An answer or an expiry is stored in the run's preflight folder and the result is published again when an audit result exists.
async function inputCommand(args, io, kind) {
  const runDir = one(args, '--run-dir');
  if (runDir === null) throw new UsageError('--run-dir <run dir> is required');
  const need = (flag) => {
    const v = one(args, flag);
    if (v === null) throw new UsageError(`${flag} is required`);
    return v;
  };
  const options = { plansDirPath: plansDir(io.env), now: io.now };
  const applies = one(args, '--applies');
  if (applies !== null && !['true', 'false'].includes(applies)) throw new UsageError('--applies must be true or false');
  try {
    const record = kind === 'answer'
      ? await recordAnswer(runDir, { questionId: need('--question'), reason: need('--reason'), evidence: need('--evidence'), ...(applies !== null ? { applies: applies === 'true' } : {}) }, options)
      : await recordExpiry(runDir, need('--at'), options);
    const shown = record === null ? 'stored; no audit result yet, so nothing was republished' : `result republished: ${(await currentHeadline(record, { plansDirPath: options.plansDirPath, now: new Date(io.now()) })).text}`;
    io.stdout.write(`preflight: ${kind} recorded; ${shown}\n`);
  } catch (err) {
    if (err instanceof ResultError) throw new UsageError(err.message);
    throw err;
  }
  return 0;
}

async function secretScreenCommand(args, io) {
  const folder = args.positional[1];
  if (folder === undefined) throw new UsageError('give the folder to scan');
  await inputsFolderExists(path.resolve(folder));
  return (await screenOrStop(path.resolve(folder), io)) ? 0 : 3;
}

async function qualifyCmd(args, io) {
  const { qualifyCommand, QualifyUsageError } = await import('./qualify-command.mjs');
  const one = (flag) => args.values[flag]?.at(-1);
  const values = { route: one('--route'), runtime: one('--runtime'), os: one('--os'), model: one('--model'), effort: one('--effort'), ttlDays: one('--ttl-days'), mechanism: one('--mechanism') };
  try {
    return await qualifyCommand({ values, flags: args.flags }, io);
  } catch (err) {
    if (err instanceof QualifyUsageError) throw new UsageError(err.message);
    throw err;
  }
}

export async function run(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, now = () => new Date().toISOString(), platform = process.platform } = {}) {
  const io = { stdout, stderr, env, now, platform };
  try {
    const args = parseArgs(argv);
    const command = args.positional[0];
    if (command === 'prepare') return await prepare(args, io);
    if (command === 'recheck') return await recheck(args, io);
    if (command === 'secret-screen') return await secretScreenCommand(args, io);
    if (command === 'show') return await showCommand(args, io);
    if (command === 'decide') return await decideCommand(args, io);
    if (command === 'qualify') return await qualifyCmd(args, io);
    if (command === 'answer' || command === 'expiry') return await inputCommand(args, io, command);
    if (argv.length === 0 || command === 'help' || argv.includes('--help')) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    stderr.write(`preflight: unknown command "${command}"\n${USAGE}\n`);
    return 1;
  } catch (err) {
    if (err instanceof UsageError || err instanceof PlanRecordError || err instanceof PolicyError) {
      stderr.write(`preflight: ${err.message}\n`);
      return 1;
    }
    stderr.write(`preflight: unexpected failure: ${err.stack || err}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') return;
    throw err;
  });
  const argv = process.argv.slice(2);
  // The setup check ran as preflight.mjs with options such as --target: say where it went.
  if (argv[0]?.startsWith('--') && !argv.includes('--help')) {
    process.stderr.write(`preflight.mjs is now the Preflight front door; the setup check is ready.mjs\n${USAGE}\n`);
    process.exit(1);
  }
  process.exitCode = await run(argv);
}
