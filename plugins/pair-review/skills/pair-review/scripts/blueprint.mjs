#!/usr/bin/env node
// Blueprint helper: handoff for the plan it wrote, the earlier findings as a disposition list, and the check of that list.
// No model call. It never writes the Preflight packet, basis/, the plan record or evidence, and never accepts a risk or approves.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { checkPlan, formatText as formatPlanCheck } from './plan-check.mjs';
import { traceBlueprint, compareToPrevious, formatText as formatTrace } from './blueprint-trace.mjs';
import { isInsidePath, isMainModule } from './path-utils.mjs';
import { packetFields } from './preflight-gate.mjs';
import { PLAN_ID_RE, plansDir, readPlanRecord } from './plan-record.mjs';
import { LaterUsageError, discover, diagram, comparePlans, freeze, refuseLink } from './blueprint-later.mjs';

class UsageError extends Error {}
// A file that cannot be used as input: the message says what to fix, so the usage text is not printed after it.
class InputError extends UsageError {}

export const DISPOSITIONS = ['fixed', 'disputed', 'needs-owner'];
const FORBIDDEN_DISPOSITION = /accept|approv|ready|waiv|won'?t|ignore/i;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:+/-]*$/;
const WORD_OF_KIND = { implementation: 'implementation', change: 'change', recovery: 'recovery' };
const VALUE_FLAGS = new Set(['--plan', '--design', '--out', '--inputs', '--repo', '--writer-model', '--previous', '--recheck-from', '--from-run', '--file', '--approver', '--approval-note']);
const BOOL_FLAGS = new Set(['--human-edited', '--i-am-the-approver', '--check', '--json']);

export const USAGE = `usage:
  node blueprint.mjs handoff --plan <plan.md> --design <design file> --out <blueprint-run folder> --inputs <the owner's inputs folder> --writer-model <model> [--repo <dir>] [--human-edited] [--previous <earlier plan.md> --recheck-from <earlier run dir>]
  node blueprint.mjs findings --from-run <earlier Preflight run dir> --out <dispositions.json>
  node blueprint.mjs check-dispositions --file <dispositions.json> --plan <plan.md> [--from-run <earlier Preflight run dir>]
  node blueprint.mjs discover --repo <dir> --design <file> --out <report.md>
  node blueprint.mjs diagram --plan <plan.md> --out <diagram.md>
  node blueprint.mjs compare --plan <older plan.md> --plan <newer plan.md> [--out <report.md>] [--json]
  node blueprint.mjs freeze --plan <plan.md> --approver "<name>" --approval-note <file> [--writer-model <id>] [--i-am-the-approver]
  node blueprint.mjs freeze --plan <plan.md> --check
design and challenge need a model: they are procedures in SKILL.md, not scripts.
Blueprint writes the plan and checks it. It does not review, approve or accept anything, and never writes the Preflight packet or basis/.`;

function parseArgs(argv) {
  const args = { positional: [], values: {}, flags: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (VALUE_FLAGS.has(tok)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${tok} requires a value`);
      if (tok === '--plan') (args.plans ??= []).push(v);
      if (args.values[tok] !== undefined && tok !== '--plan') throw new UsageError(`${tok} was given more than once`);
      args.values[tok] ??= v;
    } else if (BOOL_FLAGS.has(tok)) args.flags.add(tok);
    else if (tok.startsWith('--')) throw new UsageError(`unknown option ${tok}`);
    else args.positional.push(tok);
  }
  return args;
}

const need = (args, flag) => {
  if (args.values[flag] === undefined) throw new UsageError(`${flag} is required`);
  return args.values[flag];
};
// A value printed inside a command line the owner will run: no quote, shell, cmd or line characters.
const printable = (value, label) => {
  if (/["`$%!\r\n]/.test(value)) throw new UsageError(`${label} contains a character that cannot be printed safely in a command`);
  return value;
};
const readText = (file, label) => fs.readFile(file, 'utf8').catch((e) => { throw new UsageError(`cannot read ${label} ${file}: ${e.message}`); });
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Valid UTF-8 gives the same string as readFile(file, 'utf8') (a leading U+FEFF is kept); UTF-16 and non-UTF-8 bytes stop the handoff instead of reading as empty or garbled text.
function decodeInput(buf, file, label) {
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
    throw new InputError(`${label} ${file} is saved as UTF-16; resave it as UTF-8 (Windows PowerShell 5.1: Set-Content -Encoding utf8 or Out-File -Encoding utf8). No handoff was written`);
  }
  if (buf.includes(0)) throw new InputError(`${label} ${file} contains NUL bytes (often UTF-16 text added with >>); resave it as UTF-8. No handoff was written`);
  try { return UTF8.decode(buf); } catch { throw new InputError(`${label} ${file} is not valid UTF-8; resave it as UTF-8. No handoff was written`); }
}
const readInput = async (file, label) => decodeInput(await fs.readFile(file).catch((e) => { throw new InputError(`cannot read ${label} ${file}: ${e.message}. No handoff was written`); }), file, label);
const writeText = async (file, text) => { await refuseLink(file); await fs.writeFile(file, text, 'utf8'); };
const writeJson = (file, doc) => writeText(file, `${JSON.stringify(doc, null, 2)}\n`);
const CLAIM_MARKER = 'blueprint-coverage-claim';
// Ships beside this file in every copy (skill folder or bundled engine).
const PREFLIGHT_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'preflight.mjs');
const exists = (p) => fs.stat(p).then(() => true, () => false);
const isDirectory = (p) => fs.stat(p).then((s) => s.isDirectory(), () => false);

// The first folder at or above dir that holds a Preflight run (its packet, run.json or preflight/ folder), or null.
async function runFolderAbove(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if ((await exists(path.join(d, 'task-packet.md'))) || (await exists(path.join(d, 'run.json'))) || (await isDirectory(path.join(d, 'preflight')))) return d;
    if (path.dirname(d) === d) return null;
  }
}

// An open "- [ ] BLOCKING: ..." line in questions.md or the design: no handoff until the owner answers it and it is ticked.
const BLOCKING_RE = /^\s*[-*]\s*\[ \]\s*(?:\*\*)?blocking\b/i;

// Runs once the output folder passed its safety checks, before the plan or design is read: the old handoff becomes handoff.previous.txt.
async function retireHandoff(outDir) {
  const current = path.join(outDir, 'handoff.txt');
  if (await fs.stat(current).then((s) => s.isFile(), () => false)) await fs.rename(current, path.join(outDir, 'handoff.previous.txt'));
  await fs.rm(path.join(outDir, 'coverage-claim.md'), { force: true });
}

// questions.md may be absent (no questions); one that exists but cannot be read stops the handoff.
async function readQuestions(file) {
  let buf;
  try {
    buf = await fs.readFile(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw new InputError(`${file} exists but cannot be read (${e.code ?? e.message}): fix it and run handoff again. No handoff was written`);
    if (await fs.lstat(file).then(() => true, () => false)) throw new InputError(`questions.md is a link to a missing file (${file}): fix or remove the link and run handoff again. No handoff was written`);
    return '';
  }
  return decodeInput(buf, file, 'questions.md');
}

// The writer of the earlier plan, read from its plan record through the earlier run's packet.
async function earlierWriter(runDir, env) {
  const packet = await fs.readFile(path.join(runDir, 'task-packet.md'), 'utf8').catch(() => null);
  if (packet === null) throw new UsageError(`--recheck-from ${runDir} has no task-packet.md: name the earlier Preflight run folder`);
  const planId = (packetFields(packet).get('plan id') ?? [])[0];
  if (!planId || !PLAN_ID_RE.test(planId)) throw new UsageError(`${path.join(runDir, 'task-packet.md')} has no valid "Plan id:" line, so the earlier writer cannot be read`);
  const record = await readPlanRecord(planId, { dir: plansDir(env) }).catch((e) => { throw new UsageError(`cannot read the earlier plan record ${planId}: ${e.message}`); });
  const models = (record.writer?.models ?? []).map((m) => m.model);
  for (const m of models) if (!MODEL_RE.test(m)) throw new UsageError(`the earlier plan record holds a model id that cannot be printed safely: ${m}`);
  return { kind: record.writer?.kind ?? 'unknown', models };
}

function coverageClaim(trace) {
  const rows = trace.requirements.map((q) => `| ${q.id} | ${q.steps.join(', ') || '(none)'} | ${q.source} |`);
  return [`# ${CLAIM_MARKER}`, '',
    'Blueprint\'s own claim of which step covers which requirement. It is withheld from the seats and from auditor stage 1: keep it outside the inputs folder. It is not evidence and not a review.', '',
    `Plan digest: ${trace.planDigest}`, trace.design ? `Design: ${trace.design.file ?? ''} sha256 ${trace.design.sha256}` : '', '',
    '| Requirement | Steps | Design source |', '|---|---|---|', ...rows, ''].join('\n');
}

function handoffText({ planPath, planDigest, design, inputs, word, kind, writerKind, models, recheckFrom, openQuestions, outDir, obligations, unchecked = null }) {
  const obligationsLine = obligations === null
    ? (unchecked === null ? 'Design obligations: the design has no checkable numbered "Proposed change" list, so requirement completeness was not checked.' : `Design obligations: ${unchecked}.`)
    : `Design obligations: ${obligations.length} numbered design obligations, each cited by a requirement (structure only, not meaning).`;
  const flags = `--writer ${writerKind} ${models.map((m) => `--writer-model ${m}`).join(' ')}`;
  const model = models.join(', ');
  const command = recheckFrom
    ? `node "${PREFLIGHT_SCRIPT}" recheck --from-run "${recheckFrom}" --inputs "${inputs}" --out "<new run folder>/task-packet.md" ${flags}`
    : `node "${PREFLIGHT_SCRIPT}" prepare ${word} --inputs "${inputs}" --header-out "<run folder>/header.md" ${flags}`;
  const lines = [
    'Blueprint handoff. Blueprint wrote the plan and ran its structure checks. It did not review, approve or accept anything, and it wrote no packet, basis/ or plan record.',
    '', `Plan: ${planPath}`, `Plan sha256: ${planDigest}`, `Plan kind: ${kind}`,
    `Design: ${design.file} sha256 ${design.sha256}`,
    '', `Writer: ${writerKind === 'ai' ? 'AI' : 'mixed (AI plan edited by a human)'}, model ${model} (self-reported: the model id was typed by the caller, not proven).`,
    `Never call the writer human. Seat A, seat B and the auditor must all differ from ${models.length > 1 ? 'every one of these models (the earlier writer is carried forward)' : 'this model'}; Preflight checks that.`,
    '', recheckFrom ? 'Run:' : 'You still supply: plan/ (copy the plan), basis/ (the approved design, byte for byte), evidence/ and any ticket. Then run:',
    '', command,
    '', 'The review itself (Phase 1 onward) needs the cross-review or pair-review plugin.',
  ];
  if (writerKind === 'mixed') lines.push('', 'Mixed authorship: READY is possible only when a human attests (add --attest-by <name>).');
  if (!recheckFrom && word === 'change') lines.push('', 'Use the word migration instead of change when the plan moves data.');
  lines.push('',
    `Keep ${outDir} outside the inputs folder: the coverage claim in it must not reach the reviewers.`,
    'If you edit the plan after this, the plan digest changes: run prepare again with --plan-id and the earlier plan id, and say who edited it (--writer mixed).',
    `questions.md has ${openQuestions}.`, obligationsLine);
  return `${lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n')}\n`;
}

async function handoff(args, io) {
  const env = io.env;
  const planFile = path.resolve(need(args, '--plan'));
  const designFile = path.resolve(need(args, '--design'));
  const outDir = path.resolve(need(args, '--out'));
  const inputs = path.resolve(need(args, '--inputs'));
  const model = need(args, '--writer-model');
  if (!MODEL_RE.test(model)) throw new UsageError('--writer-model must be a model id (letters, digits and . _ : + / - only)');
  let writerKind = args.flags.has('--human-edited') ? 'mixed' : 'ai';
  let models = [model];
  const previous = args.values['--previous'];
  const recheckFrom = args.values['--recheck-from'];
  if ((previous === undefined) !== (recheckFrom === undefined)) throw new UsageError('--previous and --recheck-from go together (a revision names the earlier plan and the earlier run)');
  for (const [v, label] of [[planFile, '--plan'], [inputs, '--inputs'], [outDir, '--out']]) printable(v, label);
  if (recheckFrom !== undefined) printable(path.resolve(recheckFrom), '--recheck-from');
  printable(PREFLIGHT_SCRIPT, 'the skill install path');
  if (isInsidePath(outDir, inputs)) {
    throw new UsageError(`--out ${outDir} ${path.relative(inputs, outDir) === '' ? 'is the inputs folder' : 'is inside the inputs folder'}: the coverage claim would reach the reviewers. Name a folder outside it`);
  }
  if (recheckFrom !== undefined && isInsidePath(outDir, path.resolve(recheckFrom))) {
    throw new UsageError(`--out ${outDir} is the earlier run folder or inside it: a run folder is never written to. Name a separate folder`);
  }
  const holder = await runFolderAbove(outDir);
  if (holder !== null) throw new UsageError(`--out ${outDir} is, or is inside, the run folder ${holder} (it holds a task-packet.md, run.json or preflight/ folder): a run folder is never written to. Name a separate folder`);
  await retireHandoff(outDir);
  if (recheckFrom !== undefined) {
    // A revision carries the earlier writer forward: Preflight replaces the record when writer flags are given.
    const earlier = await earlierWriter(path.resolve(recheckFrom), env);
    models = [...new Set([...earlier.models, model])];
    if (earlier.kind !== 'ai') writerKind = 'mixed';
  }

  const text = await readInput(planFile, '--plan');
  const designText = await readInput(designFile, '--design');
  const declared = /^\s*(?:\*\*)?plan kind(?:\*\*)?\s*:\s*(\w+)/im.exec(text)?.[1]?.toLowerCase();
  const repo = args.values['--repo'];
  if (declared === 'implementation' && repo === undefined) throw new UsageError('an implementation plan needs --repo so every path in it is checked');
  if (repo !== undefined && !(await fs.stat(repo).then((s) => s.isDirectory(), () => false))) throw new UsageError(`--repo ${repo} is not a folder`);

  await fs.mkdir(outDir, { recursive: true });
  const questionsText = await readQuestions(path.join(outDir, 'questions.md'));

  const trace = traceBlueprint(text, { file: planFile, designText, designFile });
  if (previous !== undefined) {
    const before = traceBlueprint(await readInput(path.resolve(previous), '--previous'), { file: previous });
    trace.problems.push(...compareToPrevious(before, trace, questionsText));
    trace.ok = !trace.problems.some((p) => p.severity === 'error');
  }
  const planCheck = checkPlan(text, { file: planFile, repo: repo === undefined ? undefined : path.resolve(repo) });
  await writeJson(path.join(outDir, 'trace.json'), { marker: CLAIM_MARKER, ...trace });
  await writeJson(path.join(outDir, 'plan-check.json'), planCheck);
  await writeText(path.join(outDir, 'plan-check.txt'), formatPlanCheck(planCheck));
  await writeJson(path.join(outDir, 'requirements.json'), { marker: CLAIM_MARKER, version: 1, planDigest: trace.planDigest, design: trace.design, requirements: trace.requirements.map(({ id, text: t, source }) => ({ id, text: t, source })) });

  const planErrors = planCheck.problems.filter((p) => p.severity === 'error');
  const word = WORD_OF_KIND[planCheck.kind];
  if (!trace.ok || planErrors.length > 0 || !word) {
    io.stdout.write(formatTrace(trace));
    io.stdout.write(formatPlanCheck(planCheck));
    io.stderr.write(`blueprint: ${trace.problems.filter((p) => p.severity === 'error').length} trace error(s) and ${planErrors.length} plan-check error(s): fix the plan and run handoff again. No handoff was written; the checks are in ${outDir}\n`);
    return 1;
  }
  // Deliberately fence-blind: an unclosed fence must never hide an open blocker.
  const blocking = [...questionsText.split(/\r?\n/), ...designText.split(/\r?\n/)].filter((l) => BLOCKING_RE.test(l)).map((l) => l.trim());
  if (blocking.length > 0) {
    io.stdout.write(formatTrace(trace));
    io.stderr.write(`blueprint: questions.md or the design has ${blocking.length} open BLOCKING question(s); get the owner's answer, record it and tick the item ([x]), then run handoff again. No handoff was written and no command is given; the checks are in ${outDir}\n${blocking.map((l) => `  ${l}\n`).join('')}`);
    return 1;
  }
  await writeText(path.join(outDir, 'coverage-claim.md'), coverageClaim(trace));
  const openQuestions = questionsText.split(/\r?\n/).filter((l) => /^\s*[-*]\s*\[ \]/.test(l)).length;
  const text2 = handoffText({
    planPath: planFile, planDigest: trace.planDigest, design: { file: designFile, sha256: trace.design.sha256 }, inputs, word, kind: planCheck.kind,
    writerKind, models, recheckFrom: recheckFrom === undefined ? null : path.resolve(recheckFrom), openQuestions: `${openQuestions} open question${openQuestions === 1 ? '' : 's'}`, outDir,
    obligations: trace.obligations, unchecked: trace.problems.find((p) => p.code === 'design-obligations-unchecked' && p.reason === 'repeat')?.message ?? null,
  });
  await writeText(path.join(outDir, 'handoff.txt'), text2);
  io.stdout.write(text2);
  return 0;
}

// The earlier run's Preflight findings list, or null when it has none.
async function readEarlierFindings(runDir) {
  for (const name of ['result.json', 'audit-result.json']) {
    const text = await fs.readFile(path.join(runDir, 'preflight', name), 'utf8').catch(() => null);
    if (text === null) continue;
    let doc;
    try { doc = JSON.parse(text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '')); } catch (e) { throw new UsageError(`${path.join(runDir, 'preflight', name)} is not valid JSON: ${e.message}`); }
    const list = doc?.findings ?? doc?.audit?.findings;
    if (Array.isArray(list)) return { name, list };
  }
  return null;
}
const findingId = (f, i) => String(f?.id ?? `finding-${i + 1}`);

async function findings(args, io) {
  const runDir = path.resolve(need(args, '--from-run'));
  const out = path.resolve(need(args, '--out'));
  if (isInsidePath(out, runDir)) throw new UsageError('--out is inside the earlier run folder: a run folder is never written to');
  const found = await readEarlierFindings(runDir);
  if (!found) {
    io.stderr.write(`blueprint: ${runDir} has no Preflight result with a findings list (preflight/result.json)\n`);
    return 1;
  }
  const items = found.list.map((f, i) => ({ id: findingId(f, i), effect: f.effect ?? null, severity: f.severity ?? null, summary: f.summary ?? '', disposition: null, reason: '', step: null }));
  await fs.mkdir(path.dirname(out), { recursive: true });
  await writeJson(out, { version: 1, fromRun: runDir, source: `preflight/${found.name}`, verified: false, allowed: DISPOSITIONS, findings: items });
  io.stdout.write(`blueprint: ${items.length} earlier finding(s) written to ${out}; set each disposition to ${DISPOSITIONS.join(', ')} with a reason. The result file was read, not verified: preflight.mjs recheck verifies it\n`);
  return 0;
}

async function checkDispositions(args, io) {
  const file = need(args, '--file');
  const planText = await readText(path.resolve(need(args, '--plan')), '--plan');
  let doc;
  try { doc = JSON.parse((await readText(file, '--file')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '')); } catch (e) { throw new UsageError(`${file} is not valid JSON: ${e.message}`); }
  const stepIds = new Set(traceBlueprint(planText).steps.map((s) => s.id));
  const problems = [];
  const add = (code, id, message) => problems.push(`ERROR [${code}] ${id}: ${message}`);
  const list = Array.isArray(doc?.findings) ? doc.findings : [];
  if (list.length === 0) problems.push('ERROR [no-findings]: the list has no findings; a revision answers the earlier findings');
  const fromRun = args.values['--from-run'] ?? (typeof doc?.fromRun === 'string' ? doc.fromRun : null);
  if (fromRun === null) add('from-run-missing', '(list)', 'the list does not name the earlier run (fromRun, or --from-run): it cannot be compared with the earlier findings');
  else {
    const earlier = await readEarlierFindings(path.resolve(fromRun));
    if (!earlier) add('from-run-unreadable', '(list)', `${fromRun} has no Preflight result with a findings list`);
    else {
      const have = new Set(list.map((f) => String(f?.id ?? '')));
      const want = earlier.list.map(findingId);
      for (const id of want) if (!have.has(id)) add('finding-missing', id, 'an earlier finding is not in the list; every earlier finding needs a disposition');
      for (const id of have) if (id !== '' && !want.includes(id)) add('finding-unknown', id, 'not a finding of the earlier run');
    }
  }
  const seen = new Set();
  const counts = { fixed: 0, disputed: 0, 'needs-owner': 0 };
  for (const f of list) {
    const id = String(f?.id ?? '(no id)');
    if (seen.has(id)) add('finding-id-duplicate', id, 'listed twice');
    seen.add(id);
    const d = f?.disposition;
    if (DISPOSITIONS.includes(d)) {
      counts[d] += 1;
      if (String(f.reason ?? '').trim() === '') add('reason-missing', id, 'give the reason for the disposition');
      if (d === 'fixed' && !stepIds.has(String(f.step ?? ''))) add('fixed-step-unknown', id, `"fixed" names the plan step that fixes it; "${f.step ?? ''}" is not a step id in the plan`);
    } else if (typeof d === 'string' && FORBIDDEN_DISPOSITION.test(d)) add('disposition-forbidden', id, `"${d}": Blueprint never accepts a risk, approves or waives a finding; use needs-owner and let the owner decide`);
    else add('disposition-missing', id, `set the disposition to ${DISPOSITIONS.join(', ')}`);
  }
  io.stdout.write(`${problems.join('\n')}${problems.length ? '\n' : ''}dispositions: fixed ${counts.fixed}, disputed ${counts.disputed}, needs-owner ${counts['needs-owner']}\n`);
  return problems.length === 0 ? 0 : 1;
}

export async function run(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, stdin = process.stdin } = {}) {
  const io = { stdout, stderr, env };
  try {
    if (argv.includes('--help') || argv.includes('-h')) { stdout.write(`${USAGE}\n`); return 0; }
    const args = parseArgs(argv);
    const sub = args.positional[0];
    if (['design', 'challenge'].includes(sub)) throw new UsageError(`${sub} needs a model, so no script runs it: follow the "${sub}" procedure in the Blueprint SKILL.md`);
    if (sub === 'compare') {
      if ((args.plans ?? []).length !== 2) throw new UsageError('compare needs --plan twice: the older plan, then the newer plan');
      const r = await comparePlans({ plans: args.plans, out: args.values['--out'], json: args.flags.has('--json') });
      stdout.write(r.summary);
      return 0;
    }
    if ((args.plans ?? []).length > 1) throw new UsageError('--plan was given more than once');
    if (sub === 'discover') { stdout.write((await discover({ repo: need(args, '--repo'), design: need(args, '--design'), out: need(args, '--out') })).summary); return 0; }
    if (sub === 'diagram') { stdout.write((await diagram({ plan: need(args, '--plan'), out: need(args, '--out') })).summary); return 0; }
    if (sub === 'freeze') {
      const r = await freeze({ plan: need(args, '--plan'), approver: args.values['--approver'], note: args.values['--approval-note'], writerModel: args.values['--writer-model'], iAmTheApprover: args.flags.has('--i-am-the-approver'), check: args.flags.has('--check') }, { stdin });
      stdout.write(r.summary);
      return r.code;
    }
    if (sub === 'handoff') return await handoff(args, io);
    if (sub === 'findings') return await findings(args, io);
    if (sub === 'check-dispositions') return await checkDispositions(args, io);
    throw new UsageError(sub === undefined ? 'give a subcommand: handoff, findings, check-dispositions, discover, diagram, compare or freeze' : `unknown subcommand "${sub}"`);
  } catch (err) {
    if (!(err instanceof UsageError || err instanceof LaterUsageError)) throw err;
    stderr.write(err instanceof InputError ? `blueprint: ${err.message}\n` : `blueprint: ${err.message}\n${USAGE}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
