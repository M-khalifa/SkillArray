import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { COVERAGE_FILE, QUOTE_MAX, buildCoverage, memoryFiles, parseCitations, readCoverage, summarizeCoverage, writeCoverage } from '../coverage-ledger.mjs';

const seat = (...cites) => `# Seat findings\n\n## A1 - x\nSeverity: LOW\nEvidence:\n${cites.join('\n')}\nSame shape elsewhere: none found\n\n## Checks performed\nBlocked: none\n`;
const A_JS = 'function f() {\n  return 1;\n}\nf();\n';

test('parseCitations reads file:line and file:start-end with an optional quote, and skips URLs', () => {
  const found = parseCitations([
    'src/a.js:3-5 "foo()"',
    '`src/b.js:7`',
    '`src/b.js:8` calls `bar()` unchecked',
    'see http://example.com:8080/x for the spec',
    'src\\win.js:2',
    'x.py:10–12',
    'user@host.com:22 is not a path',
  ].join('\n'));
  assert.deepEqual(found.map((c) => [c.file, c.startLine, c.endLine, c.quote]), [
    ['src/a.js', 3, 5, 'foo()'],
    ['src/b.js', 7, 7, null],
    ['src/b.js', 8, 8, 'bar()'],
    ['src/win.js', 2, 2, null],
    ['x.py', 10, 12, null],
  ]);
  assert.deepEqual(found.map((c) => c.line), [1, 2, 3, 5, 6]);
});

test('a citation reads a path with "~" inside a name (Windows short names) whole; "~/" and "~~" text stay as before', async () => {
  const cited = (t) => parseCitations(t).map((c) => `${c.file}:${c.startLine}-${c.endLine}`);
  assert.deepEqual(cited('RUNNER~1/x.js:1'), ['RUNNER~1/x.js:1-1']);
  assert.deepEqual(cited('C:\\Users\\RUNNER~1\\x.js:1'), ['/Users/RUNNER~1/x.js:1-1']);
  assert.deepEqual(cited('src/PROGRA~1.TXT:2'), ['src/PROGRA~1.TXT:2-2']);
  assert.deepEqual(cited('src/x.js:3'), ['src/x.js:3-3']);
  assert.deepEqual(cited('x.js:3-5'), ['x.js:3-5']);
  assert.deepEqual(cited('~/x.js:2'), ['/x.js:2-2']);
  assert.deepEqual(cited('~~x.js:1~~'), ['x.js:1-1']);
  assert.deepEqual(cited('https://h/x.js:3'), []);
  const cov = await buildCoverage({ roles: ['A'], files: memoryFiles({ 'RUNNER~1/x.js': 'abc', '1/x.js': 'abc' }), seatTexts: { A: 'RUNNER~1/x.js:1' } });
  assert.equal(cov.spans.A[0].file, 'RUNNER~1/x.js');
});

test('fixture 9 fabricated-anchor: a true line range with a wrong quote is rejected and gives no coverage; the right quote is accepted', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({
    files, roles: ['A', 'B'],
    seatTexts: { A: seat('a.js:2 "return 2;"'), B: seat('a.js:1-2 "return 1;"') },
  });
  assert.equal(cov.perRole.A.accepted, 0);
  assert.equal(cov.perRole.A.rejected, 1);
  assert.equal(cov.perRole.B.accepted, 1);
  assert.equal(cov.rejected.length, 1);
  assert.equal(cov.rejected[0].role, 'A');
  assert.match(cov.rejected[0].reason, /quote does not match/);
  assert.equal(cov.rejected[0].file, 'a.js');
  assert.equal(cov.requiredCells, 2);
  assert.equal(cov.coveredCells, 1);
  assert.deepEqual(cov.rolesWithoutCitation, ['A'], 'a role whose only record was rejected produced no coverage');
  assert.deepEqual(cov.plannerFailure, ['A'], 'the older key stays');
});

test('a quote of at most 200 characters is checked; a longer one is recorded as unchecked, never silently dropped', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const exact = 'z'.repeat(QUOTE_MAX);
  const long = 'z'.repeat(QUOTE_MAX + 1);
  const cov = await buildCoverage({ files, roles: ['A'], seatTexts: { A: seat(`a.js:1 "${exact}"`, `a.js:2 "${long}"`) } });
  assert.equal(cov.rejected.length, 1, 'the 200-character wrong quote is checked');
  assert.equal(cov.rejected[0].startLine, 1);
  assert.equal(cov.perRole.A.accepted, 1);
  assert.equal(cov.perRole.A.unchecked, 1);
  assert.equal(cov.spans.A.find((s) => s.startLine === 2).quoteChecked, false);
});

test('a quote matches with whitespace collapsed, and across the lines of the span', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A'], seatTexts: { A: seat('a.js:1-2 "function f() { return 1;"') } });
  assert.equal(cov.perRole.A.accepted, 1, JSON.stringify(cov.rejected));
});

test('a quote matches with or without the markdown backticks; off the span, or with skipped text, it is rejected', async () => {
  const files = memoryFiles({ 'R.md': '- `charge(t, s)` is all or nothing: it returns `True` only if the sum fits.\n- other line\n' });
  const ok = await buildCoverage({ files, roles: ['A'], seatTexts: { A: seat(
    'R.md:1 "charge(t, s) is all or nothing: it returns True"',
    'R.md:1 "`charge(t, s)` is all or nothing"',
  ) } });
  assert.equal(ok.perRole.A.accepted, 2, JSON.stringify(ok.rejected));
  const bad = await buildCoverage({ files, roles: ['A'], seatTexts: { A: seat(
    'R.md:2 "charge(t, s) is all or nothing"',
    'R.md:1 "charge(t, s) is all ... sum fits"',
  ) } });
  assert.equal(bad.perRole.A.rejected, 2, JSON.stringify(bad.spans));
});

test('a citation outside the snapshot is rejected with its reason: unknown file, line 0, range past the end, reversed range', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({
    files, roles: ['A'],
    seatTexts: { A: seat('nope.js:1', 'a.js:0', 'a.js:99', 'a.js:3-2', 'a.js:4') },
  });
  assert.deepEqual(cov.rejected.map((r) => r.reason.split(':')[0]), ['file is not in the snapshot', 'line range is not valid', 'line range is past the end of the file (4 lines)', 'line range is not valid']);
  assert.equal(cov.perRole.A.accepted, 1);
});

test('a path cited relative to a subfolder counts under the full snapshot name when exactly one file ends with it', async () => {
  const one = await buildCoverage({ files: memoryFiles({ 'a/b/scripts/x.mjs': A_JS, 'a/b/oldscripts/y.mjs': A_JS }), roles: ['A'], seatTexts: { A: seat('scripts/x.mjs:1 `function f() {`', 'scripts/y.mjs:1') }, changed: ['a/b/scripts/x.mjs'] });
  assert.equal(one.perRole.A.accepted, 1, JSON.stringify(one.rejected));
  assert.equal(one.spans.A[0].file, 'a/b/scripts/x.mjs');
  assert.equal(one.diff.perRole.A.filesCited, 1);
  assert.deepEqual(one.rejectedByKind, { 'file is not in the snapshot': 1 }, 'a partial folder name is no match');

  const two = await buildCoverage({ files: memoryFiles({ 'a/scripts/x.mjs': A_JS, 'c/scripts/x.mjs': A_JS }), roles: ['A'], seatTexts: { A: seat('scripts/x.mjs:1', 'scripts/x.mjs:2', 'nope.mjs:1') } });
  assert.equal(two.perRole.A.accepted, 0);
  assert.equal(two.rejected[0].reason, 'file name matches 2 files in the snapshot');
  const counts = '3 citation(s) rejected (file name matches several files in the snapshot: 2, file is not in the snapshot: 1)';
  assert.ok(two.reasons.includes(`${counts}; they give no coverage`), two.reasons.join('\n'));
  assert.ok(summarizeCoverage(two).line.includes(`; ${counts}; ROLE_NO_CITATION`), summarizeCoverage(two).line);

  const exact = await buildCoverage({ files: memoryFiles({ 'x.mjs': A_JS, 'a/x.mjs': A_JS }), roles: ['A'], seatTexts: { A: seat('x.mjs:1') } });
  assert.equal(exact.spans.A[0].file, 'x.mjs', 'an exact name wins over a longer one that ends with it');
});

test('fixture 7 planner-drops-B: a role of the run that cited no span is named as ROLE_NO_CITATION, and no verdict word is given', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { A: seat('a.js:1-4'), B: '# Seat findings\n\n## No findings\n\nBlocked: none\n' } });
  assert.equal(cov.failure, 'ROLE_NO_CITATION');
  assert.deepEqual(cov.rolesWithoutCitation, ['B']);
  assert.match(cov.reasons.join('\n'), /seat B cited no span/);
  assert.equal(cov.verdict, 'NUMBERS');
  assert.equal(cov.coveredCells, 1);
  assert.equal(cov.requiredCells, 2);
});

test('a role with no seat text at all is the same failure, and nothing cited anywhere is UNKNOWN', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: {} });
  assert.equal(cov.failure, 'ROLE_NO_CITATION');
  assert.deepEqual(cov.rolesWithoutCitation, ['A', 'B']);
  assert.equal(cov.verdict, 'UNKNOWN');
});

test('fixture 8 zero-files: an empty expected set fails the vacuity floor and is UNKNOWN, never a pass', async () => {
  const cov = await buildCoverage({ files: memoryFiles({}), roles: ['A', 'B'], seatTexts: { A: seat('a.js:1'), B: seat('a.js:1') } });
  assert.equal(cov.failure, 'VACUITY_FLOOR');
  assert.equal(cov.floor, 0);
  assert.equal(cov.requiredCells, 0);
  assert.equal(cov.verdict, 'UNKNOWN');
  assert.match(cov.reasons.join('\n'), /nothing to count/);
  const noRoles = await buildCoverage({ files: memoryFiles({ 'a.js': A_JS }), roles: [], seatTexts: {} });
  assert.equal(noRoles.failure, 'VACUITY_FLOOR');
  assert.equal(noRoles.verdict, 'UNKNOWN');
});

test('one quote-less line-1 citation per file and role is numbers, never a verdict: 12 of 97778 bytes, 0 quote-checked', async () => {
  const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
  const files = memoryFiles({ 'src/a.js': big, 'src/b.js': big });
  const text = 'No issues. Looked at src/a.js:1 and src/b.js:1.';
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { A: text, B: text } });
  assert.equal(cov.coveredCells, 4);
  assert.equal(cov.bytes.covered, 12);
  assert.equal(cov.bytes.total, 97778);
  assert.equal(cov.bytes.quoteChecked, 0);
  for (const word of ['COMPLETE', 'PARTIAL']) assert.ok(!JSON.stringify(cov).includes(word) && !summarizeCoverage(cov).line.includes(word), word);
  assert.match(summarizeCoverage(cov).line, /files cited A 2\/2, B 2\/2; bytes cited 12 of 97778 \(0\.0%\); quotes matched 0 of 0 quoted citations \(4 unquoted, 0 too long\); bytes in citations whose quote matched 0 \(0\.0%\)/);
});

test('a missing snapshot hash is unknown, never a match; a matching and a changed one are named', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const texts = { A: seat('a.js:1'), B: seat('a.js:2') };
  const unknown = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: texts });
  assert.equal(unknown.snapshotMatches, null);
  assert.match(unknown.reasons.join('\n'), /no snapshot hash, so it is unknown/);
  assert.match(summarizeCoverage(unknown).line, /snapshot unknown/);
  const same = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: texts, snapshotOk: true });
  assert.match(summarizeCoverage(same).line, /snapshot matches/);
  const drifted = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: texts, snapshotOk: false });
  assert.match(drifted.reasons.join('\n'), /changed after Phase 1/);
  assert.match(summarizeCoverage(drifted).line, /snapshot changed/);
});

test('the quote-checked byte share counts only citations whose quoted text was found, per role and over the union', async () => {
  const files = memoryFiles({ 'a.js': A_JS, 'b.js': 'x\ny\n' });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], snapshotOk: true, seatTexts: { A: seat('a.js:1-2 "return 1;"', 'b.js:1'), B: seat('a.js:1') } });
  assert.equal(cov.perRole.A.quoteChecked, 1);
  assert.equal(cov.perRole.A.bytesQuoteChecked, 'function f() {\n  return 1;'.length);
  assert.equal(cov.perRole.B.bytesQuoteChecked, 0);
  assert.equal(cov.bytes.quoteChecked, 'function f() {\n  return 1;'.length);
  assert.deepEqual(cov.filesCitedByRole, { A: 2, B: 1 });
  assert.deepEqual(cov.uncovered, [{ role: 'B', file: 'b.js' }]);
});

test('with changed files the same numbers are given over the diff; without them the scope says whole target', async () => {
  const files = memoryFiles({ 'a.js': A_JS, 'b.js': 'x\ny\n', 'c.js': 'c\n' });
  const seatTexts = { A: seat('a.js:1-2 "return 1;"', 'b.js:1'), B: seat('b.js:1') };
  const whole = await buildCoverage({ files, roles: ['A', 'B'], seatTexts, snapshotOk: true });
  assert.equal(whole.diff, null);
  assert.equal(whole.scope, 'whole target');
  assert.match(summarizeCoverage(whole).line, /changed-file scope not available \(whole target\)/);
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts, snapshotOk: true, changed: ['b.js', 'c.js', 'gone.js'] });
  assert.equal(cov.diff.files, 2);
  assert.equal(cov.diff.listed, 3);
  assert.deepEqual(cov.diff.notInSnapshot, ['gone.js']);
  assert.deepEqual(cov.diff.perRole, { A: { filesCited: 1, bytesCited: 1, bytesQuoteChecked: 0 }, B: { filesCited: 1, bytesCited: 1, bytesQuoteChecked: 0 } });
  assert.deepEqual(cov.diff.bytes, { total: 'x\ny\n'.length + 'c\n'.length, covered: 1, quoteChecked: 0 });
  const line = summarizeCoverage(cov).line;
  assert.match(line, /changed files \(2 in snapshot\): files cited A 1\/2, B 1\/2; bytes cited 1 of 6 \(16\.7%\); bytes in citations whose quote matched 0 \(0\.0%\)/);
  assert.match(line, /Whole target: files cited A 2\/3, B 1\/3/);
});

test('spans carry exact byte offsets (UTF-8, CRLF) and the byte total counts each byte once across roles', async () => {
  const text = 'héllo\r\nsecond\nthird\n';
  const bytes = Buffer.from(text, 'utf8');
  const files = memoryFiles({ 'u.txt': bytes });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { A: seat('u.txt:2-3'), B: seat('u.txt:3') } });
  const span = cov.spans.A[0];
  assert.deepEqual([span.file, span.startLine, span.endLine], ['u.txt', 2, 3]);
  assert.equal(bytes.subarray(span.byteStart, span.byteEnd).toString('utf8'), 'second\nthird');
  assert.equal(cov.bytes.total, bytes.length);
  assert.equal(cov.bytes.covered, 'second\nthird'.length, 'the overlap of the two roles is one set of bytes');
});

test('a quote that is empty once backticks and whitespace are removed is no quote: unquoted, never matched', async () => {
  assert.deepEqual(parseCitations(['a.js:1 "`"', 'a.js:2 "``  `"', 'a.js:3 "   "'].join('\n')).map((c) => c.quote), [null, null, null]);
  const cov = await buildCoverage({ files: memoryFiles({ 'a.js': A_JS }), roles: ['A'], seatTexts: { A: seat('a.js:1 "`"', 'a.js:1-2 "   "') } });
  assert.equal(cov.perRole.A.accepted, 2);
  assert.equal(cov.perRole.A.quoteChecked, 0);
  assert.equal(cov.bytes.quoteChecked, 0);
  assert.deepEqual(cov.spans.A.map((s) => s.quoteChecked), [null, null]);
});

test('quote counts are given per role and in total, and the line says how many citations matched rather than how many bytes were checked', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], snapshotOk: true, seatTexts: {
    A: seat('a.js:1-4 "return 1;"', 'a.js:1 "nope"', 'a.js:2', `a.js:3 "${'z'.repeat(QUOTE_MAX + 1)}"`, 'gone.js:1 "x"'),
    B: seat('a.js:1'),
  } });
  const counts = (r) => [r.quotesMatched, r.quotesMismatched, r.unquoted, r.quoteTooLong];
  assert.deepEqual(counts(cov.perRole.A), [1, 1, 1, 1]);
  assert.deepEqual(counts(cov.perRole.B), [0, 0, 1, 0]);
  assert.deepEqual(cov.quotes, { quotesMatched: 1, quotesMismatched: 1, unquoted: 2, quoteTooLong: 1 });
  const line = summarizeCoverage(cov).line;
  assert.ok(line.includes('; quotes matched 1 of 3 quoted citations (2 unquoted, 1 too long); bytes in citations whose quote matched '), line);
  const before = summarizeCoverage({ ...cov, quotes: undefined }).line;
  assert.ok(before.includes('; quote counts not recorded; bytes in citations whose quote matched '), before);
});

test('summarizeCoverage gives the one line the manifest and the report use', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { A: seat('a.js:1'), B: '' } });
  const s = summarizeCoverage(cov);
  assert.equal(s.verdict, 'NUMBERS');
  assert.equal(s.failure, 'ROLE_NO_CITATION');
  assert.deepEqual(s.plannerFailure, ['B']);
  assert.match(s.line, /^coverage numbers, not a review verdict\. Whole target: files cited A 1\/1, B 0\/1; .* ROLE_NO_CITATION: seat B cited no span/);
  assert.equal(summarizeCoverage(null), null);
  const old = summarizeCoverage({ version: 1, verdict: 'COMPLETE', failure: null, files: 2, roles: ['A', 'B'], requiredCells: 4, coveredCells: 4, bytes: { total: 100, covered: 12 }, perRole: { A: { files: 2 }, B: { files: 2 } }, rejectedTotal: 0, reasons: [] });
  assert.equal(old.legacy_verdict, 'COMPLETE');
  assert.equal(old.verdict, 'NUMBERS');
  assert.doesNotMatch(old.line, /COMPLETE/);
  assert.match(old.line, /bytes cited 12 of 100 \(12\.0%\); quote-checked not recorded; snapshot unknown/);
});

async function target(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cov run '));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const targetDir = path.join(base, 'target');
  const runDir = path.join(targetDir, 'review run');
  await fs.mkdir(path.join(targetDir, 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(runDir, 'phase1', 'original'), { recursive: true });
  await fs.writeFile(path.join(targetDir, 'a.js'), A_JS);
  await fs.writeFile(path.join(targetDir, 'b.js'), 'x\ny\n');
  await fs.writeFile(path.join(targetDir, 'node_modules', 'dep.js'), 'dep\n');
  await fs.writeFile(path.join(runDir, 'phase1', 'A-findings.md'), seat('a.js:1-2 "return 1;"', 'b.js:1'));
  await fs.writeFile(path.join(runDir, 'phase1', 'B-findings.md'), seat('a.js:4'));
  return { base, targetDir, runDir, desc: { runDir, targetDir } };
}

test('writeCoverage reads the seat files and the target, leaves out node_modules and its own run folder, and writes phase3/coverage.json', async (t) => {
  const f = await target(t);
  const doc = await writeCoverage(f.desc, { auth: { roles: ['A', 'B'] } });
  assert.equal(doc.files, 2, 'a.js and b.js: node_modules and the run folder are not part of the snapshot');
  assert.equal(doc.verdict, 'NUMBERS');
  assert.equal(doc.snapshotMatches, null, 'no snapshot check was given');
  assert.equal(doc.diff, null, 'the run has no changed-file list');
  assert.equal(doc.coveredCells, 3);
  assert.equal(doc.requiredCells, 4);
  assert.deepEqual(doc.uncovered, [{ role: 'B', file: 'b.js' }]);
  const onDisk = await readCoverage(f.runDir);
  assert.deepEqual(onDisk, doc);
  assert.ok((await fs.stat(path.join(f.runDir, 'phase3', COVERAGE_FILE))).isFile());
});

test('writeCoverage prefers the untouched Phase 1 copy over the working file, and an unreadable target is UNKNOWN with the reason', async (t) => {
  const f = await target(t);
  await fs.writeFile(path.join(f.runDir, 'phase1', 'original', 'B-findings.md'), seat('a.js:1', 'a.js:2', 'b.js:1', 'b.js:2'));
  const doc = await writeCoverage(f.desc, { auth: { roles: ['A', 'B'] } });
  assert.equal(doc.coveredCells, 4, JSON.stringify(doc.uncovered));
  assert.deepEqual(doc.uncovered, []);
  const gone = await writeCoverage({ runDir: f.runDir, targetDir: path.join(f.base, 'missing') }, { auth: { roles: ['A', 'B'] } });
  assert.equal(gone.verdict, 'UNKNOWN');
  assert.match(gone.reasons.join('\n'), /snapshot cannot be read/);
});

test('writeCoverage without roles in the authorization uses the two seats, and a drifted snapshot is carried into the numbers', async (t) => {
  const f = await target(t);
  await fs.writeFile(path.join(f.runDir, 'phase1', 'A-findings.md'), seat('a.js:1', 'a.js:2', 'b.js:1', 'b.js:2'));
  await fs.writeFile(path.join(f.runDir, 'phase1', 'B-findings.md'), seat('a.js:1', 'a.js:2', 'b.js:1', 'b.js:2'));
  const ok = await writeCoverage(f.desc, { auth: { id: 'old' }, snapshotOk: true });
  assert.deepEqual(ok.roles, ['A', 'B']);
  assert.equal(ok.snapshotMatches, true);
  const drifted = await writeCoverage(f.desc, { auth: { id: 'old' }, snapshotOk: false });
  assert.equal(drifted.snapshotMatches, false);
  assert.match(drifted.reasons.join('\n'), /changed after Phase 1/);
});

test('writeCoverage reads the changed files of the run (changed-files.json or run.json fingerprint) and reports the diff numbers', async (t) => {
  const f = await target(t);
  const none = await writeCoverage(f.desc, { auth: { roles: ['A', 'B'] } });
  assert.equal(none.diff, null);
  await fs.writeFile(path.join(f.runDir, 'changed-files.json'), JSON.stringify({ files: ['./b.js'] }));
  const listed = await writeCoverage(f.desc, { auth: { roles: ['A', 'B'] } });
  assert.equal(listed.diff.files, 1);
  assert.deepEqual(listed.diff.perRole, { A: { filesCited: 1, bytesCited: 1, bytesQuoteChecked: 0 }, B: { filesCited: 0, bytesCited: 0, bytesQuoteChecked: 0 } });
  const fromRun = await writeCoverage({ ...f.desc, fingerprint: { changedFiles: ['a.js'] } }, { auth: { roles: ['A', 'B'] } });
  assert.equal(fromRun.diff.files, 1);
  assert.equal(fromRun.diff.perRole.B.filesCited, 1);
});
