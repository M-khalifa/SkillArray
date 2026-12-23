// Preflight pass 1 and exchange file formats: the sealed obligation list, the reconciliation table and "New evidence:" blocks.
// Pure functions over file text; review-run reads and writes the files.
import { createHash } from 'node:crypto';
import { STATES } from './preflight-readiness.mjs';
import { anonymize } from './auditor-stage.mjs';

export const OBLIGATIONS_HEADING = 'Obligations';
const GAP_TARGETS = new Set(['', 'none', '-', '--', 'n/a', 'na', 'missing', 'no step', 'no source']);
const PLACEHOLDER = /^(?:<[^>]*>|tbd|tbc|todo|\.\.\.|…|\?+|-+)$/i;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const lineList = (text) => String(text ?? '').replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '').split(/\r?\n/);
const heading2 = (line) => /^##[ \t]+(.*?)[ \t#]*$/.exec(line)?.[1] ?? null;

// Fenced code is not structure: a "## " line inside a fence is text.
function topLevelSections(text) {
  const lines = lineList(text);
  const sections = [];
  let fence = null;
  lines.forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
    }
    const name = fence === null && !f ? heading2(line) : null;
    if (name !== null) sections.push({ name, start: i });
  });
  return sections.map((s, k) => ({ ...s, end: k + 1 < sections.length ? sections[k + 1].start : lines.length, lines }));
}

const bodyOf = (s) => s.lines.slice(s.start + 1, s.end);
const norm = (s) => s.toLowerCase().replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();

// The sealed list: the "## Obligations" section, which must be the first "## " section of the file. The hash covers its exact
// text, so the review part below it (never read here) cannot change it afterwards.
export function sealObligations(text) {
  const problems = [];
  const sections = topLevelSections(text);
  const first = sections[0];
  if (!first || norm(first.name) !== norm(OBLIGATIONS_HEADING)) {
    problems.push(sections.some((s) => norm(s.name) === norm(OBLIGATIONS_HEADING))
      ? 'the "## Obligations" section is not the first "## " section: the sealed list must come before the review'
      : 'the file has no "## Obligations" section: list the obligations found in the sources first');
    return { ok: false, problems, obligations: [], sha256: null, bytes: 0 };
  }
  const block = `${first.lines.slice(first.start, first.end).join('\n').replace(/\s+$/, '')}\n`;
  const obligations = [];
  const seen = new Set();
  for (const line of bodyOf(first)) {
    if (line.trim() === '') continue;
    const m = /^\s*[-*]\s*\**(O\d+)\**\s*[:.]\s*(.+?)\s*\|\s*source:\s*([^|\s]+)\s*(?:\|\s*(.*?))?\s*$/i.exec(line);
    if (!m) { problems.push(`obligation line not in the form "- O<n>: <text> | source: <path>:<line> | \\"<quote>\\"": ${line.trim().slice(0, 100)}`); continue; }
    if (seen.has(m[1])) { problems.push(`obligation ${m[1]} is listed twice`); continue; }
    seen.add(m[1]);
    const quote = (m[4] ?? '').replace(/^["“]|["”]$/g, '').trim();
    if (!/:\d+/.test(m[3])) problems.push(`${m[1]}: source "${m[3]}" has no :line`);
    if (quote === '') problems.push(`${m[1]}: no source text quoted`);
    obligations.push({ id: m[1], text: m[2].trim(), source: m[3], quote });
  }
  if (obligations.length === 0) problems.push('the "## Obligations" section lists no obligation');
  return { ok: problems.length === 0, problems, obligations, sha256: sha256(block), bytes: Buffer.byteLength(block, 'utf8'), ...sealClaims(text) };
}

// Everything in a pass-1 file except the sealed Obligations block (reconciliation, proposed states, claims), hashed with the claim ids it declares.
export function sealClaims(text) {
  const first = topLevelSections(text)[0];
  const lines = lineList(text);
  const rest = first ? [...lines.slice(0, first.start), ...lines.slice(first.end)] : lines;
  return { claimsSha256: sha256(`${rest.join('\n').replace(/\s+$/, '')}\n`), claimIds: claimIds(text) };
}

// A sealed record against the file now: the same obligation hash, the same claim ids and claims text, or the way it differs.
export function verifySeal(text, record) {
  const now = sealObligations(text);
  if (now.sha256 === null) return { ok: false, reason: now.problems[0] };
  if (now.sha256 !== record?.sha256) return { ok: false, reason: 'the sealed obligation list was changed after it was sealed' };
  if (typeof record?.claimsSha256 !== 'string' || !Array.isArray(record?.claimIds)) return { ok: false, reason: 'the seal has no claims hash: seal the pass-1 file before the exchange' };
  const claims = sealClaims(text);
  if (JSON.stringify(claims.claimIds) !== JSON.stringify(record.claimIds)) return { ok: false, reason: 'the pass-1 claim list was changed after it was sealed' };
  return claims.claimsSha256 === record.claimsSha256 ? { ok: true, reason: null } : { ok: false, reason: 'the pass-1 claims were changed after they were sealed' };
}

function tableRows(lines) {
  const rows = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1])) continue;
    const header = splitRow(lines[i]).map(norm);
    let j = i + 2;
    while (j < lines.length && /^\s*\|/.test(lines[j])) { rows.push({ header, cells: splitRow(lines[j]) }); j++; }
    i = j - 1;
  }
  return rows;
}

function splitRow(line) {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && t[i + 1] === '|') { cur += '|'; i++; } else if (t[i] === '|') { cells.push(cur.trim()); cur = ''; } else cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}

const emptyTarget = (v) => GAP_TARGETS.has(norm(v ?? '')) || PLACEHOLDER.test(norm(v ?? ''));
const hasText = (v) => typeof v === 'string' && v.trim() !== '' && !PLACEHOLDER.test(v.trim());
const idTokens = (cell) => norm(cell ?? '').split(/[^a-z0-9._:-]+/).filter(Boolean);

// The "## Reconciliation" table, both directions (source->plan and plan->source). A source item with no plan step, or a plan step
// with no source, is a gap; an explanation makes it a documented one, no explanation makes it a finding.
export function reconcile(text, obligations, { planSteps = null } = {}) {
  const section = topLevelSections(text).find((s) => norm(s.name) === 'reconciliation');
  const problems = [];
  if (!section) return { ok: false, problems: ['the file has no "## Reconciliation" section'], rows: [], gaps: [], explained: [] };
  const rows = tableRows(bodyOf(section)).map((r) => {
    const at = (name) => r.cells[r.header.findIndex((h) => h === name)] ?? '';
    return { direction: norm(at('direction')).replace(/\s/g, '').replace('→', '->'), item: at('from'), planStep: at('to'), explanation: at('explanation') };
  });
  const dirs = new Set(rows.map((r) => r.direction));
  for (const d of ['source->plan', 'plan->source']) if (!dirs.has(d)) problems.push(`the reconciliation table has no ${d} row: both directions are required`);
  const gaps = [];
  const explained = [];
  const mapped = new Set(rows.filter((r) => r.direction === 'source->plan').map((r) => norm(r.item)));
  for (const o of obligations ?? []) {
    if (!mapped.has(norm(o.id))) gaps.push({ id: null, direction: 'source->plan', item: o.id, kind: 'obligation not reconciled', summary: `obligation ${o.id} has no row in the reconciliation table` });
  }
  if (Array.isArray(planSteps)) {
    const named = new Set(rows.filter((r) => r.direction === 'plan->source').map((r) => norm(r.item)));
    for (const id of planSteps) {
      if (!named.has(norm(String(id)))) gaps.push({ id: null, direction: 'plan->source', item: String(id), kind: 'plan step not reconciled', summary: `plan step ${id} has no plan->source row in the reconciliation table` });
    }
  }
  const obligationIds = new Set((obligations ?? []).map((o) => norm(o.id)));
  const stepIds = Array.isArray(planSteps) ? new Set(planSteps.map((id) => norm(String(id)))) : null;
  const targetKnown = (r) => {
    const tokens = idTokens(r.planStep);
    if (r.direction === 'plan->source') return obligationIds.size === 0 || tokens.some((t) => obligationIds.has(t));
    return stepIds === null || tokens.some((t) => stepIds.has(t));
  };
  for (const r of rows) {
    if (!emptyTarget(r.planStep) && hasText(r.item) && targetKnown(r)) continue;
    const gap = { id: null, direction: r.direction, item: r.item || '(blank)', kind: r.direction === 'plan->source' ? 'plan step without source' : 'source without plan step', summary: `${r.direction}: ${r.item || '(blank)'} -> ${r.planStep || 'nothing'}` };
    (hasText(r.explanation) ? explained : gaps).push(hasText(r.explanation) ? { ...gap, explanation: r.explanation } : gap);
  }
  gaps.forEach((g, i) => { g.id = `R${i + 1}`; });
  return { ok: problems.length === 0, problems, rows, gaps, explained };
}

// The proposed state per obligation: lines "- <obligation id>: <STATE> - <evidence>" under "## Obligation states".
export function proposedStates(text) {
  const section = topLevelSections(text).find((s) => norm(s.name) === 'obligation states');
  if (!section) return [];
  return bodyOf(section).flatMap((line) => {
    const m = /^\s*[-*]\s*`?([A-Za-z0-9._:-]+)`?\s*:\s*([A-Z_]+)\b\s*(?:[-–—:]\s*(.*))?$/.exec(line);
    return m ? [{ id: m[1], state: m[2], evidence: (m[3] ?? '').trim() }] : [];
  });
}

// Problems with the "## Obligation states" section: it must exist and propose at least one known state (for a policy obligation, when `ids` is given).
export function checkProposedStates(text, { ids = null } = {}) {
  if (!topLevelSections(text).some((s) => norm(s.name) === 'obligation states')) return ['the file has no "## Obligation states" section'];
  const all = proposedStates(text);
  const problems = all.filter((p) => !STATES.includes(p.state)).map((p) => `the "## Obligation states" section proposes unknown state "${p.state}" for ${p.id}`);
  if (!all.some((p) => STATES.includes(p.state) && (ids === null || ids.includes(p.id)))) problems.push(all.length === 0 ? 'the "## Obligation states" section proposes no state' : 'the "## Obligation states" section proposes no state for a policy obligation');
  return problems;
}

const BLOCK_START = /^\s*(?:[-*]\s*)?\**New evidence\**\s*:?\**\s*$/i;
const FIELD = /^\s*(?:[-*]\s*)?\**(File|Command|Output)\**\s*:\s*(.*)$/i;
const CLAIM_REF = /\b([AB]\d+|P\d+)\b/;
const CLAIM_LABEL = /^\s*\**(?:Re|Claim|Rebuttal)\b\**\s*:\**\s*(.*)$/i;
const ACTION_LINE = /^\s*(?:[-*]\s*)?\**(?:Action|Concede|Dispute)\b/i;

// Only the "New evidence:" blocks of a rebuttal file: File (path:line), Command and Output, each block tied to the claim
// whose heading or "Re:" line it follows. Everything else in the file (Action, Concede, Dispute, prose) is never returned.
// The responder names the peer's claims P1, P2, ...; `peer` ("A" or "B") turns P<n> back into the peer's own claim id.
export function extractNewEvidence(text, { peer = null } = {}) {
  const lines = lineList(text);
  const blocks = [];
  const malformed = [];
  let claim = null;
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (f) { fence = fence === null ? f[1][0] : fence === f[1][0] ? null : fence; continue; }
    if (fence !== null) continue;
    const heading = /^#{1,6}[ \t]+(.*)$/.exec(lines[i]);
    const head = heading ?? CLAIM_LABEL.exec(lines[i]);
    const found = head ? CLAIM_REF.exec(head[1]) : null;
    if (found) claim = found[1][0] === 'P' ? (peer === 'A' || peer === 'B' ? `${peer}${found[1].slice(1)}` : null) : found[1];
    else if (heading) claim = null;
    if (!BLOCK_START.test(lines[i])) continue;
    const fields = {};
    let j = i + 1;
    let current = null;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '' || /^#{1,6}\s/.test(l) || BLOCK_START.test(l)) break;
      if (ACTION_LINE.test(l)) break;
      const m = FIELD.exec(l);
      if (m) { current = m[1].toLowerCase(); fields[current] = m[2].trim(); } else if (current === 'output' && /^\s+\S/.test(l)) fields.output = `${fields.output}\n${l.trim()}`;
    }
    const where = `line ${i + 1}`;
    const problems = [];
    if (!/\S+:\d+/.test(fields.file ?? '')) problems.push('File must be <path>:<line>');
    if (!hasText(fields.command)) problems.push('Command is empty');
    if (!hasText(fields.output)) problems.push('Output is empty');
    if (problems.length > 0) malformed.push({ claim, where, problem: problems.join('; ') });
    else blocks.push({ claim, file: fields.file, command: fields.command, output: fields.output });
    i = j - 1;
  }
  return { blocks, malformed };
}

// The auditor's copy: each block under the anonymous id of its claim (A1 -> X1 through the coin-flip mapping), no seat, no author.
export function renderNewEvidence(blocks, mapping) {
  const label = (claim) => (claim === null ? 'unlinked' : mapping?.[claim[0]] ? `${mapping[claim[0]]}${claim.slice(1)}` : 'unlinked');
  if (blocks.length === 0) return '# New evidence\n\nNone.\n';
  return `# New evidence\n\n${blocks.map((b, i) => `## NE${i + 1} (claim ${label(b.claim)})\nFile: ${anonymize(b.file, mapping)}\nCommand: ${anonymize(b.command, mapping)}\nOutput: ${anonymize(b.output, mapping)}\n`).join('\n')}`;
}

// Rules appended to a Preflight seat's pass-1 brief.
export const SEAT_FORMAT_RULES = [
  '# Preflight file format (required)',
  'Your findings file has these "## " sections in this order, before any claim:',
  '1. "## Obligations": one line per obligation you find in the sources, written first and never edited afterwards (it is sealed by hash): `- O1: <obligation> | source: <path>:<line> | "<quoted source text>"`.',
  '2. "## Reconciliation": a table `| Direction | From | To | Explanation |` with rows for source->plan (From an obligation id, To its plan step) and plan->source (From a plan step, To its obligation id); every obligation and every plan step has a row. A To of "none" (no plan step for a source item, no source for a plan step) needs an Explanation; an unexplained gap is a finding.',
  '3. "## Obligation states": one line per policy obligation: `- <obligation id>: <STATE> - <evidence>`, STATE being SATISFIED, FAILED, MISSING, EXPIRED, MISMATCHED, CONTRADICTORY, PARTIAL, NOT_CHECKED or NOT_APPLICABLE.',
  'Then your claims in the usual format.',
  'In a rebuttal, new evidence goes in a block under the claim it supports, written by you, and nothing else counts as new evidence:',
  'New evidence:',
  'File: <path>:<line>',
  'Command: <the check you ran>',
  'Output: <what it printed>',
].join('\n');

// The claim ids a seat file declares: "## A1 ..." headings outside fences.
export function claimIds(text) {
  return topLevelSections(text).flatMap((s) => (/^([AB]\d+)\b/.exec(s.name) ? [/^([AB]\d+)\b/.exec(s.name)[1]] : []));
}
