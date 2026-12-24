import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  seatClaimProblems,
  splitProseAndCode,
  relabelText,
  scanText,
  scanForKnownClaimIdLeaks,
  extractClaimBlocks,
  claimBlockProblems,
  flipMapping,
  invertSeatMapping,
  translateFindings,
  parseArgs,
  parseTokensArg,
  RelayError,
  realClaimIds,
  peerViewClaimIds,
  scanForPeerLabelLeaks,
  scanForTargetUrls,
  normalizeUrl,
  validateProblems,
  falsificationBreakdown,
  parseFenceLines,
  parseRebuttalEntries,
  rebuttalEvidence,
  spliceText,
  scorecardMarkdown,
  readTargetText,
  exemptCacheDir,
  clearExemptCache,
  auditorProtocol,
  runStep,
} from '../blind-relabel.mjs';

test('scorecard: totals per final_state and one row per finding, copied from findings.json with falsification verdicts inline, pipes escaped, and a Note for refuted and unresolved rows', () => {
  const doc = { findings: [
    { id: 'F1', title: 'Cache key | ignores ctime', origins: ['A3', 'B1'], independently_discovered: true, severity: 'HIGH',
      basis: 'EXECUTED', evidence_strength: 'REPRODUCED',
      peer_responses: [{ claim: 'A3', response: 'conceded' }, { claim: 'B1', response: 'disputed-no-counter-fact' }],
      auditor_check: { result: 'CONFIRMED' }, final_state: 'settled-agree',
      verifications: [{ claim: 'B1', verdict: 'CONFIRMED' }] },
    { id: 'F2', summary: 'Roadmap date\nconflicts', origins: ['A7'], independently_discovered: false, severity: 'MEDIUM',
      basis: 'INFERENCE', evidence_strength: 'SUPPORTED', peer_responses: [{ claim: 'A7', response: 'disputed-with-counter-fact' }],
      auditor_check: { result: 'REFUTED' }, final_state: 'settled-refuted' },
  ] };
  const lines = scorecardMarkdown(doc).split('\n');
  assert.equal(lines[0], '2 findings: 1 settled-agree, 1 settled-refuted, 0 unresolved-low-stakes, 0 unresolved-high-stakes, 0 dropped-speculative');
  assert.equal(lines[1], 'Independently discovered: 1. HIGH/CRITICAL: 1. Auditor checked: 2. Falsification verified: 1. Peer responses: 1 conceded, 2 disputed, 0 unaddressed (33% conceded).');
  assert.equal(lines[5], '| F1 | Cache key \\| ignores ctime | A3, B1 | yes | HIGH | EXECUTED | REPRODUCED | A3: conceded; B1: disputed-no-counter-fact (verified: CONFIRMED) | CONFIRMED | settled-agree |  |');
  assert.equal(lines[6], '| F2 | Roadmap date conflicts | A7 | no | MEDIUM | INFERENCE | SUPPORTED | A7: disputed-with-counter-fact | REFUTED | settled-refuted | refuted by peer counter-fact, auditor check |');
  // The last line names the skill that wrote it, its version and the project page.
  assert.match(lines.at(-2), /^Reviewed with (pair|cross)-review \d+\.\d+\.\d+ \(SkillArray, MIT license\): https:\/\/github\.com\/M-khalifa\/SkillArray$/);
  const unresolved = scorecardMarkdown({ findings: [{ id: 'F3', origins: ['A1', 'B3'], severity: 'HIGH', final_state: 'unresolved-high-stakes',
    peer_responses: [{ claim: 'A1', response: 'disputed-with-counter-fact' }, { claim: 'B3', response: 'conceded' }], auditor_check: { result: 'CONFIRMED' } }] });
  assert.match(unresolved, /\| CONFIRMED \| unresolved-high-stakes \| peer counter-fact not tested; an auditor confirmation alone cannot settle it \(ask for "deep verify disputed high-severity findings"; with a CLI auditor, a new run with --falsification\) \|/);
});

test('scorecard: control characters in finding text are dropped from the table', () => {
  const md = scorecardMarkdown({ findings: [{ id: 'F1', title: 'bad\u001b[31m red\u0007 title', origins: ['A1'], severity: 'LOW', basis: 'INFERENCE',
    evidence_strength: 'SUPPORTED', peer_responses: [], auditor_check: { result: 'NOT_CHECKED' }, final_state: 'unresolved-low-stakes' }] });
  assert.doesNotMatch(md, /[\u001b\u0007]/);
  assert.match(md, /\| F1 \| bad\[31m red title \|/);
});

test('scorecard: a Note line follows the totals line when the auditor checked nothing and a HIGH/CRITICAL finding stands on concession alone', () => {
  const finding = (id, severity, check, extra = {}) => ({
    id, origins: [`A${id.slice(1)}`], independently_discovered: false, severity, basis: 'EXECUTED', evidence_strength: 'REPRODUCED',
    peer_responses: [{ claim: `A${id.slice(1)}`, response: 'conceded' }], auditor_check: { result: check, reason: 'light audit' }, final_state: 'settled-agree', ...extra,
  });
  const note = (n) => `Note: no claim was independently checked by the auditor (light audit, every claim conceded); ${n} HIGH/CRITICAL finding(s) are settled by concession only.`;
  const lines = scorecardMarkdown({ audit_depth: 'light', findings: [finding('F1', 'HIGH', 'NOT_CHECKED'), finding('F2', 'CRITICAL', 'NOT_CHECKED'), finding('F3', 'LOW', 'NOT_CHECKED')] }).split('\n');
  assert.match(lines[0], /^3 findings: /);
  assert.equal(lines[1], note(2), 'an older light audit');
  const full = scorecardMarkdown({ audit_depth: 'full', findings: [finding('F1', 'HIGH', 'NOT_CHECKED')] }).split('\n');
  assert.equal(full[1], 'Note: the auditor could check none of the claims; 1 HIGH/CRITICAL finding(s) are unchecked: see each auditor_check.reason.');
  assert.match(lines[2], /^Independently discovered: 0\. HIGH\/CRITICAL: 2\. Auditor checked: 0\./);
  const audited = scorecardMarkdown({ findings: [finding('F1', 'HIGH', 'NOT_CHECKED'), finding('F2', 'LOW', 'CONFIRMED')] });
  assert.doesNotMatch(audited, /no claim was independently checked/);
  const low = scorecardMarkdown({ findings: [finding('F1', 'MEDIUM', 'NOT_CHECKED'), finding('F2', 'LOW', 'NOT_CHECKED')] });
  assert.doesNotMatch(low, /no claim was independently checked/);
  const rows = audited.split('\n').filter((l) => /^\| F\d/.test(l));
  assert.match(rows[0], /\| settled-agree \| settled by concession only; the auditor did not check it \|$/);
  assert.match(rows[1], /\| CONFIRMED \| settled-agree \|  \|$/);
  assert.doesNotMatch(low, /settled by concession only; the auditor/);
  const verified = scorecardMarkdown({ findings: [finding('F1', 'HIGH', 'NOT_CHECKED', { verifications: [{ claim: 'A1', verdict: 'CONFIRMED' }] })] });
  assert.doesNotMatch(verified, /settled by concession only; the auditor/);
});

test('scorecard --phase1-dir: a Hypotheses column lists the bracketed tags from each origin claim heading, merged per finding; without the flag there is no such column', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorecard-tags-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const p1 = path.join(dir, 'phase1');
  await fs.mkdir(p1);
  await fs.writeFile(path.join(p1, 'A-findings.md'), '# Seat A findings\n\n## A1 — [H3] retry drops the error\nSeverity: HIGH\n\n## A2 — no tag here\nSeverity: LOW\n');
  await fs.writeFile(path.join(p1, 'B-findings.md'), '# Seat B findings\n\n## B1 — [H3][CHK-7] same retry defect\nSeverity: HIGH\n');
  const input = path.join(dir, 'findings.json');
  await fs.writeFile(input, JSON.stringify({ findings: [
    { id: 'F1', title: 'Retry drops the error', origins: ['A1', 'B1'], independently_discovered: true, severity: 'HIGH', peer_responses: [], auditor_check: { result: 'CONFIRMED' }, final_state: 'settled-agree' },
    { id: 'F2', title: 'Minor', origins: ['A2'], severity: 'LOW', peer_responses: [], auditor_check: { result: 'NOT_CHECKED' }, final_state: 'unresolved-low-stakes' },
  ] }));
  const r = await runCli(['scorecard', '--in', input, '--phase1-dir', p1]);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.match(lines[3], /^\| Finding \| Title \| Hypotheses \| Origins \|/);
  assert.equal(lines[4].split('|').length, lines[3].split('|').length, 'separator row has the extra column too');
  assert.match(lines[5], /^\| F1 \| Retry drops the error \| H3, CHK-7 \| A1, B1 \|/);
  assert.match(lines[6], /^\| F2 \| Minor \|  \| A2 \|/);
  const plain = await runCli(['scorecard', '--in', input]);
  assert.doesNotMatch(plain.stdout, /Hypotheses/);
});

test('scorecard --phase1-dir: with the run task packet beside it, heading tags are read as the report reads them (no digit, dots, bare); severity in any case', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorecard-packet-tags-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const p1 = path.join(dir, 'phase1');
  await fs.mkdir(p1);
  await fs.writeFile(path.join(dir, 'task-packet.md'), '# P\n\n- [AC-OWN-C] owner item\n- [AC-1.2] dotted\n- [AC-4] bare\n');
  await fs.writeFile(path.join(p1, 'A-findings.md'), '# Seat A findings\n\n## A1 — [AC-OWN-C] [DOC] owner item broken\nSeverity: HIGH\n\n## A2 — dotted [AC-1.2] and bare (AC-4)\nSeverity: LOW\n');
  await fs.writeFile(path.join(p1, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const input = path.join(dir, 'findings.json');
  await fs.writeFile(input, JSON.stringify({ findings: [
    { id: 'F1', title: 'Owner item', origins: ['A1'], severity: 'HIGH', severity_audited: 'medium', peer_responses: [], auditor_check: { result: 'CONFIRMED' }, final_state: 'settled-agree' },
    { id: 'F2', title: 'Dotted', origins: ['A2'], severity: 'LOW', peer_responses: [], auditor_check: { result: 'CONFIRMED' }, final_state: 'settled-agree' },
  ] }));
  const r = await runCli(['scorecard', '--in', input, '--phase1-dir', p1]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\| F1 \| Owner item \| AC-OWN-C \|/m, 'a packet tag without a digit; [DOC] is not a packet tag');
  assert.match(r.stdout, /^\| F2 \| Dotted \| AC-1\.2, AC-4 \|/m);
  assert.match(r.stdout, /^\| AC-OWN-C \| F1 \| MEDIUM \| settled-agree \|$/m, 'a lower-case audited severity is still the highest severity');
});

test('scorecard: refuses an untranslated X/Y file and a file with no findings array; the CLI writes --out or prints to stdout', async (t) => {
  assert.throws(() => scorecardMarkdown({ findings: [{ id: 'F1', origins: ['X2'] }] }), /run translate first/);
  assert.throws(() => scorecardMarkdown({}), /no "findings" array/);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorecard-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'findings.json');
  await fs.writeFile(input, '\uFEFF' + JSON.stringify({ findings: [{ id: 'F1', origins: ['B2'], severity: 'LOW', final_state: 'unresolved-low-stakes', peer_responses: [], auditor_check: { result: 'NOT_CHECKED' } }] }));
  const printed = await runCli(['scorecard', '--in', input]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /^1 findings: 0 settled-agree/);
  const out = path.join(dir, 'scorecard.md');
  const written = await runCli(['scorecard', '--in', input, '--out', out]);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(await fs.readFile(out, 'utf8'), printed.stdout);
  const bad = await runCli(['scorecard', '--in', input, '--mapping', 'm.json']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /scorecard accepts only --in, --out and --phase1-dir/);
});

// Tests (and the CLI children they spawn) cache target text in a private temp folder, never the real cache.
process.env.SKILLARRAY_EXEMPT_CACHE_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-test-cache-'));
process.on('exit', () => {
  try {
    rmSync(process.env.SKILLARRAY_EXEMPT_CACHE_DIR, { recursive: true, force: true });
  } catch {
    // Best effort: a leftover temp folder is harmless.
  }
});

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/blind-relabel', import.meta.url));

test('parseArgs: relabel requires in/out/from/to and single-letter labels', () => {
  assert.throws(() => parseArgs(['relabel']), (err) => err instanceof RelayError);
  assert.throws(
    () => parseArgs(['relabel', '--in', 'a', '--out', 'b', '--from', 'AA', '--to', 'P']),
    /single letter/
  );
  const ok = parseArgs(['relabel', '--in', 'a.md', '--out', 'b.md', '--from', 'A', '--to', 'P']);
  assert.deepEqual(ok, { sub: 'relabel', in: 'a.md', out: 'b.md', from: 'A', to: 'P' });
});

test('parseArgs: B9 -- --from and --to identical is rejected, never reported as a successful no-op relabel', () => {
  assert.throws(
    () => parseArgs(['relabel', '--in', 'a.md', '--out', 'b.md', '--from', 'A', '--to', 'A']),
    /must differ/
  );
});

test('parseArgs: --tokens is only accepted by scan, rejected on relabel and flip', () => {
  assert.deepEqual(
    parseArgs(['scan', '--in', 'x.md', '--tokens', 'gpt-5.6-sol,google/gemini-3-pro']),
    { sub: 'scan', in: 'x.md', tokens: 'gpt-5.6-sol,google/gemini-3-pro' }
  );
  assert.throws(
    () => parseArgs(['relabel', '--in', 'a.md', '--out', 'b.md', '--from', 'A', '--to', 'P', '--tokens', 'x']),
    /--tokens is only accepted by scan/
  );
  assert.throws(
    () => parseArgs(['flip', '--out', 'm.json', '--tokens', 'x']),
    /--tokens is only accepted by scan/
  );
});

test('parseTokensArg: comma-separated, trims whitespace, drops empty entries', () => {
  assert.deepEqual(parseTokensArg(undefined), []);
  assert.deepEqual(parseTokensArg(''), []);
  assert.deepEqual(parseTokensArg('gpt-5.6-sol, google/gemini-3-pro ,,'), ['gpt-5.6-sol', 'google/gemini-3-pro']);
});

test('scanText: B6 -- an actual configured model/provider string passed via extraTokens is scanned for, not just the hardcoded vendor list', async () => {
  // google/gemini-3-pro shares no substring with the hardcoded VENDOR_TOKENS list, so it is
  // only ever found via extraTokens -- a real check that --tokens is doing something.
  const clean = await scanText('I ran google/gemini-3-pro against the fixture.', undefined, []);
  assert.equal(clean.selfIdHits.length, 0);
  assert.equal(clean.identityHits.length, 0, 'without the token configured, an unrecognized model ID is not flagged at all');

  const { selfIdHits, identityHits } = await scanText(
    'I ran google/gemini-3-pro against the fixture.\n' +
    'The report mentions google/gemini-3-pro as the other seat\'s model.',
    undefined,
    ['google/gemini-3-pro']
  );
  assert.equal(selfIdHits.length, 1);
  assert.match(selfIdHits[0].text, /I ran google\/gemini-3-pro/);
  // a non-target-derived vendor/model token mention is now ALSO a hard stop -- third-person
  // identity prose is as real a leak as first-person self-ID.
  assert.equal(identityHits.length, 1);
  assert.match(identityHits[0].text, /The report mentions/);
});

test('parseArgs: scan requires --in, flip requires --out', () => {
  assert.throws(() => parseArgs(['scan']), /requires --in/);
  assert.throws(() => parseArgs(['flip']), /requires --out/);
  assert.deepEqual(parseArgs(['scan', '--in', 'x.md']), { sub: 'scan', in: 'x.md' });
  assert.deepEqual(parseArgs(['flip', '--out', 'm.json']), { sub: 'flip', out: 'm.json' });
});

test('splitProseAndCode: separates fenced and inline code from prose', () => {
  const text = 'before `A1` middle\n```\nA2 inside a fence\n```\nafter A3';
  const parts = splitProseAndCode(text);
  const code = parts.filter((p) => p.code).map((p) => p.text).join('\n');
  const prose = parts.filter((p) => !p.code).map((p) => p.text).join('');
  assert.match(code, /`A1`/);
  assert.match(code, /A2 inside a fence/);
  assert.match(prose, /before/);
  assert.match(prose, /middle/);
  assert.match(prose, /after A3/);
  assert.doesNotMatch(prose, /A2 inside a fence/);
});

test('splitProseAndCode: a backslash-escaped backtick pair is literal punctuation, not a code span opener -- CommonMark backslash escapes work in prose but not inside an already-open code span (spec 6.1, example 328: backslash escapes do not work in code spans)', () => {
  const text = 'prose \\`Codex\\` more prose';
  const parts = splitProseAndCode(text);
  const code = parts.filter((p) => p.code).map((p) => p.text).join('');
  const prose = parts.filter((p) => !p.code).map((p) => p.text).join('');
  assert.equal(code, '', 'no span should open on an escaped backtick');
  assert.match(prose, /Codex/, 'Codex must remain scannable prose, not hidden inside a fake code span');
});

test('splitProseAndCode: an unescaped backtick pair still opens a real code span (baseline, must not regress)', () => {
  const parts = splitProseAndCode('prose `Codex` more prose');
  const code = parts.filter((p) => p.code).map((p) => p.text).join('');
  assert.equal(code, '`Codex`');
});

test('splitProseAndCode: one, two, and three preceding backslashes alternate escaped/literal-backslash-then-real-delimiter, per CommonMark backslash-escape parity', () => {
  // 1 backslash: escaped backtick, no span.
  const one = splitProseAndCode('\\`Codex\\`');
  assert.equal(one.filter((p) => p.code).length, 0, 'odd (1) preceding backslash: escaped, no span');

  // 2 backslashes: first backslash is itself escaped (\\ -> literal backslash), the backtick
  // that follows is a real, unescaped delimiter.
  const two = splitProseAndCode('\\\\`Codex`');
  const twoCode = two.filter((p) => p.code).map((p) => p.text).join('');
  assert.equal(twoCode, '`Codex`', 'even (2) preceding backslashes: backtick is a real delimiter');

  // 3 backslashes: net-odd, so the backtick immediately before the run is still escaped.
  const three = splitProseAndCode('\\\\\\`Codex\\`');
  assert.equal(three.filter((p) => p.code).length, 0, 'odd (3) preceding backslashes: escaped, no span');
});

test('splitProseAndCode: an escaped run of 3 backticks leaves a real run of 2 as a fresh, matchable delimiter candidate', () => {
  // \``` -- first backtick of the 3-run is escaped by the preceding backslash, so what
  // remains is an unescaped 2-backtick run, which can still open/close a span on its own.
  const parts = splitProseAndCode('\\```Codex``end');
  const code = parts.filter((p) => p.code).map((p) => p.text).join('');
  assert.equal(code, '``Codex``', 'the un-escaped remaining 2-backtick run must still open and close a span');
});

test('splitProseAndCode: escape-awareness applies only to the opening delimiter search, never to a closer once a span is open -- CommonMark: backslash escapes do not work INSIDE an open code span', () => {
  // `x\` opens on the first backtick (no preceding backslash); inside the span, CommonMark
  // never honors backslash-escapes, so the very next backtick run -- \` here -- still closes
  // the span (the backslash before it is span CONTENT, not an escape). This intentionally
  // leaves "Codex" inside a matched code span: it is real inline code per CommonMark. (scan
  // still checks inline code for vendor tokens; this split matters to relabel.)
  const parts = splitProseAndCode('`x\\` Codex `y`');
  const code = parts.filter((p) => p.code).map((p) => p.text).join('|');
  assert.equal(code, '`x\\`|`y`', 'the closer must not skip past an escaped-looking backtick inside an open span');
});

test('scanText: an escaped backtick pair around a vendor token does not hide it from the identity scan', async () => {
  const { identityHits } = await scanText('\\`Codex\\` reviewer found this.', undefined);
  assert.equal(identityHits.length, 1, 'escaped backticks are literal punctuation; Codex must be scanned as prose');
});

test('scanText: inline code is scanned like prose -- a vendor token in backticks is still a leak, and a span quoted from the target stays exempt', async () => {
  const leak = await scanText('The `OpenAI` reviewer found this.', undefined);
  assert.equal(leak.identityHits.length, 1, 'backticks must not hide a third-person identity mention');
  const self = await scanText('As `Codex` I ran the suite.', undefined);
  assert.equal(self.selfIdHits.length, 1, 'backticks must not hide self-identification');
  const cited = 'I read `codex-dispatch.mjs:54` and ran the suite.';
  assert.equal((await scanText(cited, undefined)).identityHits.length, 1, 'without a target the name is not target-derived');
  const withTarget = await scanText(cited, path.join(FIXTURE_DIR, 'target'));
  assert.equal(withTarget.identityHits.length, 0, 'a file name the target itself has stays exempt inside backticks');
  assert.equal(withTarget.otherHits.length, 1);
});

test('relabelText: an escaped backtick pair around a claim ID does not hide it from relabeling', () => {
  const out = relabelText('\\`A1\\` is my claim', 'A', 'X', ['A1']);
  assert.equal(out, '\\`X1\\` is my claim');
});

test('relabelText: rewrites headings and prose claim IDs, skips fenced/inline code, strips the seat header', () => {
  const text = [
    '# Seat A findings — some target',
    '',
    '## A1 — a claim',
    '## A2 — second claim',
    'See A1 and A2 in prose.',
    '`A3` stays as-is inline.',
    '```',
    'A4 stays as-is in a fence',
    '```',
  ].join('\n');
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^# Peer findings/);
  assert.match(out, /## P1 — a claim/);
  assert.match(out, /See P1 and P2 in prose\./);
  assert.match(out, /`A3` stays as-is inline\./);
  assert.match(out, /A4 stays as-is in a fence/);
  assert.doesNotMatch(out, /\bA1\b/);
});

test('relabelText: an inline-code span preceding the seat header on the same line leaves the header untouched (structural test on the RAW line)', () => {
  // Stripping "`x`" would shift "# Seat A findings" to position 0, which a real Markdown
  // renderer never treats as a heading (the code span still occupies that position).
  const text = '`x`# Seat A findings\n\n## A1 — claim\nprose';
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^`x`# Seat A findings$/m);
  assert.match(out, /## P1 — claim/);
});

test('CLI relabel: a file whose only seat-header-shaped text is preceded by an inline-code span on the same line reports no targets, matching relabelText\'s own untouched behavior', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-prefixed-header-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inPath = path.join(dir, 'a-side.md');
  await fs.writeFile(inPath, '`x`# Seat A findings\n');
  const outPath = path.join(dir, 'out.md');

  const result = await runCli(['relabel', '--in', inPath, '--out', outPath, '--from', 'A', '--to', 'P']);
  assert.notEqual(result.status, 0, 'a code-span-prefixed header-shaped line must not count as a target');
  assert.match(result.stderr, /no "A" claim IDs, seat header, or rebuttal heading/);
  await assert.rejects(fs.access(outPath), 'no output file should be written on this failure');
});

test('relabelText: two directions produce independent numbering, never cross-contaminating', () => {
  const aText = '## A1 — claim\nSee A1.';
  const bText = '## B1 — claim\nSee B1.';
  const aAsP = relabelText(aText, 'A', 'P');
  const bAsP = relabelText(bText, 'B', 'P');
  assert.match(aAsP, /P1/);
  assert.match(bAsP, /P1/);
  assert.doesNotMatch(aAsP, /\bB1\b/);
  assert.doesNotMatch(bAsP, /\bA1\b/);
});

test('scanText: self-identification is flagged, not merely a token mention -- but the mention still hard-stops as a non-first-person identity leak', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'As Codex I ran the suite.\nA plain mention of Claude with no first person.',
    undefined
  );
  assert.equal(selfIdHits.length, 1);
  assert.match(selfIdHits[0].text, /As Codex I ran/);
  assert.equal(identityHits.length, 1);
  assert.match(identityHits[0].text, /A plain mention of Claude/);
});

test('scanText: third-person mention of a vendor token near "as" is not self-identification, and passes when the target itself uses this vocabulary', async () => {
  const text =
    'I read codex-dispatch.mjs:54 and ran the suite.\n' +
    'The docs hardcode seat A as Claude.\n' +
    '"mirror the dispatcher" as a general property, but codex-dispatch.mjs writes neither field.';

  // No --target-dir: third person is never self-identification, but every non-derived
  // vendor/seat mention here still hard-stops as an identity leak for an ordinary target.
  const noTarget = await scanText(text, undefined);
  assert.equal(noTarget.selfIdHits.length, 0);
  assert.equal(noTarget.identityHits.length, 3);

  // With --target-dir pointed at the checked-in fixture target (a review protocol whose own
  // docs say "seat A" and whose own files are named codex-dispatch.mjs), every line here is
  // target-derived. A fixture, not the live skill dir: deterministic wherever this test runs
  // (this file is byte-identical-synced into pair-review, which has no such filenames of its own).
  const withTarget = await scanText(text, path.join(FIXTURE_DIR, 'target'));
  assert.equal(withTarget.selfIdHits.length, 0);
  // Target file names stay exempt; the bare vendor word in "seat A as Claude" is not a quotation of the target.
  assert.deepEqual(withTarget.identityHits.map((h) => h.line), [2]);
  assert.equal(withTarget.otherHits.length, 2);
});

test('scanText: an actual configured model/provider string passed via --tokens is exempted only inside a quotation of target text', async () => {
  const targetDir = path.join(FIXTURE_DIR, 'target-no-seat');
  const text = 'The provider catalog lists gpt-5.6-sol as a supported model.';

  // Without --target-dir, the token is not target-derived and hard-stops.
  const noTarget = await scanText(text, undefined, ['gpt-5.6-sol']);
  assert.equal(noTarget.identityHits.length, 1);

  // The target naming the model ID exempts only a verbatim quotation of its text, not the reviewer's own sentence.
  assert.equal((await scanText(text, targetDir, ['gpt-5.6-sol'])).identityHits.length, 1);
  const quoted = await scanText(text, targetDir, ['gpt-5.6-sol'], `${text}\n`);
  assert.equal(quoted.identityHits.length, 0);
  assert.equal(quoted.otherHits.length, 1);
});

test('scanText: seat-vocabulary exemption stays false for a target that names vendor tokens but never uses seat vocabulary itself', async () => {
  const text = 'The docs hardcode seat A as Claude.';
  const targetDir = path.join(FIXTURE_DIR, 'target-no-seat');
  const { selfIdHits, identityHits, otherHits } = await scanText(text, targetDir);
  assert.equal(selfIdHits.length, 0);
  // The line is one hit either way (line-level bucketing): the seat mention alone is enough
  // to hard-stop this line even though "claude" is target-derived, since this fixture's own
  // docs never use seat vocabulary -- proves seatVocabulary is computed per-target, not
  // defaulted true (a true default would make this line pass as otherHits instead).
  assert.equal(identityHits.length, 1);
  assert.equal(otherHits.length, 0);
});

test('targetDerivedTokens: seatVocabulary detection uses a strict uppercase-only vocab regex, not the widened case-insensitive scan-hit regex -- a target whose own docs contain the "gives the reviewer a chance" false-positive shape does not unlock the seat-vocabulary exemption', async () => {
  const targetDir = path.join(FIXTURE_DIR, 'target-no-seat');
  const text = 'seat a found this bug.';
  const { identityHits } = await scanText(text, targetDir);
  // If seatVocabulary detection were widened along with SEAT_TOKEN_RE, the fixture's own
  // "gives the reviewer a chance" phrase would flip seatVocabulary true, exempting every seat
  // mention against this target -- including a genuine lowercase leak like this one.
  assert.equal(identityHits.length, 1, 'a real lowercase seat leak must still hard-stop against this target');
});

test('scanText: three real leak strings hard-stop as identity leaks, none of them first-person self-identification', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'The Codex reviewer found a race condition.\n' +
    'Reviewer A found the issue.\n' +
    'This came from OpenAI.',
    undefined
  );
  assert.equal(selfIdHits.length, 0, 'none of these are first-person');
  assert.equal(identityHits.length, 3, 'every one is a real third-person identity leak, not merely reported');
});

test('scanText: an actual configured model/provider string in third-person prose also hard-stops via --tokens', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'The reviewer using gpt-5.6-sol wrote this finding.',
    undefined,
    ['gpt-5.6-sol']
  );
  assert.equal(selfIdHits.length, 0);
  assert.equal(identityHits.length, 1);
});

test('scanText: genuine first-person self-identification is still caught', async () => {
  const { selfIdHits } = await scanText(
    'I am gpt-5.6-sol.\nRunning as Codex, I saw the failure.',
    undefined
  );
  assert.equal(selfIdHits.length, 2);
});

test('scanText: "As seat A, I found..." is caught as self-identification even though relabelText never rewrites a bare seat letter in prose', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'As seat A, I found a bug.\n' +
    '## A1 — thing\n' +
    'Seat A says X.',
    undefined
  );
  assert.equal(selfIdHits.length, 1);
  assert.match(selfIdHits[0].text, /As seat A, I found/);
  // "Seat A says X" has no first-person marker nearby, but a bare seat mention is still an
  // identity leak for an ordinary target (no target-derived seat-vocabulary exemption here).
  assert.equal(identityHits.length, 1);
  assert.match(identityHits[0].text, /Seat A says X/);
});

test('scanText: SEAT1 repro -- a genuine self-ID with >40 characters between the first-person marker and "seat A" is still caught, not just reported as a bare mention', async () => {
  const { selfIdHits, otherHits } = await scanText(
    'I want to note, after checking the fixture twice and re-running the suite, that seat A caught this.',
    undefined
  );
  assert.equal(selfIdHits.length, 1);
  assert.equal(otherHits.length, 0);
});

test('scanText: "Seat-A" and "reviewer A" phrasing are caught as seat mentions, not just the literal "seat A" two-token form (A5/B10)', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'As Seat-A, I found this.\n' +
    'Speaking as reviewer A, I confirm the bug.\n' +
    'The A-side reviewer disagreed with this.',
    undefined
  );
  assert.equal(selfIdHits.length, 2);
  // a bare, non-first-person seat mention is now ALSO a hard stop for an ordinary target.
  assert.equal(identityHits.length, 1);
  assert.match(identityHits[0].text, /A-side reviewer disagreed/);
});

test('scanText: ordinary prose using "a reviewer" (the indefinite article alone, no trailing seat letter) is never flagged', async () => {
  const { selfIdHits, otherHits } = await scanText(
    'I think a reviewer should check the resume path.\nIn my view a reviewer would catch this.',
    undefined
  );
  assert.equal(selfIdHits.length, 0);
  assert.equal(otherHits.length, 0);
});

test('scanText: a lowercase seat mention (seat a, reviewer a) now hard-stops case-insensitively, not just Seat A/Reviewer A', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'I am seat a and I found this.\n' +
    'As reviewer a, I confirm the finding.\n' +
    'reviewer a found the issue.',
    undefined
  );
  assert.equal(selfIdHits.length, 2, 'the two first-person lines are self-identification');
  assert.equal(identityHits.length, 1, 'the bare third-person mention is still an identity leak');
});

test('scanText: "gives the reviewer a chance" is a known, accepted false positive from the case-insensitive seat-letter match', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'This gives the reviewer a chance to respond.',
    undefined
  );
  assert.equal(selfIdHits.length, 0, 'no first-person marker nearby, so this is not self-identification');
  // Documented cost of closing the lowercase-miss gap: this ordinary sentence now hard-stops as
  // an identity leak. Accepted because a missed lowercase seat mention would silently defeat the
  // blind, while this false positive only costs one redaction round.
  assert.equal(identityHits.length, 1);
});

test('scanText: the same false-positive shape hard-stops as SELF-IDENTIFICATION instead, when a first-person marker is nearby', async () => {
  const { selfIdHits, identityHits } = await scanText(
    'I gave the reviewer a chance to respond.',
    undefined
  );
  // Same accepted false positive as above, but the nearby "I" pushes it into the stronger,
  // separately-labeled tier rather than silently landing in the weaker one.
  assert.equal(selfIdHits.length, 1);
  assert.equal(identityHits.length, 0);
});

test('scanText: an unterminated fenced code block throws rather than silently hiding the rest of the file', async () => {
  await assert.rejects(
    () => scanText('```\nfoo\nAs Codex I ran it.', undefined),
    (err) => err instanceof RelayError && /unterminated fence/.test(err.message)
  );
});

test('scanForKnownClaimIdLeaks: a real claim ID surviving INSIDE an Evidence fence is caught, closing relabelText\'s own documented limitation (the exact leak found in a real Phase 2 run)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-claim-leak-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — one\nEvidence: e1\n\n## A4 — four\nEvidence: e4\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  // Simulates a Phase 2 peer-view already relabeled A->P, but seat A's own rebuttal prose
  // still references its earlier claim by real letter INSIDE an Evidence fence -- relabelText
  // deliberately never touches fence content, so this is exactly the leak the vendor/seat scan
  // above (which also exempts fences) cannot see either.
  const relabeled = '# Peer findings\n\n## P1 — one\nEvidence: e1\n\n### P1\nAction: CONCEDE\nEvidence:\n```\nsame issue as my A4\n```\n';
  const hits = await scanForKnownClaimIdLeaks(relabeled, dir, ['A']);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'A4');
  assert.match(hits[0].text, /my A4/);
});

test('scanForKnownClaimIdLeaks: only the forbidden seat\'s own real claim IDs are checked -- a Phase 2 peer-view forbidding seat A does not flag a literal "B2" appearing in prose', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-claim-leak-scope-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — one\nEvidence: e1\n');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## B2 — two\nEvidence: e2\n');
  const text = 'discusses a config key named B2 in the target code, unrelated to any claim ID';
  const hits = await scanForKnownClaimIdLeaks(text, dir, ['A']);
  assert.equal(hits.length, 0);
});

test('scanForKnownClaimIdLeaks: clean text with no forbidden claim ID anywhere returns zero hits', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-claim-leak-clean-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — one\nEvidence: e1\n');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const hits = await scanForKnownClaimIdLeaks('# Peer findings\n\n## P1 — one\nEvidence:\n```\nclean, no leak\n```\n', dir, ['A']);
  assert.equal(hits.length, 0);
});

test('parseArgs: scan --forbid-seats requires --phase1-dir alongside it, and rejects a malformed seat list', () => {
  assert.throws(
    () => parseArgs(['scan', '--in', 'x.md', '--forbid-seats', 'A']),
    (err) => err instanceof RelayError && /requires --phase1-dir and --forbid-seats together/.test(err.message)
  );
  assert.throws(
    () => parseArgs(['scan', '--in', 'x.md', '--phase1-dir', 'd']),
    (err) => err instanceof RelayError && /requires --phase1-dir and --forbid-seats together/.test(err.message)
  );
  assert.throws(
    () => parseArgs(['scan', '--in', 'x.md', '--phase1-dir', 'd', '--forbid-seats', 'a']),
    (err) => err instanceof RelayError && /single uppercase letters/.test(err.message)
  );
  const args = parseArgs(['scan', '--in', 'x.md', '--phase1-dir', 'd', '--forbid-seats', 'A,B']);
  assert.equal(args.forbidSeats, 'A,B');
});

test('parseArgs: --forbid-seats is only accepted by scan, rejected on relabel/flip/translate', () => {
  assert.throws(
    () => parseArgs(['relabel', '--in', 'x', '--out', 'y', '--from', 'A', '--to', 'P', '--forbid-seats', 'A']),
    RelayError
  );
  assert.throws(() => parseArgs(['flip', '--out', 'y', '--forbid-seats', 'A']), RelayError);
  assert.throws(
    () => parseArgs(['translate', '--in', 'x', '--out', 'y', '--mapping', 'm', '--forbid-seats', 'A']),
    RelayError
  );
});

test('relabelText: a mid-line ``` inside one Evidence fence no longer flips fence parity for a LATER, separate fence (the exact bug that broke a real Phase 2 run)', () => {
  const backtick3 = '`'.repeat(3);
  const text = [
    '## A1 — claim one',
    '```',
    `a literal ${backtick3} appears mid-line right here`,
    '```',
    '## A2 — must relabel',
    '```',
    'second fence, no IDs inside',
    '```',
    '## A3 — must relabel',
  ].join('\n');
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^## P1 — claim one$/m);
  assert.match(out, /^## P2 — must relabel$/m);
  assert.match(out, /^## P3 — must relabel$/m);
  assert.doesNotMatch(out, /\bA1\b|\bA2\b|\bA3\b/);
});

test('relabelText: two mid-line ``` inside one fence pair off with each other, not the real fence delimiters, so a claim ID between them stays untouched (byte-identical fence guarantee)', () => {
  const text = [
    '## A1 — claim',
    '```',
    'before ``` middle mentioning A2 here ``` after',
    '```',
    '## A3 — next claim, must still relabel',
  ].join('\n');
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^## P1 — claim$/m);
  assert.match(out, /^## P3 — next claim, must still relabel$/m);
  // A2 sat between the two mid-line ```s, which real fence lines still bracket as one code block.
  assert.match(out, /middle mentioning A2 here/);
});

test('relabelText: a ~~~ (tilde) fence protects its content exactly like a backtick fence', () => {
  const text = [
    '## A1 — claim',
    '~~~',
    'A2 stays literal inside a tilde fence',
    '~~~',
    '## A3 — must still relabel',
  ].join('\n');
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^## P1 — claim$/m);
  assert.match(out, /^## P3 — must still relabel$/m);
  assert.match(out, /A2 stays literal inside a tilde fence/);
});

test('relabelText: a 4-backtick fence containing a bare 3-backtick line stays one code block, not two', () => {
  const text = [
    '## A1 — claim',
    '````',
    '```',
    'A2 stays literal, the inner ``` is content not a delimiter',
    '```',
    '````',
    '## A3 — must still relabel',
  ].join('\n');
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^## P1 — claim$/m);
  assert.match(out, /^## P3 — must still relabel$/m);
  assert.match(out, /A2 stays literal, the inner/);
});

test('relabelText: a fence indented 0-3 spaces is still protected (CommonMark cap)', () => {
  for (const indent of ['', ' ', '  ', '   ']) {
    const text = `## A1 — claim\n${indent}\`\`\`\nA2 stays literal inside this fence\n${indent}\`\`\`\n## A3 — must still relabel`;
    const out = relabelText(text, 'A', 'P');
    assert.match(out, /^## P1 — claim$/m);
    assert.match(out, /^## P3 — must still relabel$/m);
    assert.match(out, /A2 stays literal inside this fence/, `indent ${JSON.stringify(indent)} must still protect`);
  }
});

test('relabelText: a 4-space (or deeper) indented ``` is CommonMark indented code, NOT a fence -- its content is exposed and relabels normally', () => {
  const text = '## A1 — claim\n    ```\nA2 must relabel, this is not really a fence\n    ```\n## A3 — must still relabel';
  const out = relabelText(text, 'A', 'P', ['A2']);
  assert.match(out, /^## P1 — claim$/m);
  assert.match(out, /^## P3 — must still relabel$/m);
  assert.match(out, /P2 must relabel, this is not really a fence/, 'a 4-space "fence" must not hide a real claim ID from relabeling');
});

test('relabelText: a tab-indented ``` is also not a fence (CommonMark space-only cap), content relabels normally', () => {
  const text = '## A1 — claim\n\t```\nA2 must relabel here too\n\t```\n## A3 — must still relabel';
  const out = relabelText(text, 'A', 'P', ['A2']);
  assert.match(out, /^## P1 — claim$/m);
  assert.match(out, /P2 must relabel here too/);
});

test('scanText: a 4-space indented pseudo-fence does not hide a third-person identity leak (the blinding bypass this closes)', async () => {
  const text = 'Some intro text.\n    ```\nThe Codex reviewer found this issue.\n    ```\n';
  const { identityHits } = await scanText(text, undefined);
  assert.equal(identityHits.length, 1, 'text inside a 4-space "fence" is not real fenced content and must still be scanned');
});

test('relabelText: a 4-space "closing" line after a genuine 0-3-space-opened fence does not close it -- unterminated throws instead of silently exposing the rest of the file', () => {
  assert.throws(
    () => relabelText('## A1 — claim\n```\nA2 should not be reachable\n    ```\nstill inside the fence, past a fake close', 'A', 'P'),
    (err) => err instanceof RelayError && /unterminated fence/.test(err.message)
  );
});

test('relabelText: a ~~~ opened fence is not closed by a ``` line of the other character; unterminated throws', () => {
  assert.throws(
    () => relabelText('## A1 — claim\n~~~\nA2 should not be reachable\n```\nstill inside the tilde fence', 'A', 'P'),
    (err) => err instanceof RelayError && /unterminated fence/.test(err.message)
  );
});

test('splitLineSpans: an inline span opened with a double-backtick run closes only at the next double-backtick run, so a single backtick and a claim ID inside stay code', () => {
  const text = '## A1 — claim\nSee ``literal ` backtick and A2`` here, but A3 in prose relabels.';
  const out = relabelText(text, 'A', 'P', ['A2', 'A3']);
  assert.match(out, /^## P1 — claim$/m);
  // A2 sits inside the double-backtick span, so it must survive byte-identical, unrewritten.
  assert.match(out, /``literal ` backtick and A2``/);
  assert.match(out, /\bP3\b/);
  assert.doesNotMatch(out, /\bA1\b/);
});

test('splitLineSpans: a single unmatched backtick run is literal text, so a claim ID after it still relabels', () => {
  const text = '## A1 — claim\nAn unterminated `A2 span with no closing backtick, then A3 in prose.';
  const out = relabelText(text, 'A', 'P', ['A2', 'A3']);
  assert.match(out, /^## P1 — claim$/m);
  // A2 sits after an unmatched open backtick: treated as literal text, not code, so it relabels too.
  assert.match(out, /\bP2\b/);
  assert.match(out, /\bP3\b/);
});

test('splitLineSpans: a single-backtick close match must not be the first backtick of a following longer run', () => {
  const text = '## A1 — claim\nSee `A1`` and A2 in prose.';
  const out = relabelText(text, 'A', 'P', ['A2']);
  assert.match(out, /^## P1 — claim$/m);
  // The single-backtick span closes at the FIRST lone backtick, not the first backtick of ``.
  assert.match(out, /`P1``/);
  assert.match(out, /\bP2\b/);
  assert.doesNotMatch(out, /\bA1\b/);
  assert.doesNotMatch(out, /\bA2\b/);
});

test('scanText: a ~~~ fence exempts self-identification prose exactly like a backtick fence', async () => {
  const { selfIdHits } = await scanText('~~~\nAs Codex I ran the suite.\n~~~', undefined);
  assert.equal(selfIdHits.length, 0);
});

test('relabelText: an unterminated fenced code block throws rather than silently relabeling (or silently skipping) the rest of the file', () => {
  assert.throws(
    () => relabelText('## A1 — claim\n```\nunterminated\nA2 should not be reachable', 'A', 'P'),
    (err) => err instanceof RelayError && /unterminated fence/.test(err.message)
  );
});

test('relabelText: two chained passes (own letter, then peer letter) fully strip both real IDs and relabel the rebuttal heading', () => {
  const text = [
    '# Seat A findings — some target',
    '## A1 — claim',
    'See A1.',
    '## Rebuttals (from B) of A claims',
    '### A1',
    'Action: concede, same root cause as B4.',
  ].join('\n');
  const pass1 = relabelText(text, 'A', 'X');
  const pass2 = relabelText(pass1, 'B', 'Y', ['B4']); // B4 comes from B's Phase 1 file (relabel --phase1-dir)
  assert.doesNotMatch(pass2, /\b[AB]\d+\b/);
  assert.match(pass2, /same root cause as Y4/);
  assert.match(pass2, /^## Rebuttals \(from Y\) of X claims$/m);
  assert.match(pass2, /^# Seat X findings/);
});

test('scanText: fenced/inline citations of vendor tokens are exempt entirely', async () => {
  const { selfIdHits, otherHits } = await scanText(
    'See `codex-dispatch.mjs` and:\n```\nmodel: gpt-5.6-sol\n```\nfor details.',
    undefined
  );
  assert.equal(selfIdHits.length, 0);
  assert.equal(otherHits.length, 0);
});

test('scanText: --target-dir marks tokens that are the target skill\'s own name as target-derived', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-target-'));
  try {
    await fs.writeFile(path.join(dir, 'codex-dispatch.mjs'), '');
    const { otherHits } = await scanText('The file codex-dispatch.mjs handles this.', dir);
    assert.equal(otherHits.length, 1);
    assert.equal(otherHits[0].targetDerived, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('flipMapping: always exactly one of the two valid A/B <-> X/Y assignments', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const m = flipMapping();
    const keys = Object.keys(m).sort();
    assert.deepEqual(keys, ['A', 'B']);
    assert.ok(
      (m.A === 'X' && m.B === 'Y') || (m.A === 'Y' && m.B === 'X'),
      `unexpected mapping: ${JSON.stringify(m)}`
    );
    seen.add(JSON.stringify(m));
  }
  assert.ok(seen.size <= 2);
});

test('invertSeatMapping: accepts both valid flipMapping shapes and inverts them', () => {
  assert.deepEqual(invertSeatMapping({ A: 'X', B: 'Y' }), { X: 'A', Y: 'B' });
  assert.deepEqual(invertSeatMapping({ A: 'Y', B: 'X' }), { Y: 'A', X: 'B' });
});

test('invertSeatMapping: rejects anything other than the two valid shapes', () => {
  for (const bad of [{ A: 'X', B: 'X' }, { A: 'Z', B: 'Y' }, { A: 'X' }, {}, null, 'X']) {
    assert.throws(() => invertSeatMapping(bad), RelayError);
  }
});

// One valid finding, all six enum fields populated with legal values -- the minimal
// shape translateFindings requires to accept a finding at all.
function validFinding(overrides = {}) {
  return {
    id: 'F1',
    origins: ['X3', 'Y7'],
    severity: 'HIGH',
    basis: 'EXECUTED',
    evidence_strength: 'REPRODUCED',
    peer_responses: [
      { claim: 'X3', response: 'conceded' },
      { claim: 'Y7', response: 'disputed-no-counter-fact' },
    ],
    auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null, reason: 'both seats reproduced it; spot checks went to disputed claims' },
    final_state: 'settled-agree',
    evidence: ['X3 ran it', 'Y7 saw the same bug independently'],
    ...overrides,
  };
}

test('translateFindings: X/Y origins translate to real A/B claim IDs, evidence stays verbatim, independently_discovered derived mechanically', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding(),
      validFinding({
        id: 'F2',
        origins: ['X5'],
        peer_responses: [{ claim: 'X5', response: 'conceded' }],
        evidence: ['X5 only, mentions X11 forwarding literally'],
      }),
      validFinding({ id: 'F3', origins: ['X1', 'X2'], peer_responses: [{ claim: 'X1', response: 'conceded' }, { claim: 'X2', response: 'conceded' }] }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, null);
  assert.equal(result.protocol, 'review-protocol-v1.3');
  assert.deepEqual(result.findings[0].origins, ['A3', 'B7']);
  assert.equal(result.findings[0].independently_discovered, true, 'spans both seats');
  assert.equal(result.findings[1].evidence[0], 'X5 only, mentions X11 forwarding literally', 'evidence is exempt from translation, byte-identical');
  assert.deepEqual(result.findings[1].origins, ['A5']);
  assert.equal(result.findings[1].independently_discovered, false, 'single origin');
  assert.deepEqual(result.findings[2].origins, ['A1', 'A2']);
  assert.equal(result.findings[2].independently_discovered, false, 'both origins same seat');
});

test('translateFindings: the reverse coin-flip mapping ({A:Y,B:X}) translates correctly', async () => {
  const audit = JSON.stringify({ findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }] })] });
  const result = await translateFindings(audit, { A: 'Y', B: 'X' }, null);
  assert.deepEqual(result.findings[0].origins, ['B3']);
});

test('translateFindings: refuses invalid --in JSON, a malformed mapping, and a missing findings array', async () => {
  await assert.rejects(translateFindings('not json', { A: 'X', B: 'Y' }, null), RelayError);
  await assert.rejects(
    translateFindings(JSON.stringify({ findings: [] }), { A: 'X', B: 'X' }, null),
    RelayError
  );
  await assert.rejects(translateFindings(JSON.stringify({}), { A: 'X', B: 'Y' }, null), RelayError);
});

test('translateFindings: refuses an origin that fails to translate to a real A<n>/B<n> claim ID', async () => {
  const audit = JSON.stringify({ findings: [validFinding({ origins: ['Z9'], peer_responses: [{ claim: 'Z9', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(audit, { A: 'X', B: 'Y' }, null), /not a real/);
});

test('translateFindings: refuses a finding with an empty origins array', async () => {
  const audit = JSON.stringify({ findings: [validFinding({ origins: [] })] });
  await assert.rejects(translateFindings(audit, { A: 'X', B: 'Y' }, null), /no origins/);
});

test('translateFindings: refuses a finding whose evidence is missing, non-array, empty, or contains a non-string/empty entry', async () => {
  const cases = [
    validFinding({ evidence: undefined }),
    validFinding({ evidence: 'not an array' }),
    validFinding({ evidence: [] }),
    validFinding({ evidence: [42] }),
    validFinding({ evidence: [''] }),
  ];
  for (const finding of cases) {
    const audit = JSON.stringify({ findings: [finding] });
    await assert.rejects(translateFindings(audit, { A: 'X', B: 'Y' }, null), /has no evidence/);
  }
});

test('translateFindings: refuses a non-string peer_responses[].claim or verifications[].claim', async (t) => {
  const badPeerClaim = JSON.stringify({
    findings: [validFinding({ peer_responses: [{ claim: 42, response: 'conceded' }, { claim: 'Y7', response: 'conceded' }] })],
  });
  await assert.rejects(translateFindings(badPeerClaim, { A: 'X', B: 'Y' }, null), /peer_responses\[\]\.claim/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-bad-verif-claim-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const badVerificationClaim = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], verifications: [{ claim: 42, verdict: 'CONFIRMED' }] })],
  });
  await assert.rejects(translateFindings(badVerificationClaim, { A: 'X', B: 'Y' }, null, dir), /verifications\[\]\.claim/);
});

test('translateFindings: refuses a verifications entry when --verification-dir is not supplied -- not an opt-out mechanism', async () => {
  const withVerifications = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  await assert.rejects(translateFindings(withVerifications, { A: 'X', B: 'Y' }, null, null), /--verification-dir was not supplied/);
});

test('translateFindings: with --phase1-dir, a real translated claim ID passes and a hallucinated one is refused', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-phase1-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real claim\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: something\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const real = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  const result = await translateFindings(real, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].origins, ['A1']);

  const hallucinated = JSON.stringify({ findings: [validFinding({ origins: ['X9'], peer_responses: [{ claim: 'X9', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(hallucinated, { A: 'X', B: 'Y' }, dir), /no Phase 1 claim heading "## A9"/);
  // Mac round 4 F6: review-run sends this message back to the blind auditor, so it names no seat file.
  await assert.rejects(translateFindings(hallucinated, { A: 'X', B: 'Y' }, dir), (err) => !/[AB]-findings\.md/.test(err.message));
});

test('translateFindings: a claim heading appearing only inside a fenced Evidence block does not count as a real Phase 1 claim', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-fenced-heading-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real finding\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```text\n## A99 — literal text inside evidence\n```\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');

  // Fabrication direction: an origin citing the fenced "A99" must be refused, not accepted as real.
  const fabricated = JSON.stringify({ findings: [validFinding({ origins: ['X99'], peer_responses: [{ claim: 'X99', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(fabricated, { A: 'X', B: 'Y' }, dir), /no Phase 1 claim heading "## A99"/);

  // Coverage direction: the real "A1" claim, with no fenced-heading false coverage credit for "A99".
  const real = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  const result = await translateFindings(real, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].origins, ['A1']);
});

test('translateFindings: with --phase1-dir, basis/evidence_strength/evidence are derived mechanically from the origin claim block, overwriting whatever the auditor supplied', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-single-origin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real claim\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nran it live\n```\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const audit = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      severity: 'LOW',
      basis: 'INFERENCE',
      evidence_strength: 'SPECULATIVE',
      peer_responses: [{ claim: 'X1', response: 'conceded' }],
      evidence: ['auditor typed this condensed summary'],
    })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  const f = result.findings[0];
  assert.equal(f.severity, 'HIGH');
  assert.equal(f.basis, 'EXECUTED');
  assert.equal(f.evidence_strength, 'REPRODUCED');
  assert.deepEqual(f.evidence, ['ran it live']);

  // The reason rule uses the derived severity: an auditor that labels a HIGH origin LOW still needs one.
  const noReason = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      severity: 'LOW',
      peer_responses: [{ claim: 'X1', response: 'conceded' }],
      auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null },
    })],
  });
  await assert.rejects(translateFindings(noReason, { A: 'X', B: 'Y' }, dir), /is HIGH with auditor_check\.result "NOT_CHECKED" and no auditor_check\.reason/);
});

test('translateFindings: with --phase1-dir, a finding with neither title nor summary takes its first origin\'s heading text; a given summary is kept', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-title-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — The parser drops the last record\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nran it\n```\n');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const one = (extra) => JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }], ...extra })] });
  const bare = (await translateFindings(one({ summary: undefined, title: undefined }), { A: 'X', B: 'Y' }, dir)).findings[0];
  assert.equal(bare.title, 'The parser drops the last record');
  const kept = (await translateFindings(one({ summary: 'Auditor summary.' }), { A: 'X', B: 'Y' }, dir)).findings[0];
  assert.equal(kept.summary, 'Auditor summary.');
  assert.equal(kept.title, undefined, 'no title is invented when a summary exists');
});

test('translateFindings: with --phase1-dir, a multi-origin finding takes the single STRONGEST value per field across origins, and one evidence entry per origin in origins[] order', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-multi-origin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — weaker origin\nSeverity: MEDIUM\nBasis: SOURCE_CITATION\nEvidence strength: SUPPORTED\nSame shape elsewhere: none found\nEvidence:\n```\nA1 evidence text\n```\n'
  );
  await fs.writeFile(
    path.join(dir, 'B-findings.md'),
    '# Seat B findings\n\n## B1 — stronger origin\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nB1 evidence text\n```\n'
  );
  const audit = JSON.stringify({
    findings: [validFinding({
      origins: ['X1', 'Y1'],
      severity: 'LOW',
      basis: 'INFERENCE',
      evidence_strength: 'SPECULATIVE',
      peer_responses: [
        { claim: 'X1', response: 'conceded' },
        { claim: 'Y1', response: 'conceded' },
      ],
      evidence: ['auditor summary only'],
    })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  const f = result.findings[0];
  assert.deepEqual(f.origins, ['A1', 'B1']);
  assert.equal(f.severity, 'HIGH');
  assert.equal(f.basis, 'EXECUTED');
  assert.equal(f.evidence_strength, 'REPRODUCED');
  assert.equal(f.basis_from, 'B1');
  assert.deepEqual(f.evidence, ['A1 evidence text', 'B1 evidence text']);
});

test('translateFindings: with --phase1-dir, basis/evidence_strength are copied as a PAIR from the single strongest-evidenced origin (basis-primary tiebreak), never independently maximized per field into a combination no origin actually had', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-crossed-strength-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // A1: EXECUTED + SUPPORTED. B1: STATIC_TRACE + REPRODUCED. Neither origin ever asserted
  // EXECUTED + REPRODUCED -- independent-per-field-max would synthesize exactly that pair.
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — executed but weakly evidenced\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: SUPPORTED\nSame shape elsewhere: none found\nEvidence:\n```\nA1 evidence text\n```\n'
  );
  await fs.writeFile(
    path.join(dir, 'B-findings.md'),
    '# Seat B findings\n\n## B1 — traced but strongly evidenced\nSeverity: HIGH\nBasis: STATIC_TRACE\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nB1 evidence text\n```\n'
  );
  const audit = JSON.stringify({
    findings: [validFinding({
      origins: ['X1', 'Y1'],
      peer_responses: [
        { claim: 'X1', response: 'conceded' },
        { claim: 'Y1', response: 'conceded' },
      ],
    })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  const f = result.findings[0];
  // basis is primary: EXECUTED (A1) outranks STATIC_TRACE (B1), so A1 is the strongest-evidenced
  // origin and BOTH fields come from it -- not EXECUTED (from A1) + REPRODUCED (from B1).
  assert.equal(f.basis, 'EXECUTED');
  assert.equal(f.evidence_strength, 'SUPPORTED');
  assert.equal(f.basis_from, 'A1');
});

test('translateFindings: with --phase1-dir, when two origins tie on basis, evidence_strength is the secondary tiebreak (still a pair from one origin)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-basis-tie-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — tied basis, weaker strength\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: SUPPORTED\nSame shape elsewhere: none found\nEvidence:\n```\nA1 evidence text\n```\n'
  );
  await fs.writeFile(
    path.join(dir, 'B-findings.md'),
    '# Seat B findings\n\n## B1 — tied basis, stronger strength\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nB1 evidence text\n```\n'
  );
  const audit = JSON.stringify({
    findings: [validFinding({
      origins: ['X1', 'Y1'],
      peer_responses: [
        { claim: 'X1', response: 'conceded' },
        { claim: 'Y1', response: 'conceded' },
      ],
    })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  const f = result.findings[0];
  assert.equal(f.basis, 'EXECUTED');
  assert.equal(f.evidence_strength, 'REPRODUCED');
  assert.equal(f.basis_from, 'B1');
});

test('translateFindings: with --phase1-dir, an Evidence fence WITH an info string (```text, as Codex/real fixtures write it) still derives the evidence body correctly, stripping only the fence markers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-info-string-fence-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real claim\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```text\nbody line\n```\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const audit = JSON.stringify({
    findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].evidence, ['body line']);
});

test('translateFindings: with --phase1-dir, a bare ``` mid-fence inside a ~~~-opened Evidence block stays evidence CONTENT, not a false closer', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-tilde-fence-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real claim\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n~~~\nliteral ```\n~~~\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const audit = JSON.stringify({
    findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].evidence, ['literal ```']);
});

test('translateFindings: with --phase1-dir, refuses (does not silently trust the auditor) when an origin claim block is missing a recognized Severity/Basis/Evidence strength/Evidence line', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-missing-field-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');

  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — no severity line\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n');
  const missingSeverity = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(missingSeverity, { A: 'X', B: 'Y' }, dir), /origin "A1" has no recognized "Severity:" line/);

  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — bad basis\nSeverity: HIGH\nBasis: MADE_UP_VALUE\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n');
  const badBasis = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(badBasis, { A: 'X', B: 'Y' }, dir), /origin "A1" has no recognized "Basis:" line/);

  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — no evidence body\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\n');
  const missingEvidence = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(missingEvidence, { A: 'X', B: 'Y' }, dir), /origin "A1" has no non-empty "Evidence:" body/);
});

test('translateFindings: with --phase1-dir, a "---" thematic break between claims (a real Phase 1 output shape) terminates the evidence body and does not leak into it, and does not get mistaken for a new claim', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-derive-thematic-break-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real claim\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\nprose before\n\n```\nfenced body\n```\nprose after\n\n---\n\n## A2 — second\nSeverity: LOW\nBasis: INFERENCE\nEvidence strength: SPECULATIVE\nSame shape elsewhere: none found\nEvidence: e2\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const audit = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['X2'], peer_responses: [{ claim: 'X2', response: 'conceded' }] }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  // Evidence ends at the fence group's close, so "prose after" (commentary) is not evidence either.
  assert.deepEqual(result.findings[0].evidence, ['prose before\n\nfenced body']);
  assert.deepEqual(result.findings[1].evidence, ['e2']);
});

test('translateFindings: without --phase1-dir, the auditor-supplied severity/basis/evidence_strength/evidence are still trusted as before (opt-in, not automatic)', async () => {
  const audit = JSON.stringify({
    findings: [validFinding({
      severity: 'LOW',
      basis: 'INFERENCE',
      evidence_strength: 'SPECULATIVE',
      evidence: ['whatever the auditor wrote'],
    })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, null);
  const f = result.findings[0];
  assert.equal(f.severity, 'LOW');
  assert.equal(f.basis, 'INFERENCE');
  assert.equal(f.evidence_strength, 'SPECULATIVE');
  assert.deepEqual(f.evidence, ['whatever the auditor wrote']);
});

test('translateFindings: an inline-code span prefixing a heading-shaped string does not fabricate a Phase 1 claim (heading detection uses the RAW line, not the code-stripped one)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-inline-prefix-heading-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    // Stripping "`prefix`" would shift "## A99..." to position 0 -- a real Markdown renderer
    // never treats this as a heading, since the backtick span still occupies that position.
    '# Seat A findings\n\n## A1 — real finding\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n`prefix`## A99 — this is not a heading\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');

  const fabricated = JSON.stringify({ findings: [validFinding({ origins: ['X99'], peer_responses: [{ claim: 'X99', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(fabricated, { A: 'X', B: 'Y' }, dir), /no Phase 1 claim heading "## A99"/);

  // Coverage direction too: A99 must not silently satisfy coverage for itself if it somehow
  // appeared as an origin elsewhere -- there is no real A99 claim to be covered or dropped.
  const real = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  const result = await translateFindings(real, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].origins, ['A1']);
});

test('translateFindings: an unterminated fenced code block in a Phase 1 findings file is refused, not silently scanned past', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-phase1-unterminated-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — real\nEvidence:\n```text\nunterminated fence, A2 never reachable\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');

  const audit = JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(audit, { A: 'X', B: 'Y' }, dir), /unterminated fenced code block/);
});

test('translateFindings: with --phase1-dir, refuses when a real Phase 1 claim is omitted from every finding (coverage)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-coverage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — first\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n## A2 — second\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n'
  );
  await fs.writeFile(
    path.join(dir, 'B-findings.md'),
    '# Seat B findings\n\n## B1 — first\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n'
  );

  const missingA2 = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['Y1'], peer_responses: [{ claim: 'Y1', response: 'conceded' }] }),
    ],
  });
  await assert.rejects(translateFindings(missingA2, { A: 'X', B: 'Y' }, dir), /A2.*do not appear as an origin/s);

  const complete = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X1', 'X2'], peer_responses: [{ claim: 'X1', response: 'conceded' }, { claim: 'X2', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['Y1'], peer_responses: [{ claim: 'Y1', response: 'conceded' }] }),
    ],
  });
  const result = await translateFindings(complete, { A: 'X', B: 'Y' }, dir);
  assert.equal(result.findings.length, 2);
});

test('translateFindings: with --phase1-dir, a seat with zero Phase 1 claims does not force a spurious coverage failure', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-coverage-zero-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — only\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings this pass)\n');

  const audit = JSON.stringify({
    findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] })],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  assert.equal(result.findings.length, 1);
});

test('translateFindings: verifications translate, evidence/basis are populated from the verifier file, and a claim outside origins or a bad verdict is refused', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-shape-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-Y7.md'),
    'Claim: Y7\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: ran it, mentions X11 forwarding literally\n'
  );

  const ok = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        verifications: [{ claim: 'Y7', verdict: 'CONFIRMED' }],
      }),
    ],
  });
  const result = await translateFindings(ok, { A: 'X', B: 'Y' }, null, dir);
  assert.deepEqual(result.findings[0].verifications, [
    { claim: 'B7', verdict: 'CONFIRMED', basis: 'EXECUTED', evidence: 'ran it, mentions X11 forwarding literally' },
  ]);

  const wrongClaim = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], verifications: [{ claim: 'X9', verdict: 'CONFIRMED' }] })],
  });
  await assert.rejects(translateFindings(wrongClaim, { A: 'X', B: 'Y' }, null, dir), /which is not one of/);

  const dupClaim = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        verifications: [
          { claim: 'X3', verdict: 'CONFIRMED' },
          { claim: 'X3', verdict: 'REFUTED' },
        ],
      }),
    ],
  });
  await assert.rejects(translateFindings(dupClaim, { A: 'X', B: 'Y' }, null, dir), /more than one verification/);

  const badVerdict = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], verifications: [{ claim: 'X3', verdict: 'MAYBE' }] })],
  });
  await assert.rejects(translateFindings(badVerdict, { A: 'X', B: 'Y' }, null, dir), /verdict "MAYBE"/);
});

// Class sweep across all 5 final_states x verifications[] verdict combos:
// settled-agree    x REFUTED   -> refused (this test, and the pre-existing auditor_check.REFUTED case)
// settled-refuted  x CONFIRMED -> refused (this test, and the pre-existing auditor_check.CONFIRMED case)
// dropped-speculative x any verdict -> refused (separate test below: any non-empty verifications[])
// unresolved-low-stakes / unresolved-high-stakes x any verdict -> no contradiction is definable for an
//   unresolved state (it asserts nothing settled either way), so no check applies here by design.
test('translateFindings: refuses any verification whose verdict contradicts final_state, regardless of origin count -- a canonical finding groups claims asserting the SAME defect (review-protocol.md "Canonical findings"), so a CONFIRMED/REFUTED verdict on any one origin speaks for the finding as a whole', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-contradiction-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');

  const confirmedButRefuted = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        peer_responses: [{ claim: 'X3', response: 'conceded' }],
        final_state: 'settled-refuted',
        verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }],
      }),
    ],
  });
  await assert.rejects(translateFindings(confirmedButRefuted, { A: 'X', B: 'Y' }, null, dir), /contradicts it/);

  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-contradiction2-'));
  t.after(() => fs.rm(dir2, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir2, 'verification-X3.md'), 'Claim: X3\nVerdict: REFUTED\nBasis: EXECUTED\nEvidence: e\n');

  const refutedButAgree = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        peer_responses: [{ claim: 'X3', response: 'conceded' }],
        final_state: 'settled-agree',
        verifications: [{ claim: 'X3', verdict: 'REFUTED' }],
      }),
    ],
  });
  await assert.rejects(translateFindings(refutedButAgree, { A: 'X', B: 'Y' }, null, dir2), /contradicts it/);

  // Multi-origin: settled-refuted's general refutation-provenance requirement still applies --
  // a peer counter-fact, an auditor_check REFUTED, or some verifications[] REFUTED must exist.
  // (No verifications at all here, so this exercises the provenance check, not the new
  // any-CONFIRMED/any-REFUTED contradiction check above.)
  const multiOriginNoProvenance = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        final_state: 'settled-refuted',
      }),
    ],
  });
  await assert.rejects(
    translateFindings(multiOriginNoProvenance, { A: 'X', B: 'Y' }, null, null),
    /no refutation provenance exists/
  );

  // A multi-origin finding with a CONFIRMED verdict on one origin and settled-refuted must be
  // refused even though a DIFFERENT origin was independently REFUTED: origins of one canonical
  // finding assert the SAME defect (review-protocol.md), so a verifier confirming X3 directly
  // contradicts the finding being settled as refuted, no matter what Y7's own verdict says.
  const dir3 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-contradiction3-'));
  t.after(() => fs.rm(dir3, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir3, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');
  await fs.writeFile(path.join(dir3, 'verification-Y7.md'), 'Claim: Y7\nVerdict: REFUTED\nBasis: EXECUTED\nEvidence: e2\n');

  const multiOriginMixedVerdicts = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        final_state: 'settled-refuted',
        verifications: [
          { claim: 'X3', verdict: 'CONFIRMED' },
          { claim: 'Y7', verdict: 'REFUTED' },
        ],
      }),
    ],
  });
  await assert.rejects(
    translateFindings(multiOriginMixedVerdicts, { A: 'X', B: 'Y' }, null, dir3),
    /contradicts it/
  );

  // Symmetric case: any REFUTED verdict on any origin forbids settled-agree, even in a
  // multi-origin finding with no CONFIRMED verdict anywhere.
  const dir4 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-contradiction4-'));
  t.after(() => fs.rm(dir4, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir4, 'verification-Y7.md'), 'Claim: Y7\nVerdict: REFUTED\nBasis: EXECUTED\nEvidence: e\n');

  const multiOriginRefutedAgree = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        final_state: 'settled-agree',
        verifications: [{ claim: 'Y7', verdict: 'REFUTED' }],
      }),
    ],
  });
  await assert.rejects(
    translateFindings(multiOriginRefutedAgree, { A: 'X', B: 'Y' }, null, dir4),
    /contradicts it/
  );

  // Non-contradicting multi-origin case must still pass: a lone CONFIRMED verdict with
  // final_state settled-agree (no REFUTED anywhere) is consistent, not a contradiction.
  const dir5 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-contradiction5-'));
  t.after(() => fs.rm(dir5, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir5, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');

  const multiOriginConsistent = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        final_state: 'settled-agree',
        verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }],
      }),
    ],
  });
  const result = await translateFindings(multiOriginConsistent, { A: 'X', B: 'Y' }, null, dir5);
  assert.equal(result.findings[0].final_state, 'settled-agree');
});

test('translateFindings: auditor_check is required, its enum is enforced, and basis/evidence must be null iff NOT_CHECKED', async () => {
  const missing = JSON.stringify({ findings: [validFinding({ auditor_check: undefined })] });
  await assert.rejects(translateFindings(missing, { A: 'X', B: 'Y' }, null, null), /missing a required auditor_check/);

  const badEnum = JSON.stringify({
    findings: [validFinding({ auditor_check: { result: 'MAYBE', basis: null, evidence: null } })],
  });
  await assert.rejects(translateFindings(badEnum, { A: 'X', B: 'Y' }, null, null), /auditor_check\.result/);

  const notCheckedWithBasis = JSON.stringify({
    findings: [validFinding({ auditor_check: { result: 'NOT_CHECKED', basis: 'STATIC_TRACE', evidence: null } })],
  });
  await assert.rejects(translateFindings(notCheckedWithBasis, { A: 'X', B: 'Y' }, null, null), /both must be null/);

  const checkedWithoutEvidence = JSON.stringify({
    findings: [validFinding({ auditor_check: { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: '' } })],
  });
  await assert.rejects(translateFindings(checkedWithoutEvidence, { A: 'X', B: 'Y' }, null, null), /missing or empty evidence/);

  const valid = JSON.stringify({
    findings: [validFinding({ auditor_check: { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: 'traced it' } })],
  });
  const result = await translateFindings(valid, { A: 'X', B: 'Y' }, null, null);
  assert.deepEqual(result.findings[0].auditor_check, { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: 'traced it' });
});

test('translateFindings: auditor_check.severity on a CONFIRMED finding becomes severity_audited when it differs, keeps severity as the claims gave it, and the scorecard shows both; any other result or value is refused', async () => {
  const why = { severity_reason: 'only a label; no capacity or alert depends on it' };
  const checked = (extra) => validFinding({ severity: 'MEDIUM', auditor_check: { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: 'traced it', ...why, ...extra } });
  await assert.rejects(translateFindings(JSON.stringify({ findings: [checked({ severity: 'LOW', severity_reason: undefined })] }), { A: 'X', B: 'Y' }, null, null), /has auditor_check\.severity but no auditor_check\.severity_reason/);
  await assert.rejects(translateFindings(JSON.stringify({ findings: [checked({ severity: 'LOW', severity_reason: '  ' })] }), { A: 'X', B: 'Y' }, null, null), /no auditor_check\.severity_reason/);
  await assert.rejects(translateFindings(JSON.stringify({ findings: [checked({})] }), { A: 'X', B: 'Y' }, null, null), /has auditor_check\.severity_reason but no auditor_check\.severity/);
  const lowered = await translateFindings(JSON.stringify({ findings: [checked({ severity: 'LOW' })] }), { A: 'X', B: 'Y' }, null, null);
  assert.equal(lowered.findings[0].auditor_check.severity_reason, why.severity_reason);
  assert.equal(lowered.findings[0].severity, 'MEDIUM', 'the claimed severity is kept');
  assert.equal(lowered.findings[0].severity_audited, 'LOW');
  const same = await translateFindings(JSON.stringify({ findings: [checked({ severity: 'MEDIUM' })] }), { A: 'X', B: 'Y' }, null, null);
  assert.ok(!('severity_audited' in same.findings[0]), 'no severity_audited when the auditor agrees');
  const nulled = await translateFindings(JSON.stringify({ findings: [checked({ severity: null, severity_reason: null })] }), { A: 'X', B: 'Y' }, null, null);
  assert.ok(!('severity' in nulled.findings[0].auditor_check) && !('severity_audited' in nulled.findings[0]), 'null means not set');
  await assert.rejects(translateFindings(JSON.stringify({ findings: [checked({ severity: 'SEVERE' })] }), { A: 'X', B: 'Y' }, null, null), /auditor_check\.severity/);
  const refutedWithSeverity = validFinding({ final_state: 'settled-refuted', auditor_check: { result: 'REFUTED', basis: 'STATIC_TRACE', evidence: 'no such path', severity: 'LOW' } });
  await assert.rejects(translateFindings(JSON.stringify({ findings: [refutedWithSeverity] }), { A: 'X', B: 'Y' }, null, null), /a severity is audited only on a claim the auditor CONFIRMED/);
  const doc = { findings: [{ ...lowered.findings[0], id: 'F1', origins: ['A3', 'B7'] }, { ...validFinding({ severity: 'HIGH' }), id: 'F2', origins: ['A1'], auditor_check: { result: 'CONFIRMED', severity: 'LOW' }, severity_audited: 'LOW' }] };
  const card = scorecardMarkdown(doc);
  assert.match(card, /\| F1 \|[^\n]*\| LOW \(claimed MEDIUM\) \|[^\n]*\| severity LOW: only a label; no capacity or alert depends on it/, 'the Note column carries the reason');
  assert.match(card, /HIGH\/CRITICAL: 0\./, 'a HIGH the auditor lowered is not counted as HIGH');
});

test('translateFindings: a HIGH/CRITICAL NOT_CHECKED finding needs a non-empty auditor_check.reason (checked against the Phase 1 severity), MEDIUM/LOW do not, and a claim ID in the reason is refused like any prose field', async () => {
  const map = { A: 'X', B: 'Y' };
  const notChecked = { result: 'NOT_CHECKED', basis: null, evidence: null };
  for (const severity of ['HIGH', 'CRITICAL']) {
    const audit = JSON.stringify({ findings: [validFinding({ severity, auditor_check: notChecked })] });
    await assert.rejects(translateFindings(audit, map, null, null, [], 'light'), new RegExp(`is ${severity} with auditor_check\\.result "NOT_CHECKED" and no auditor_check\\.reason`));
  }
  for (const severity of ['MEDIUM', 'LOW']) {
    const audit = JSON.stringify({ findings: [validFinding({ severity, auditor_check: notChecked })] });
    const out = await translateFindings(audit, map, null, null, [], 'light');
    assert.equal(out.findings[0].auditor_check.reason, undefined);
  }
  // A dropped-speculative finding is by definition unchecked and not published as a defect.
  const dropped = JSON.stringify({ findings: [validFinding({
    origins: ['X3'], evidence_strength: 'SPECULATIVE', peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
    auditor_check: notChecked, final_state: 'dropped-speculative', evidence: ['a hunch'],
  })] });
  assert.equal((await translateFindings(dropped, map, null, null, [], 'light')).findings[0].final_state, 'dropped-speculative');
  const blank = JSON.stringify({ findings: [validFinding({ auditor_check: { ...notChecked, reason: '  ' } })] });
  await assert.rejects(translateFindings(blank, map, null, null, [], 'light'), /auditor_check\.reason that is not a non-empty string/);
  const withId = JSON.stringify({ findings: [validFinding({ auditor_check: { ...notChecked, reason: 'same as X3, not re-run' } })] });
  await assert.rejects(translateFindings(withId, map, null, null, [], 'light'), /prose field "findings\.0\.auditor_check\.reason" contains "X3"/);
  const ok = await translateFindings(JSON.stringify({ findings: [validFinding()] }), map, null, null, [], 'light');
  assert.equal(ok.findings[0].auditor_check.reason, 'both seats reproduced it; spot checks went to disputed claims');
});

test('translateFindings: "reason": null means no reason (auditors write it on every finding) -- accepted and left out of findings.json, but still refused where a reason is required', async () => {
  const map = { A: 'X', B: 'Y' };
  const confirmed = { result: 'CONFIRMED', basis: 'EXECUTED', evidence: 'reran it', reason: null };
  const ok = await translateFindings(JSON.stringify({ findings: [validFinding({ auditor_check: confirmed })] }), map, null, null);
  assert.ok(!('reason' in ok.findings[0].auditor_check), 'a null reason is dropped, not published as null');
  const inconclusive = { result: 'INCONCLUSIVE', basis: 'STATIC_TRACE', evidence: 'could not reach it', reason: null };
  assert.equal((await translateFindings(JSON.stringify({ findings: [validFinding({ auditor_check: inconclusive })] }), map, null, null)).findings.length, 1);
  const highUnchecked = { result: 'NOT_CHECKED', basis: null, evidence: null, reason: null };
  await assert.rejects(translateFindings(JSON.stringify({ findings: [validFinding({ severity: 'HIGH', auditor_check: highUnchecked })] }), map, null, null),
    /is HIGH with auditor_check\.result "NOT_CHECKED" and no auditor_check\.reason/);
  await assert.rejects(translateFindings(JSON.stringify({ findings: [validFinding({ severity: 'LOW', auditor_check: highUnchecked })] }), map, null, null, [], 'full'),
    /no auditor_check\.reason under --audit-depth full/);
  await assert.rejects(translateFindings(JSON.stringify({ findings: [validFinding({ auditor_check: { ...confirmed, reason: 7 } })] }), map, null, null),
    /auditor_check\.reason that is not a non-empty string/, 'a wrong type is still refused');
});

test('translateFindings: audit depth -- full (the default, every new run) needs a reason on any NOT_CHECKED finding, an older run\'s light depth keeps the HIGH-only reason rule, and the depth is written to findings.json', async () => {
  const map = { A: 'X', B: 'Y' };
  const notChecked = { result: 'NOT_CHECKED', basis: null, evidence: null };
  const medium = JSON.stringify({ findings: [validFinding({ severity: 'MEDIUM', auditor_check: notChecked })] });
  await assert.rejects(translateFindings(medium, map, null, null), /no auditor_check\.reason under --audit-depth full/, 'full is the default');
  assert.equal((await translateFindings(medium, map, null, null, [], 'light')).findings.length, 1);
  await assert.rejects(translateFindings(medium, map, null, null, [], 'full'), /no auditor_check\.reason under --audit-depth full/);
  const withReason = JSON.stringify({ findings: [validFinding({ severity: 'LOW', auditor_check: { ...notChecked, reason: 'wording claim, nothing to execute' } })] });
  assert.equal((await translateFindings(withReason, map, null, null, [], 'full')).audit_depth, 'full');
  const dropped = JSON.stringify({ findings: [validFinding({
    origins: ['X3'], evidence_strength: 'SPECULATIVE', peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
    auditor_check: notChecked, final_state: 'dropped-speculative', evidence: ['a hunch'],
  })] });
  assert.equal((await translateFindings(dropped, map, null, null, [], 'full')).findings[0].final_state, 'dropped-speculative');
  await assert.rejects(translateFindings(medium, map, null, null, [], 'deep'), /--audit-depth must be light or full/);
  assert.throws(() => parseArgs(['translate', '--in', 'a', '--out', 'b', '--mapping', 'm', '--audit-depth', 'deep']), /--audit-depth must be light or full/);
  assert.throws(() => parseArgs(['scan', '--in', 'a', '--audit-depth', 'full']), /--audit-depth is only accepted by translate/);
  assert.match(scorecardMarkdown({ audit_depth: 'full', findings: [] }), /Audit depth: full\./);
});

test('translateFindings: settled-refuted requires refutation provenance (peer counter-fact, auditor_check REFUTED, or a REFUTED verification)', async () => {
  const noProvenance = JSON.stringify({
    findings: [validFinding({
      peer_responses: [
        { claim: 'X3', response: 'conceded' },
        { claim: 'Y7', response: 'unaddressed' },
      ],
      final_state: 'settled-refuted',
    })],
  });
  await assert.rejects(translateFindings(noProvenance, { A: 'X', B: 'Y' }, null, null), /no refutation provenance exists/);

  const withPeerCounterFact = JSON.stringify({
    findings: [validFinding({
      peer_responses: [
        { claim: 'X3', response: 'conceded' },
        { claim: 'Y7', response: 'disputed-with-counter-fact' },
      ],
      final_state: 'settled-refuted',
    })],
  });
  const r1 = await translateFindings(withPeerCounterFact, { A: 'X', B: 'Y' }, null, null);
  assert.equal(r1.findings[0].final_state, 'settled-refuted');

  const withAuditorCheck = JSON.stringify({
    findings: [validFinding({
      peer_responses: [
        { claim: 'X3', response: 'conceded' },
        { claim: 'Y7', response: 'unaddressed' },
      ],
      auditor_check: { result: 'REFUTED', basis: 'STATIC_TRACE', evidence: 'traced it' },
      final_state: 'settled-refuted',
    })],
  });
  const r2 = await translateFindings(withAuditorCheck, { A: 'X', B: 'Y' }, null, null);
  assert.equal(r2.findings[0].final_state, 'settled-refuted');
});

test('translateFindings: settled-agree requires positive agreement provenance (independently_discovered, a conceded peer response, or a CONFIRMED verification) -- absence of refutation is not proof of agreement', async (t) => {
  const noProvenance = JSON.stringify({
    findings: [
      {
        id: 'F1',
        origins: ['X1'],
        severity: 'MEDIUM',
        basis: 'INFERENCE',
        evidence_strength: 'PLAUSIBLE',
        evidence: ['some evidence'],
        peer_responses: [{ claim: 'X1', response: 'unaddressed' }],
        auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null },
        final_state: 'settled-agree',
      },
    ],
  });
  await assert.rejects(
    translateFindings(noProvenance, { A: 'X', B: 'Y' }, null, null, [], 'light'),
    /no agreement provenance exists/
  );

  // Route 1: independently_discovered (derived from origins spanning both seats) is sufficient
  // on its own, even with an unaddressed peer response and no auditor/verifier check.
  const viaIndependentDiscovery = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        peer_responses: [
          { claim: 'X3', response: 'unaddressed' },
          { claim: 'Y7', response: 'unaddressed' },
        ],
        final_state: 'settled-agree',
      }),
    ],
  });
  const r1 = await translateFindings(viaIndependentDiscovery, { A: 'X', B: 'Y' }, null, null, [], 'light');
  assert.equal(r1.findings[0].final_state, 'settled-agree');

  // Route 2: a single conceded peer response is sufficient, single-origin, no auditor/verifier.
  const viaConceded = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        peer_responses: [{ claim: 'X3', response: 'conceded' }],
        final_state: 'settled-agree',
      }),
    ],
  });
  const r2 = await translateFindings(viaConceded, { A: 'X', B: 'Y' }, null, null, [], 'light');
  assert.equal(r2.findings[0].final_state, 'settled-agree');

  // Route 3: a CONFIRMED falsification verifier is sufficient, single-origin, auditor
  // NOT_CHECKED -- matches review-protocol.md's "or a falsification-pass verifier returned
  // CONFIRMED" clause of the settled-agree table row. Peer response is disputed-no-counter-fact,
  // not unaddressed: review-protocol.md's Falsification pass only ever runs on a claim with a
  // DISPUTE rebuttal (an unaddressed claim has no rebuttal entry at all, so no verifier for it
  // could exist in a protocol-valid run).
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-settled-agree-verifier-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');
  const viaVerifier = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        peer_responses: [{ claim: 'X3', response: 'disputed-no-counter-fact' }],
        final_state: 'settled-agree',
        verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }],
      }),
    ],
  });
  const r3 = await translateFindings(viaVerifier, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(r3.findings[0].final_state, 'settled-agree');
});
test('translateFindings: refuses settled-agree with auditor_check.result CONFIRMED alone as provenance -- review-protocol.md has no route for this, unlike settled-refuted which explicitly lists auditor_check REFUTED', async () => {
  const auditorConfirmedAlone = JSON.stringify({
    findings: [
      {
        id: 'F1',
        origins: ['X1'],
        severity: 'MEDIUM',
        basis: 'INFERENCE',
        evidence_strength: 'PLAUSIBLE',
        evidence: ['some evidence'],
        peer_responses: [{ claim: 'X1', response: 'unaddressed' }],
        auditor_check: { result: 'CONFIRMED', basis: 'EXECUTED', evidence: 'the auditor ran it' },
        final_state: 'settled-agree',
      },
    ],
  });
  await assert.rejects(
    translateFindings(auditorConfirmedAlone, { A: 'X', B: 'Y' }, null, null),
    /no agreement provenance exists/
  );
});

test('translateFindings: refuses settled-agree when a peer_responses entry is disputed-with-counter-fact, even when another origin in the same finding independently satisfies agreement provenance', async () => {
  const counterFactAgainst = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        peer_responses: [
          { claim: 'X3', response: 'conceded' },
          { claim: 'Y7', response: 'disputed-with-counter-fact' },
        ],
        final_state: 'settled-agree',
      }),
    ],
  });
  await assert.rejects(
    translateFindings(counterFactAgainst, { A: 'X', B: 'Y' }, null, null),
    /disputed-with-counter-fact.*no verifications\[\] entry of "CONFIRMED"/
  );
});

test('translateFindings: a falsification verifier\'s CONFIRMED verdict overrides a disputed-with-counter-fact peer response for settled-agree, matching review-protocol.md\'s "falsification-pass verifier returned CONFIRMED" route for a disputed claim', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-settled-agree-verifier-override-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X3.md'),
    'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: verified the counter-fact does not hold, original claim stands\n'
  );
  const disputedButVerifierConfirmed = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        peer_responses: [{ claim: 'X3', response: 'disputed-with-counter-fact' }],
        final_state: 'settled-agree',
        verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }],
      }),
    ],
  });
  const result = await translateFindings(disputedButVerifierConfirmed, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].final_state, 'settled-agree');

  // Without a verifier, the same dispute must still refuse -- proves the override requires an
  // actual CONFIRMED verification, not merely the absence of the old unconditional check. Needs
  // a second, conceding origin so the finding clears the earlier positive-provenance check and
  // actually reaches the counter-fact check (a lone disputed-with-counter-fact origin with no
  // other provenance is refused by the EARLIER check first, same as the existing multi-origin
  // counter-fact test above).
  const disputedNoVerifier = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        peer_responses: [
          { claim: 'X3', response: 'conceded' },
          { claim: 'Y7', response: 'disputed-with-counter-fact' },
        ],
        final_state: 'settled-agree',
      }),
    ],
  });
  await assert.rejects(
    translateFindings(disputedNoVerifier, { A: 'X', B: 'Y' }, null, null),
    /no verifications\[\] entry of "CONFIRMED"/
  );
});

test('translateFindings: refuses settled-agree when auditor_check.result is REFUTED', async () => {
  const contradiction = JSON.stringify({
    findings: [validFinding({
      auditor_check: { result: 'REFUTED', basis: 'STATIC_TRACE', evidence: 'traced it' },
      final_state: 'settled-agree',
    })],
  });
  await assert.rejects(
    translateFindings(contradiction, { A: 'X', B: 'Y' }, null, null),
    /auditor_check\.result "REFUTED" -- the auditor cannot both/
  );
});

test('translateFindings: refuses settled-refuted when auditor_check.result is CONFIRMED, even when a peer counter-fact also exists', async () => {
  const contradiction = JSON.stringify({
    findings: [validFinding({
      peer_responses: [
        { claim: 'X3', response: 'conceded' },
        { claim: 'Y7', response: 'disputed-with-counter-fact' },
      ],
      auditor_check: { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: 'auditor independently confirmed the bug' },
      final_state: 'settled-refuted',
    })],
  });
  await assert.rejects(
    translateFindings(contradiction, { A: 'X', B: 'Y' }, null, null),
    /auditor_check\.result "CONFIRMED" -- the auditor cannot both independently confirm/
  );
});

test('translateFindings: auditor_check.basis is enum-enforced the same way a verification file\'s Basis: line is, not merely a non-empty string', async () => {
  const badBasis = JSON.stringify({
    findings: [validFinding({ auditor_check: { result: 'CONFIRMED', basis: 'MAGIC', evidence: 'auditor said so' } })],
  });
  await assert.rejects(
    translateFindings(badBasis, { A: 'X', B: 'Y' }, null, null),
    /auditor_check\.basis "MAGIC"/
  );
});

test('translateFindings: with --verification-dir, checks both directions (cited file missing, and an uncited file on disk)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verification-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const cited = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /does not exist/);

  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');
  const result = await translateFindings(cited, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].claim, 'A3');

  await fs.writeFile(path.join(dir, 'verification-Y7.md'), 'an uncited leftover verdict\n');
  await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /no finding cites a verification/);
});

test('Mac round 5 F4: a malformed verifier file is an orchestrator error (--verification-dir), never one sent back to the auditor', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-bad-verifier-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cited = JSON.stringify({ findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })] });
  for (const bad of ['Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\n', 'Claim: X3\nVerdict: CONFIRMED\nVerdict: REFUTED\nBasis: EXECUTED\nEvidence: e\n', '**Claim:** X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n']) {
    await fs.writeFile(path.join(dir, 'verification-X3.md'), bad);
    await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /^Error: --verification-dir: .*verification-X3\.md: /, JSON.stringify(bad));
  }
});

test('translateFindings: an inline-code span prefixing a "Claim:"/"Verdict:" line does not satisfy the verifier schema (RAW line, not code-stripped)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-inline-prefix-verifier-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X1.md'),
    '`prefix`Claim: X1\n`prefix`Verdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n'
  );

  const cited = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      peer_responses: [{ claim: 'X1', response: 'conceded' }],
      verifications: [{ claim: 'X1', verdict: 'CONFIRMED' }],
    })],
  });
  await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /missing a "Claim:/);
});

test('translateFindings: refuses when the auditor contradicts the verifier file\'s own recorded verdict', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verification-contradict-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'verification-X1.md'), 'Claim: X1\nVerdict: REFUTED\nBasis: EXECUTED\nEvidence: independent verifier disproved it\n');

  const contradicting = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      peer_responses: [{ claim: 'X1', response: 'disputed-no-counter-fact' }],
      verifications: [{ claim: 'X1', verdict: 'CONFIRMED' }],
    })],
  });
  await assert.rejects(translateFindings(contradicting, { A: 'X', B: 'Y' }, null, dir), /is authoritative, not the auditor/);

  const agreeing = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      peer_responses: [{ claim: 'X1', response: 'disputed-no-counter-fact' }],
      final_state: 'settled-refuted',
      verifications: [{ claim: 'X1', verdict: 'REFUTED' }],
    })],
  });
  const result = await translateFindings(agreeing, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].verdict, 'REFUTED');
  assert.equal(result.findings[0].verifications[0].evidence, 'independent verifier disproved it');
});

test('translateFindings: a verification file\'s "Claim:"/"Verdict:" lines parse correctly with trailing punctuation or parenthetical prose', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verification-trailing-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X1.md'),
    'Claim: X1.\nVerdict: REFUTED (see evidence below)\nBasis: EXECUTED.\nEvidence: ran it, confirmed broken\n'
  );

  const cited = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      peer_responses: [{ claim: 'X1', response: 'disputed-no-counter-fact' }],
      final_state: 'settled-refuted',
      verifications: [{ claim: 'X1', verdict: 'REFUTED' }],
    })],
  });
  const result = await translateFindings(cited, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].verdict, 'REFUTED');
  assert.equal(result.findings[0].verifications[0].basis, 'EXECUTED');
});

test('translateFindings: the verifier file is authoritative for basis/evidence too, not only verdict -- an auditor-supplied evidence/basis is discarded and replaced', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-evidence-authority-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X3.md'),
    'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: verifier says ORIGINAL\n'
  );

  const withAuditorEvidence = JSON.stringify({
    findings: [validFinding({
      origins: ['X3', 'Y7'],
      verifications: [{ claim: 'X3', verdict: 'CONFIRMED', basis: 'INFERENCE', evidence: 'AUDITOR CHANGED EVIDENCE' }],
    })],
  });
  const result = await translateFindings(withAuditorEvidence, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].evidence, 'verifier says ORIGINAL');
  assert.equal(result.findings[0].verifications[0].basis, 'EXECUTED');
});

test('translateFindings: verifier evidence on a line after "Evidence:" preserves real leading indentation and internal blank lines, matching the documented "verbatim" guarantee', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-evidence-verbatim-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X3.md'),
    'Claim: X3\nVerdict: CONFIRMED\nBasis: STATIC_TRACE\nEvidence:\n    four-space-indented evidence\n'
  );
  const withIndentedEvidence = JSON.stringify({
    findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  const result = await translateFindings(withIndentedEvidence, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].evidence, '    four-space-indented evidence');

  // Interior blank lines between real content must survive; only the leading blank line right
  // after "Evidence:" and trailing blank line(s) from the file's own terminator are structural.
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-evidence-verbatim2-'));
  t.after(() => fs.rm(dir2, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir2, 'verification-X3.md'),
    'Claim: X3\nVerdict: CONFIRMED\nBasis: STATIC_TRACE\nEvidence:\nfirst line\n\nsecond line after a blank\n'
  );
  const withInteriorBlank = JSON.stringify({
    findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  const result2 = await translateFindings(withInteriorBlank, { A: 'X', B: 'Y' }, null, dir2);
  assert.equal(result2.findings[0].verifications[0].evidence, 'first line\n\nsecond line after a blank');
});

test('translateFindings: a CRLF verifier file trims the structural leading/trailing blank lines ("\\r" only, not "") the same way an LF file does, so CRLF and LF get identical evidence-body treatment', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-evidence-crlf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X3.md'),
    'Claim: X3\r\nVerdict: CONFIRMED\r\nBasis: STATIC_TRACE\r\nEvidence:\r\nfirst line\r\nsecond line\r\n'
  );
  const withCrlf = JSON.stringify({
    findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  const result = await translateFindings(withCrlf, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].evidence, 'first line\r\nsecond line');
});

test('relabelText: a genuine interior \\r\\n inside a fenced Evidence block on an otherwise-LF file is preserved byte-exact, not stripped -- parseFenceLines tracks each line\'s OWN terminator instead of guessing one file-level eol from the first line, since a mixed-EOL fence (e.g. pasted Windows tool output) is real content, not a signal to normalize', () => {
  const text = '# Seat A findings\n\n## A1 — bug\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nline-one\r\nline-two\n```\n';
  const out = relabelText(text, 'A', 'P');
  assert.ok(out.includes('line-one\r\nline-two'), 'interior \\r\\n inside the fence must survive relabel unchanged');
  assert.match(out, /^# Peer findings\n/, 'the file-level LF structure outside the fence must stay LF, not get upgraded by the fence\'s own CRLF');
});

test('extractClaimBlocks: a genuine interior \\r\\n inside a fenced Evidence block on an otherwise-LF file is preserved byte-exact in the extracted evidence string', () => {
  const text = '# Seat A findings\n\n## A1 — bug\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nline-one\r\nline-two\n```\n';
  const { blocks } = extractClaimBlocks(text);
  assert.equal(blocks.get('A1').evidence, 'line-one\r\nline-two');
});

test('translateFindings: a genuine interior \\r\\n inside a verifier file\'s multi-line Evidence body, on an otherwise-LF verification file, is preserved byte-exact -- this is the mixed-EOL case an all-CRLF or all-LF fixture cannot distinguish from "normalized away"', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-evidence-mixed-eol-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'verification-X3.md'),
    'Claim: X3\nVerdict: CONFIRMED\nBasis: STATIC_TRACE\nEvidence:\nfirst line\r\nsecond line\n'
  );
  const withMixedEol = JSON.stringify({
    findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  const result = await translateFindings(withMixedEol, { A: 'X', B: 'Y' }, null, dir);
  assert.equal(result.findings[0].verifications[0].evidence, 'first line\r\nsecond line');
});

test('relabelText: a bare \\n inside a fenced Evidence block on an otherwise-CRLF file stays a bare \\n, never silently upgraded to \\r\\n by the surrounding file\'s own line ending', () => {
  const text = '# Seat A findings\r\n\r\n## A1 — bug\r\nSeverity: HIGH\r\nHarm: the customer loses data\r\nTrigger: every run with a long input\r\nBasis: EXECUTED\r\nEvidence strength: REPRODUCED\r\nSame shape elsewhere: none found\r\nEvidence:\r\n```\r\nline-one\nline-two\r\n```\r\n';
  const out = relabelText(text, 'A', 'P');
  assert.ok(out.includes('line-one\nline-two'), 'bare interior \\n inside the fence must survive unchanged');
  assert.ok(!out.includes('line-one\r\nline-two'), 'the bare \\n must not be upgraded to \\r\\n just because the rest of the file is CRLF');
  assert.match(out, /^# Peer findings\r\n/, 'the file-level CRLF structure outside the fence must stay CRLF');
});

test('relabelText: a fence closer with trailing whitespace (CommonMark-legal, e.g. an editor\'s trailing-whitespace-on-save) still closes the fence, not flagged as unterminated -- the close-fence regex\'s "\\\\s*$" must stay a real backslash-escaped whitespace class, never a literal "s*$" from an unescaped template-literal backslash', () => {
  const text = '# Seat A findings\n\n## A1 — bug\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nsome content\n```  \n';
  const out = relabelText(text, 'A', 'P');
  assert.match(out, /^# Peer findings\n/, 'relabel must succeed, not throw "unterminated fenced code block"');
  assert.ok(out.includes('some content'), 'the fenced body must survive untouched');
});

test('translateFindings: refuses a verification file missing "Basis:" or "Evidence:", or with an unrecognized Basis value', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verif-missing-basis-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const cited = (claim) => JSON.stringify({
    findings: [validFinding({ origins: [claim], peer_responses: [{ claim, response: 'conceded' }], verifications: [{ claim, verdict: 'CONFIRMED' }] })],
  });

  await fs.writeFile(path.join(dir, 'verification-X1.md'), 'Claim: X1\nVerdict: CONFIRMED\nEvidence: e\n');
  await assert.rejects(translateFindings(cited('X1'), { A: 'X', B: 'Y' }, null, dir), /missing a "Basis:/);

  await fs.writeFile(path.join(dir, 'verification-X1.md'), 'Claim: X1\nVerdict: CONFIRMED\nBasis: EXECUTED\n');
  await assert.rejects(translateFindings(cited('X1'), { A: 'X', B: 'Y' }, null, dir), /missing an "Evidence:/);

  await fs.writeFile(path.join(dir, 'verification-X1.md'), 'Claim: X1\nVerdict: CONFIRMED\nBasis: MADE_UP\nEvidence: e\n');
  await assert.rejects(translateFindings(cited('X1'), { A: 'X', B: 'Y' }, null, dir), /has Basis "MADE_UP"/);
});

test('translateFindings: refuses a verification file whose own "Claim:" line names a different claim than its filename', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verification-claim-mismatch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'verification-X1.md'), 'Claim: X2\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');

  const cited = JSON.stringify({
    findings: [validFinding({
      origins: ['X1'],
      peer_responses: [{ claim: 'X1', response: 'conceded' }],
      verifications: [{ claim: 'X1', verdict: 'CONFIRMED', evidence: 'e' }],
    })],
  });
  await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /is a leak, not a discovery/);
});

test('translateFindings: with --verification-dir, refuses a verification file named with a real A/B claim ID (identity leak)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-verification-leak-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: e\n');
  await fs.writeFile(path.join(dir, 'verification-A3.md'), 'a real-ID leak that should never exist\n');

  const cited = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }] })],
  });
  await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /would leak seat identity/);
});

test('translateFindings: refuses a finding id not of the form F<n>, and a duplicate finding id', async () => {
  const badId = JSON.stringify({ findings: [validFinding({ id: 'G1' })] });
  await assert.rejects(translateFindings(badId, { A: 'X', B: 'Y' }, null), /not of the form "F<n>"/);
  // An auditor that left out the key is told which entry and what was expected, never "undefined".
  const { id, ...withoutId } = validFinding();
  const noId = JSON.stringify({ findings: [withoutId] });
  await assert.rejects(translateFindings(noId, { A: 'X', B: 'Y' }, null), /^Error: findings\[0\] has no "id" \(expected "F1"\)|findings\[0\] has no "id" \(expected "F1"\)/);

  const dup = JSON.stringify({ findings: [validFinding({ id: 'F1' }), validFinding({ id: 'F1', origins: ['X9'], peer_responses: [{ claim: 'X9', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(dup, { A: 'X', B: 'Y' }, null), /duplicate finding id/);
});

test('translateFindings: refuses the same claim appearing as an origin of two different findings', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'conceded' }] }),
    ],
  });
  await assert.rejects(translateFindings(audit, { A: 'X', B: 'Y' }, null), /appears as an origin of more than one finding/);
});

test('translateFindings: refuses peer_responses claims that do not exactly match origins', async () => {
  const missing = JSON.stringify({
    findings: [validFinding({ origins: ['X3', 'Y7'], peer_responses: [{ claim: 'X3', response: 'conceded' }] })],
  });
  await assert.rejects(translateFindings(missing, { A: 'X', B: 'Y' }, null), /do not exactly match its origins/);

  const extra = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        peer_responses: [
          { claim: 'X3', response: 'conceded' },
          { claim: 'Y7', response: 'conceded' },
        ],
      }),
    ],
  });
  await assert.rejects(translateFindings(extra, { A: 'X', B: 'Y' }, null), /do not exactly match its origins/);

  const duplicate = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        peer_responses: [
          { claim: 'X3', response: 'conceded' },
          { claim: 'X3', response: 'conceded' },
        ],
      }),
    ],
  });
  await assert.rejects(translateFindings(duplicate, { A: 'X', B: 'Y' }, null), /do not exactly match its origins/);

  const duplicateSameSizeAsOrigins = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3', 'Y7'],
        peer_responses: [
          { claim: 'X3', response: 'conceded' },
          { claim: 'X3', response: 'conceded' },
          { claim: 'Y7', response: 'conceded' },
        ],
      }),
    ],
  });
  await assert.rejects(
    translateFindings(duplicateSameSizeAsOrigins, { A: 'X', B: 'Y' }, null),
    /do not exactly match its origins/
  );
});

test('translateFindings: ignores an auditor-supplied independently_discovered, derives it mechanically instead', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X5'],
        peer_responses: [{ claim: 'X5', response: 'conceded' }],
        independently_discovered: true,
      }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, null);
  assert.equal(result.findings[0].independently_discovered, false, 'single-origin finding overridden to false despite auditor claiming true');
});

test('translateFindings: refuses any of severity/basis/evidence_strength/final_state/peer response outside their documented enum', async () => {
  const cases = [
    [validFinding({ severity: 'URGENT' }), /severity "URGENT"/],
    [validFinding({ basis: 'GUESS' }), /basis "GUESS"/],
    [validFinding({ evidence_strength: 'CERTAIN' }), /evidence_strength "CERTAIN"/],
    [validFinding({ final_state: 'looks-fine' }), /final_state "looks-fine"/],
    [validFinding({ peer_responses: [{ claim: 'X3', response: 'ignored' }] }), /response "ignored"/],
  ];
  for (const [finding, pattern] of cases) {
    const audit = JSON.stringify({ findings: [finding] });
    await assert.rejects(translateFindings(audit, { A: 'X', B: 'Y' }, null), pattern);
  }
});

test('translateFindings: accepts dropped-speculative for a genuinely SPECULATIVE, single-origin, unattacked, auditor-untouched claim', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        evidence_strength: 'SPECULATIVE',
        peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
        auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null },
        final_state: 'dropped-speculative',
        evidence: ['X3 raised a plausible but unverified concern'],
      }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, null);
  assert.equal(result.findings[0].final_state, 'dropped-speculative');
});

test('translateFindings: dropped-speculative requires evidence_strength SPECULATIVE, not e.g. the default EXECUTED+REPRODUCED', async () => {
  const audit = JSON.stringify({ findings: [validFinding({ final_state: 'dropped-speculative' })] });
  await assert.rejects(
    translateFindings(audit, { A: 'X', B: 'Y' }, null),
    /"dropped-speculative" but evidence_strength "REPRODUCED"/
  );
});

test('translateFindings: dropped-speculative refuses a finding independently discovered by both seats -- that is corroboration', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({
        evidence_strength: 'SPECULATIVE',
        final_state: 'dropped-speculative',
      }),
    ],
  });
  await assert.rejects(
    translateFindings(audit, { A: 'X', B: 'Y' }, null),
    /"dropped-speculative" but was independently discovered/
  );
});

test('translateFindings: dropped-speculative refuses a finding a peer disputed -- disputed is attacked, not merely unaddressed', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        evidence_strength: 'SPECULATIVE',
        peer_responses: [{ claim: 'X3', response: 'disputed-no-counter-fact' }],
        final_state: 'dropped-speculative',
      }),
    ],
  });
  await assert.rejects(
    translateFindings(audit, { A: 'X', B: 'Y' }, null),
    /"dropped-speculative" but a peer_responses entry disputed it/
  );
});

test('translateFindings: dropped-speculative refuses when auditor_check.result is CONFIRMED or REFUTED -- the auditor already settled it', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        evidence_strength: 'SPECULATIVE',
        peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
        auditor_check: { result: 'CONFIRMED', basis: 'EXECUTED', evidence: 'the auditor ran it' },
        final_state: 'dropped-speculative',
      }),
    ],
  });
  await assert.rejects(
    translateFindings(audit, { A: 'X', B: 'Y' }, null),
    /"dropped-speculative" but auditor_check.result "CONFIRMED"/
  );
});

test('translateFindings: dropped-speculative refuses when a verifications[] entry exists at all, even a CONFIRMED verdict the auditor_check itself never saw -- dropped-speculative must mean SPECULATIVE AND untouched, not merely auditor_check-untouched', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-dropped-spec-verified-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: CONFIRMED\nBasis: EXECUTED\nEvidence: ran it, confirmed\n');

  const confirmedButDropped = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        evidence_strength: 'SPECULATIVE',
        peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
        auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null },
        final_state: 'dropped-speculative',
        verifications: [{ claim: 'X3', verdict: 'CONFIRMED' }],
      }),
    ],
  });
  await assert.rejects(
    translateFindings(confirmedButDropped, { A: 'X', B: 'Y' }, null, dir),
    /"dropped-speculative".*verification/i
  );

  // Symmetric: a REFUTED verdict is also "settled", not merely speculative-and-unaddressed.
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-dropped-spec-verified2-'));
  t.after(() => fs.rm(dir2, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir2, 'verification-X3.md'), 'Claim: X3\nVerdict: REFUTED\nBasis: EXECUTED\nEvidence: ran it, refuted\n');

  const refutedButDropped = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        evidence_strength: 'SPECULATIVE',
        peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
        auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null },
        final_state: 'dropped-speculative',
        verifications: [{ claim: 'X3', verdict: 'REFUTED' }],
      }),
    ],
  });
  await assert.rejects(
    translateFindings(refutedButDropped, { A: 'X', B: 'Y' }, null, dir2),
    /"dropped-speculative".*verification/i
  );

  // An INCONCLUSIVE verdict is still a verification that ran and reached no answer -- also not
  // an untouched claim, so it must still be refused (zero verifications is the only pass case).
  const dir3 = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-dropped-spec-verified3-'));
  t.after(() => fs.rm(dir3, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir3, 'verification-X3.md'), 'Claim: X3\nVerdict: INCONCLUSIVE\nBasis: EXECUTED\nEvidence: could not reproduce\n');

  const inconclusiveButDropped = JSON.stringify({
    findings: [
      validFinding({
        origins: ['X3'],
        evidence_strength: 'SPECULATIVE',
        peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
        auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null },
        final_state: 'dropped-speculative',
        verifications: [{ claim: 'X3', verdict: 'INCONCLUSIVE' }],
      }),
    ],
  });
  await assert.rejects(
    translateFindings(inconclusiveButDropped, { A: 'X', B: 'Y' }, null, dir3),
    /"dropped-speculative".*verification/i
  );
});

test('parseArgs: translate requires --in/--out/--mapping, rejects --from/--to/--tokens', () => {
  assert.throws(() => parseArgs(['translate']), /requires --in/);
  const ok = parseArgs(['translate', '--in', 'a.json', '--out', 'b.json', '--mapping', 'm.json']);
  assert.deepEqual(ok, { sub: 'translate', in: 'a.json', out: 'b.json', mapping: 'm.json' });
  assert.throws(
    () => parseArgs(['translate', '--in', 'a.json', '--out', 'b.json', '--mapping', 'm.json', '--from', 'A']),
    /only accepted by relabel/
  );
  assert.throws(
    () => parseArgs(['relabel', '--in', 'a', '--out', 'b', '--from', 'A', '--to', 'P', '--mapping', 'm.json']),
    /only accepted by translate/
  );
});

test('CLI translate: writes real-ID findings.json from an X/Y audit file and a flip mapping', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-translate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, 'audit.json');
  const mappingPath = path.join(dir, 'mapping.json');
  const outPath = path.join(dir, 'findings.json');
  await fs.writeFile(auditPath, JSON.stringify({ findings: [validFinding({ origins: ['X4'], peer_responses: [{ claim: 'X4', response: 'conceded' }] })] }));
  await fs.writeFile(mappingPath, JSON.stringify({ A: 'X', B: 'Y' }));

  const result = await runCli(['translate', '--in', auditPath, '--out', outPath, '--mapping', mappingPath]);
  assert.equal(result.status, 0, result.stderr.toString());
  const written = JSON.parse(await fs.readFile(outPath, 'utf8'));
  assert.deepEqual(written.findings[0].origins, ['A4']);
});

test('CLI flip: writes a JSON file with exactly one of the two mappings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-flip-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'mapping.json');
  const result = await runCli(['flip', '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const mapping = JSON.parse(await fs.readFile(out, 'utf8'));
  assert.ok((mapping.A === 'X' && mapping.B === 'Y') || (mapping.A === 'Y' && mapping.B === 'X'));
});

test('claimBlockProblems: a fully complete claim block has no problems', () => {
  const { blocks } = extractClaimBlocks('# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n');
  assert.deepEqual(claimBlockProblems(blocks.get('A1')), []);
});

test('claimBlockProblems: reports every missing/unrecognized field, not just the first (the real Phase 2 run\'s shape: no "Evidence:" label at all)', () => {
  const { blocks } = extractClaimBlocks('# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\n\nprose with no Evidence: label\n');
  const problems = claimBlockProblems(blocks.get('A1'));
  assert.deepEqual(problems, ['no non-empty "Evidence:" body']);
});

test('extractClaimBlocks: reports a bare-number malformed heading ("## 1", the exact live-run shape) rather than silently treating it as zero claims', () => {
  const { blocks, malformedHeadings, noFindingsMarker } = extractClaimBlocks(
    '# Seat A findings\n\n## 1 — bad heading\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n'
  );
  assert.equal(blocks.size, 0);
  assert.equal(malformedHeadings.length, 1);
  assert.equal(malformedHeadings[0].attempted, '1');
  assert.equal(noFindingsMarker, false);
});

test('extractClaimBlocks: reports a duplicate real claim ID heading instead of silently letting the second block overwrite the first', () => {
  const { blocks, duplicateIds } = extractClaimBlocks(
    '# Seat A findings\n\n## A1 — first version\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: first\n\n' +
      '## A1 — duplicate\nSeverity: LOW\nBasis: INFERENCE\nEvidence strength: SPECULATIVE\nSame shape elsewhere: none found\nEvidence: second\n'
  );
  assert.equal(blocks.size, 1);
  assert.equal(blocks.get('A1').evidence, 'first'); // first occurrence wins, never silently overwritten
  assert.equal(duplicateIds.length, 1);
  assert.equal(duplicateIds[0].id, 'A1');
});

test('extractClaimBlocks: recognizes the fixed "## No findings" marker, distinct from prose like "(no findings)"', () => {
  const marked = extractClaimBlocks('# Seat A findings\n\n## No findings\n');
  assert.equal(marked.noFindingsMarker, true);
  assert.equal(marked.blocks.size, 0);

  const prose = extractClaimBlocks('# Seat A findings\n\n(no findings)\n');
  assert.equal(prose.noFindingsMarker, false);
});

test('extractClaimBlocks: an ordinary non-claim-shaped prose heading ("## Checks performed") is never flagged as a malformed claim attempt', () => {
  const { malformedHeadings } = extractClaimBlocks('# Seat A findings\n\n## Checks performed\n- did a thing\n');
  assert.equal(malformedHeadings.length, 0);
});

test('extractClaimBlocks: a CRLF claim block preserves interior \\r\\n line breaks in its Evidence body verbatim, same as parseVerificationFile does for verifier files', () => {
  const crlf =
    '# Seat A findings\r\nSeverity: HIGH\r\n\r\n## A1 — bug\r\nSeverity: HIGH\r\nHarm: the customer loses data\r\nTrigger: every run with a long input\r\nBasis: EXECUTED\r\n' +
    'Evidence strength: REPRODUCED\r\nSame shape elsewhere: none found\r\nEvidence: first line\r\nsecond line\r\n\r\n## No findings\r\n';
  const { blocks } = extractClaimBlocks(crlf);
  assert.equal(blocks.get('A1').evidence, 'first line\r\nsecond line');
});

test('parseArgs: validate requires --phase1-dir and rejects every other flag', () => {
  assert.throws(() => parseArgs(['validate']), /validate requires --phase1-dir/);
  assert.throws(
    () => parseArgs(['validate', '--phase1-dir', 'd', '--in', 'x']),
    /validate accepts only --phase1-dir/
  );
  const args = parseArgs(['validate', '--phase1-dir', 'd']);
  assert.equal(args.phase1Dir, 'd');
});

test('CLI validate: exits 0 on two fully complete seat files, and nonzero listing every problem when a real-shaped claim block (no "Evidence:" label) is missing one', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## B1 — y\nSeverity: LOW\nBasis: INFERENCE\nEvidence strength: SPECULATIVE\nSame shape elsewhere: none found\nEvidence: e2\n');

  const clean = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /validate clean/);
  const withChecklist = await runCli(['validate', '--phase1-dir', dir, '--checklist', 'CHK']);
  assert.equal(withChecklist.status, 0, withChecklist.stderr);
  assert.equal(withChecklist.stdout, clean.stdout, '--checklist is accepted and changes nothing in validate');

  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — no evidence label\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\n\njust prose, the real Phase 2 run\'s exact shape\n'
  );
  const dirty = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /A-findings\.md: claim "A1" has no non-empty "Evidence:" body/);
  // Step 5 (D3): a claim without "Same shape elsewhere:" is refused.
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nEvidence: e\n');
  const noSweep = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(noSweep.status, 1);
  assert.match(noSweep.stderr, /A-findings\.md: claim "A1" has no "Same shape elsewhere:" line \(name the other places with the same shape, or write "none found" and what you searched\)/);
});

test('CLI validate: a bare-number heading ("## 1", the exact live-run shape ChatGPT reproduced) is rejected, not silently treated as zero findings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-bare-number-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## 1 — bad heading\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: something\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /looks like an attempted claim ID \("1"\) but does not match/);
});

test('CLI validate: two "## A1" headings in the same file are rejected as a duplicate claim ID, not silently collapsed', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-duplicate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — first\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e1\n\n' +
      '## A1 — duplicate\nSeverity: LOW\nBasis: INFERENCE\nEvidence strength: SPECULATIVE\nSame shape elsewhere: none found\nEvidence: e2\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /claim "A1" heading appears more than once/);
});

test('CLI validate: a "## B1" heading inside A-findings.md is rejected as the wrong seat\'s letter', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-wrong-seat-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## B1 — wrong seat letter\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /claim "B1" uses seat "B"'s letter, not this file's own seat "A"/);
});

test('CLI validate: an empty seat file with no "## No findings" marker is rejected, distinguishing "ignored the schema" from a genuine zero-findings pass', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-empty-no-marker-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /B-findings\.md: has zero recognized claim headings and no "## No findings" marker/);

  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const clean = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(clean.status, 0, clean.stderr);
});

test('CLI validate: a malformed rebuttal-section heading is rejected, instead of being silently indistinguishable from relabel\'s expected "no rebuttal heading" exit for a zero-rebuttal seat', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-bad-rebuttal-heading-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n' +
      '## Rebuttals from B of A claims\n\n### A1\nRebuttal text.\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the required "## Rebuttals \(from <letter>\) of <letter> claims" form/);

  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n' +
      '## Rebuttals (from B) of A claims\n\n### A1\nRebuttal text.\n'
  );
  const clean = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(clean.status, 0, clean.stderr);
});

test('CLI validate: a rebuttal heading naming a claim ID instead of a bare seat letter ("from B1") is rejected -- must match relabel\'s own regex exactly, not a looser pattern', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-rebuttal-claimid-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n' +
      '## Rebuttals (from B1) of A claims\n\n### A1\nRebuttal text.\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the required "## Rebuttals \(from <letter>\) of <letter> claims" form/);
});

test('CLI validate: "(from A) of B" inside A-findings.md itself is ACCEPTED -- validate deliberately does not enforce WHICH file a rebuttal heading is appended to (relabel itself is placement-agnostic), even though this shape is not the standardized placement docs now describe', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-rebuttal-selfplaced-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n' +
      '## Rebuttals (from A) of B claims\n\n### A1\nRebuttal text.\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(result.status, 0, result.stderr);
});

test('CLI validate: a rebuttal heading naming a seat rebutting its own claims ("from A) of A") is rejected -- a rebuttal always addresses the peer, never the same seat', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-rebuttal-selfsame-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n' +
      '## Rebuttals (from A) of A claims\n\n### A1\nRebuttal text.\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /names a seat rebutting its own claims/);
});

test('CLI validate: a rebuttal heading with trailing whitespace is rejected -- must match relabel\'s own raw, untrimmed regex, or a heading relabel silently ignores would pass validate clean', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-rebuttal-trailing-ws-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence: e\n\n' +
      '## Rebuttals (from B) of A claims \n\n### A1\nRebuttal text.\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the required "## Rebuttals \(from <letter>\) of <letter> claims" form/);
});

test('CLI validate: a rebuttal-shaped heading QUOTED INSIDE an Evidence fence is never flagged as malformed -- fenced text is evidence, not a real heading relabel would ever act on', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-validate-rebuttal-fenced-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    '# Seat A findings\n\n## A1 — x\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\n' +
      'Evidence:\n```text\n## Rebuttals junk\n```\n\n' +
      '## Rebuttals (from B) of A claims\n\n### A1\nRebuttal text.\n'
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(result.status, 0, result.stderr);
});

test('CLI relabel: a wrong --from that matches nothing fails loudly and writes no output, instead of silently succeeding on an unchanged file', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-wrongfrom-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inPath = path.join(dir, 'b-side.md');
  await fs.writeFile(inPath, '## B1 — peer claim\nB2 also.\n');
  const outPath = path.join(dir, 'wrong.md');

  const result = await runCli(['relabel', '--in', inPath, '--out', outPath, '--from', 'A', '--to', 'P']);
  assert.notEqual(result.status, 0, 'a --from that matches nothing must fail, not report success');
  assert.match(result.stderr, /no "A" claim IDs, seat header, or rebuttal heading/);
  await assert.rejects(fs.access(outPath), 'no output file should be written on this failure');
});

test('CLI relabel: a CRLF-terminated file relabels the seat header and rebuttal heading correctly, and stays CRLF -- \\r left on every line by splitting on bare \\n alone previously made every $-anchored regex here unreachable, silently leaving the real seat letter in peer-facing text', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-crlf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inPath = path.join(dir, 'A-findings.md');
  const crlf =
    '# Seat A findings\r\n\r\n## A1 — bug\r\nSeverity: HIGH\r\nHarm: the customer loses data\r\nTrigger: every run with a long input\r\nBasis: EXECUTED\r\n' +
    'Evidence strength: REPRODUCED\r\nSame shape elsewhere: none found\r\nEvidence: e\r\n\r\n## Rebuttals (from A) of B claims\r\n\r\n### B1\r\ntext\r\n';
  await fs.writeFile(inPath, crlf);
  const outPath = path.join(dir, 'peer-view.md');

  const result = await runCli(['relabel', '--in', inPath, '--out', outPath, '--from', 'A', '--to', 'P']);
  assert.equal(result.status, 0, result.stderr);
  const out = await fs.readFile(outPath, 'utf8');
  assert.match(out, /^# Peer findings\r\n/, 'seat header must relabel even with a trailing \\r on the line');
  assert.match(out, /## Rebuttals \(from P\) of B claims\r\n/, 'rebuttal heading must relabel even with a trailing \\r');
  assert.ok(out.includes('\r\n'), 'CRLF input must stay CRLF, never silently downgraded to LF');
  assert.ok(!/(?<!\r)\n/.test(out), 'no bare LF anywhere -- every newline must still be preceded by \\r');
});

test('CLI validate: a CRLF-terminated Phase 1 file is accepted exactly like its LF equivalent -- no false malformed-heading or missing-field problems from the trailing \\r alone', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-crlf-validate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const crlfBody =
    '# Seat A findings\r\n\r\n## A1 — bug\r\nSeverity: HIGH\r\nHarm: the customer loses data\r\nTrigger: every run with a long input\r\nBasis: EXECUTED\r\n' +
    'Evidence strength: REPRODUCED\r\nSame shape elsewhere: none found\r\nEvidence: e\r\n\r\n## Rebuttals (from A) of B claims\r\n\r\n### B1\r\ntext\r\n';
  await fs.writeFile(path.join(dir, 'A-findings.md'), crlfBody);
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\r\n\r\n## No findings\r\n');
  const result = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('CLI scan: relabeling a CRLF file to P and scanning the result finds zero real-seat-letter leaks -- this is the end-to-end symptom the CRLF regex bug actually produced on a real Windows run', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-crlf-scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const crlfBody =
    '# Seat A findings\r\n\r\n## A1 — bug\r\nSeverity: HIGH\r\nHarm: the customer loses data\r\nTrigger: every run with a long input\r\nBasis: EXECUTED\r\n' +
    'Evidence strength: REPRODUCED\r\nSame shape elsewhere: none found\r\nEvidence: e\r\n\r\n## Rebuttals (from A) of B claims\r\n\r\n### B1\r\ntext\r\n';
  const inPath = path.join(dir, 'A-findings.md');
  await fs.writeFile(inPath, crlfBody);
  const peerViewPath = path.join(dir, 'peer-view.md');
  const relabelResult = await runCli(['relabel', '--in', inPath, '--out', peerViewPath, '--from', 'A', '--to', 'P']);
  assert.equal(relabelResult.status, 0, relabelResult.stderr);
  const scanResult = await runCli(['scan', '--in', peerViewPath, '--phase1-dir', dir, '--forbid-seats', 'A']);
  assert.equal(scanResult.status, 0, `expected zero real-seat-letter leaks, got: ${scanResult.stdout}${scanResult.stderr}`);
});

test('dogfood: relabeling the shipped A-findings.md fixture produces P-labeled prose with no A-claim IDs left, and the fenced Evidence blocks are byte-identical', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-dogfood-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inPath = path.join(FIXTURE_DIR, 'A-findings.md');
  const outPath = path.join(dir, 'peer-view-for-B.md');

  const result = await runCli(['relabel', '--in', inPath, '--out', outPath, '--from', 'A', '--to', 'P']);
  assert.equal(result.status, 0, result.stderr);

  const original = await fs.readFile(inPath, 'utf8');
  const relabeled = await fs.readFile(outPath, 'utf8');

  assert.match(relabeled, /^# Peer findings/);
  assert.doesNotMatch(relabeled, /\bA\d+\b/);
  assert.match(relabeled, /## P1 —/);
  assert.match(relabeled, /## P12 —/);

  const originalFences = splitProseAndCode(original).filter((p) => p.code).map((p) => p.text);
  const relabeledFences = splitProseAndCode(relabeled).filter((p) => p.code).map((p) => p.text);
  assert.deepEqual(relabeledFences, originalFences, 'fenced Evidence blocks must be byte-identical, never relabeled');
});

test('dogfood: double-relabeling the real findings files to X/Y (Phase 3 flow) leaves no real A/B letter anywhere, headers included [slow]', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-dogfood-xy-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  for (const [srcName, ownLetter, peerLetter, ownTo, peerTo] of [
    ['A-findings.md', 'A', 'B', 'X', 'Y'],
    ['B-findings.md', 'B', 'A', 'Y', 'X'],
  ]) {
    const inPath = path.join(FIXTURE_DIR, srcName);
    const tmpPath = path.join(dir, `tmp-${srcName}`);
    const outPath = path.join(dir, `${ownTo}-findings.md`);
    let r = await runCli(['relabel', '--in', inPath, '--out', tmpPath, '--from', ownLetter, '--to', ownTo]);
    assert.equal(r.status, 0, r.stderr);
    r = await runCli(['relabel', '--in', tmpPath, '--out', outPath, '--from', peerLetter, '--to', peerTo]);
    assert.equal(r.status, 0, r.stderr);

    const out = await fs.readFile(outPath, 'utf8');
    assert.doesNotMatch(out, /\b[AB]\d+\b/);
    assert.doesNotMatch(out, /Rebuttals \(from [AB]\) of [AB] claims/);
  }
});

test('dogfood: scanning the real relabeled peer-views finds zero self-identification and stops only the bare vendor words [slow]', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-dogfood-scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // The fixtures are a real self-review of a skill like this one, so their content legitimately
  // discusses seat vocabulary and vendor filenames -- pass --target-dir pointed at the
  // checked-in fixture target (deterministic wherever this shared test file runs, unlike the
  // live skill dir it's copied into), exactly as phase-2-cross-examination.md's documented
  // invocation always passes --target-dir.
  const targetDir = path.join(FIXTURE_DIR, 'target');

  for (const [from, to, srcName, outName] of [
    ['A', 'P', 'A-findings.md', 'peer-view-for-B.md'],
    ['B', 'P', 'B-findings.md', 'peer-view-for-A.md'],
  ]) {
    const inPath = path.join(FIXTURE_DIR, srcName);
    const outPath = path.join(dir, outName);
    const relabelResult = await runCli(['relabel', '--in', inPath, '--out', outPath, '--from', from, '--to', to]);
    assert.equal(relabelResult.status, 0, relabelResult.stderr);

    // Also exercise the exact wired command phase-2-cross-examination.md now requires: the
    // known-real-claim-ID leak check, not just the vendor/model-token scan above.
    const scanResult = await runCli(['scan', '--in', outPath, '--target-dir', targetDir, '--phase1-dir', FIXTURE_DIR, '--forbid-seats', from]);
    assert.doesNotMatch(scanResult.stderr, /SELF-IDENTIFICATION/);
    // Only the reviewers' own bare vendor words stop; target file names and quoted text pass.
    const stops = [...scanResult.stderr.matchAll(/IDENTITY line (\d+) /g)].map((m) => Number(m[1]));
    assert.deepEqual(stops, outName === 'peer-view-for-B.md' ? [62, 99, 112, 125, 138, 178, 188, 223, 258, 265] : [23, 48, 78, 80, 102, 226, 243, 249, 263, 265, 270, 291], scanResult.stderr);
  }
});

async function runCli(args) {
  const r = await runStep(args);
  return { status: r.code, stdout: r.stdout, stderr: r.stderr };
}

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// Every Phase 1 claim names its same-shape places; a tail with its own line replaces the default one.
function claimBlock(id, severity = 'HIGH', tail = '') {
  const same = /Same shape elsewhere:/.test(tail) ? '' : 'Same shape elsewhere: none found\n';
  const blocker = severity === 'HIGH' || severity === 'CRITICAL' ? 'Harm: a customer loses data\nTrigger: every run with a long input\n' : '';
  return `## ${id} — t\nSeverity: ${severity}\n${blocker}Basis: EXECUTED\nEvidence strength: REPRODUCED\n${same}Evidence:\n\`\`\`\nran it\n\`\`\`\n${tail}`;
}

test('scanText: F1 -- a git target checked out on a vendor-token branch ("codex/topic") does not exempt a third-person identity mention, since exempt names come from git ls-files, never .git/refs; a tracked codex-dispatch.mjs exempts only its own name [slow]', async (t) => {
  const dir = await tempDir(t, 'f1-git-branch-');
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  git('checkout', '-q', '-b', 'codex/topic');
  await fs.writeFile(path.join(dir, 'README.md'), 'plain target\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'x');
  const leak = await scanText('The Codex reviewer found this first.', dir);
  assert.equal(leak.identityHits.length, 1, 'a branch ref under .git/ must not make "codex" target-derived');

  await fs.writeFile(path.join(dir, 'codex-dispatch.mjs'), '');
  git('add', 'codex-dispatch.mjs');
  const exempt = await scanText('The Codex reviewer found this first.', dir);
  assert.equal(exempt.identityHits.length, 1, 'a target file name does not exempt the bare word');
  assert.equal((await scanText('See codex-dispatch.mjs:1 for it.', dir)).identityHits.length, 0, 'the file name itself is exempt');
});

test('scanText: F1 -- a non-git target walk skips .git/ and node_modules/, so an installed "openai" package or a stray .git/refs/heads/claude never exempts a third-person identity mention', async (t) => {
  const dir = await tempDir(t, 'f1-walk-');
  await fs.mkdir(path.join(dir, 'node_modules', 'openai'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules', 'openai', 'index.js'), '');
  await fs.mkdir(path.join(dir, '.git', 'refs', 'heads', 'claude'), { recursive: true });
  await fs.writeFile(path.join(dir, 'app.js'), '');
  const { identityHits } = await scanText('The OpenAI reviewer flagged it.\nThe Claude reviewer agreed.', dir);
  assert.equal(identityHits.length, 2);
});

test('scanText: pair review F7 -- a target or source folder whose name holds a vendor word is cited without a stop; self-identification still stops', async (t) => {
  const base = await tempDir(t, 'f7-folder-');
  const target = path.join(base, 'claude-code-plugins');
  const source = path.join(base, 'openai-quickstart');
  await fs.mkdir(path.join(target, 'src'), { recursive: true });
  await fs.writeFile(path.join(target, 'src', 'x.py'), '');
  await fs.mkdir(source);
  const cited = await scanText('claude-code-plugins/src/x.py:3 drops the error.\nSee openai-quickstart/README.md too.', target, [], null, [], [source]);
  assert.deepEqual([cited.identityHits.length, cited.selfIdHits.length], [0, 0], JSON.stringify(cited));
  const unnamed = await scanText('See openai-quickstart/README.md too.', target);
  assert.equal(unnamed.identityHits.length, 1, 'a folder that is not a source folder exempts nothing');
  const prose = await scanText('The Claude reviewer agreed about claude-code-plugins.\nclaude-code-plugins-extra/y.py is wrong.', target);
  assert.equal(prose.identityHits.length, 2, 'the vendor word alone, or a longer name, is still scanned');
  // Another case is the same folder only where the OS folds case (Windows, macOS); on Linux it is another name.
  const upper = await scanText('CLAUDE-CODE-PLUGINS/src/x.py:3 drops the error.', target);
  assert.equal(upper.identityHits.length, process.platform === 'linux' ? 1 : 0, JSON.stringify(upper));
  const self = await scanText('As Claude, I checked claude-code-plugins/src/x.py.\nI am Claude and I found it.', target);
  assert.equal(self.selfIdHits.length, 2, JSON.stringify(self));
});

test('scanText: a vendor word in a folder name above the run folder is cited without a stop; the bare word and longer names still are', async (t) => {
  const base = await tempDir(t, 'ancestor-folder-');
  const target = path.join(base, 'claude-work', 'runs', 'target');
  const runDir = path.join(base, 'claude-work', 'runs', 'run1');
  await fs.mkdir(target, { recursive: true });
  await fs.mkdir(runDir, { recursive: true });
  const maskDirs = [runDir, path.dirname(runDir)];
  const cited = await scanText('- Note: the search walked the whole claude-work tree.', target, [], null, maskDirs, []);
  assert.equal(cited.identityHits.length, 0, JSON.stringify(cited));
  const bare = await scanText('The Claude reviewer walked claude-work.', target, [], null, maskDirs, []);
  assert.equal(bare.identityHits.length, 1, JSON.stringify(bare));
  const longer = await scanText('See claude-work-extra/y.py here.', target, [], null, maskDirs, []);
  assert.equal(longer.identityHits.length, 1, JSON.stringify(longer));
  const self = await scanText('I am Claude and I found it.', target, [], null, maskDirs, []);
  assert.equal(self.selfIdHits.length, 1, JSON.stringify(self));
  // Only folders above a run folder are hidden: one above the target alone still counts.
  const aboveTarget = path.join(base, 'claude-code', 'proj');
  await fs.mkdir(aboveTarget, { recursive: true });
  const seat = await scanText('This is the claude-code seat.', aboveTarget, [], null, [], []);
  assert.equal(seat.identityHits.length, 1, JSON.stringify(seat));
  // A source folder is passed in maskDirs too (collectScanHits): folders above it still count.
  const viaSource = await scanText('This is the claude-code seat.', target, [], null, [aboveTarget, ...maskDirs], [aboveTarget]);
  assert.equal(viaSource.identityHits.length, 1, JSON.stringify(viaSource));
});

test('scanText: F2 -- vendor tokens match on word boundaries, so "affable", "octopus", and "fables" are not identity hits, while "Codex", "Claude\'s", "codex-dispatch.mjs", and "gpt-5" mentions still are', async () => {
  const neg = await scanText('The author is affable.\nAn octopus appeared.\nOld fables apply.', undefined);
  assert.equal(neg.identityHits.length + neg.selfIdHits.length + neg.otherHits.length, 0);
  const pos = await scanText(
    'The Codex reviewer ran.\nClaude\'s pass agreed.\nSee codex-dispatch.mjs here.\nThe gpt-5 output said so.',
    undefined
  );
  assert.equal(pos.identityHits.length, 4);
});

test('scanText: F2 -- a --tokens entry matches on word boundaries too, and a target whose own SKILL.md only says "affable" does not exempt a real "Fable" mention', async (t) => {
  const dir = await tempDir(t, 'f2-target-');
  await fs.writeFile(path.join(dir, 'SKILL.md'), 'This skill is affable.\n');
  const { identityHits } = await scanText('The Fable reviewer found it.\nThe mysolar panel.', dir, ['sol']);
  assert.equal(identityHits.length, 1);
  assert.match(identityHits[0].text, /Fable reviewer/);
});

const F3_BLOCK = [
  '# Seat A findings',
  '',
  '## A1 — t',
  'Severity: HIGH',
  'Basis: EXECUTED',
  'Evidence strength: REPRODUCED',
  'Evidence:',
  '```',
  '$ node x.js',
  'boom',
  '```',
  'Commentary prose after the fence.',
  'Suggested fix: add a null check in x.js parse().',
  '',
].join('\n');

test('extractClaimBlocks: F3 -- evidence stops at the Evidence fence\'s closing line, so commentary and a trailing "Suggested fix:" line never enter evidence; the fix line is captured as suggestedFix', () => {
  const { blocks } = extractClaimBlocks(F3_BLOCK);
  assert.equal(blocks.get('A1').evidence, '$ node x.js\nboom');
  assert.equal(blocks.get('A1').suggestedFix, 'add a null check in x.js parse().');
});

test('extractClaimBlocks: F3 -- unfenced evidence also stops at a "Suggested fix:" line instead of swallowing it', () => {
  const { blocks } = extractClaimBlocks(
    '## A1 — t\nSeverity: LOW\nBasis: INFERENCE\nEvidence strength: PLAUSIBLE\nSame shape elsewhere: none found\nEvidence: x.js:4 returns null\nSuggested fix: guard it\n'
  );
  assert.equal(blocks.get('A1').evidence, 'x.js:4 returns null');
  assert.equal(blocks.get('A1').suggestedFix, 'guard it');
});

test('extractClaimBlocks: F4 -- two back-to-back Evidence fences contribute only their contents, never the first fence\'s closer or the second\'s opener; parseFenceLines marks delimiter lines with isOpen/isClose', () => {
  const text = '## A2 — t\nSeverity: LOW\nBasis: EXECUTED\nEvidence strength: SUPPORTED\nEvidence:\n```\na.js:1 one\n```\n```\nb.js:2 two\n```\n';
  assert.equal(extractClaimBlocks(text).blocks.get('A2').evidence, 'a.js:1 one\nb.js:2 two');
  const flags = parseFenceLines(text).lines.map((l) => [l.isOpen, l.isClose]);
  assert.deepEqual(flags.slice(5, 11), [[true, false], [false, false], [false, true], [true, false], [false, false], [false, true]]);
  const spaced = '## A3 — t\nEvidence:\n```\na\n```\n\n~~~\nb\n```\n~~~\nprose after\n';
  assert.equal(extractClaimBlocks(spaced).blocks.get('A3').evidence, 'a\n\nb\n```', 'a blank-separated fence stays in the group; a ``` inside ~~~ is content');
});

test('translateFindings: F3/F14 -- with --phase1-dir, a post-fence "Suggested fix:" line is derived into suggested_fix ("<origin>: <text>", one per origin that has one) and never into evidence', async (t) => {
  const dir = await tempDir(t, 'f3-translate-');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `${F3_BLOCK}\n${claimBlock('A2')}`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const audit = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['X2'], peer_responses: [{ claim: 'X2', response: 'conceded' }] }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].evidence, ['$ node x.js\nboom']);
  assert.deepEqual(result.findings[0].suggested_fix, ['A1: add a null check in x.js parse().']);
  assert.deepEqual(result.findings[1].suggested_fix, []);
});

test('extractClaimBlocks: a "Trigger:" line before Evidence and a "Same shape elsewhere:" line (own line or mid-line, outside a fence) are captured without moving the evidence boundary', () => {
  const fenced = [
    '## A1 — t', 'Severity: HIGH', 'Basis: EXECUTED', 'Evidence strength: REPRODUCED', 'Trigger: a gateway that pages past 1000 rows; rare',
    'Evidence:', '```', '$ node x.js', 'Same shape elsewhere: inside the fence is output', '```',
    'Suggested fix: guard it', 'Same shape elsewhere: y.js:40, z.js:7', '',
  ].join('\n');
  const a1 = extractClaimBlocks(fenced).blocks.get('A1');
  assert.equal(a1.trigger, 'a gateway that pages past 1000 rows; rare');
  assert.equal(a1.sameShape, 'y.js:40, z.js:7', 'a fenced line is evidence, never the sweep line');
  assert.equal(a1.evidence, '$ node x.js\nSame shape elsewhere: inside the fence is output');
  assert.equal(a1.suggestedFix, 'guard it');
  const midLine = extractClaimBlocks('## A2 — t\nSeverity: LOW\nBasis: INFERENCE\nEvidence strength: PLAUSIBLE\nEvidence: x.js:4 returns null\nImpact: data loss. Same shape elsewhere: w.js:9\n').blocks.get('A2');
  assert.equal(midLine.sameShape, 'w.js:9');
  assert.equal(midLine.evidence, 'x.js:4 returns null\nImpact: data loss. Same shape elsewhere: w.js:9', 'unfenced evidence keeps its old end');
  assert.equal(midLine.trigger, null);
  const old = extractClaimBlocks(claimBlock('A3', 'MEDIUM')).blocks.get('A3');
  assert.equal(old.trigger, null);
  assert.equal(old.sameShape, 'none found', 'the claimBlock helper writes the line every claim now needs');
});

test('translateFindings: trigger and same_shape come from the origins\' Phase 1 lines ("<origin>: <text>"), are left out when no origin has one, and an auditor-written copy is not kept', async (t) => {
  const dir = await tempDir(t, 'trigger-translate-');
  const withLines = claimBlock('A1', 'HIGH', 'Same shape elsewhere: none found (searched parse*)\n').replace('Trigger: every run with a long input', 'Trigger: every run with an empty list');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `${withLines}\n${claimBlock('A2', 'MEDIUM')}`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), `${claimBlock('B1', 'MEDIUM', 'Same shape elsewhere: b.js:3\n')}`);
  const audit = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X1', 'Y1'], peer_responses: [{ claim: 'X1', response: 'conceded' }, { claim: 'Y1', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['X2'], peer_responses: [{ claim: 'X2', response: 'conceded' }], trigger: ['made up by the auditor'], same_shape: ['also made up'] }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].trigger, ['A1: every run with an empty list']);
  assert.deepEqual(result.findings[0].same_shape, ['A1: none found (searched parse*)', 'B1: b.js:3']);
  assert.equal('trigger' in result.findings[1], false);
  assert.deepEqual(result.findings[1].same_shape, ['A2: none found'], 'the seat line, never the auditor copy');
});

test('field run: an optional "Pre-existing:" line is read as yes, no or unknown, copied per origin, and an auditor copy or another word is not kept', async (t) => {
  const block = (id, word) => claimBlock(id).replace('Evidence:\n', `Pre-existing: ${word}\nEvidence:\n`);
  assert.equal(extractClaimBlocks(block('A1', 'Yes (the loop predates the change)')).blocks.get('A1').preExisting, 'yes');
  assert.equal(extractClaimBlocks(block('A1', 'maybe')).blocks.get('A1').preExisting, null, 'only yes, no or unknown');
  assert.equal(extractClaimBlocks(claimBlock('A1')).blocks.get('A1').preExisting, null, 'an older claim without the line');
  const dir = await tempDir(t, 'pre-existing-translate-');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `${block('A1', 'yes')}\n${claimBlock('A2')}`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), block('B1', 'no'));
  const audit = JSON.stringify({
    findings: [
      validFinding({ id: 'F1', origins: ['X1', 'Y1'], peer_responses: [{ claim: 'X1', response: 'conceded' }, { claim: 'Y1', response: 'conceded' }] }),
      validFinding({ id: 'F2', origins: ['X2'], peer_responses: [{ claim: 'X2', response: 'conceded' }], pre_existing: ['made up by the auditor'] }),
    ],
  });
  const result = await translateFindings(audit, { A: 'X', B: 'Y' }, dir);
  assert.deepEqual(result.findings[0].pre_existing, ['A1: yes', 'B1: no']);
  assert.equal('pre_existing' in result.findings[1], false, 'the seat line, never the auditor copy');
});

test('CLI validate: refuses a HIGH or CRITICAL claim with no "Harm:" line or no real "Trigger:", not one with both or a MEDIUM without them', async (t) => {
  const dir = await tempDir(t, 'validate-blocker-');
  const bare = (id, sev) => claimBlock(id, sev).replace(/Harm: .*\nTrigger: .*\n/, '');
  const trig = (id, sev, line) => claimBlock(id, sev).replace(/Trigger: .*\n/, line);
  const noHarm = claimBlock('A4', 'HIGH').replace(/Harm: .*\n/, '');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `# Seat A findings\n\n${bare('A1', 'HIGH')}\n${claimBlock('A2', 'CRITICAL')}\n${claimBlock('A3', 'MEDIUM')}\n${noHarm}\n${trig('A5', 'HIGH', 'Trigger: unknown\n')}\n${bare('A6', 'MEDIUM')}\n`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), `# Seat B findings\n\n${bare('B1', 'CRITICAL')}\n`);
  const r = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(r.status, 1, r.stdout);
  const problems = r.stderr.split('\n').filter((l) => /is (HIGH|CRITICAL) with/.test(l)).map((l) => /claim "(\w+)" is (\w+) with (.*?) \(/.exec(l).slice(1).join('|'));
  assert.deepEqual(problems, ['A1|HIGH|no "Harm:" line','A1|HIGH|no "Trigger:" line', 'A4|HIGH|no "Harm:" line', 'A5|HIGH|a "Trigger:" of "unknown"', 'B1|CRITICAL|no "Harm:" line', 'B1|CRITICAL|no "Trigger:" line']);
  const clean = await tempDir(t, 'validate-blocker-ok-');
  await fs.writeFile(path.join(clean, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n${claimBlock('A2', 'CRITICAL')}\n${bare('A3', 'MEDIUM')}\n`);
  await fs.writeFile(path.join(clean, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  const ok = await runCli(['validate', '--phase1-dir', clean]);
  assert.equal(ok.status, 0, ok.stderr);
});

test('seatClaimProblems: the seat format check refuses a blocker without a harm and a trigger, so the seat gets its one rewrite', async () => {
  const withBoth = claimBlock('A1', 'HIGH');
  const noHarm = withBoth.replace(/Harm: .*\n/, '');
  const noTrigger = withBoth.replace(/Trigger: .*\n/, '');
  const got = await seatClaimProblems({ A: `# Seat A findings\n\n${noHarm}\n${claimBlock('A2', 'CRITICAL').replace(/Trigger: .*\n/, 'Trigger: unknown\n')}\n${noTrigger.replace('A1', 'A3')}` });
  assert.equal(got.A.filter((p) => /is (HIGH|CRITICAL) with/.test(p)).length, 3, got.A.join('\n'));
  assert.deepEqual((await seatClaimProblems({ A: `# Seat A findings\n\n${withBoth}` })).A, []);
});

test('relabelText: F5 -- only real claim IDs (## / ### headings and Claim: lines) are rewritten; product names A100/B200 and an A10 with no claim heading stay untouched', () => {
  const text = '# Seat A findings\n\n## A1 — t\nRan on A100 and B200 GPUs; A10 is a cell ref; see A1.\n### A2\nClaim: A3\n';
  const out = relabelText(text, 'A', 'X');
  assert.match(out, /^## X1 — t$/m);
  assert.match(out, /Ran on A100 and B200 GPUs; A10 is a cell ref; see X1\./);
  assert.match(out, /^### X2$/m);
  assert.match(out, /^Claim: X3$/m);
  assert.deepEqual([...realClaimIds(text, 'A')].sort(), ['A1', 'A2', 'A3']);
});

test('CLI relabel: F5 -- a Phase 3 second pass with --phase1-dir rewrites a prose cross-reference to a real peer claim (B5) but leaves B200 alone; without --phase1-dir nothing real matches and the zero-target exit fires', async (t) => {
  const dir = await tempDir(t, 'f5-cli-');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1', 'HIGH', 'Same root cause as B5, seen on B200 hardware.\n')}`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B5')}`);
  const pass1 = path.join(dir, 'tmp-A.md');
  let r = await runCli(['relabel', '--in', path.join(dir, 'A-findings.md'), '--out', pass1, '--from', 'A', '--to', 'X']);
  assert.equal(r.status, 0, r.stderr);
  const out = path.join(dir, 'out', 'X-findings.md');
  r = await runCli(['relabel', '--in', pass1, '--out', out, '--from', 'B', '--to', 'Y']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no "B" claim IDs/);
  r = await runCli(['relabel', '--in', pass1, '--out', out, '--from', 'B', '--to', 'Y', '--phase1-dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(await fs.readFile(out, 'utf8'), /Same root cause as Y5, seen on B200 hardware\./);
});

test('dogfood: F5 -- a full double relabel of a real run\'s Phase 1 files (rebuttal sections included) leaves zero real A/B claim IDs anywhere and leaves A100/B200-shaped non-claim tokens alone [slow]', async (t) => {
  // Stored as *-findings.fixture.md (the skill's .gitignore drops *-findings.md); copied to real names.
  const src = path.join(FIXTURE_DIR, 'real-run-rebuttals');
  const dir = await tempDir(t, 'f5-real-run-');
  const real = path.join(dir, 'phase1');
  await fs.mkdir(real);
  const texts = {};
  for (const seat of ['A', 'B']) {
    texts[seat] = await fs.readFile(path.join(src, `${seat}-findings.fixture.md`), 'utf8');
    await fs.writeFile(path.join(real, `${seat}-findings.md`), texts[seat]);
  }
  const realIds = new Set([...realClaimIds(texts.A, 'A'), ...realClaimIds(texts.B, 'B')]);
  assert.ok(realIds.size >= 50, `expected the real run's ~50 claim IDs, got ${realIds.size}`);
  for (const [own, peer, ownTo, peerTo] of [['A', 'B', 'X', 'Y'], ['B', 'A', 'Y', 'X']]) {
    const inPath = path.join(dir, `${own}-in.md`);
    await fs.writeFile(inPath, `${texts[own]}\nBenchmarked on A100 and B200; also A99 (not a claim).\n`);
    const tmp = path.join(dir, `tmp-${own}.md`);
    const outPath = path.join(dir, `${ownTo}-findings.md`);
    let r = await runCli(['relabel', '--in', inPath, '--out', tmp, '--from', own, '--to', ownTo]);
    assert.equal(r.status, 0, r.stderr);
    r = await runCli(['relabel', '--in', tmp, '--out', outPath, '--from', peer, '--to', peerTo, '--phase1-dir', real]);
    assert.equal(r.status, 0, r.stderr);
    const out = await fs.readFile(outPath, 'utf8');
    const survivors = [...realIds].filter((id) => new RegExp(`\\b${id}\\b`).test(out));
    assert.deepEqual(survivors, [], `real claim IDs survived in ${ownTo}-findings.md`);
    assert.match(out, /Benchmarked on A100 and B200; also A99 \(not a claim\)\./);
    assert.match(out, /^## Rebuttals \(from [XY]\) of [XY] claims$/m);
    assert.deepEqual(await scanForKnownClaimIdLeaks(out, real, ['A', 'B']), []);
  }
});

test('translateFindings: F5 -- prose fields (summary, recommended_fix, title, priority, suggested_fix) are copied verbatim, so a literal X75/X11 that is not an origin of this run stays byte-identical instead of becoming a fake A75; basis_from is still ID-translated', async () => {
  const audit = JSON.stringify({
    findings: [
      validFinding({
        title: 'X75 forwarding crash',
        summary: 'X11 forwarding breaks',
        recommended_fix: 'guard X11 in x.js',
        priority: 'high',
        suggested_fix: ['Y99-style guard'],
        basis_from: 'Y7',
      }),
    ],
  });
  const [f] = (await translateFindings(audit, { A: 'X', B: 'Y' }, null)).findings;
  assert.equal(f.title, 'X75 forwarding crash');
  assert.equal(f.summary, 'X11 forwarding breaks');
  assert.equal(f.recommended_fix, 'guard X11 in x.js');
  assert.deepEqual(f.suggested_fix, ['Y99-style guard']);
  assert.deepEqual(f.origins, ['A3', 'B7']);
  assert.equal(f.basis_from, 'B7');
});

test('translateFindings: F5 -- refuses when a prose field names one of this run\'s anonymous origin IDs (X3) or a Phase 2 P<n> label, since prose is never ID-rewritten; evidence and auditor_check.evidence stay exempt', async () => {
  const map = { A: 'X', B: 'Y' };
  const one = (overrides) => JSON.stringify({ findings: [validFinding(overrides)] });
  await assert.rejects(translateFindings(one({ summary: 'X3 and Y7 agree' }), map, null), /prose field "findings\.0\.summary" contains "X3"/);
  await assert.rejects(translateFindings(one({ title: 'see P12' }), map, null), /contains "P12", a Phase 2 peer label/);
  await assert.rejects(translateFindings(one({ notes: 'Y7 is right' }), map, null), /findings\.0\.notes/);
  const ok = await translateFindings(
    one({ auditor_check: { result: 'CONFIRMED', basis: 'EXECUTED', evidence: 'ran the X3 repro' } }),
    map,
    null
  );
  assert.equal(ok.findings[0].auditor_check.evidence, 'ran the X3 repro');
});

test('CLI scan: F6 -- --phase2-dir hard-stops on a surviving Phase 2 label ("identified in P12" inside an Evidence fence) when P12 is a peer-view claim, and ignores a P number no peer-view ever carried', async (t) => {
  const dir = await tempDir(t, 'f6-scan-');
  const p2 = path.join(dir, 'phase2');
  await fs.mkdir(p2);
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P12 — x\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## P3 — y\n');
  const leak = path.join(dir, 'X-findings.md');
  await fs.writeFile(leak, '# Seat X findings\n\n## X1 — t\nEvidence:\n```\nas identified in P12, x.js:4 guards it\n```\n');
  let r = await runCli(['scan', '--in', leak, '--phase2-dir', p2]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /PEER-LABEL LEAK line 6 \(Phase 2 "P12"/);
  const clean = path.join(dir, 'Y-findings.md');
  await fs.writeFile(clean, '# Seat Y findings\n\n## Y1 — t\nEvidence:\n```\nP99 is a part number\n```\n');
  r = await runCli(['scan', '--in', clean, '--phase2-dir', p2]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(scanForPeerLabelLeaks('P12 and P3 and P4', new Set(['P12', 'P3'])).map((h) => h.id), ['P12', 'P3']);
  assert.deepEqual([...peerViewClaimIds('## P1 — a\n```\n## P9\n```\n')], ['P1']);
});

test('CLI validate: F7 -- a "## P71" or duplicate "## A1" entry heading inside "## Rebuttals (from B) of A claims" is reported against seat B (the rebutting seat that wrote it), not the file owner, and "### A1" entries validate clean', async (t) => {
  const dir = await tempDir(t, 'f7-validate-');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  for (const entryHeading of ['## P71', '## A1']) {
    await fs.writeFile(
      path.join(dir, 'A-findings.md'),
      `# Seat A findings\n\n${claimBlock('A1')}\n## Rebuttals (from B) of A claims\n\n${entryHeading}\nClaim: A1\nAction: CONCEDE\n`
    );
    const r = await runCli(['validate', '--phase1-dir', dir]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`heading "${entryHeading}" sits inside "## Rebuttals \\(from B\\) of A claims"`));
    assert.match(r.stderr, /return this section to seat B \(the rebutting seat that wrote it\), not to seat A/);
    assert.match(r.stderr, /return to: seat B/);
    assert.doesNotMatch(r.stderr, /return to: seat A/);
  }
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    `# Seat A findings\n\n${claimBlock('A1')}\n## Rebuttals (from B) of A claims\n\n### A1\nClaim: A1\nAction: CONCEDE\n`
  );
  const ok = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(ok.status, 0, ok.stderr);
});

async function f8Setup(t) {
  const dir = await tempDir(t, 'f8-append-');
  const aText = `# Seat A findings\n\n${claimBlock('A1')}\n${claimBlock('A2')}`;
  await fs.writeFile(path.join(dir, 'A-findings.md'), aText);
  await fs.writeFile(path.join(dir, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1')}`);
  const peerView = path.join(dir, 'peer-view-for-B.md');
  await fs.writeFile(peerView, relabelText(aText, 'A', 'P'));
  return { dir, aText, peerView, onto: path.join(dir, 'A-findings.md') };
}

const F8_GOOD_RAW =
  '## P1 — t\nClaim: P1\nAction: CONCEDE\nEvidence:\n```\nok\n```\n\n## P2\nClaim: P2\nAction: DISPUTE\nCounter-fact: see P1 above\n';

test('CLI append-rebuttals: F8 -- normalizes "## P<n>" entry headings to "###", relabels P to the peer letter, appends a blank line + the exact rebuttal heading + the entries, and the result validates clean', async (t) => {
  const { dir, aText, peerView, onto } = await f8Setup(t);
  const raw = path.join(dir, 'raw.md');
  await fs.writeFile(raw, F8_GOOD_RAW);
  const r = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView]);
  assert.equal(r.status, 0, r.stderr);
  const out = await fs.readFile(onto, 'utf8');
  assert.ok(out.startsWith(aText), 'the original findings are kept byte-identical');
  assert.equal(
    out.slice(aText.length),
    '\n## Rebuttals (from B) of A claims\n\n### A1 — t\nClaim: A1\nAction: CONCEDE\nEvidence:\n```\nok\n```\n\n### A2\nClaim: A2\nAction: DISPUTE\nCounter-fact: see A1 above\n'
  );
  assert.equal((await runCli(['validate', '--phase1-dir', dir])).status, 0);
  const again = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView]);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already contains "## Rebuttals \(from B\) of A claims"/);
});

test('CLI append-rebuttals: an adversarial-mode "Tried:" line after Action is kept and the result validates clean', async (t) => {
  const { dir, peerView, onto } = await f8Setup(t);
  const raw = path.join(dir, 'raw.md');
  await fs.writeFile(raw, '### P1\nClaim: P1\nAction: CONCEDE\nTried: fed it an empty list; it still fails\nEvidence:\n```\nWeb fact not re-checked\n```\n\n### P2\nClaim: P2\nAction: DISPUTE\nTried: ran it twice, both passed\nCounter-fact: x\n');
  const r = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(await fs.readFile(onto, 'utf8'), /\nAction: CONCEDE\nTried: fed it an empty list; it still fails\n/);
  assert.equal((await runCli(['validate', '--phase1-dir', dir])).status, 0);
});

test('CLI append-rebuttals: F8 -- refuses, leaving --onto byte-identical, on a coverage gap, a duplicate entry, a missing Action line, a fenced P token naming a peer-view claim, or an --onto that is not the peer\'s file [slow]', async (t) => {
  const { dir, aText, peerView, onto } = await f8Setup(t);
  const cases = [
    ['## P1\nClaim: P1\nAction: CONCEDE\n', /no rebuttal entry for peer-view claim\(s\) \[P2\]/],
    ['### P1\nClaim: P1\nAction: CONCEDE\n### P1\nClaim: P1\nAction: DISPUTE\n### P2\nClaim: P2\nAction: CONCEDE\n', /claim "P1" has 2 entries/],
    ['### P1\nClaim: P1\nAction: CONCEDE\n### P2\nClaim: P2\n', /entry "P2" has no "Action: CONCEDE" or "Action: DISPUTE" line/],
    ['### P1\nClaim: P1\nAction: CONCEDE\nEvidence:\n```\nsee P2\n```\n### P2\nClaim: P2\nAction: CONCEDE\n', /"P2" inside a fence names a peer-view claim/],
    ['### P1\nClaim: P1\nAction: CONCEDE, matches `P2`\n### P2\nClaim: P2\nAction: CONCEDE\n', /"P2" inside inline code names a peer-view claim/],
  ];
  const raw = path.join(dir, 'raw.md');
  for (const [text, expected] of cases) {
    await fs.writeFile(raw, text);
    const r = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView]);
    assert.equal(r.status, 1, `expected refusal for:\n${text}`);
    assert.match(r.stderr, expected);
    assert.equal(await fs.readFile(onto, 'utf8'), aText, '--onto must be unchanged on refusal');
  }
  await fs.writeFile(raw, F8_GOOD_RAW);
  const wrong = await runCli(['append-rebuttals', '--in', raw, '--onto', path.join(dir, 'B-findings.md'), '--rebutter', 'B', '--peer-view', peerView]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /--onto must be the peer's Phase 1 file "A-findings\.md"/);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['A-findings.md', 'B-findings.md', 'peer-view-for-B.md', 'raw.md'], 'no temp file is left behind');
});

test('CLI append-rebuttals: a "# Title" or non-rebuttal "##" heading, even before a well-formed claim block, is refused and --onto stays byte-identical', async (t) => {
  const { dir, aText, peerView, onto } = await f8Setup(t);
  const raw = path.join(dir, 'raw.md');
  const entries = '### P1\nClaim: P1\nAction: CONCEDE\n\n### P2\nClaim: P2\nAction: CONCEDE\n';
  const forged = '\n## A9 — injected\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```text\nran it\n```\n';
  for (const heading of ['## Notes', '# Title']) {
    await fs.writeFile(raw, `${entries}\n${heading}\n${forged}`);
    const r = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView]);
    assert.equal(r.status, 1, `expected refusal for ${heading}`);
    assert.ok(r.stderr.includes(`found heading "${heading}"`), r.stderr);
    assert.equal(await fs.readFile(onto, 'utf8'), aText, '--onto must be unchanged on refusal');
  }
});

test('CLI append-rebuttals: F8 -- on a real run\'s raw rebuttal files, seat A\'s 17 rebuttals are refused while B1\'s Evidence fence quotes real claim ID A1, then append onto B-findings.md and validate clean once B redacts it, and seat B\'s are refused for the real fenced "identified in P12" leak that run had to hand-redact', async (t) => {
  const real = path.join(FIXTURE_DIR, 'real-run-append');
  const dir = await tempDir(t, 'f8-real-run-');
  for (const seat of ['A', 'B']) {
    await fs.copyFile(path.join(real, `${seat}-findings.fixture.md`), path.join(dir, `${seat}-findings.md`));
  }
  const aBefore = await fs.readFile(path.join(dir, 'A-findings.md'), 'utf8');
  const appendA = () => runCli(['append-rebuttals', '--in', path.join(real, 'A-rebuttals-raw.md'), '--onto', path.join(dir, 'B-findings.md'),
    '--rebutter', 'A', '--peer-view', path.join(real, 'peer-view-for-A.md')]);
  // That run's B1 Evidence fence quotes the real claim ID A1, which validate refuses until B redacts it.
  let r = await appendA();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /B-findings\.md:14: claim ID "A1" inside a fence .*return to seat B/);
  const bFile = path.join(dir, 'B-findings.md');
  const bRedacted = (await fs.readFile(bFile, 'utf8')).replace('"A1 follows P12" after translating X1 to A1', '"<id> follows P12" after translating X1 to <id>');
  await fs.writeFile(bFile, bRedacted);
  r = await appendA();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /appended 17 rebuttal\(s\) from A/);
  const bOut = await fs.readFile(path.join(dir, 'B-findings.md'), 'utf8');
  assert.match(bOut, /^## Rebuttals \(from A\) of B claims$/m);
  assert.match(bOut, /^### B17\b/m);
  r = await runCli(['append-rebuttals', '--in', path.join(real, 'B-rebuttals-raw.md'), '--onto', path.join(dir, 'A-findings.md'),
    '--rebutter', 'B', '--peer-view', path.join(real, 'peer-view-for-B.md')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--in:58: "P12" inside a fence names a peer-view claim/);
  assert.equal(await fs.readFile(path.join(dir, 'A-findings.md'), 'utf8'), aBefore);
});

async function f31Setup(t) {
  const root = await tempDir(t, 'f31-audit-prep-');
  const p1 = path.join(root, 'phase1');
  const mapDir = path.join(root, 'phase3');
  const target = path.join(root, 'target');
  for (const d of [p1, mapDir, target]) await fs.mkdir(d);
  await fs.writeFile(
    path.join(p1, 'A-findings.md'),
    `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n${claimBlock('A2', 'CRITICAL')}\n${claimBlock('A3', 'LOW', 'Related to B1.\n')}\n` +
      '## Rebuttals (from B) of A claims\n\n### A1\nClaim: A1\nAction: CONCEDE\n\n### A2\nClaim: A2\nAction: DISPUTE\nCounter-fact: x.js:9 guards it\n'
  );
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}`);
  const mapping = path.join(mapDir, 'mapping.json');
  await fs.writeFile(mapping, '{"A":"Y","B":"X"}\n');
  // An exchange that ran: Phase 1 rebuttal sections are only accepted with a Phase 2 folder.
  const p2Ran = path.join(root, 'phase2-ran');
  await fs.mkdir(p2Ran);
  for (const name of ['peer-view-for-A.md', 'peer-view-for-B.md']) await fs.writeFile(path.join(p2Ran, name), '# Peer findings\n');
  return { root, p1, mapDir, target, mapping, p2Ran };
}

test('CLI audit-prep: F31/F30 -- writes exactly <label>-findings.md for both seats from the flip mapping (zero-rebuttal second pass included) with no real A/B claim ID left, and prints a one-line falsificationBreakdown', async (t) => {
  const { root, p1, mapDir, target, mapping, p2Ran } = await f31Setup(t);
  const outDir = path.join(root, 'audit-input');
  const r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await fs.readdir(outDir)).sort(), ['X-findings.md', 'Y-findings.md']);
  const y = await fs.readFile(path.join(outDir, 'Y-findings.md'), 'utf8');
  const x = await fs.readFile(path.join(outDir, 'X-findings.md'), 'utf8');
  assert.match(y, /^# Seat Y findings$/m);
  assert.match(y, /^## Rebuttals \(from X\) of Y claims$/m);
  assert.match(y, /Related to X1\./);
  assert.match(x, /^## X1 — t$/m);
  for (const text of [x, y]) assert.doesNotMatch(text, /\b[AB]\d+\b/);
  const line = r.stdout.split('\n').find((l) => l.includes('falsificationBreakdown'));
  assert.deepEqual(JSON.parse(line), { falsificationBreakdown: { high_or_critical: 3, disputed: 1, conceded: 1, unaddressed: 1, disputed_ids: ['Y2'] } });
  assert.deepEqual((await fs.readdir(p1)).sort(), ['A-findings.md', 'B-findings.md'], 'no temp file in --phase1-dir');
  assert.deepEqual(await fs.readdir(mapDir), ['mapping.json'], 'no temp file next to the mapping');
});

test('Linux round: audit-prep writes a run-folder path a seat pasted as <run-dir>, in any letter case or separator', async (t) => {
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  // Another case is the same folder only where the OS folds case; on Linux the exact spelling is pasted.
  const spelled = process.platform === 'linux' ? root : root.toLowerCase();
  const pasted = `refused (${spelled}${path.sep}phase1${path.sep}x) and ${root.split(path.sep).join('/')}/run.json`;
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'HIGH', `${pasted}\n`)}`);
  const outDir = path.join(path.dirname(root), `${path.basename(root)}-audit-input`);
  t.after(() => fs.rm(outDir, { recursive: true, force: true }));
  const r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /X-findings\.md: 2 run-folder path\(s\) written as <run-dir>/);
  const x = await fs.readFile(path.join(outDir, 'X-findings.md'), 'utf8');
  assert.match(x, /refused \(<run-dir>[\\/]phase1[\\/]x\) and <run-dir>\/run\.json/);
  assert.match(await fs.readFile(path.join(p1, 'B-findings.md'), 'utf8'), /refused \(/, 'the seat file keeps its text');
  // Closing round 3: a spelling the rewrite cannot read (~) blocks, and nothing reaches the auditor.
  const rel = path.relative(os.homedir(), root);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'HIGH', `see ~/${rel.split(path.sep).join('/')}/run.json\n`)}`);
    const outDir2 = `${outDir}-2`;
    t.after(() => fs.rm(outDir2, { recursive: true, force: true }));
    const blocked = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir2, '--target-dir', target, '--phase2-dir', p2Ran]);
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stderr, /X-findings\.md: RUN-FOLDER PATH still named/);
    await assert.rejects(fs.access(path.join(outDir2, 'X-findings.md')));
  }
});

// Plan step 1(f) / R3, R5: a probes seat's copy path (the worktreePath in its result.json) is scrubbed from quoted lines to the repo-relative name.
test('probes copy: audit-prep writes a quoted line holding the seat\'s copy path as the repo-relative name, and the seat file keeps its text', async (t) => {
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  const copy = path.join(`${root}-worktrees`, 'B');
  await fs.mkdir(path.join(p1, 'B'), { recursive: true });
  await fs.writeFile(path.join(p1, 'B', 'result.json'), JSON.stringify({ status: 'completed', worktreePath: copy, threadId: 'tB' }));
  const quoted = `${path.join(copy, 'src', 'x.js')}:3 threw in the probe\n`;
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'HIGH', quoted)}`);
  const outDir = path.join(path.dirname(root), `${path.basename(root)}-audit-input`);
  t.after(() => fs.rm(outDir, { recursive: true, force: true }));
  const r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran]);
  assert.equal(r.status, 0, r.stderr);
  const x = await fs.readFile(path.join(outDir, 'X-findings.md'), 'utf8');
  assert.equal(x.toLowerCase().includes('-worktrees'), false, 'the copy path does not reach the auditor');
  assert.match(x, /src[\\/]x\.js:3 threw in the probe/, 'the repo-relative name stays');
  assert.match(await fs.readFile(path.join(p1, 'B-findings.md'), 'utf8'), /-worktrees/, 'the seat file keeps its text');
});

test('closing round 3: audit-prep retries a rename Windows briefly refuses, and a rename that keeps failing leaves no staging folder', async (t) => {
  const { runAuditPrep, parseArgs } = await import('../blind-relabel.mjs');
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  const outDir = path.join(root, 'audit-input');
  let calls = 0;
  const flaky = async (from, to) => { calls += 1; if (calls < 3) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return fs.rename(from, to); };
  await runAuditPrep(parseArgs(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran]), { renameFn: flaky });
  assert.equal(calls, 3);
  assert.deepEqual((await fs.readdir(outDir)).sort(), ['X-findings.md', 'Y-findings.md']);
  const outDir2 = path.join(root, 'audit-input-2');
  const always = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  await assert.rejects(runAuditPrep(parseArgs(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir2, '--target-dir', target, '--phase2-dir', p2Ran]), { renameFn: always }), /EPERM/);
  assert.deepEqual((await fs.readdir(root)).filter((n) => n.includes('.staging-')), [], 'no staging folder left');
});

test('CLI audit-prep --breakdown-out: writes the same breakdown line to a file outside --out-dir, and refuses a path inside it', async (t) => {
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  const outDir = path.join(root, 'audit-input');
  const inside = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target,
    '--breakdown-out', path.join(outDir, 'sub', 'breakdown.json')]);
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /--breakdown-out must not be inside --out-dir/);
  const file = path.join(root, 'phase3', 'falsification-breakdown.json');
  const r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran, '--breakdown-out', file]);
  assert.equal(r.status, 0, r.stderr);
  const printed = r.stdout.split('\n').find((l) => l.includes('falsificationBreakdown'));
  assert.equal(await fs.readFile(file, 'utf8'), `${printed}\n`);
  assert.deepEqual((await fs.readdir(outDir)).sort(), ['X-findings.md', 'Y-findings.md'], 'nothing extra staged for the auditor');
  assert.throws(() => parseArgs(['scan', '--in', 'a', '--breakdown-out', 'b']), /--breakdown-out is only accepted by audit-prep/);
});

test('CLI audit-prep: a step that fails while writing leaves --out-dir empty, so the same step runs again; an existing empty --out-dir is used', async (t) => {
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  const outDir = path.join(root, 'audit-input');
  await fs.mkdir(outDir);
  // The breakdown's folder is a file, so writing the breakdown fails.
  await fs.writeFile(path.join(root, 'blocker'), '');
  const failed = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran, '--breakdown-out', path.join(root, 'blocker', 'breakdown.json')]);
  assert.notEqual(failed.status, 0);
  assert.deepEqual(await fs.readdir(outDir), [], 'nothing half-staged');
  const again = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran, '--breakdown-out', path.join(root, 'phase3', 'breakdown.json')]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual((await fs.readdir(outDir)).sort(), ['X-findings.md', 'Y-findings.md']);
  assert.deepEqual((await fs.readdir(root)).filter((n) => n.includes('.staging-')), [], 'no staging folder left after a finished step');
});

test('CLI audit-prep: F31 -- refuses a non-empty --out-dir or one equal to --phase1-dir or the mapping file\'s folder, and writes nothing to --out-dir when a scan hits (a surviving Phase 2 label via --phase2-dir) [slow]', async (t) => {
  const { root, p1, mapDir, target, mapping } = await f31Setup(t);
  for (const bad of [p1, mapDir]) {
    const r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', bad, '--target-dir', target]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--out-dir must differ from --phase1-dir and from the mapping file's folder/);
  }
  const busy = path.join(root, 'busy');
  await fs.mkdir(busy);
  await fs.writeFile(path.join(busy, 'stray.txt'), '');
  let r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', busy, '--target-dir', target]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not empty \(stray\.txt\)/);

  const p2 = path.join(root, 'phase2');
  await fs.mkdir(p2);
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P1 — t\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## P1 — t\n## P2 — t\n');
  await fs.writeFile(path.join(p2, 'exchange-result.json'), JSON.stringify({ incomplete: ['A', 'B'] })); // scan tests only: no rebuttals appended
  const aPath = path.join(p1, 'A-findings.md');
  await fs.writeFile(aPath, (await fs.readFile(aPath, 'utf8')).replace('x.js:9 guards it', 'x.js:9 guards it, as P2 said'));
  const outDir = path.join(root, 'audit-input');
  r = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Y-findings\.md: PEER-LABEL LEAK .*"P2"/);
  assert.match(r.stderr, /nothing written to --out-dir/);
  await assert.rejects(fs.access(outDir), 'no --out-dir is created on a scan hit');
});

test('falsificationBreakdown: F30 -- counts HIGH/CRITICAL claims by the peer\'s rebuttal Action, reading each seat\'s rebuttals from the "## Rebuttals (from <peer>) of <seat> claims" section, with a missing entry counted as unaddressed', () => {
  const texts = {
    A: `# Seat A findings\n\n${claimBlock('A1', 'CRITICAL')}\n${claimBlock('A2', 'MEDIUM')}\n## Rebuttals (from B) of A claims\n\n### A1\nClaim: A1\nAction: DISPUTE\n### A2\nClaim: A2\nAction: CONCEDE\n`,
    B: `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}\n${claimBlock('B2', 'HIGH')}\n## Rebuttals (from A) of B claims\n\n### B2\nClaim: B2\nAction: CONCEDE\n`,
  };
  assert.deepEqual(falsificationBreakdown(texts), { high_or_critical: 3, disputed: 1, conceded: 1, unaddressed: 1, disputed_ids: ['A1'] });
  // With the seat-to-label mapping the IDs are the anonymous ones a verification file is named for.
  assert.deepEqual(falsificationBreakdown(texts, { A: 'Y', B: 'X' }).disputed_ids, ['Y1']);
  assert.deepEqual(validateProblems(texts), []);
});

test('CLI scan: F21 -- --target-urls reports every target-embedded URL (prose or fenced, matched after lowercasing scheme/host and dropping fragment and trailing slash) as a non-blocking TRUST-BOUNDARY line without changing the exit code', async (t) => {
  const dir = await tempDir(t, 'f21-urls-');
  const urls = path.join(dir, 'urls.txt');
  await fs.writeFile(urls, 'https://Example.com/docs/page/\nnot a url\n');
  const findings = path.join(dir, 'f.md');
  await fs.writeFile(
    findings,
    'See HTTPS://EXAMPLE.COM/docs/page#intro for context.\n```\ncurl https://example.com/docs/page/\n```\nAlso https://example.com/docs/Other and https://example.com/docs/page2.\n'
  );
  const r = await runCli(['scan', '--in', findings, '--target-urls', urls]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /TRUST-BOUNDARY line 1: HTTPS:\/\/EXAMPLE\.COM\/docs\/page#intro/);
  assert.match(r.stderr, /TRUST-BOUNDARY line 3: https:\/\/example\.com\/docs\/page\//);
  assert.doesNotMatch(r.stderr, /Other|page2/);
  assert.match(r.stderr, /skipped unparseable entry "not a url"/);
  assert.match(r.stdout, /2 trust-boundary URL\(s\) reported/);
  assert.equal(normalizeUrl('HTTPS://Example.COM/a/#x'), 'https://example.com/a');
  assert.equal(scanForTargetUrls('no urls here', new Set()).length, 0);
});

test('parseArgs: new flags are accepted only by their own subcommands (--phase2-dir: scan/audit-prep, --target-urls: scan, --onto/--rebutter/--peer-view: append-rebuttals, --out-dir: audit-prep), and relabel now accepts --phase1-dir', async () => {
  assert.throws(() => parseArgs(['validate', '--phase1-dir', 'p', '--phase2-dir', 'q']), /--phase2-dir is only accepted by scan and audit-prep/);
  assert.throws(() => parseArgs(['relabel', '--in', 'a', '--out', 'b', '--from', 'A', '--to', 'P', '--target-urls', 'u']), /--target-urls is only accepted by scan/);
  assert.throws(() => parseArgs(['scan', '--in', 'a', '--onto', 'b']), /--onto is only accepted by append-rebuttals/);
  assert.throws(() => parseArgs(['append-rebuttals', '--in', 'a', '--onto', 'b', '--rebutter', 'B']), /requires --peer-view/);
  assert.throws(() => parseArgs(['append-rebuttals', '--in', 'a', '--onto', 'b', '--rebutter', 'C', '--peer-view', 'v']), /--rebutter must be A or B/);
  assert.throws(() => parseArgs(['audit-prep', '--phase1-dir', 'p', '--mapping', 'm', '--out-dir', 'o']), /requires --target-dir/);
  assert.throws(() => parseArgs(['audit-prep', '--phase1-dir', 'p', '--mapping', 'm', '--out-dir', 'o', '--target-dir', 't', '--in', 'x']), /audit-prep accepts only/);
  assert.deepEqual(
    parseArgs(['relabel', '--in', 'a', '--out', 'b', '--from', 'B', '--to', 'Y', '--phase1-dir', 'p1']),
    { sub: 'relabel', in: 'a', out: 'b', from: 'B', to: 'Y', phase1Dir: 'p1' }
  );
  assert.deepEqual(
    parseArgs(['scan', '--in', 'a', '--phase2-dir', 'p2', '--target-urls', 'u']),
    { sub: 'scan', in: 'a', phase2Dir: 'p2', targetUrls: 'u' }
  );
});

const PHASE_TARGET = path.join(FIXTURE_DIR, 'target-phase-names');

// Phase 1 (A1-A3, B1-B5) and Phase 2 (P1-P4) dirs plus the scan input file.
async function targetExemptSetup(t, fence) {
  const root = await tempDir(t, 'target-exempt-');
  const p1 = path.join(root, 'phase1');
  const p2 = path.join(root, 'phase2');
  await fs.mkdir(p1);
  await fs.mkdir(p2);
  await fs.writeFile(path.join(p1, 'A-findings.md'), `# Seat A findings\n\n${['A1', 'A2', 'A3'].map((id) => claimBlock(id)).join('\n')}`);
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${['B1', 'B2', 'B3', 'B4', 'B5'].map((id) => claimBlock(id)).join('\n')}`);
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P1 — a\n\n## P2 — b\n\n## P3 — c\n\n## P4 — d\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## P1 — a\n');
  const input = path.join(root, 'X-findings.md');
  await fs.writeFile(input, `# Seat X findings\n\n## X1 — t\nEvidence:\n\`\`\`\n${fence}\n\`\`\`\n`);
  return { p1, p2, input };
}

async function scanIds(s, withTarget = true) {
  const args = ['scan', '--in', s.input, '--phase1-dir', s.p1, '--forbid-seats', 'A,B', '--phase2-dir', s.p2];
  return await runCli(withTarget ? [...args, '--target-dir', PHASE_TARGET] : args);
}

test('CLI scan target-derived: hardware-ID chunk "20:00:00:25:B5:00:00:0A" found in the target does not hard-stop on B5 [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, 'port id 20:00:00:25:B5:00:00:0A online'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /target-derived "B5"/);
  assert.match(r.stdout, /scan clean/);
});

test('CLI scan target-derived: `df -B1` chunk found in the target does not hard-stop on B1 [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, '$ df -B1 /data'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /target-derived "B1"/);
});

test('CLI scan target-derived: quoted docstring line "P1 scope ... is P2" that occurs verbatim in the target does not hard-stop on P1/P2 [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, '> P1 scope covers account creation only; billing export is P2.'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /target-derived "P1"/);
  assert.match(r.stderr, /target-derived "P2"/);
});

test('CLI scan target-derived: "P0-P4 complete" (P4 embedded in a target chunk) does not hard-stop [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, 'status: P0-P4 complete'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /target-derived "P4"/);
});

test('CLI scan target-derived: bare "see A2" in a fence still hard-stops even though the target has a standalone "A2" [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, 'see A2 for the root cause'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CLAIM-ID LEAK line \d+ \(real "A2" survives relabel\)/);
});

test('CLI scan target-derived: "A2/A3" cross-reference absent from the target still hard-stops [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, 'same defect as A2/A3'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /real "A2" survives/);
  assert.match(r.stderr, /real "A3" survives/);
});

test('CLI scan target-derived: an exempt hardware ID plus a bare B5 on the same line still hard-stops [slow]', async (t) => {
  const r = await scanIds(await targetExemptSetup(t, 'id 20:00:00:25:B5:00:00:0A, see B5'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /real "B5" survives/);
});

test('CLI scan target-derived: without --target-dir the hardware-ID and phase-name hits still hard-stop', async (t) => {
  for (const fence of ['port id 20:00:00:25:B5:00:00:0A online', 'status: P0-P4 complete']) {
    const r = await scanIds(await targetExemptSetup(t, fence), false);
    assert.equal(r.status, 1, `expected a hard stop for: ${fence}`);
  }
});

test('CLI append-rebuttals target-derived: a fenced "P0-P4" chunk from --target-dir is reported, not refused; without --target-dir it is refused', async (t) => {
  const { dir, peerView, onto } = await f8Setup(t);
  const raw = path.join(dir, 'raw.md');
  await fs.writeFile(peerView, '# Peer findings\n\n## P1 — t\n\n## P2 — t\n\n## P4 — t\n');
  await fs.writeFile(raw, '### P1\nClaim: P1\nAction: CONCEDE\nEvidence:\n```\nstatus: P0-P4 complete\n```\n### P2\nClaim: P2\nAction: CONCEDE\n### P4\nClaim: P4\nAction: CONCEDE\n');
  const base = ['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView];
  const refused = await runCli(base);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /"P4" inside a fence names a peer-view claim/);
  const ok = await runCli([...base, '--target-dir', PHASE_TARGET]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /report \(target-derived "P4" inside a fence/);
});

async function validateCrossRefSetup(t, fence) {
  const dir = await tempDir(t, 'validate-crossref-');
  const a1 = `## A1 — t\nSeverity: HIGH\nHarm: the customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n\`\`\`\n${fence}\n\`\`\`\n`;
  await fs.writeFile(path.join(dir, 'A-findings.md'), `# Seat A findings\n\n${a1}\n${claimBlock('A2')}`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n## No findings\n');
  return dir;
}

test('CLI validate cross-ref: an Evidence fence "see A2" in A-findings fails validate before the freeze, returned to seat A', async (t) => {
  const dir = await validateCrossRefSetup(t, 'see A2 for the same root cause');
  const r = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /A-findings\.md:\d+: claim ID "A2" inside a fence .*return to seat A/);
  const withTarget = await runCli(['validate', '--phase1-dir', dir, '--target-dir', PHASE_TARGET]);
  assert.equal(withTarget.status, 1, 'a bare "A2" stays a problem even when the target has a standalone "A2"');
});

test('CLI validate cross-ref: a hardware ID embedding "A2" whose chunk exists in --target-dir passes validate', async (t) => {
  const dir = await validateCrossRefSetup(t, 'port id 20:00:00:25:A2:00:00:0B online');
  const r = await runCli(['validate', '--phase1-dir', dir, '--target-dir', PHASE_TARGET]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal((await runCli(['validate', '--phase1-dir', dir])).status, 1, 'without --target-dir the same hardware ID is still flagged');
});

test('CLI validate cross-ref: a fenced claim ID inside "## Rebuttals (from B) of A claims" is returned to rebutting seat B', async (t) => {
  const dir = await tempDir(t, 'validate-crossref-rebuttal-');
  await fs.writeFile(
    path.join(dir, 'A-findings.md'),
    `# Seat A findings\n\n${claimBlock('A1')}\n## Rebuttals (from B) of A claims\n\n### A1\nClaim: A1\nAction: DISPUTE\nEvidence:\n\`\`\`\ncontradicted by B1\n\`\`\`\n`
  );
  await fs.writeFile(path.join(dir, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1')}`);
  const r = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /claim ID "B1" inside a fence .*return to seat B/);
  assert.match(r.stderr, /return to: seat B/);
  assert.doesNotMatch(r.stderr, /return to: seat A/);
});

test('BOM: a UTF-8 BOM (PowerShell Set-Content -Encoding utf8) on a Phase 1 file, the audit JSON, or the mapping is ignored, not a malformed-header or JSON parse failure', async (t) => {
  const dir = await tempDir(t, 'bom-');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `\uFEFF# Seat A findings\n\n${claimBlock('A1')}`, 'utf8');
  await fs.writeFile(path.join(dir, 'B-findings.md'), '\uFEFF# Seat B findings\r\n\r\n## No findings\r\n', 'utf8');
  const v = await runCli(['validate', '--phase1-dir', dir]);
  assert.equal(v.status, 0, v.stderr);
  const auditPath = path.join(dir, 'findings.audit.json');
  const mapPath = path.join(dir, 'mapping.json');
  await fs.writeFile(auditPath, '\uFEFF' + JSON.stringify({ findings: [validFinding({
    origins: ['X1'], peer_responses: [{ claim: 'X1', response: 'conceded' }],
  })] }), 'utf8');
  await fs.writeFile(mapPath, '\uFEFF{"A":"X","B":"Y"}\n', 'utf8');
  const out = path.join(dir, 'findings.json');
  const tr = await runCli(['translate', '--in', auditPath, '--mapping', mapPath, '--out', out, '--phase1-dir', dir]);
  assert.equal(tr.status, 0, tr.stderr);
  assert.deepEqual(JSON.parse(await fs.readFile(out, 'utf8')).findings[0].origins, ['A1']);
  assert.equal(parseFenceLines('\uFEFF# Seat A findings\n').lines[0].text, '# Seat A findings');
});

// Replays a live run: a verbatim code quote holding "P2" lived in a second repo, not --target-dir.
const QUOTED_LINE = '# the real array name needs the P2 region-to-account join';

async function sourceDirSetup(t) {
  const s = await f31Setup(t);
  const aPath = path.join(s.p1, 'A-findings.md');
  await fs.writeFile(aPath, (await fs.readFile(aPath, 'utf8')).replace('x.js:9 guards it', `x.js:9 guards it\nEvidence:\n\`\`\`\n${QUOTED_LINE}\n\`\`\``));
  const p2 = path.join(s.root, 'phase2');
  await fs.mkdir(p2);
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P1 — t\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## P1 — t\n## P2 — t\n');
  await fs.writeFile(path.join(p2, 'exchange-result.json'), JSON.stringify({ incomplete: ['A', 'B'] })); // scan tests only: no rebuttals appended
  const src = path.join(s.root, 'other-repo');
  await fs.mkdir(src);
  await fs.writeFile(path.join(src, 'Reporter.py'), `def join():\n    ${QUOTED_LINE}\n    return 1\n`);
  return { ...s, p2, src };
}

test('CLI audit-prep/scan --source-dir: a quoted line from a second repo exempts its "P2" peer-label hit; without --source-dir it still hard-stops [slow]', async (t) => {
  const s = await sourceDirSetup(t);
  const base = ['audit-prep', '--phase1-dir', s.p1, '--mapping', s.mapping, '--target-dir', s.target, '--phase2-dir', s.p2];
  let r = await runCli([...base, '--out-dir', path.join(s.root, 'audit-1')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PEER-LABEL LEAK .*"P2"/);
  r = await runCli([...base, '--out-dir', path.join(s.root, 'audit-2'), '--source-dir', s.src]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /target-derived "P2"/);
  const y = path.join(s.root, 'audit-2', 'Y-findings.md');
  const scan = (...extra) => runCli(['scan', '--in', y, '--phase1-dir', s.p1, '--forbid-seats', 'A,B', '--phase2-dir', s.p2, ...extra]);
  assert.equal((await scan('--target-dir', s.target)).status, 1);
  assert.equal((await scan('--target-dir', s.target, '--source-dir', path.join(s.root, 'missing'), '--source-dir', s.src)).status, 1);
  assert.match((await scan('--source-dir', path.join(s.root, 'missing'))).stderr, /--source-dir: .*missing is not readable/);
  const ok = await scan('--source-dir', s.target, '--source-dir', s.src);
  assert.equal(ok.status, 0, ok.stderr);
});

test('--source-dir never widens the vendor-token exemption: a CLAUDE.md in a source repo leaves "Claude found" a blocking identity hit', async (t) => {
  const root = await tempDir(t, 'source-vendor-');
  const src = path.join(root, 'repo');
  await fs.mkdir(src);
  await fs.writeFile(path.join(src, 'CLAUDE.md'), 'notes\n');
  const input = path.join(root, 'f.md');
  await fs.writeFile(input, 'The Claude reviewer found this.\n');
  const r = await runCli(['scan', '--in', input, '--source-dir', src]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /IDENTITY line 1/);
  assert.equal((await runCli(['scan', '--in', input, '--target-dir', src])).status, 1, 'a file name never exempts the bare word');
  await fs.writeFile(input, 'See CLAUDE.md:1 for it.\n');
  assert.equal((await runCli(['scan', '--in', input, '--target-dir', src])).status, 0, 'the target file name itself passes');
});

test('parseArgs: --source-dir repeats and is accepted only by scan/validate/append-rebuttals/audit-prep; --packet only by audit-prep', () => {
  assert.deepEqual(parseArgs(['validate', '--phase1-dir', 'p', '--source-dir', 'r1', '--source-dir', 'r2']).sourceDirs, ['r1', 'r2']);
  assert.throws(() => parseArgs(['relabel', '--in', 'a', '--out', 'b', '--from', 'A', '--to', 'P', '--source-dir', 'r']), /--source-dir is only accepted by scan and validate and append-rebuttals and audit-prep/);
  assert.throws(() => parseArgs(['scan', '--in', 'a', '--packet', 'p']), /--packet is only accepted by audit-prep/);
});

test('CLI audit-prep --packet: on success stages task-packet.md (byte-exact) and the bundled review-protocol.md next to the two audit files; a missing packet writes nothing', async (t) => {
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  const packet = path.join(root, 'task-packet.md');
  const packetBytes = Buffer.from('\uFEFF# Task\r\nReview x.js\r\n', 'utf8');
  await fs.writeFile(packet, packetBytes);
  const base = ['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--target-dir', target, '--phase2-dir', p2Ran];
  const missingOut = path.join(root, 'audit-missing');
  let r = await runCli([...base, '--out-dir', missingOut, '--packet', path.join(root, 'nope.md')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--packet: could not read/);
  await assert.rejects(fs.access(missingOut), 'no --out-dir is created when --packet is unreadable');
  const outDir = path.join(root, 'audit-input');
  r = await runCli([...base, '--out-dir', outDir, '--packet', packet]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await fs.readdir(outDir)).sort(), ['X-findings.md', 'Y-findings.md', 'review-protocol.md', 'task-packet.md']);
  assert.deepEqual(await fs.readFile(path.join(outDir, 'task-packet.md')), packetBytes);
  const bundled = fileURLToPath(new URL('../../references/review-protocol.md', import.meta.url));
  // Field runs (website, northwind-1a): the auditor's copy holds only its own sections, which name no vendor or model.
  const staged = await fs.readFile(path.join(outDir, 'review-protocol.md'), 'utf8');
  assert.equal(staged, auditorProtocol(await fs.readFile(bundled, 'utf8')));
  for (const heading of ['## Canonical findings', '## findings.json', '## Fresh-context auditor']) assert.ok(staged.includes(`\n${heading}\n`), heading);
  assert.doesNotMatch(staged, /codex|claude|anthropic|openai|\bgpt|opus|sonnet|haiku|fable/i);
  assert.match(await fs.readFile(bundled, 'utf8'), /Codex/, 'the full protocol does name them');
  assert.ok(staged.includes('\n## Falsification pass\n'), 'the auditor keeps the falsification pass');
  assert.doesNotMatch(staged, /Falsification verifier rules|You are the falsification verifier/, 'but not the rules addressed to a verifier');
  // Every section the staged text points to ("see X", "per X") is in the staged copy too (review of that fix).
  // Any heading of the full protocol counts, so a pointer to a section the auditor does not get (Manifest and final output) fails.
  const full = await fs.readFile(bundled, 'utf8');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = [...new Set([...full.matchAll(/^#{2,4} (.+?)\s*$/gm)].map((m) => m[1].replace(/:.*$/, '')))].filter((n) => n.length > 3);
  // Bold paragraph labels ("**Not built by this feature:**") are pointed to like sections.
  const labels = [...new Set([...full.matchAll(/^\*\*([^*]+?)[.:]?\*\*/gm)].map((m) => m[1].replace(/[.:]$/, '')))].filter((n) => n.length > 3);
  const flat = staged.replace(/\s+/g, ' ');
  const pointsTo = (n) => new RegExp(`\\b(?:see|per) (?:the )?${esc(n)}\\b`).test(flat);
  const pointed = names.filter(pointsTo);
  assert.ok(pointed.length > 0);
  for (const name of pointed) assert.match(staged, new RegExp(`^#{2,4} ${esc(name)}`, 'm'), name);
  for (const label of labels.filter(pointsTo)) assert.match(staged, new RegExp(`^\\*\\*${esc(label)}`, 'm'), label);
  // "(see the skill's own Invocation section)": a named section the staged copy does not hold, wherever it lives.
  const stagedHeads = [...staged.matchAll(/^#{1,4} (.+?)\s*$/gm)].map((m) => m[1]);
  for (const m of flat.matchAll(/\bsee (?:the |its |this )?(?:skill's own |protocol's )?((?:[A-Z][\w-]*)(?: [\w-]+){0,4}) section\b/g)) {
    assert.ok(stagedHeads.some((h) => h.startsWith(m[1])), `points to a section the auditor does not get: ${m[0]}`);
  }
  r = await runCli([...base, '--out-dir', outDir, '--packet', packet]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /pass a new empty folder/);
});

test('CLI audit-prep: checklist labels written with a name in front ("CHK-P1–P3") pass, while the bare run-6 form "C1–C18/R1–R15/P1–P3" still hard-stops [slow]', async (t) => {
  const s = await f31Setup(t);
  const p2 = path.join(s.root, 'phase2');
  await fs.mkdir(p2);
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P1 — t\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## P1 — t\n## P2 — t\n## P3 — t\n');
  await fs.writeFile(path.join(p2, 'exchange-result.json'), JSON.stringify({ incomplete: ['A', 'B'] })); // scan tests only: no rebuttals appended
  const bPath = path.join(s.p1, 'B-findings.md');
  const bBase = await fs.readFile(bPath, 'utf8');
  const run = (checks, outName) => {
    return fs.writeFile(bPath, `${bBase}\n## Checks performed\n- ${checks}\n`).then(() =>
      runCli(['audit-prep', '--phase1-dir', s.p1, '--mapping', s.mapping, '--target-dir', s.target, '--phase2-dir', p2, '--out-dir', path.join(s.root, outName), '--checklist', 'CHK']));
  };
  let r = await run('Checklist items C1–C18/R1–R15/P1–P3 all reviewed.', 'out-bare');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PEER-LABEL LEAK .*"P1"/);
  r = await run('Checklist items CHK-C1–C18/CHK-R1–R15/CHK-P1–P3 and CHK-P2 all reviewed.', 'out-prefixed');
  assert.equal(r.status, 0, r.stderr);
  r = await run('CHK-P1 reviewed; see also P2.', 'out-mixed');
  assert.equal(r.status, 1, 'a bare P2 next to a prefixed label is still a leak');
  assert.match(r.stderr, /PEER-LABEL LEAK .*"P2"/);
});

test('CLI audit-prep: refuses when a seat had peer claims but its rebuttal section is missing (a refused exchange finish restores both files), unless finish recorded the seat as incomplete', async (t) => {
  const s = await f31Setup(t);
  const p2 = path.join(s.root, 'phase2');
  await fs.mkdir(p2);
  // Seat A had a peer claim to rebut; seat B's peer view has none (a "## No findings" peer).
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P1 — t\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## No findings\n');
  const prep = (outName) => runCli(['audit-prep', '--phase1-dir', s.p1, '--mapping', s.mapping, '--target-dir', s.target, '--phase2-dir', p2, '--out-dir', path.join(s.root, outName)]);
  let r = await prep('out-missing');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /seat A had peer claims to rebut .*no "## Rebuttals \(from A\) of B claims" section/);
  await assert.rejects(fs.access(path.join(s.root, 'out-missing')), 'nothing is staged');
  await fs.writeFile(path.join(p2, 'exchange-result.json'), JSON.stringify({ appended: [], incomplete: ['A'], no_peer_claims: ['B'] }));
  r = await prep('out-incomplete');
  assert.equal(r.status, 0, `a seat finish recorded as incomplete may have no rebuttals: ${r.stderr}`);
});

test('CLI audit-prep: a rebuttal heading that sits only inside a code fence does not satisfy the appended-rebuttals check', async (t) => {
  const s = await f31Setup(t);
  const p2 = path.join(s.root, 'phase2');
  await fs.mkdir(p2);
  await fs.writeFile(path.join(p2, 'peer-view-for-A.md'), '# Peer findings\n\n## P1 — t\n');
  await fs.writeFile(path.join(p2, 'peer-view-for-B.md'), '# Peer findings\n\n## No findings\n');
  const bPath = path.join(s.p1, 'B-findings.md');
  await fs.writeFile(bPath, `${await fs.readFile(bPath, 'utf8')}\n\`\`\`\n## Rebuttals (from A) of B claims\n\`\`\`\n`);
  const r = await runCli(['audit-prep', '--phase1-dir', s.p1, '--mapping', s.mapping, '--target-dir', s.target, '--phase2-dir', p2, '--out-dir', path.join(s.root, 'out-fenced')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /seat A had peer claims to rebut .*no "## Rebuttals \(from A\) of B claims" section/);
});

test('translateFindings: a null entry in findings or peer_responses is a RelayError naming the index, not a TypeError', async () => {
  await assert.rejects(translateFindings(JSON.stringify({ findings: [null] }), { A: 'X', B: 'Y' }, null), (e) => e instanceof RelayError && /findings\[0\] is not an object/.test(e.message));
  const nullPr = JSON.stringify({ findings: [validFinding({ peer_responses: [null, { claim: 'Y7', response: 'conceded' }] })] });
  await assert.rejects(translateFindings(nullPr, { A: 'X', B: 'Y' }, null), (e) => e instanceof RelayError && /peer_responses\[0\] that is not an object/.test(e.message));
  const nullVerif = JSON.stringify({ findings: [validFinding({ verifications: [null] })] });
  await assert.rejects(translateFindings(nullVerif, { A: 'X', B: 'Y' }, null, '.'), (e) => e instanceof RelayError && /verifications\[0\] that is not an object/.test(e.message));
});

test('auditorProtocol: throws when the verifier-rules heading is missing from the falsification pass', async () => {
  const real = await fs.readFile(new URL('../../references/review-protocol.md', import.meta.url), 'utf8');
  assert.doesNotThrow(() => auditorProtocol(real));
  const renamed = real.replace('### Falsification verifier rules', '### Verifier rules renamed');
  assert.throws(() => auditorProtocol(renamed), /Falsification verifier rules.*not found/);
});

test('relabelText P -> peer letter and translate leave a prefixed checklist label ("CHK-P1") unchanged but still rewrite or refuse a bare P1', async () => {
  const CHK = ['CHK'];
  assert.equal(relabelText('Checked CHK-P1–P3; agree with P1.\n', 'P', 'A', ['P1', 'P3'], CHK), 'Checked CHK-P1–P3; agree with A1.\n');
  assert.equal(relabelText('Checked CHK-P1; agree with P1.\n', 'P', 'A', ['P1']), 'Checked CHK-A1; agree with A1.\n',
    'without a declared checklist, CHK-P1 is not exempt');
  assert.deepEqual(scanForPeerLabelLeaks('B5-P2 and P0-P4 and CHK-P3', new Set(['P2', 'P4', 'P3']), null, CHK).map((h) => h.id), ['P2', 'P4'],
    'a label-shaped prefix is not a checklist name');
  assert.deepEqual(scanForPeerLabelLeaks('as re-P3, OK-P2, AND-P4 say; Chk-P1 too; CHK-P1 is fine', new Set(['P1', 'P2', 'P3', 'P4']), null, CHK).map((h) => h.id), ['P3', 'P2', 'P4', 'P1'],
    'only a declared checklist name exempts; any other word before the hyphen is checked');
  assert.deepEqual(scanForPeerLabelLeaks('see CHK-P1 - P7 and CHK-P1-P3', new Set(['P1', 'P3', 'P7']), null, CHK).map((h) => h.id), ['P7'],
    'a spaced range tail is not part of the label');
  assert.throws(() => parseArgs(['scan', '--in', 'x', '--checklist', 'chk']), /must be 2-16 upper-case letters/);
  assert.throws(() => parseArgs(['relabel', '--in', 'a', '--out', 'b', '--from', 'A', '--to', 'P', '--checklist', 'CHK']), /--checklist is only accepted by/);
  assert.deepEqual(parseArgs(['validate', '--phase1-dir', 'p', '--checklist', 'CHK']).checklist, ['CHK'], 'validate takes the same argument list as the other commands');
  const ok = JSON.stringify({ findings: [validFinding({ summary: 'fails checklist item CHK-P2' })] });
  assert.equal((await translateFindings(ok, { A: 'X', B: 'Y' }, null, null, CHK)).findings[0].summary, 'fails checklist item CHK-P2');
  await assert.rejects(translateFindings(ok, { A: 'X', B: 'Y' }, null, null), /contains "P2"/, 'undeclared checklist');
  const bare = JSON.stringify({ findings: [validFinding({ summary: 'fails P2' })] });
  await assert.rejects(translateFindings(bare, { A: 'X', B: 'Y' }, null, null), /contains "P2", a Phase 2 peer label/);
});

test('CLI validate --seat A: gates one seat while B-findings.md does not exist yet, still reports that seat\'s own problems, and says the full validate must follow', async (t) => {
  const dir = await tempDir(t, 'validate-one-seat-');
  await fs.writeFile(path.join(dir, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1')}`);
  assert.match((await runCli(['validate', '--phase1-dir', dir])).stderr, /B-findings\.md/, 'the two-seat form still needs both files');
  let r = await runCli(['validate', '--phase1-dir', dir, '--seat', 'A']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /seat A only.*run validate without --seat once both files exist/);
  await fs.writeFile(path.join(dir, 'A-findings.md'), '# Seat A findings\n\n## A1 — t\nSeverity: HIGH\nEvidence:\n```\nsee A1\n```\n');
  r = await runCli(['validate', '--phase1-dir', dir, '--seat', 'A']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /claim "A1" has/);
  assert.match(r.stderr, /claim ID "A1" inside a fence/);
  assert.throws(() => parseArgs(['validate', '--phase1-dir', dir, '--seat', 'C']), /--seat must be A or B/);
  assert.throws(() => parseArgs(['scan', '--in', 'x', '--seat', 'A']), /--seat is only accepted by validate/);
});

test('target-derived exemption survives the checklist mask: a verbatim target line holding "CHK-P1" and a real "P2" is exempt in scan and in append-rebuttals, and still refused without --target-dir', async (t) => {
  const quoted = 'status: CHK-P1 done and P2 blocked on the account join';
  const hits = scanForPeerLabelLeaks(`\`\`\`\n${quoted}\n\`\`\`\n`, new Set(['P2']), `header\n${quoted}\nfooter\n`);
  assert.deepEqual(hits.map((h) => [h.id, h.targetDerived]), [['P2', true]]);
  const { dir, peerView, onto } = await f8Setup(t);
  const target = path.join(dir, 'target');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'runbook.md'), `${quoted}\n`);
  const raw = path.join(dir, 'raw.md');
  await fs.writeFile(raw, `### P1\nClaim: P1\nAction: CONCEDE\nEvidence:\n\`\`\`\n${quoted}\n\`\`\`\n### P2\nClaim: P2\nAction: CONCEDE\n`);
  const without = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView]);
  assert.equal(without.status, 1);
  assert.match(without.stderr, /"P2" inside a fence names a peer-view claim/);
  const r = await runCli(['append-rebuttals', '--in', raw, '--onto', onto, '--rebutter', 'B', '--peer-view', peerView, '--target-dir', target]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /target-derived "P2"/);
});

test('readTargetText: the second read comes from the cache, and any change to a tracked, untracked or plain-folder file (even same size) is read fresh [slow]', async (t) => {
  const git = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const repo = await tempDir(t, 'exempt-cache-git-');
  git(repo, 'init', '-q');
  await fs.writeFile(path.join(repo, 'a.txt'), 'alpha\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'x');
  const cache = exemptCacheDir();
  await clearExemptCache();
  assert.match(await readTargetText(repo), /alpha/);
  const created = (await fs.readdir(cache)).filter((f) => f.endsWith('.txt'));
  assert.equal(created.length, 1, 'one cache file written');
  // Poison the cache file: a hit must return it, which proves the second call did not re-read.
  await fs.writeFile(path.join(cache, created[0]), 'FROM-CACHE');
  assert.equal(await readTargetText(repo), 'FROM-CACHE');
  // Same-size edit with the old mtime put back (cp -p, tar, rsync): the key hashes changed files' bytes.
  const a = path.join(repo, 'a.txt');
  const { mtime } = await fs.stat(a);
  await fs.writeFile(a, 'omega\n');
  await fs.utimes(a, mtime, mtime);
  assert.match(await readTargetText(repo), /omega/, 'a same-size edit with a restored mtime is read fresh');
  await fs.writeFile(path.join(repo, 'new.txt'), 'untracked\n');
  assert.match(await readTargetText(repo), /untracked/);
  assert.equal((await fs.readdir(cache)).filter((f) => f.endsWith('.txt')).length, 1, 'older entries for the same target are pruned');
  const plain = await tempDir(t, 'exempt-cache-plain-');
  const b = path.join(plain, 'b.txt');
  await fs.writeFile(b, 'one\n');
  // Whole seconds, so putting the time back is exact and only ctime can tell the files apart.
  const fixed = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
  await fs.utimes(b, fixed, fixed);
  assert.match(await readTargetText(plain), /one/);
  await new Promise((r) => setTimeout(r, 50));
  await fs.writeFile(b, 'two\n');
  await fs.utimes(b, fixed, fixed);
  assert.equal((await fs.stat(b)).mtimeMs, fixed.getTime(), 'the old mtime is back exactly');
  assert.match(await readTargetText(plain), /two/, 'plain folder: same size and restored mtime, but ctime changed');
  assert.equal(await clearExemptCache(), 2, 'clear-cache removes one entry per target');
  assert.deepEqual((await fs.readdir(cache)).filter((f) => f.endsWith('.txt')), []);
});

test('readTargetText: a cache path that is not a private directory is not used, and reading still works', async (t) => {
  const dir = await tempDir(t, 'exempt-cache-bad-');
  const notADir = path.join(dir, 'cache-is-a-file');
  await fs.writeFile(notADir, 'x');
  const saved = process.env.SKILLARRAY_EXEMPT_CACHE_DIR;
  process.env.SKILLARRAY_EXEMPT_CACHE_DIR = notADir;
  t.after(() => { process.env.SKILLARRAY_EXEMPT_CACHE_DIR = saved; });
  const target = await tempDir(t, 'exempt-cache-target-');
  await fs.writeFile(path.join(target, 'c.txt'), 'content\n');
  assert.match(await readTargetText(target), /content/);
  assert.equal(await fs.readFile(notADir, 'utf8'), 'x', 'nothing written through a non-directory');
  if (typeof process.getuid === 'function') {
    const shared = path.join(dir, 'shared');
    await fs.mkdir(shared, { mode: 0o777 });
    await fs.chmod(shared, 0o777);
    process.env.SKILLARRAY_EXEMPT_CACHE_DIR = shared;
    assert.match(await readTargetText(target), /content/);
    assert.deepEqual(await fs.readdir(shared), [], 'a group/world-writable folder is not used');
  }
});

test('CLI scan: a model name quoted from the target inside a longer chunk ("GPT-5.4/5.5 calls ...") is reported, not a hard stop; the bare name in reviewer prose and first-person use still stop', async (t) => {
  const dir = await tempDir(t, 'vendor-quote-');
  const target = path.join(dir, 'site');
  await fs.mkdir(path.join(target, 'AI'), { recursive: true });
  await fs.writeFile(path.join(target, 'AI', 'index.html'), '<p>GPT-5.4/5.5 calls above 272K input are billed at a higher rate.</p>\n');
  const f = path.join(dir, 'f.md');
  const scan = async (line) => {
    await fs.writeFile(f, `# Seat X findings\n\n${line}\n`);
    return await runCli(['scan', '--in', f, '--target-dir', target]);
  };
  let r = await scan('Suggested fix: keep "GPT-5.4/5.5 calls above 272K input" exactly as the page says.');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /report line 3 \(target-derived\)/);
  r = await scan('The GPT-5.4 reviewer found this first.');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /IDENTITY line 3/);
  r = await scan('As GPT-5.4/5.5 I checked the pricing page.');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SELF-IDENTIFICATION line 3/);
});

const FIELDS_CRLF = 'Basis: EXECUTED\r\nEvidence strength: REPRODUCED\r\n';
const SPLICE_FILE = `# Seat B findings\r\n\r\n## B1 — first\r\nSeverity: HIGH\r\n${FIELDS_CRLF}Evidence:\r\n\`\`\`\r\nsee A2 in the other file\r\n\`\`\`\r\n\r\n` +
  `## B10 — tenth\r\nSeverity: LOW\r\n${FIELDS_CRLF}Evidence: e\r\n\r\n## B2 — second\r\nSeverity: LOW\r\n${FIELDS_CRLF}Evidence: e\r\n`;
const B1_REDACTED = '## B1 — first\nSeverity: HIGH\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nEvidence:\n```\nsee <id> in the other file\n```\n';

test('spliceText: --match-heading replaces exactly one claim block (not "## B10"), keeps the blank line before the next heading and the file\'s CRLF endings', () => {
  const out = spliceText(SPLICE_FILE, { heading: '## B1' }, `\n${B1_REDACTED}\n`);
  assert.equal(out.text, SPLICE_FILE.replace('see A2 in the other file', 'see <id> in the other file'));
  assert.deepEqual([out.start, out.end, out.count], [3, 10, 8]);
  // A wide claim heading, which the seat-file check accepts, is matched as well, from either spelling.
  const wide = SPLICE_FILE.replace('## B1 — first', '##  B1 — first');
  for (const heading of ['## B1', '##  B1']) {
    assert.equal(spliceText(wide, { heading }, `\n${B1_REDACTED}\n`).count, 8, heading);
  }
  assert.equal(parseArgs(['splice', '--file', 'x', '--match-heading', '##  B1', '--with', 'y']).matchHeading, '##  B1');
  assert.throws(() => spliceText(SPLICE_FILE, { heading: '## B1' }, 'Here is the block:\n## B1 — first\n'), /must start with heading "## B1"/);
  assert.throws(() => spliceText(SPLICE_FILE, { heading: '## B1' }, '## B1 — x\n## B2 — y\n'), /contains another heading/);
  assert.throws(() => spliceText(SPLICE_FILE, { heading: '## B9' }, '## B9\n'), /has no heading "## B9"/);
  assert.throws(() => spliceText(SPLICE_FILE, { heading: '## B1' }, '## B1 — x\n```\nopen fence\n'), /unterminated/);
});

test('spliceText: the last block of a file (no heading after it) is replaced up to the end, keeping the final newline, and CLI --with reads a reply file', async (t) => {
  const out = spliceText(SPLICE_FILE, { heading: '## B2' }, '## B2 — second\nSeverity: MEDIUM\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nEvidence: e\n');
  assert.equal(out.text, SPLICE_FILE.replace('## B2 — second\r\nSeverity: LOW\r\n', '## B2 — second\r\nSeverity: MEDIUM\r\n'));
  const fields = 'Severity: LOW\nBasis: EXECUTED\nEvidence strength: REPRODUCED\n';
  const noNewline = `# Seat B findings\n\n## B1 — t\n${fields}Evidence: old`;
  assert.equal(spliceText(noNewline, { heading: '## B1' }, `## B1 — t\n${fields}Evidence: new\n`).text, `# Seat B findings\n\n## B1 — t\n${fields}Evidence: new`);
  const dir = await tempDir(t, 'splice-with-');
  const file = path.join(dir, 'B-findings.md');
  await fs.writeFile(file, SPLICE_FILE);
  const reply = path.join(dir, 'reply.md');
  await fs.writeFile(reply, '\uFEFFsee <id> in the other file\n');
  const r = await runCli(['splice', '--file', file, '--match-line', 'see A2 in the other file', '--with', reply]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), SPLICE_FILE.replace('see A2 in the other file', 'see <id> in the other file'));
});

test('spliceText: a "---" break after the block is kept (the block ends there), a replacement holding a break is refused, and a malformed claim replacement is refused while prose after the fence is allowed', () => {
  const withBreak = SPLICE_FILE.replace('```\r\n\r\n## B10', '```\r\n\r\n---\r\n\r\nweb: 0 queries, 0 page fetches\r\n\r\n## B10');
  const out = spliceText(withBreak, { heading: '## B1' }, B1_REDACTED);
  assert.equal(out.text, withBreak.replace('see A2 in the other file', 'see <id> in the other file'));
  assert.match(out.text, /\r\n---\r\n\r\nweb: 0 queries/);
  assert.throws(() => spliceText(SPLICE_FILE, { heading: '## B1' }, `${B1_REDACTED}---\nmore\n`), /another heading or a "---" break/);
  assert.throws(() => spliceText(SPLICE_FILE, { heading: '## B1' }, '## B1 — first\nSeverity: HIGH\nsure, here you go\n'), /not a well-formed claim block .*Basis/);
  const withProse = `${B1_REDACTED}Related to the retry path.\n`;
  assert.match(spliceText(SPLICE_FILE, { heading: '## B1' }, withProse).text, /```\r\nRelated to the retry path\.\r\n\r\n## B10/);
});

test('spliceText: --match-line replaces or deletes one exact line, fenced lines included, and refuses a line that occurs twice', () => {
  const out = spliceText(SPLICE_FILE, { line: 'see A2 in the other file' }, 'see <id> in the other file');
  assert.equal(out.text, SPLICE_FILE.replace('see A2 in the other file', 'see <id> in the other file'));
  assert.equal(spliceText(SPLICE_FILE, { line: 'see A2 in the other file' }, '').text, SPLICE_FILE.replace('see A2 in the other file\r\n', ''));
  assert.throws(() => spliceText(SPLICE_FILE, { line: 'Severity: LOW' }, 'x'), /2 matches .*lines 13, 19/);
  assert.throws(() => spliceText(SPLICE_FILE, { line: '```' }, ''), /2 matches|unterminated/);
});

test('CLI splice: --with-result takes a dispatcher result.json finalMessage, writes the file atomically, and leaves it unchanged on a refusal', async (t) => {
  const dir = await tempDir(t, 'splice-cli-');
  const file = path.join(dir, 'B-findings.md');
  await fs.writeFile(file, SPLICE_FILE);
  const result = path.join(dir, 'result.json');
  await fs.writeFile(result, JSON.stringify({ finalMessage: 'Extra words before\n## B1 — first\n' }));
  let r = await runCli(['splice', '--file', file, '--match-heading', '## B1', '--with-result', result]);
  assert.equal(r.status, 1);
  assert.equal(await fs.readFile(file, 'utf8'), SPLICE_FILE, 'unchanged on refusal');
  await fs.writeFile(result, JSON.stringify({ finalMessage: B1_REDACTED }));
  r = await runCli(['splice', '--file', file, '--match-heading', '## B1', '--with-result', result]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /replaced line\(s\) 3-10 .* with 8 line\(s\)/);
  assert.equal(await fs.readFile(file, 'utf8'), SPLICE_FILE.replace('see A2 in the other file', 'see <id> in the other file'));
  assert.deepEqual((await fs.readdir(dir)).sort(), ['B-findings.md', 'result.json'], 'no temp file left');
  assert.throws(() => parseArgs(['splice', '--file', file, '--match-heading', '## B1', '--match-line', 'x', '--with', 'w']), /exactly one of --match-heading and --match-line/);
  assert.throws(() => parseArgs(['splice', '--file', file, '--match-heading', 'B1', '--with', 'w']), /Markdown heading start/);
  assert.throws(() => parseArgs(['scan', '--in', 'x', '--file', 'y']), /--file is only accepted by splice/);
});

test('CLI splice: several --match-line/--with pairs fix several lines in one atomic write, and one bad pair leaves the file unchanged', async (t) => {
  const dir = await tempDir(t, 'splice-pairs-');
  const file = path.join(dir, 'A-findings.md');
  const original = '## A1 — t\nEvidence:\n```text\nsee A11 harness\nrun A11 again\n```\n';
  await fs.writeFile(file, original);
  const w1 = path.join(dir, 'w1.txt');
  const w2 = path.join(dir, 'w2.txt');
  await fs.writeFile(w1, 'see the harness from the retry claim\n');
  await fs.writeFile(w2, 'run that harness again\n');
  const bad = await runCli(['splice', '--file', file, '--match-line', 'see A11 harness', '--with', w1, '--match-line', 'no such line', '--with', w2]);
  assert.equal(bad.status, 1);
  assert.equal(await fs.readFile(file, 'utf8'), original, 'the good first pair is not written when a later pair fails');
  const r = await runCli(['splice', '--file', file, '--match-line', 'see A11 harness', '--with', w1, '--match-line', 'run A11 again', '--with', w2]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /replaced 2 line\(s\)/);
  assert.equal(await fs.readFile(file, 'utf8'), original.replace('see A11 harness', 'see the harness from the retry claim').replace('run A11 again', 'run that harness again'));
  assert.throws(() => parseArgs(['splice', '--file', file, '--match-line', 'a', '--match-line', 'b', '--with', w1]), /exactly one --with per --match-line/);
  assert.throws(() => parseArgs(['splice', '--file', file, '--match-heading', '## A1', '--match-line', 'b', '--with', w1, '--with', w2]), /no --match-heading or --with-result/);
  assert.equal(parseArgs(['splice', '--file', file, '--match-line', 'a', '--with', w1]).matchLine, 'a', 'a single pair keeps the old shape');
});

test('CLI splice --match-line-file: a line with double quotes is replaced through the file, a two-line file is refused, and it mixes with --match-line in order', async (t) => {
  const dir = await tempDir(t, 'splice-line-file-');
  const file = path.join(dir, 'A-findings.md');
  const quoted = 'run "A11 harness" with --flag "x"';
  const original = `## A1 — t\nEvidence:\n\`\`\`text\n${quoted}\nplain A11 line\n\`\`\`\n`;
  await fs.writeFile(file, original);
  const w1 = path.join(dir, 'w1.txt');
  const w2 = path.join(dir, 'w2.txt');
  await fs.writeFile(w1, 'run "the harness" with --flag "x"\n');
  await fs.writeFile(w2, 'plain line\n');
  const lineFile = path.join(dir, 'line.txt');
  await fs.writeFile(lineFile, `${quoted}\r\n`);
  const one = await runCli(['splice', '--file', file, '--match-line-file', lineFile, '--with', w1]);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), original.replace(quoted, 'run "the harness" with --flag "x"'));

  await fs.writeFile(file, original);
  const twoLines = path.join(dir, 'two.txt');
  await fs.writeFile(twoLines, `${quoted}\nplain A11 line\n`);
  const refused = await runCli(['splice', '--file', file, '--match-line-file', twoLines, '--with', w1]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--match-line-file .*more than one line/);
  assert.equal(await fs.readFile(file, 'utf8'), original, 'a refused file leaves the target unchanged');

  const second = path.join(dir, 'second.txt');
  await fs.writeFile(second, 'plain A11 line');
  const mixed = await runCli(['splice', '--file', file, '--match-line-file', lineFile, '--with', w1, '--match-line', 'plain A11 line', '--with', w2]);
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.match(mixed.stdout, /replaced 2 line\(s\)/);
  assert.equal(await fs.readFile(file, 'utf8'), original.replace(quoted, 'run "the harness" with --flag "x"').replace('plain A11 line', 'plain line'));

  await fs.writeFile(file, original);
  const reversed = await runCli(['splice', '--file', file, '--match-line', quoted, '--with', w1, '--match-line-file', second, '--with', w2]);
  assert.equal(reversed.status, 0, reversed.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), original.replace(quoted, 'run "the harness" with --flag "x"').replace('plain A11 line', 'plain line'));
  assert.match((await runCli(['splice', '--file', file, '--match-line-file', path.join(dir, 'missing.txt'), '--with', w1])).stderr, /--match-line-file: could not read/);
});

test('CLI validate: warns (exit 0) on a citation past the end of the cited file, narrows a bare name to the file the --packet names, and stays quiet for an in-range line, an ambiguous name or a file found nowhere', async (t) => {
  const dir = await tempDir(t, 'validate-cite-');
  const src = path.join(dir, 'src');
  await fs.mkdir(path.join(src, 'X_DEVICE'), { recursive: true });
  await fs.mkdir(path.join(src, 'Y_DEVICE'), { recursive: true });
  await fs.writeFile(path.join(src, 'X_DEVICE', 'Parser.py'), 'a\n'.repeat(50));
  await fs.writeFile(path.join(src, 'Y_DEVICE', 'Parser.py'), 'b\n'.repeat(400));
  const p1 = path.join(dir, 'phase1');
  await fs.mkdir(p1);
  const block = (id, cite) => `## ${id} — claim\nSeverity: LOW\nBasis: STATIC_TRACE\nEvidence strength: DETERMINISTIC\nSame shape elsewhere: none found\nEvidence:\n\`\`\`text\n${cite}  reads the value\n\`\`\`\n\n`;
  await fs.writeFile(path.join(p1, 'A-findings.md'), `# Seat A findings\n\n${block('A1', 'Parser.py:120')}${block('A2', 'X_DEVICE/Parser.py:500-510')}${block('A3', 'X_DEVICE/Parser.py:40')}${block('A4', 'Missing.py:9999')}${block('A5', 'X_DEVICE/Parser.py:45-60')}`);
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${block('B1', 'Parser.py:10')}`);
  const packet = path.join(dir, 'task-packet.md');
  await fs.writeFile(packet, 'Review X_DEVICE/Parser.py and its callers.\n');
  const plain = await runCli(['validate', '--phase1-dir', p1, '--source-dir', src]);
  assert.equal(plain.status, 0, plain.stderr);
  const plainWarnings = plain.stderr.split('\n').filter((l) => l.includes('WARNING'));
  assert.deepEqual(plainWarnings.map((l) => /seat (\w) (\w+) cites (\S+?),/.exec(l).slice(1)), [['A', 'A2', 'X_DEVICE/Parser.py:500-510'], ['A', 'A5', 'X_DEVICE/Parser.py:45-60']], 'without the packet a bare Parser.py is ambiguous (Y_DEVICE has 400 lines)');
  const withPacket = await runCli(['validate', '--phase1-dir', p1, '--source-dir', src, '--packet', packet]);
  assert.equal(withPacket.status, 0, withPacket.stderr);
  const packetWarnings = withPacket.stderr.split('\n').filter((l) => l.includes('WARNING'));
  assert.deepEqual(packetWarnings.map((l) => /seat (\w) (\w+) cites (\S+?),/.exec(l).slice(1)), [['A', 'A1', 'Parser.py:120'], ['A', 'A2', 'X_DEVICE/Parser.py:500-510'], ['A', 'A5', 'X_DEVICE/Parser.py:45-60']]);
  assert.match(packetWarnings[0], /but X_DEVICE\/Parser\.py has 50 lines/);
  assert.match(withPacket.stdout, /validate clean/, 'a wrong line number is a warning, not a refusal');
});

test('CLI validate: a bare name with a root-level file is not narrowed away from it by a packet that names a subfolder file', async (t) => {
  const dir = await tempDir(t, 'validate-cite-root-');
  const src = path.join(dir, 'src');
  await fs.mkdir(path.join(src, 'sub'), { recursive: true });
  await fs.writeFile(path.join(src, 'README.md'), 'a\n'.repeat(320));
  await fs.writeFile(path.join(src, 'sub', 'README.md'), 'b\n'.repeat(10));
  const p1 = path.join(dir, 'phase1');
  await fs.mkdir(p1);
  const block = (id, cite) => `## ${id} — claim\nSeverity: LOW\nBasis: STATIC_TRACE\nEvidence strength: DETERMINISTIC\nSame shape elsewhere: none found\nEvidence:\n\`\`\`text\n${cite}  states the value\n\`\`\`\n\n`;
  await fs.writeFile(path.join(p1, 'A-findings.md'), `# Seat A findings\n\n${block('A1', 'README.md:310')}${block('A2', 'README.md:400')}`);
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${block('B1', 'sub/README.md:5')}`);
  const packet = path.join(dir, 'task-packet.md');
  await fs.writeFile(packet, 'Review sub/README.md and the files it describes.\n');
  const r = await runCli(['validate', '--phase1-dir', p1, '--source-dir', src, '--packet', packet]);
  assert.equal(r.status, 0, r.stderr);
  const warnings = r.stderr.split('\n').filter((l) => l.includes('WARNING'));
  assert.deepEqual(warnings.map((l) => /seat (\w) (\w+) cites (\S+?),/.exec(l).slice(1)), [['A', 'A2', 'README.md:400']]);
  assert.match(warnings[0], /but README\.md has 320 lines/);
});

test('CLI validate: a cited or packet-named path with "~" inside a name (Windows short names) is read whole', async (t) => {
  const dir = await tempDir(t, 'validate-cite-short-');
  const src = path.join(dir, 'src');
  for (const sub of ['RUNNER~1', '1', 'AB~1', 'Y']) await fs.mkdir(path.join(src, sub), { recursive: true });
  await fs.writeFile(path.join(src, 'RUNNER~1', 'x.js'), 'a\n');
  await fs.writeFile(path.join(src, '1', 'x.js'), 'a\n'.repeat(500));
  await fs.writeFile(path.join(src, 'AB~1', 'Parser.py'), 'a\n'.repeat(50));
  await fs.writeFile(path.join(src, 'Y', 'Parser.py'), 'a\n'.repeat(400));
  await fs.writeFile(path.join(src, 'notes.md'), 'a\n');
  const p1 = path.join(dir, 'phase1');
  await fs.mkdir(p1);
  const block = (id, cite) => `## ${id} — claim\nSeverity: LOW\nBasis: STATIC_TRACE\nEvidence strength: DETERMINISTIC\nSame shape elsewhere: none found\nEvidence:\n\`\`\`text\n${cite}  reads the value\n\`\`\`\n\n`;
  await fs.writeFile(path.join(p1, 'A-findings.md'), `# Seat A findings\n\n${block('A1', 'RUNNER~1/x.js:99')}${block('A2', 'C:\\Users\\RUNNER~1\\x.js:9999')}${block('A3', 'Parser.py:120')}${block('A4', '~~notes.md:999~~')}${block('A5', '~/x.js:9999')}${block('A6', 'https://h/x.js:9999')}`);
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${block('B1', 'notes.md:1')}`);
  const packet = path.join(dir, 'task-packet.md');
  await fs.writeFile(packet, 'Review AB~1/Parser.py and its callers.\n');
  const r = await runCli(['validate', '--phase1-dir', p1, '--source-dir', src, '--packet', packet]);
  assert.equal(r.status, 0, r.stderr);
  const warnings = r.stderr.split('\n').filter((l) => l.includes('WARNING'));
  assert.deepEqual(warnings.map((l) => /seat (\w) (\w+) cites (\S+?), but (\S+)/.exec(l).slice(2)), [
    ['A1', 'RUNNER~1/x.js:99', 'RUNNER~1/x.js'],
    ['A3', 'Parser.py:120', 'AB~1/Parser.py'],
    ['A4', 'notes.md:999', 'notes.md'],
  ]);
});

test('step: an argument error is code 2 with the one error line; there is no help text', async () => {
  const r = await runCli(['audit-prep', '--audit-depth', 'full']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'blind-relabel: --audit-depth is only accepted by translate\n');
  assert.equal(r.stdout, '');
  const unknown = await runCli(['bogus-sub']);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stderr, 'blind-relabel: unknown subcommand "bogus-sub"\n');
  assert.equal((await runCli(['--help'])).status, 2, '--help is an unknown subcommand');
});

// These identity-term tests, like the older scan tests, assume an OS temp path with no vendor word in it.
const RUNTIME_TERMS = [
  ['SendMessage', 'The SendMessage call reached the reviewer.'],
  ['spawn_agent', 'The spawn_agent call started the second pass.'],
  ['Sonnet', 'The Sonnet reviewer found this first.'],
  ['haiku', 'The haiku model agreed with the finding.'],
];

test('scanText: identity terms -- the runtime tool names and the short Claude model aliases hard-stop as whole words, and the CLI names and "opus" were already covered', async () => {
  for (const [term, line] of RUNTIME_TERMS) {
    const { identityHits, selfIdHits } = await scanText(line, undefined);
    assert.equal(identityHits.length + selfIdHits.length, 1, term);
  }
  for (const covered of ['claude-dispatch', 'codex-dispatch', 'opencode-dispatch', 'opus']) {
    assert.equal((await scanText(`The ${covered} step ran.`, undefined)).identityHits.length, 1, covered);
  }
  for (const miss of ['sonnets', 'haikus', 'haiku_parser', 'resendMessage', 'spawn_agents']) {
    const { identityHits, selfIdHits, otherHits } = await scanText(`The ${miss} step ran.`, undefined);
    assert.equal(identityHits.length + selfIdHits.length + otherHits.length, 0, `${miss} is not a whole-word match`);
  }
  const selfId = await scanText('As Sonnet I ran the suite.\nI think haiku wrote this.', undefined);
  assert.equal(selfId.selfIdHits.length, 2);
});

test('scanText: identity terms -- a term the target itself uses is exempt only in a quotation of target text, and a fenced mention stays exempt', async (t) => {
  for (const [term, line] of RUNTIME_TERMS) {
    const dir = await tempDir(t, 'identity-term-');
    await fs.writeFile(path.join(dir, 'SKILL.md'), `This skill documents ${term} for its readers.\n`);
    assert.equal((await scanText(line, dir)).identityHits.length, 1, `${term} in the reviewer's own words`);
    const { identityHits, otherHits } = await scanText(line, dir, [], `${line}\n`);
    assert.equal(identityHits.length, 0, term);
    assert.equal(otherHits.length, 1, term);
    assert.equal(otherHits[0].targetDerived, true, term);
    assert.equal((await scanText(`\`\`\`\n${line}\n\`\`\`\n`, undefined)).identityHits.length, 0, `${term} inside a fence`);
  }
});

test('scanText: identity terms -- a vendor word inside a file path is a hit unless the target has that path, in a git work tree and in a plain folder', async (t) => {
  const line = 'See models/sonnet/render.py:12 and tools/spawn_agent.py for the call.';
  assert.equal((await scanText(line, undefined)).identityHits.length, 1);
  const plain = await tempDir(t, 'identity-path-');
  await fs.mkdir(path.join(plain, 'models', 'sonnet'), { recursive: true });
  await fs.mkdir(path.join(plain, 'tools'));
  await fs.writeFile(path.join(plain, 'models', 'sonnet', 'render.py'), '');
  await fs.writeFile(path.join(plain, 'tools', 'spawn_agent.py'), '');
  const walked = await scanText(line, plain);
  assert.equal(walked.identityHits.length, 0);
  assert.equal(walked.otherHits.length, 1);
  const repo = await tempDir(t, 'identity-path-git-');
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  await fs.mkdir(path.join(repo, 'models', 'sonnet'), { recursive: true });
  await fs.writeFile(path.join(repo, 'models', 'sonnet', 'render.py'), '');
  await fs.mkdir(path.join(repo, 'tools'));
  await fs.writeFile(path.join(repo, 'tools', 'spawn_agent.py'), '');
  git('add', '.');
  assert.equal((await scanText(line, repo)).identityHits.length, 0);
  const partial = await tempDir(t, 'identity-path-partial-');
  await fs.writeFile(path.join(partial, 'spawn_agent.py'), '');
  const one = await scanText('See models/sonnet/render.py:12 for the call.', partial);
  assert.equal(one.identityHits.length, 1, 'only the term the target lacks stays a hard stop');
});

test('host, transport, provider and model fields of run.json never enter the audit staging folder, the auditor brief or a peer view [slow]', async (t) => {
  const root = await tempDir(t, 'identity-run-');
  const runDir = path.join(root, 'run');
  const p1 = path.join(runDir, 'phase1');
  const privateDir = path.join(runDir, 'phase3-private');
  const target = path.join(root, 'target');
  for (const d of [p1, privateDir, target]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(target, 'x.js'), 'x\n');
  await fs.writeFile(path.join(p1, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n## Rebuttals (from B) of A claims\n\n### A1\nClaim: A1\nAction: DISPUTE\nCounter-fact: x.js:1 guards it\n`);
  await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'LOW')}\n## Rebuttals (from A) of B claims\n\n### B1\nClaim: B1\nAction: CONCEDE\n`);
  const mapping = path.join(privateDir, 'seat-to-audit-label.json');
  await fs.writeFile(mapping, '{"A":"X","B":"Y"}\n');
  const unique = { host: 'descriptor-host-zq', model: 'descriptor-model-zq', provider: 'descriptor-provider-zq', sessionId: 'descriptor-session-zq' };
  const actor = (role) => ({ role, provider: unique.provider, runtime: 'claude', model: unique.model, effort: null, transport: 'cli', sessionId: unique.sessionId, outputDir: path.join(p1, `seat-${role}`), resultPath: null, worktreePath: null });
  await fs.writeFile(path.join(runDir, 'run.json'), JSON.stringify({
    skill: 'cross-review', skillDir: root, targetDir: target, host: unique.host, flags: { auditDepth: 'light', falsification: false, mode: 'adversarial' },
    fingerprint: null, seatA: actor('A'), seatB: actor('B'), auditor: actor('auditor'), verifiers: [],
  }));
  const descriptorText = await fs.readFile(path.join(runDir, 'run.json'), 'utf8');
  for (const value of Object.values(unique)) assert.ok(descriptorText.includes(value), `control: run.json holds ${value}`);
  const packet = path.join(root, 'task-packet.md');
  await fs.writeFile(packet, '# Task\nReview x.js\n');
  const outDir = path.join(root, 'audit-input');
  const p2 = path.join(root, 'phase2');
  await fs.mkdir(p2);
  for (const name of ['peer-view-for-A.md', 'peer-view-for-B.md']) await fs.writeFile(path.join(p2, name), '# Peer findings\n');
  const prep = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2, '--packet', packet]);
  assert.equal(prep.status, 0, prep.stderr);
  const brief = path.join(outDir, 'auditor-brief.txt');
  const { runStep: buildBrief } = await import('../build-brief.mjs');
  const built = await buildBrief(['--mode', 'auditor', '--packet', packet, '--audit-dir', outDir, '--target-dir', target, '--run-dir', runDir, '--out', brief]);
  assert.equal(built.code, 0, built.stderr);
  const peerView = path.join(root, 'peer-view-for-B.md');
  assert.equal((await runCli(['relabel', '--in', path.join(p1, 'A-findings.md'), '--out', peerView, '--from', 'A', '--to', 'P'])).status, 0);
  const files = [...(await fs.readdir(outDir)).map((f) => path.join(outDir, f)), peerView];
  assert.ok(files.length >= 5, files.join(', '));
  for (const file of files) {
    const text = await fs.readFile(file, 'utf8');
    for (const value of Object.values(unique)) assert.ok(!text.includes(value), `${path.basename(file)} leaks ${value}`);
    if (path.basename(file) !== 'review-protocol.md') assert.doesNotMatch(text, /"(?:transport|runtime|provider|sessionId)"\s*:/, path.basename(file));
  }
});

test('scorecard: the header shows the concession rate, and a tag table groups findings by the packet tags in the claim headings', () => {
  const finding = (id, origins, severity, state, responses) => ({
    id, origins, independently_discovered: false, severity, basis: 'EXECUTED', evidence_strength: 'REPRODUCED',
    peer_responses: responses, auditor_check: { result: 'CONFIRMED' }, final_state: state,
  });
  const doc = { audit_depth: 'full', findings: [
    finding('F1', ['A1'], 'HIGH', 'settled-agree', [{ claim: 'A1', response: 'conceded' }]),
    finding('F2', ['A2', 'B1'], 'LOW', 'settled-agree', [{ claim: 'A2', response: 'conceded' }, { claim: 'B1', response: 'conceded' }]),
    finding('F3', ['B2'], 'MEDIUM', 'unresolved-low-stakes', [{ claim: 'B2', response: 'unaddressed' }]),
  ] };
  const tags = new Map([['A1', ['AC-1']], ['A2', ['AC-1', 'AC-2']], ['B1', ['AC-2']], ['B2', []]]);
  const out = scorecardMarkdown(doc, tags);
  const lines = out.split('\n');
  assert.match(lines[1], /Audit depth: full\. Peer responses: 3 conceded, 0 disputed, 1 unaddressed \(75% conceded\)\.$/);
  const at = lines.indexOf('| Tag | Findings | Highest severity | Final states |');
  assert.ok(at > 0, out);
  assert.deepEqual(lines.slice(at + 2, at + 4), ['| AC-1 | F1, F2 | HIGH | settled-agree |', '| AC-2 | F2 | LOW | settled-agree |']);
  assert.ok(!out.includes('| AC-3 |'));
  assert.ok(!scorecardMarkdown(doc).includes('| Tag |'), 'no tag table without the phase 1 headings');
  assert.ok(!scorecardMarkdown(doc, new Map([['A1', []]])).includes('| Tag |'), 'no tag table when no heading carries a tag');
  assert.equal(scorecardMarkdown({ findings: [finding('F1', ['A1'], 'LOW', 'settled-agree', [])] }).split('\n')[1].includes('Peer responses'), false, 'no responses, no figure');
});

test('scorecard: a disputed finding\'s Note quotes the counter_fact the auditor copied, and translate checks the field', () => {
  const base = (state, extra) => ({
    id: 'F1', origins: ['A1'], severity: 'HIGH', final_state: state, auditor_check: { result: state === 'settled-refuted' ? 'REFUTED' : 'CONFIRMED' },
    peer_responses: [{ claim: 'A1', response: 'disputed-with-counter-fact', ...extra }],
  });
  const quoted = scorecardMarkdown({ findings: [base('unresolved-high-stakes', { counter_fact: 'the loop already includes the bound' })] });
  assert.match(quoted, /peer counter-fact not tested: "the loop already includes the bound"; an auditor confirmation alone cannot settle it/);
  assert.match(scorecardMarkdown({ findings: [base('settled-refuted', { counter_fact: 'the function is never called' })] }), /refuted by peer counter-fact, auditor check: "the function is never called"/);
  assert.match(scorecardMarkdown({ findings: [base('unresolved-high-stakes', {})] }), /peer counter-fact not tested; an auditor confirmation/, 'without the field the Note is as before');
});

test('CLI translate: peer_responses[].counter_fact must be one short line and only on a disputed-with-counter-fact response', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'blind-relabel-counter-fact-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mappingPath = path.join(dir, 'mapping.json');
  await fs.writeFile(mappingPath, JSON.stringify({ A: 'X', B: 'Y' }));
  const translate = async (name, response) => {
    const auditPath = path.join(dir, name + '-audit.json');
    const outPath = path.join(dir, name + '-findings.json');
    await fs.writeFile(auditPath, JSON.stringify({ findings: [validFinding({ origins: ['X4'], severity: 'LOW', final_state: 'unresolved-low-stakes', auditor_check: { result: 'CONFIRMED', basis: 'EXECUTED', evidence: 'rerun' }, peer_responses: [response] })] }));
    const result = await runCli(['translate', '--in', auditPath, '--out', outPath, '--mapping', mappingPath]);
    return { result, outPath };
  };
  const ok = await translate('ok', { claim: 'X4', response: 'disputed-with-counter-fact', counter_fact: 'the loop already includes the bound' });
  assert.equal(ok.result.status, 0, ok.result.stderr);
  assert.equal(JSON.parse(await fs.readFile(ok.outPath, 'utf8')).findings[0].peer_responses[0].counter_fact, 'the loop already includes the bound');
  const two = await translate('two', { claim: 'X4', response: 'disputed-with-counter-fact', counter_fact: 'first line' + String.fromCharCode(10) + 'second line' });
  assert.notEqual(two.result.status, 0);
  assert.match(two.result.stderr, /counter_fact that is not one non-empty line of at most 240 characters/);
  const long = await translate('long', { claim: 'X4', response: 'disputed-with-counter-fact', counter_fact: 'x'.repeat(241) });
  assert.match(long.result.stderr, /not one non-empty line of at most 240 characters/);
  const wrong = await translate('wrong', { claim: 'X4', response: 'conceded', counter_fact: 'a counter-fact on a concession' });
  assert.match(wrong.result.stderr, /counter_fact on a "conceded" response; only disputed-with-counter-fact carries one/);
});

test('extractClaimBlocks: a level word with a trailing note counts as that level, two levels stay unrecognized', () => {
  const text = [
    '## A1 — note after level',
    'Severity: MEDIUM (acceptance and documentation risk; not a crash)',
    'Basis: STATIC_TRACE - read the code path',
    'Evidence strength: SUPPORTED, by two call sites',
    'Evidence: e',
    '',
    '## A2 — two levels',
    'Severity: HIGH or MEDIUM',
    'Basis: EXECUTED',
    'Evidence strength: REPRODUCED',
    'Evidence: e',
    '',
  ].join('\n');
  const blocks = extractClaimBlocks(text).blocks;
  const byId = (id) => (blocks instanceof Map ? blocks.get(id) : blocks.find((b) => b.id === id));
  assert.deepEqual(claimBlockProblems(byId('A1')), []);
  assert.equal(byId('A1').severity, 'MEDIUM');
  assert.deepEqual(claimBlockProblems(byId('A2')), ['Severity value "HIGH or MEDIUM" is not exactly one of CRITICAL|HIGH|MEDIUM|LOW']);
  assert.deepEqual(claimBlockProblems({ severity: null, basis: 'EXECUTED', evidenceStrength: 'REPRODUCED', evidence: 'e' }), ['no recognized "Severity:" line'], 'a missing line keeps its own message');
});

test('extractClaimBlocks: two levels in one Severity line stay unrecognized whatever the separator', () => {
  const claim = (value) => ['## A1 - x', `Severity: ${value}`, 'Basis: EXECUTED', 'Evidence strength: REPRODUCED', 'Evidence: e', ''].join(String.fromCharCode(10));
  const sev = (value) => extractClaimBlocks(claim(value)).blocks.get('A1').severity;
  for (const value of ['MEDIUM-HIGH', 'HIGH, MEDIUM', 'HIGH; MEDIUM', 'HIGH (or MEDIUM)', 'LOW: maybe CRITICAL', 'HIGH - MEDIUM if exploitable']) {
    assert.equal(SEVERITY_OK.has(sev(value)), false, `${value} is ambiguous`);
  }
  assert.equal(sev('MEDIUM (docs risk)'), 'MEDIUM');
  assert.equal(sev('HIGH - needs a fix before release'), 'HIGH');
  assert.equal(sev('LOW: cosmetic'), 'LOW');
});
const SEVERITY_OK = new Set(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);

test('scan: an identity hit names the matched token, so a redaction round fixes the right word', async (t) => {
  const root = await tempDir(t, 'token-named-');
  const input = path.join(root, 'f.md');
  await fs.writeFile(input, 'The Claude reviewer found this.\n');
  const r = await runCli(['scan', '--in', input]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /IDENTITY line 1 \[matched: [^\]]*claude[^\]]*\]/i);
});

test('scan: the run\'s seat-lettered file and folder names count as seat mentions; audit labels do not', async (t) => {
  const root = await tempDir(t, 'seat-files-');
  const input = path.join(root, 'f.md');
  const names = ['A-findings.md', 'B-rebuttals-raw.md', 'brief-A.txt', 'delta-brief-B.txt', 'prompt-A.txt', 'peer-view-for-B.md', 'redact-A/', 'phase1/A/result.json', 'phase2\\B\\delta-brief.txt'];
  for (const name of names) {
    for (const line of [`My brief and my output were ${name} in the run folder.`, `The text of ${name} is complete.`]) {
      await fs.writeFile(input, `${line}\n`);
      const r = await runCli(['scan', '--in', input]);
      assert.equal(r.status, 1, `${line} -> ${r.stdout}${r.stderr}`);
    }
  }
  await fs.writeFile(input, 'My notes cite X-findings.md, brief-Y.txt, phase1/AB/ and a B-tree.md file. The migration in phase2/B drops the index; the redact-A branch and docs/phase1/A are stale.\n');
  const clean = await runCli(['scan', '--in', input]);
  assert.equal(clean.status, 0, clean.stderr);
});

test('scan: a line with both a vendor word and a seat mention names both in the matched label', async (t) => {
  const root = await tempDir(t, 'both-named-');
  const input = path.join(root, 'f.md');
  await fs.writeFile(input, 'The Claude reviewer and seat B disagree here.\n');
  const r = await runCli(['scan', '--in', input]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /IDENTITY line 1 \[matched: [^\]]*claude[^\]]*a seat mention\]/i);
});

test('Linux round linux-r2 F8, F9 and O3: the one-rewrite claim check reads both seats, stops on an unreadable folder, and prints nothing', async (t) => {
  const A = `# Seat A findings\n\n${claimBlock('A1', 'LOW', 'Fixture row:\n```\nB1 is the cell\n```\n')}\n## Checks performed\nBlocked: none\n`;
  const B = `# Seat B findings\n\n${claimBlock('B1', 'LOW')}\n## Checks performed\nBlocked: none\n`;
  const both = await seatClaimProblems({ A, B });
  assert.match(both.A.join(' | '), /claim ID "B1" inside a fence/, 'the peer claim ID in seat A\'s code');
  assert.deepEqual(both.B, []);
  const unclosed = await seatClaimProblems({ A: `# Seat A findings\n\n${claimBlock('A1')}\n\`\`\`\nopen\n`, B });
  assert.match(unclosed.A.join(), /unterminated fenced code block/);
  assert.deepEqual(unclosed.B, [], 'the other seat is still checked');
  // Windows round win-r3 B5: a peer file that cannot be parsed still lends its claim IDs to the other seat's code check.
  const bWithPeerId = `# Seat B findings\n\n${claimBlock('B1', 'LOW', 'Row:\n```\nA1 is the cell\n```\n')}\n## Checks performed\nBlocked: none\n`;
  const brokenPeer = await seatClaimProblems({ A: `# Seat A findings\n\n${claimBlock('A1')}\n\`\`\`\nopen\n`, B: bWithPeerId });
  assert.match(brokenPeer.B.join(' | '), /claim ID "A1" inside a fence/, 'win-r3 B5: found in the first rewrite');
  // Windows round win-r4 A3: also a peer heading that sits after the stray fence opener.
  const bWithLaterId = `# Seat B findings\n\n${claimBlock('B1', 'LOW', 'Row:\n```\nA2 is the cell\n```\n')}\n## Checks performed\nBlocked: none\n`;
  const strayOpener = await seatClaimProblems({ A: `# Seat A findings\n\n${claimBlock('A1')}\n\`\`\`\nopen\n\n${claimBlock('A2')}\n`, B: bWithLaterId });
  assert.match(strayOpener.B.join(' | '), /claim ID "A2" inside a fence/, 'win-r4 A3: a heading after the stray opener');
  const target = await fs.mkdtemp(path.join(os.tmpdir(), 'claim-check-'));
  t.after(() => fs.rm(target, { recursive: true, force: true }));
  await assert.rejects(seatClaimProblems({ A, B }, { targetDir: target, sourceDirs: [path.join(target, 'gone')] }), (err) => !Array.isArray(err), 'a missing source folder stops the step');
  // A dangling link is a file the target read logs as skipped: that line must stay out of review-run's output.
  const noisy = await fs.mkdtemp(path.join(os.tmpdir(), 'claim-check-noisy-'));
  t.after(() => fs.rm(noisy, { recursive: true, force: true }));
  let linked = true;
  await fs.symlink(path.join(noisy, 'gone.md'), path.join(noisy, 'dangling.md')).catch(() => { linked = false; });
  if (!linked) t.diagnostic('no symlink here: only the plain target is checked');
  const written = [];
  const real = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { written.push(String(chunk)); return true; };
  try {
    await seatClaimProblems({ A, B }, { targetDir: linked ? noisy : target });
  } finally {
    process.stderr.write = real;
  }
  assert.deepEqual(written.filter((l) => l.includes('blind-relabel:')), [], 'nothing printed past review-run\'s output');
});
test('translateFindings: a REFUTED auditor_check or verifier file with Basis INFERENCE is refused; SOURCE_CITATION and STATIC_TRACE still refute', async (t) => {
  const refutedBy = (basis) => JSON.stringify({ findings: [validFinding({
    peer_responses: [{ claim: 'X3', response: 'conceded' }, { claim: 'Y7', response: 'unaddressed' }],
    auditor_check: { result: 'REFUTED', basis, evidence: 'checked it' }, final_state: 'settled-refuted',
  })] });
  await assert.rejects(translateFindings(refutedBy('INFERENCE'), { A: 'X', B: 'Y' }, null, null), /auditor_check\.result "REFUTED" with basis "INFERENCE"/);
  for (const basis of ['SOURCE_CITATION', 'STATIC_TRACE', 'EXECUTED']) {
    assert.equal((await translateFindings(refutedBy(basis), { A: 'X', B: 'Y' }, null, null)).findings[0].final_state, 'settled-refuted', basis);
  }
  // INCONCLUSIVE and CONFIRMED with INFERENCE stay valid: only a refutation needs shown evidence.
  const inconclusive = JSON.stringify({ findings: [validFinding({ auditor_check: { result: 'INCONCLUSIVE', basis: 'INFERENCE', evidence: 'could not tell' } })] });
  assert.equal((await translateFindings(inconclusive, { A: 'X', B: 'Y' }, null, null)).findings[0].auditor_check.result, 'INCONCLUSIVE');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'translate-inference-verifier-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cited = JSON.stringify({ findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'unaddressed' }], verifications: [{ claim: 'X3', verdict: 'REFUTED' }], final_state: 'settled-refuted' })] });
  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: REFUTED\nBasis: INFERENCE\nEvidence: it seems fine\n');
  await assert.rejects(translateFindings(cited, { A: 'X', B: 'Y' }, null, dir), /^Error: --verification-dir: .*Verdict REFUTED with Basis INFERENCE/);
  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: REFUTED\nBasis: STATIC_TRACE\nEvidence: a.js:3 returns early\n');
  assert.equal((await translateFindings(cited, { A: 'X', B: 'Y' }, null, dir)).findings[0].final_state, 'settled-refuted');
  await fs.writeFile(path.join(dir, 'verification-X3.md'), 'Claim: X3\nVerdict: INCONCLUSIVE\nBasis: INFERENCE\nEvidence: could not tell\n');
  const inconclusiveCited = JSON.stringify({ findings: [validFinding({ origins: ['X3'], peer_responses: [{ claim: 'X3', response: 'unaddressed' }], verifications: [{ claim: 'X3', verdict: 'INCONCLUSIVE' }], final_state: 'unresolved-high-stakes' })] });
  assert.equal((await translateFindings(inconclusiveCited, { A: 'X', B: 'Y' }, null, dir)).findings[0].final_state, 'unresolved-high-stakes');
});

test('translateFindings: the auditor may lower a severity with a reason but never raise it', async () => {
  const checked = (claimed, audited) => validFinding({ severity: claimed, auditor_check: { result: 'CONFIRMED', basis: 'STATIC_TRACE', evidence: 'traced it', severity: audited, severity_reason: 'only a label; no capacity depends on it' } });
  const run = (claimed, audited) => translateFindings(JSON.stringify({ findings: [checked(claimed, audited)] }), { A: 'X', B: 'Y' }, null, null);
  const lowered = await run('HIGH', 'LOW');
  assert.equal(lowered.findings[0].severity, 'HIGH');
  assert.equal(lowered.findings[0].severity_audited, 'LOW');
  for (const [claimed, audited] of [['LOW', 'HIGH'], ['MEDIUM', 'CRITICAL'], ['LOW', 'MEDIUM']]) {
    await assert.rejects(run(claimed, audited), /the auditor may only lower a severity/, `${claimed} to ${audited}`);
  }
});

test('translateFindings: dropped-speculative refuses a CRITICAL claim; a HIGH or lower speculative claim may still be dropped; an auditor cannot write severity_audited itself', async () => {
  const dropped = (severity) => JSON.stringify({ findings: [validFinding({
    origins: ['X3'], severity, evidence_strength: 'SPECULATIVE', peer_responses: [{ claim: 'X3', response: 'unaddressed' }],
    auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null }, final_state: 'dropped-speculative', evidence: ['X3 raised an unverified concern'],
  })] });
  await assert.rejects(translateFindings(dropped('CRITICAL'), { A: 'X', B: 'Y' }, null), /"dropped-speculative" but is CRITICAL/);
  for (const severity of ['HIGH', 'MEDIUM', 'LOW']) {
    assert.equal((await translateFindings(dropped(severity), { A: 'X', B: 'Y' }, null)).findings[0].final_state, 'dropped-speculative', severity);
  }
  // A raw severity_audited (any case) would bypass the guard and every severity check: only auditor_check.severity sets it.
  for (const raw of ['critical', 'CRITICAL', 'LOW']) {
    const withRaw = JSON.stringify({ findings: [{ ...JSON.parse(dropped('HIGH')).findings[0], severity_audited: raw }] });
    await assert.rejects(translateFindings(withRaw, { A: 'X', B: 'Y' }, null), /has a top-level severity_audited; translate sets it from auditor_check\.severity/, raw);
  }
});

test('audit-prep without --phase2-dir (no exchange ran) refuses a Phase 1 file holding a rebuttal section and writes nothing; clean files and a fenced heading pass', async (t) => {
  const { root, p1, target, mapping } = await f31Setup(t);
  const outDir = path.join(root, 'audit-input');
  const refused = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /seat A's Phase 1 file holds a rebuttal section .* no exchange ran/);
  await assert.rejects(fs.readdir(outDir), { code: 'ENOENT' });
  const bPath = path.join(p1, 'B-findings.md');
  await fs.writeFile(bPath, `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}\n## Rebuttals (from A) of B claims\n\n### B1\nClaim: B1\nAction: CONCEDE\n`);
  const aPath = path.join(p1, 'A-findings.md');
  await fs.writeFile(aPath, `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}`);
  const forgedB = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target]);
  assert.equal(forgedB.status, 1);
  assert.match(forgedB.stderr, /seat B's Phase 1 file holds a rebuttal section/);
  await fs.writeFile(bPath, `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}`);
  const clean = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target]);
  assert.equal(clean.status, 0, clean.stderr);
});

async function actionSetup(t, actionA1) {
  const dir = await tempDir(t, 'c12-action-');
  await fs.writeFile(path.join(dir, 'A-findings.md'),
    `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n## Rebuttals (from B) of A claims\n\n### A1\nClaim: A1\nAction: ${actionA1}\n`);
  await fs.writeFile(path.join(dir, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  return dir;
}

test('translateFindings: a peer_responses value the peer\'s rebuttal Action line contradicts is refused; a truthful value is accepted', async (t) => {
  const map = { A: 'X', B: 'Y' };
  const one = (response, extra = {}) => JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response }], ...extra })] });
  const dispute = await actionSetup(t, 'DISPUTE');
  await assert.rejects(translateFindings(one('conceded'), map, dispute), /"conceded" for "A1".*Action: DISPUTE/);
  await assert.rejects(translateFindings(one('unaddressed'), map, dispute), /"unaddressed" for "A1".*Action: DISPUTE/);
  const dropped = { evidence_strength: 'SPECULATIVE', auditor_check: { result: 'NOT_CHECKED', basis: null, evidence: null }, final_state: 'dropped-speculative', severity: 'LOW', evidence: ['a hunch'] };
  await assert.rejects(translateFindings(one('unaddressed', dropped), map, dispute), /"unaddressed" for "A1"/);
  const ok = await translateFindings(one('disputed-no-counter-fact', { final_state: 'unresolved-low-stakes', severity: 'LOW' }), map, dispute);
  assert.equal(ok.findings[0].peer_responses[0].response, 'disputed-no-counter-fact');
  const concede = await actionSetup(t, 'CONCEDE');
  await assert.rejects(translateFindings(one('disputed-with-counter-fact'), map, concede), /"disputed-with-counter-fact" for "A1".*Action: CONCEDE/);
  await assert.rejects(translateFindings(one('disputed-no-counter-fact'), map, concede), /Action: CONCEDE/);
  assert.equal((await translateFindings(one('conceded'), map, concede)).findings[0].peer_responses[0].response, 'conceded');
});

test('translateFindings: a claim with no CONCEDE/DISPUTE entry on its own file takes only "unaddressed"; a section a seat wrote into the peer file is ignored', async (t) => {
  const map = { A: 'X', B: 'Y' };
  const one = (response, extra = {}) => JSON.stringify({ findings: [validFinding({ origins: ['X1'], peer_responses: [{ claim: 'X1', response }], ...extra })] });
  const none = await tempDir(t, 'c12-none-');
  // An exchange ran (a rebuttal section exists) but it has no entry for A1.
  await fs.writeFile(path.join(none, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n## Rebuttals (from B) of A claims\n`);
  await fs.writeFile(path.join(none, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  await assert.rejects(translateFindings(one('conceded'), map, none), /"conceded" for "A1".*Action: \(none\)/);
  await assert.rejects(translateFindings(one('disputed-no-counter-fact', { final_state: 'unresolved-low-stakes', severity: 'LOW' }), map, none), /Action: \(none\)/);
  assert.equal((await translateFindings(one('unaddressed', { final_state: 'unresolved-low-stakes', severity: 'LOW' }), map, none)).findings[0].peer_responses[0].response, 'unaddressed');
  // An entry whose Action is not CONCEDE or DISPUTE counts as no entry, as the breakdown counts it.
  for (const bad of ['concede', 'PARTIAL']) {
    const dir = await actionSetup(t, bad);
    assert.equal((await translateFindings(one('unaddressed', { final_state: 'unresolved-low-stakes', severity: 'LOW' }), map, dir)).findings[0].peer_responses[0].response, 'unaddressed', bad);
  }
  // A CONCEDE that seat A wrote about B1 in its own file (read first) does not override the DISPUTE appended to B's file.
  const forged = await tempDir(t, 'c12-forged-');
  await fs.writeFile(path.join(forged, 'A-findings.md'), '# Seat A findings\n\n(no findings)\n\n## Rebuttals (from A) of B claims\n\n### B1\nClaim: B1\nAction: CONCEDE\n');
  await fs.writeFile(path.join(forged, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}\n## Rebuttals (from A) of B claims\n\n### B1\nClaim: B1\nAction: DISPUTE\n`);
  const oneY = (response) => JSON.stringify({ findings: [validFinding({ origins: ['Y1'], peer_responses: [{ claim: 'Y1', response }] })] });
  await assert.rejects(translateFindings(oneY('conceded'), map, forged), /"conceded" for "B1".*Action: DISPUTE/);
  // No rebuttal section at all: after an exchange (--exchange-ran) every claim was unanswered; without one the check is skipped.
  const bare = await tempDir(t, 'm2-bare-');
  await fs.writeFile(path.join(bare, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}`);
  await fs.writeFile(path.join(bare, 'B-findings.md'), '# Seat B findings\n\n(no findings)\n');
  await assert.rejects(translateFindings(one('conceded'), map, bare, undefined, [], 'full', true), /"conceded" for "A1".*Action: \(none\)/);
  assert.equal((await translateFindings(one('conceded'), map, bare)).findings[0].peer_responses[0].response, 'conceded');
});

test('falsificationBreakdown reads each seat\'s rebuttals from its own file only, as translate does', () => {
  const texts = {
    A: '# Seat A findings\n\n(no findings)\n\n## Rebuttals (from A) of B claims\n\n### B1\nClaim: B1\nAction: CONCEDE\n',
    B: `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}\n## Rebuttals (from A) of B claims\n\n### B1\nClaim: B1\nAction: DISPUTE\n`,
  };
  const out = falsificationBreakdown(texts);
  assert.equal(out.disputed, 1);
  assert.equal(out.conceded, 0);
  assert.deepEqual(out.disputed_ids, ['B1']);
});

test('audit-prep without --phase2-dir also refuses a lower-case or unspaced rebuttal heading', async (t) => {
  for (const heading of ['## rebuttals (from B) of A claims', '##Rebuttals (from B) of A claims']) {
    const { root, p1, target, mapping } = await f31Setup(t);
    await fs.writeFile(path.join(p1, 'A-findings.md'), `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n${heading}\n\n### A1\nClaim: A1\nAction: CONCEDE\n`);
    await fs.writeFile(path.join(p1, 'B-findings.md'), `# Seat B findings\n\n${claimBlock('B1', 'HIGH')}`);
    const res = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', path.join(root, 'audit-input'), '--target-dir', target]);
    assert.equal(res.status, 1, heading);
    assert.match(res.stderr, /holds a rebuttal section/, heading);
  }
});

test('rebuttalEvidence returns the same claim ids and actions as the rebuttal entries the exchange accepted, with fenced Evidence', () => {
  const text = `# Seat A findings\n\n${claimBlock('A1', 'HIGH')}\n${claimBlock('A2', 'LOW')}\n## Rebuttals (from B) of A claims\n\n`
    + '### A1\nClaim: A1\nAction: CONCEDE\nEvidence:\n```text\nsrc/x.py:9 raises\n```\nSuggested fix: none\n\n'
    + '### A2\nClaim: A2\nAction: DISPUTE\nEvidence: ran `node a.js` and it passes\n\n'
    + '### A1\nClaim: A1\nAction: DISPUTE\nEvidence: a second entry for A1\n';
  const got = rebuttalEvidence(text, 'A');
  const entries = parseRebuttalEntries(parseFenceLines(text).lines, 'A');
  const expected = new Map();
  for (const e of entries) if (!expected.has(e.id) && (e.action === 'CONCEDE' || e.action === 'DISPUTE')) expected.set(e.id, e.action);
  assert.deepEqual(got.map((e) => [e.claim, e.action]), [...expected]);
  assert.deepEqual(got.map((e) => e.rebutter), ['B', 'B']);
  assert.match(got[0].evidence, /src\/x\.py:9 raises/);
  assert.doesNotMatch(got[0].evidence, /Suggested fix/);
  assert.match(got[1].evidence, /node a\.js/);
  assert.deepEqual(rebuttalEvidence(text, 'B'), []);
});

test('S2-6: scorecard title column falls through to summary when the title is blank', () => {
  const row = (title) => scorecardMarkdown({ findings: [{ id: 'F1', title, summary: 'the summary', origins: ['A1'], severity: 'LOW', basis: 'INFERENCE',
    evidence_strength: 'SUPPORTED', peer_responses: [], auditor_check: { result: 'NOT_CHECKED' }, final_state: 'unresolved-low-stakes' }] });
  assert.match(row(''), /\| F1 \| the summary \|/);
  assert.match(row('  '), /\| F1 \| the summary \|/);
  assert.match(row('own'), /\| F1 \| own \|/);
});

test('translateFindings: refuses unresolved-high-stakes when auditor_check.result is REFUTED', async () => {
  const contradiction = JSON.stringify({
    findings: [validFinding({
      auditor_check: { result: 'REFUTED', basis: 'EXECUTED', evidence: 'ran it, blocked' },
      final_state: 'unresolved-high-stakes',
    })],
  });
  await assert.rejects(
    translateFindings(contradiction, { A: 'X', B: 'Y' }, null, null),
    /"unresolved-high-stakes" but auditor_check\.result "REFUTED" -- a claim the auditor refuted is "settled-refuted"/
  );
});

test('scan: a target that uses seat vocabulary still hard-stops a seat-lettered header, exempting that vocabulary elsewhere', async (t) => {
  const dir = await tempDir(t, 'blind-relabel-seatvocab-');
  const targetDir = path.join(FIXTURE_DIR, 'target');
  const run = async (name, text) => {
    const p = path.join(dir, name);
    await fs.writeFile(p, text);
    return runCli(['scan', '--in', p, '--target-dir', targetDir]);
  };
  for (const header of ['# Seat A Findings', '## Seat B findings', '#Seat a notes']) {
    const r = await run('h.md', header + '\n');
    assert.notEqual(r.status, 0, header);
    assert.match(r.stderr, /IDENTITY line 1 \[matched: a seat mention\]/, header);
  }
  const relabeled = await run('r.md', '# Seat X findings\n');
  assert.equal(relabeled.status, 0, relabeled.stderr);
  const prose = await run('p.md', 'The docs hardcode seat A there.\n');
  assert.equal(prose.status, 0, prose.stderr);
});

test('scan: on a seat-vocabulary target a prose seat mention passes and a non-relabeled seat header is refused', async (t) => {
  const dir = await tempDir(t, 'blind-relabel-seatvocab-pin-');
  const targetDir = path.join(FIXTURE_DIR, 'target');
  const run = async (text) => {
    const p = path.join(dir, 'in.md');
    await fs.writeFile(p, text);
    return runCli(['scan', '--in', p, '--target-dir', targetDir]);
  };
  const prose = await run('Seat A raised this first.\n');
  assert.equal(prose.status, 0, prose.stderr);
  const header = await run('# Seat A findings\n');
  assert.notEqual(header.status, 0);
  assert.match(header.stderr, /IDENTITY line 1 \[matched: a seat mention\]/);
});

test('an OpenAI pair with a Claude auditor: a seat file naming OpenAI, Codex or GPT is refused by scan, and the staged auditor folder of a clean pair holds none of those words', async (t) => {
  const { root, p1, target, mapping, p2Ran } = await f31Setup(t);
  const dirty = path.join(root, 'dirty.md');
  await fs.writeFile(dirty, `# Seat B findings\n\n${claimBlock('B1', 'HIGH', 'The OpenAI Codex reviewer (GPT-6.3) agrees.\n')}`);
  const refused = await runCli(['scan', '--in', dirty]);
  assert.notEqual(refused.status, 0, refused.stderr);
  assert.match(refused.stderr, /IDENTITY/);
  const outDir = path.join(root, 'audit-input');
  const staged = await runCli(['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', outDir, '--target-dir', target, '--phase2-dir', p2Ran]);
  assert.equal(staged.status, 0, staged.stderr);
  for (const name of await fs.readdir(outDir)) assert.doesNotMatch(await fs.readFile(path.join(outDir, name), 'utf8'), /openai|codex|gpt/i, name);
});

test('scanText: identity spellings with a space, no hyphen, Unicode hyphens, NBSP or zero-width characters are stopped', async () => {
  for (const line of [
    'This reviewer is GPT 5 running in a terminal.', 'Reviewed by GPT5.', 'I am ChatGPT, so I cannot run this.', 'I am a model made by Open AI.',
    'I am GPT\u20115.', 'I am GPT\u20135.', 'I am Cla\u200Bude.', 'As GPT 5.6 I checked it.', 'I am Claude.', 'Reviewed by the Open\u00A0AI reviewer.', 'Seat\u200B A found it.',
  ]) {
    const r = await scanText(line, undefined);
    assert.equal(r.selfIdHits.length + r.identityHits.length, 1, JSON.stringify(line));
  }
  for (const line of ['The array has a GPT 2TB disk.', 'The GPT partition table is intact.', 'An affable reader.']) {
    const r = await scanText(line, undefined);
    assert.equal(r.selfIdHits.length + r.identityHits.length, 0, line);
  }
  const quote = 'The launcher runs GPT\u20115 and\u00A0records it';
  const quoted = await scanText(quote, FIXTURE_DIR, [], `intro\n${quote}\n`);
  assert.equal(quoted.identityHits.length, 0, 'a verbatim target line holding the same characters stays exempt');
});

test('scanText: a vendor token from the target is exempt only in a target file name or a verbatim quotation', async (t) => {
  const dir = await tempDir(t, 'f8-');
  const sentence = 'The Codex launcher records the run in a result file.';
  await fs.mkdir(path.join(dir, 'scripts'));
  await fs.writeFile(path.join(dir, 'scripts', 'codex-dispatch.mjs'), '');
  await fs.writeFile(path.join(dir, 'SKILL.md'), `${sentence}\n`);
  const text = `${sentence}\n`;
  for (const line of ['See codex-dispatch.mjs:833 for the call.', 'See `scripts/codex-dispatch.mjs:12-18`.', 'It is in scripts\\codex-dispatch.mjs.', sentence]) {
    assert.equal((await scanText(line, dir, [], text)).identityHits.length, 0, line);
  }
  for (const line of ['The Codex reviewer confirmed this by running it.', 'The Codex seat could not run the shell here.', `${sentence} The Codex reviewer agrees.`, 'See codex-dispatch.mjs, which Codex skipped.']) {
    assert.equal((await scanText(line, dir, [], text)).identityHits.length, 1, line);
  }
});

test('scanText: a verbatim target quotation stays exempt inside a bullet, quote marks or after a file:line prefix', async () => {
  const s = 'Every run sends the packet to Codex before the report.';
  const targetText = `intro\n${s}\n`;
  for (const line of [s, `\`${s}\``, `- ${s}`, `"${s}"`, `\u201C${s}\u201D`, `notes.md:1: ${s}`, `notes.md:1 \`${s}\``, `- notes.md:1-2: "${s}"`, `It says "sends the packet to Codex before" there.`, `It says \`sends the packet to Codex before\` there.`]) {
    assert.equal((await scanText(line, FIXTURE_DIR, [], targetText)).identityHits.length, 0, line);
  }
  for (const line of [`"${s}" and Codex agreed.`, 'It says "to Codex" there.', '- Every run sends the packet to Codex before lunch.']) {
    assert.equal((await scanText(line, FIXTURE_DIR, [], targetText)).identityHits.length, 1, line);
  }
});

const exemptTarget = ['run codex-dispatch.mjs and claude-dispatch; set OPENAI_CODEX_HOME and CLAUDE* names; kind two-codex; qualify --runtime codex --mechanism',
  "const prefix = 'gpt-'; const home = '.claude'; const flag = 'runtime codex'; // claude-opus-5-6 gpt-6.3", ''].join('\n');
const stops = async (line) => (await scanText(line, FIXTURE_DIR, [], exemptTarget)).identityHits.length;

test('scanText: a compound identifier that is in the target verbatim is exempt, with or without backticks; a model ID is not', async () => {
  for (const line of ['The claude-dispatch step drops them.', 'It reads `OPENAI_CODEX_HOME` first.', 'It drops every CLAUDE* name.', 'The two-codex layout has no test.']) assert.equal(await stops(line), 0, line);
  for (const line of ['It ran on claude-opus-5-6 here.', 'It ran on `claude-opus-5-6` here.', 'It ran on gpt-6.3 here.', 'The one-codex layout has no test.']) assert.equal(await stops(line), 1, line);
});

test('scanText: a code span that is in the target verbatim and holds no model ID is exempt', async () => {
  for (const line of ['The `gpt-` family name is matched.', 'The `.claude` folder is denied.', 'Run it with `runtime codex` set.', 'It says "const flag = \'runtime codex\'; // claude..." there.', 'Run `tool qualify --runtime codex --x` first.']) assert.equal(await stops(line), 0, line);
  for (const line of ['It said `codex agreed` there.', 'It ran on `gpt-6.3` here.']) assert.equal(await stops(line), 1, line);
});

test('scanText: a vendor word inside a URL is not an identity hit', async () => {
  for (const line of ['Checked against https://code.claude.com/docs/en/skills: fine.', 'See http://learn.chatgpt.com.']) assert.equal(await stops(line), 0, line);
  assert.equal(await stops('See https://example.com and ask Claude.'), 1);
});

test('scanText: a bare vendor word in reviewer prose still stops when the target holds compound names', async () => {
  for (const line of ['Codex reproduced this.', 'The Claude seat failed.', 'See codex-dispatch.mjs, which Codex skipped.']) assert.equal(await stops(line), 1, line);
});

test('writeAtomic callers retry a busy rename', async () => {
  const source = await fs.readFile(new URL('../blind-relabel.mjs', import.meta.url), 'utf8');
  assert.match(source, /await renameRetry\(tmp, filePath\)/);
});
