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
  assert.equal(cov.verdict, 'PARTIAL');
  assert.deepEqual(cov.plannerFailure, ['A'], 'a role whose only record was rejected produced no coverage');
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

test('a citation outside the snapshot is rejected with its reason: unknown file, line 0, range past the end, reversed range', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({
    files, roles: ['A'],
    seatTexts: { A: seat('nope.js:1', 'a.js:0', 'a.js:99', 'a.js:3-2', 'a.js:4') },
  });
  assert.deepEqual(cov.rejected.map((r) => r.reason.split(':')[0]), ['file is not in the snapshot', 'line range is not valid', 'line range is past the end of the file (4 lines)', 'line range is not valid']);
  assert.equal(cov.perRole.A.accepted, 1);
});

test('fixture 7 planner-drops-B: a role of the authorization that cited no span is PLANNER_FAILURE, and the run cannot be COMPLETE', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { A: seat('a.js:1-4'), B: '# Seat findings\n\n## No findings\n\nBlocked: none\n' } });
  assert.equal(cov.failure, 'PLANNER_FAILURE');
  assert.deepEqual(cov.plannerFailure, ['B']);
  assert.match(cov.reasons.join('\n'), /seat B cited no span/);
  assert.equal(cov.verdict, 'PARTIAL');
  assert.equal(cov.coveredCells, 1);
  assert.equal(cov.requiredCells, 2);
});

test('a role with no seat text at all is the same failure, and nothing cited anywhere is UNKNOWN', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: {} });
  assert.equal(cov.failure, 'PLANNER_FAILURE');
  assert.deepEqual(cov.plannerFailure, ['A', 'B']);
  assert.equal(cov.verdict, 'UNKNOWN');
});

test('fixture 8 zero-files: an empty expected set fails the vacuity floor and is UNKNOWN, never a pass', async () => {
  const cov = await buildCoverage({ files: memoryFiles({}), roles: ['A', 'B'], seatTexts: { A: seat('a.js:1'), B: seat('a.js:1') } });
  assert.equal(cov.failure, 'VACUITY_FLOOR');
  assert.equal(cov.floor, 0);
  assert.equal(cov.requiredCells, 0);
  assert.equal(cov.verdict, 'UNKNOWN');
  assert.match(cov.reasons.join('\n'), /vacuity floor/);
  const noRoles = await buildCoverage({ files: memoryFiles({ 'a.js': A_JS }), roles: [], seatTexts: {} });
  assert.equal(noRoles.failure, 'VACUITY_FLOOR');
  assert.equal(noRoles.verdict, 'UNKNOWN');
});

test('COMPLETE needs every role x file cell cited by an accepted span and a snapshot that still matches', async () => {
  const files = memoryFiles({ 'a.js': A_JS, 'b.js': 'x\ny\n' });
  const texts = { A: seat('a.js:1', 'b.js:2'), B: seat('b.js:1-2', 'a.js:3 "}"') };
  const done = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: texts });
  assert.equal(done.verdict, 'COMPLETE');
  assert.equal(done.failure, null);
  assert.equal(done.coveredCells, 4);
  assert.deepEqual(done.uncovered, []);
  const drifted = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: texts, snapshotOk: false });
  assert.equal(drifted.verdict, 'PARTIAL', 'bytes that no longer match the snapshot cannot certify');
  assert.match(drifted.reasons.join('\n'), /changed after Phase 1/);
  const partial = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { ...texts, B: seat('b.js:1') } });
  assert.equal(partial.verdict, 'PARTIAL');
  assert.deepEqual(partial.uncovered, [{ role: 'B', file: 'a.js' }]);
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

test('summarizeCoverage gives the one line the manifest and the report use', async () => {
  const files = memoryFiles({ 'a.js': A_JS });
  const cov = await buildCoverage({ files, roles: ['A', 'B'], seatTexts: { A: seat('a.js:1'), B: '' } });
  const s = summarizeCoverage(cov);
  assert.equal(s.verdict, 'PARTIAL');
  assert.equal(s.failure, 'PLANNER_FAILURE');
  assert.match(s.line, /^PARTIAL: 1 of 2 role x file cells cited by an accepted span; .* PLANNER_FAILURE: seat B cited no span/);
  assert.equal(summarizeCoverage(null), null);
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
  assert.equal(doc.verdict, 'PARTIAL');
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
  assert.equal(doc.verdict, 'COMPLETE', JSON.stringify(doc.uncovered));
  const gone = await writeCoverage({ runDir: f.runDir, targetDir: path.join(f.base, 'missing') }, { auth: { roles: ['A', 'B'] } });
  assert.equal(gone.verdict, 'UNKNOWN');
  assert.match(gone.reasons.join('\n'), /snapshot cannot be read/);
});

test('writeCoverage without roles in the authorization uses the two seats, and a drifted snapshot is carried into the verdict', async (t) => {
  const f = await target(t);
  await fs.writeFile(path.join(f.runDir, 'phase1', 'A-findings.md'), seat('a.js:1', 'a.js:2', 'b.js:1', 'b.js:2'));
  await fs.writeFile(path.join(f.runDir, 'phase1', 'B-findings.md'), seat('a.js:1', 'a.js:2', 'b.js:1', 'b.js:2'));
  const ok = await writeCoverage(f.desc, { auth: { id: 'old' } });
  assert.deepEqual(ok.roles, ['A', 'B']);
  assert.equal(ok.verdict, 'COMPLETE');
  const drifted = await writeCoverage(f.desc, { auth: { id: 'old' }, snapshotOk: false });
  assert.equal(drifted.verdict, 'PARTIAL');
});
