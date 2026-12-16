#!/usr/bin/env node
// Blueprint helper: handoff for the plan it wrote, the earlier findings as a disposition list, and the check of that list.
// No model call. It never writes the Preflight packet, basis/, the plan record or evidence, and never accepts a risk or approves.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { checkPlan, formatText as formatPlanCheck } from './plan-check.mjs';
import { traceBlueprint, compareToPrevious, formatText as formatTrace } from './blueprint-trace.mjs';
import { isInsidePath, isMainModule } from './path-utils.mjs';

class UsageError extends Error {}

export const DISPOSITIONS = ['fixed', 'disputed', 'needs-owner'];
const FORBIDDEN_DISPOSITION = /accept|approv|ready|waiv|won'?t|ignore/i;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:+/-]*$/;
const WORD_OF_KIND = { implementation: 'implementation', change: 'change', recovery: 'recovery' };
const VALUE_FLAGS = new Set(['--plan', '--design', '--out', '--inputs', '--repo', '--writer-model', '--previous', '--recheck-from', '--from-run', '--file']);
const BOOL_FLAGS = new Set(['--human-edited']);

export const USAGE = `usage:
  node blueprint.mjs handoff --plan <plan.md> --design <design file> --out <blueprint-run folder> --inputs <the owner's inputs folder> --writer-model <model> [--repo <dir>] [--human-edited] [--previous <earlier plan.md> --recheck-from <earlier run dir>]
  node blueprint.mjs findings --from-run <earlier Preflight run dir> --out <dispositions.json>
  node blueprint.mjs check-dispositions --file <dispositions.json> --plan <plan.md>
Blueprint writes the plan and checks it. It does not review, approve or accept anything, and never writes the Preflight packet or basis/.`;

function parseArgs(argv) {
  const args = { positional: [], values: {}, flags: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (VALUE_FLAGS.has(tok)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${tok} requires a value`);
      if (args.values[tok] !== undefined) throw new UsageError(`${tok} was given more than once`);
      args.values[tok] = v;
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
// A value printed inside a command line the owner will run: no quote, shell or line characters.
const printable = (value, label) => {
  if (/["`$\r\n]/.test(value)) throw new UsageError(`${label} contains a character that cannot be printed safely in a command`);
  return value;
};
const readText = (file, label) => fs.readFile(file, 'utf8').catch((e) => { throw new UsageError(`cannot read ${label} ${file}: ${e.message}`); });
const writeJson = (file, doc) => fs.writeFile(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

function coverageClaim(trace) {
  const rows = trace.requirements.map((q) => `| ${q.id} | ${q.steps.join(', ') || '(none)'} | ${q.source} |`);
  return ['# blueprint-coverage-claim', '',
    'Blueprint\'s own claim of which step covers which requirement. It is withheld from the seats and from auditor stage 1: keep it outside the inputs folder. It is not evidence and not a review.', '',
    `Plan digest: ${trace.planDigest}`, trace.design ? `Design: ${trace.design.file ?? ''} sha256 ${trace.design.sha256}` : '', '',
    '| Requirement | Steps | Design source |', '|---|---|---|', ...rows, ''].join('\n');
}

function handoffText({ planPath, planDigest, design, inputs, word, kind, writerKind, model, recheckFrom, openQuestions, outDir }) {
  const flags = `--writer ${writerKind} --writer-model ${model}`;
  const command = recheckFrom
    ? `node scripts/preflight.mjs recheck --from-run "${recheckFrom}" --inputs "${inputs}" --out <new run folder>/task-packet.md ${flags}`
    : `node scripts/preflight.mjs prepare ${word} --inputs "${inputs}" --header-out <run folder>/header.md ${flags}`;
  const lines = [
    'Blueprint handoff. Blueprint wrote the plan and ran its structure checks. It did not review, approve or accept anything, and it wrote no packet, basis/ or plan record.',
    '', `Plan: ${planPath}`, `Plan sha256: ${planDigest}`, `Plan kind: ${kind}`,
    `Design: ${design.file} sha256 ${design.sha256}`,
    '', `Writer: ${writerKind === 'ai' ? 'AI' : 'mixed (AI plan edited by a human)'}, model ${model} (self-reported: the model id was typed by the caller, not proven).`,
    'Never call the writer human. Seat A, seat B and the auditor must all differ from this model; Preflight checks that.',
    '', recheckFrom ? 'Run, from the cross-review or pair-review skill folder:' : 'You still supply: plan/ (copy the plan), basis/ (the approved design, byte for byte), evidence/ and any ticket. Then run, from the cross-review or pair-review skill folder:',
    '', command,
  ];
  if (writerKind === 'mixed') lines.push('', 'Mixed authorship: READY is possible only when a human attests (add --attest-by <name>).');
  if (!recheckFrom && word === 'change') lines.push('', 'Use the word migration instead of change when the plan moves data.');
  lines.push('',
    `Keep ${outDir} outside the inputs folder: the coverage claim in it must not reach the reviewers.`,
    'If you edit the plan after this, the plan digest changes: run prepare again with --plan-id <the earlier plan id> and say who edited it (--writer mixed).',
    `questions.md has ${openQuestions}.`);
  return `${lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n')}\n`;
}

async function handoff(args, io) {
  const planFile = path.resolve(need(args, '--plan'));
  const designFile = path.resolve(need(args, '--design'));
  const outDir = path.resolve(need(args, '--out'));
  const inputs = path.resolve(need(args, '--inputs'));
  const model = need(args, '--writer-model');
  if (!MODEL_RE.test(model)) throw new UsageError('--writer-model must be a model id (letters, digits and . _ : + / - only)');
  const writerKind = args.flags.has('--human-edited') ? 'mixed' : 'ai';
  const previous = args.values['--previous'];
  const recheckFrom = args.values['--recheck-from'];
  if ((previous === undefined) !== (recheckFrom === undefined)) throw new UsageError('--previous and --recheck-from go together (a revision names the earlier plan and the earlier run)');
  for (const [v, label] of [[planFile, '--plan'], [inputs, '--inputs'], [outDir, '--out']]) printable(v, label);
  if (recheckFrom !== undefined) printable(path.resolve(recheckFrom), '--recheck-from');
  if (isInsidePath(outDir, inputs)) {
    throw new UsageError(`--out ${outDir} ${path.relative(inputs, outDir) === '' ? 'is the inputs folder' : 'is inside the inputs folder'}: the coverage claim would reach the reviewers. Name a folder outside it`);
  }

  const text = await readText(planFile, '--plan');
  const designText = await readText(designFile, '--design');
  const declared = /^\s*(?:\*\*)?plan kind(?:\*\*)?\s*:\s*(\w+)/im.exec(text)?.[1]?.toLowerCase();
  const repo = args.values['--repo'];
  if (declared === 'implementation' && repo === undefined) throw new UsageError('an implementation plan needs --repo so every path in it is checked');
  if (repo !== undefined && !(await fs.stat(repo).then((s) => s.isDirectory(), () => false))) throw new UsageError(`--repo ${repo} is not a folder`);

  await fs.mkdir(outDir, { recursive: true });
  for (const stale of ['handoff.txt', 'coverage-claim.md']) await fs.rm(path.join(outDir, stale), { force: true });
  const questionsText = await fs.readFile(path.join(outDir, 'questions.md'), 'utf8').catch(() => '');

  const trace = traceBlueprint(text, { file: planFile, designText, designFile });
  if (previous !== undefined) {
    const before = traceBlueprint(await readText(path.resolve(previous), '--previous'), { file: previous });
    trace.problems.push(...compareToPrevious(before, trace, questionsText));
    trace.ok = !trace.problems.some((p) => p.severity === 'error');
  }
  const planCheck = checkPlan(text, { file: planFile, repo: repo === undefined ? undefined : path.resolve(repo) });
  await writeJson(path.join(outDir, 'trace.json'), trace);
  await writeJson(path.join(outDir, 'plan-check.json'), planCheck);
  await fs.writeFile(path.join(outDir, 'plan-check.txt'), formatPlanCheck(planCheck), 'utf8');
  await writeJson(path.join(outDir, 'requirements.json'), { version: 1, planDigest: trace.planDigest, design: trace.design, requirements: trace.requirements.map(({ id, text: t, source }) => ({ id, text: t, source })) });

  const planErrors = planCheck.problems.filter((p) => p.severity === 'error');
  const word = WORD_OF_KIND[planCheck.kind];
  if (!trace.ok || planErrors.length > 0 || !word) {
    io.stdout.write(formatTrace(trace));
    io.stdout.write(formatPlanCheck(planCheck));
    io.stderr.write(`blueprint: ${trace.problems.filter((p) => p.severity === 'error').length} trace error(s) and ${planErrors.length} plan-check error(s): fix the plan and run handoff again. No handoff was written; the checks are in ${outDir}\n`);
    return 1;
  }
  await fs.writeFile(path.join(outDir, 'coverage-claim.md'), coverageClaim(trace), 'utf8');
  const openQuestions = questionsText.split(/\r?\n/).filter((l) => /^\s*[-*]\s*\[ \]/.test(l)).length;
  const text2 = handoffText({
    planPath: planFile, planDigest: trace.planDigest, design: { file: designFile, sha256: trace.design.sha256 }, inputs, word, kind: planCheck.kind,
    writerKind, model, recheckFrom: recheckFrom === undefined ? null : path.resolve(recheckFrom), openQuestions: `${openQuestions} open question${openQuestions === 1 ? '' : 's'}`, outDir,
  });
  await fs.writeFile(path.join(outDir, 'handoff.txt'), text2, 'utf8');
  io.stdout.write(text2);
  return 0;
}

async function findings(args, io) {
  const runDir = path.resolve(need(args, '--from-run'));
  const out = path.resolve(need(args, '--out'));
  if (isInsidePath(out, runDir)) throw new UsageError('--out is inside the earlier run folder: a run folder is never written to');
  let found = null;
  for (const name of ['result.json', 'audit-result.json']) {
    const text = await fs.readFile(path.join(runDir, 'preflight', name), 'utf8').catch(() => null);
    if (text === null) continue;
    let doc;
    try { doc = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new UsageError(`${path.join(runDir, 'preflight', name)} is not valid JSON: ${e.message}`); }
    const list = doc?.findings ?? doc?.audit?.findings;
    if (Array.isArray(list)) { found = { name, list }; break; }
  }
  if (!found) {
    io.stderr.write(`blueprint: ${runDir} has no Preflight result with a findings list (preflight/result.json)\n`);
    return 1;
  }
  const items = found.list.map((f, i) => ({ id: String(f.id ?? `finding-${i + 1}`), effect: f.effect ?? null, severity: f.severity ?? null, summary: f.summary ?? '', disposition: null, reason: '', step: null }));
  await fs.mkdir(path.dirname(out), { recursive: true });
  await writeJson(out, { version: 1, fromRun: runDir, source: `preflight/${found.name}`, verified: false, allowed: DISPOSITIONS, findings: items });
  io.stdout.write(`blueprint: ${items.length} earlier finding(s) written to ${out}; set each disposition to ${DISPOSITIONS.join(', ')} with a reason. The result file was read, not verified: preflight.mjs recheck verifies it\n`);
  return 0;
}

async function checkDispositions(args, io) {
  const file = need(args, '--file');
  const planText = await readText(path.resolve(need(args, '--plan')), '--plan');
  let doc;
  try { doc = JSON.parse((await readText(file, '--file')).replace(/^﻿/, '')); } catch (e) { throw new UsageError(`${file} is not valid JSON: ${e.message}`); }
  const stepIds = new Set(traceBlueprint(planText).steps.map((s) => s.id));
  const problems = [];
  const add = (code, id, message) => problems.push(`ERROR [${code}] ${id}: ${message}`);
  const list = Array.isArray(doc?.findings) ? doc.findings : [];
  if (list.length === 0) problems.push('ERROR [no-findings]: the list has no findings; a revision answers the earlier findings');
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

export async function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const io = { stdout, stderr };
  try {
    if (argv.includes('--help') || argv.includes('-h')) { stdout.write(`${USAGE}\n`); return 0; }
    const args = parseArgs(argv);
    const sub = args.positional[0];
    if (sub === 'handoff') return await handoff(args, io);
    if (sub === 'findings') return await findings(args, io);
    if (sub === 'check-dispositions') return await checkDispositions(args, io);
    throw new UsageError(sub === undefined ? 'give a subcommand: handoff, findings or check-dispositions' : `unknown subcommand "${sub}"`);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr.write(`blueprint: ${err.message}\n${USAGE}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
