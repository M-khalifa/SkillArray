// Turns the open findings of a finished review run into task files for a coding agent, plus a verify-spec for /verify.
// It reads the run folder, writes only into the output folder, never touches the target and makes no model call.
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { evidenceLocations, groupFindings, loadRun } from './build-report.mjs';
import { isInsidePath } from './path-utils.mjs';
import { screenText } from './secret-screen.mjs';
import { stripCtl } from './seat-file.mjs';
import { parseSpec } from './verify.mjs';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPRODUCER_RE = /^\s*(?:[-*]\s*)?Reproduc(?:er|e)\s*:\s*`([^`\n]+)`(?:\s+expect(?:s)?\s+exit\s+(\d{1,3}))?\s*\.?\s*$/i;
const SHELL_CHARS = '|&;<>$()`';

export class FixTasksError extends Error {}

// A reproducer command as an argv array; null when it needs a shell (pipes, redirects, substitution) or its quotes do not close.
export function argvOf(command) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of String(command)) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur !== '') out.push(cur);
      cur = '';
      started = false;
    } else if (SHELL_CHARS.includes(ch)) return null;
    else cur += ch;
  }
  if (quote !== null) return null;
  if (started || cur !== '') out.push(cur);
  return out.length > 0 && out.every((a) => a !== '') ? out : null;
}

// The first line of the evidence that says "Reproducer: `<command>`" (optionally "expect exit <n>"), as a verify case body; else null.
export function reproducerOf(evidence) {
  for (const entry of Array.isArray(evidence) ? evidence : []) {
    for (const line of String(entry).split(/\r?\n/)) {
      const m = REPRODUCER_RE.exec(line);
      if (!m) continue;
      const command = argvOf(m[1]);
      if (command === null || command.some((a) => a.startsWith('FILL:'))) continue;
      return { command, exit: m[2] === undefined ? 0 : Number(m[2]) };
    }
  }
  return null;
}

const flat = (text) => stripCtl(String(text ?? '')).replace(/\s+/g, ' ').trim();

// Text that matches the secret screen is replaced, never written.
function safe(text) {
  const clean = stripCtl(String(text ?? ''));
  const hits = screenText(clean);
  return hits.length > 0 ? `(withheld: the secret screen matched ${hits[0].rule} at line ${hits[0].line})` : clean;
}

function fenced(text) {
  const longest = Math.max(0, ...(String(text).match(/`+/g) ?? []).map((s) => s.length));
  const bar = '`'.repeat(Math.max(3, longest + 1));
  return [bar, text, bar].join('\n');
}

const listOf = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]).map((x) => safe(x)).filter((x) => x.trim() !== '');

function taskText(f, raw, group, ctx) {
  const locations = [...new Set(evidenceLocations(raw.evidence))].slice(0, 8);
  const audit = raw.auditor_check ?? {};
  const out = [`# ${f.id}: ${safe(f.title)}`, ''];
  out.push(`- Priority: ${group === 'fixNow' ? 'Fix now' : 'Fix next'}`, `- Severity: ${f.severity}${f.claimedSeverity ? ` (the seats said ${f.claimedSeverity})` : ''}`, `- Final state: ${f.state}; auditor check: ${f.auditorCheck}`, `- Review run: ${ctx.runDir}`);
  if (ctx.targetDir) out.push(`- Target: ${ctx.targetDir}`);
  out.push('', '## What is wrong', '', safe(raw.summary ?? raw.title ?? f.title), '');
  out.push('## Where', '');
  if (locations.length > 0) for (const l of locations) out.push(`- ${safe(l)}`);
  else out.push('- No file:line was recorded in the evidence; start from the evidence below.');
  out.push('', '## Evidence and reproducer', '');
  const trigger = listOf(raw.trigger);
  if (trigger.length > 0) out.push('Trigger (when it bites):', '', ...trigger.map((t) => `- ${flat(t)}`), '');
  const evidence = listOf(raw.evidence);
  if (evidence.length === 0) out.push('No evidence text was recorded.', '');
  evidence.forEach((e, i) => out.push(`Seat evidence ${i + 1}:`, '', fenced(e), ''));
  if (audit.result) {
    out.push(`Auditor: ${flat(audit.result)}${audit.basis ? ` (${flat(audit.basis)})` : ''}`, '');
    if (audit.evidence) out.push(fenced(safe(audit.evidence)), '');
  }
  out.push('## Suggested fix', '');
  const fix = listOf(raw.recommended_fix ?? raw.suggested_fix);
  if (fix.length > 0) out.push(...fix.map((t) => `- ${flat(t)}`));
  else out.push('- No fix was recommended; decide it from the evidence.');
  const shape = listOf(raw.same_shape).filter((s) => !/^(?:[AB]\d+:\s*)?none\b/i.test(s));
  if (shape.length > 0) out.push('', '## Same shape elsewhere (fix these too)', '', ...shape.map((t) => `- ${flat(t)}`));
  out.push('', '## How to confirm', '');
  if (ctx.reproducers.has(f.id)) {
    out.push(`- Run the reproducer before and after the change: \`/verify run --spec ${ctx.specPath} --before <dir or git ref> --after <dir or git ref> --out <new run folder>\` (case ${f.id}; it must be fixed, nothing regressed).`);
  } else {
    out.push('- No runnable reproducer was recorded: repeat the check named in the evidence before and after the change, and keep its output.');
  }
  out.push(`- Add a regression test for this case in the target's own test folder, and confirm it fails without the fix.`, `- Tell the review: \`review-run outcome --run-dir ${ctx.runDir} ${f.id}=fixed\` (or wrong, intentional, not-worth-it, pre-existing, decided, with a reason).`, '');
  return `${out.join('\n')}`;
}

// A path that may not be written into: the run folder, the target and every extra repository (equal or inside).
function refuseOut(out, runDir, desc) {
  const forbidden = [['the run folder', runDir], ['the target', desc?.targetDir], ...(Array.isArray(desc?.extraRepos) ? desc.extraRepos.map((r) => ['an extra repository', r?.dir]) : [])]
    .filter(([, d]) => typeof d === 'string' && d !== '');
  for (const [what, dir] of forbidden) {
    if (isInsidePath(out, dir)) throw new FixTasksError(`--out ${out} is inside ${what} (${path.resolve(dir)}); choose a folder outside the run folder and the target`);
  }
}

// Writes F<n>.md per open finding and verify-spec.json (when a finding names a reproducer); returns the lines to print.
export async function writeFixTasks({ runDir, out, all = false }) {
  const dir = path.resolve(runDir);
  const outDir = path.resolve(out);
  const desc = await fs.readFile(path.join(dir, 'run.json'), 'utf8').then(JSON.parse, (err) => {
    throw new FixTasksError(`cannot read ${path.join(dir, 'run.json')}: ${err.message}`);
  });
  const findingsFile = path.join(dir, 'phase3', 'findings.json');
  const doc = await fs.readFile(findingsFile, 'utf8').then(JSON.parse, (err) => {
    throw new FixTasksError(`cannot read ${findingsFile}: ${err.message}; run the audit first`);
  });
  const rawById = new Map((Array.isArray(doc?.findings) ? doc.findings : []).map((f) => [f?.id, f]));
  refuseOut(outDir, dir, desc);
  const report = await loadRun(dir);
  const groups = groupFindings(report);
  const picked = [...groups.fixNow.map((f) => [f, 'fixNow']), ...(all ? groups.fixNext.map((f) => [f, 'fixNext']) : [])].filter(([f]) => ID_RE.test(f.id) && rawById.has(f.id));
  if (picked.length === 0) throw new FixTasksError(`no ${all ? 'Fix now or Fix next' : 'Fix now'} finding is open in this run${all ? '' : ' (--all adds Fix next)'}`);
  const specPath = path.join(outDir, 'verify-spec.json');
  const cases = [];
  const reproducers = new Set();
  for (const [f] of picked) {
    const found = reproducerOf(rawById.get(f.id).evidence);
    if (found === null) continue;
    cases.push({ id: f.id, source: `${f.id}: ${flat(safe(f.title)).slice(0, 120)}`, kind: 'reproducer', command: found.command, cwd: '.', expect: { exit: found.exit } });
    reproducers.add(f.id);
  }
  const notes = [];
  let specText = null;
  if (cases.length > 0) {
    specText = `${JSON.stringify({ schema: 'verify-spec/1', note: 'Commands come from "Reproducer:" lines of the findings; expect describes the fixed behavior. Read every command before /verify runs it.', cases }, null, 2)}\n`;
    try {
      parseSpec(specText);
    } catch (err) {
      notes.push(`verify-spec.json not written: ${err.message}`);
      specText = null;
      reproducers.clear();
    }
  }
  const files = picked.map(([f]) => `${f.id}.md`);
  await fs.mkdir(outDir, { recursive: true });
  const taken = [...files, ...(specText ? ['verify-spec.json'] : [])].filter((n) => existsSync(path.join(outDir, n)));
  if (taken.length > 0) throw new FixTasksError(`${outDir} already holds ${taken.join(', ')}; choose an empty --out so nothing is overwritten`);
  const ctx = { runDir: dir, targetDir: desc?.targetDir ?? null, specPath, reproducers };
  for (const [f, group] of picked) await fs.writeFile(path.join(outDir, `${f.id}.md`), `${taskText(f, rawById.get(f.id), group, ctx)}\n`, { encoding: 'utf8', flag: 'wx' });
  if (specText) await fs.writeFile(specPath, specText, { encoding: 'utf8', flag: 'wx' });
  const lines = [`wrote ${files.length} task file(s) to ${outDir}: ${files.join(', ')}`];
  if (specText) lines.push(`verify-spec.json: ${cases.length} reproducer case(s) (${cases.map((c) => c.id).join(', ')}); the other findings name no runnable "Reproducer:" line`);
  else lines.push(`verify-spec.json: not written (${notes[0] ?? 'no finding has a "Reproducer: `<command>`" line in its evidence'}); /verify init --from-run builds a skeleton`);
  return lines;
}
