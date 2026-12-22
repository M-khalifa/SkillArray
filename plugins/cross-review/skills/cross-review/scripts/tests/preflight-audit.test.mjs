import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import path from 'node:path';
import { CHANGE_OBLIGATIONS, GOOD_STAGE1, goodStage2, listTree, passOne, preflightRun, throughPhase1, writeExchange } from './preflight-harness.mjs';

const auditorCalls = (s) => s.calls.filter((c) => /dispatch\.mjs$/.test(c.script) && c.argv[0] !== '--wait' && /\\stage|\/stage/.test(s.flag(c, '--brief') ?? ''));

test('phase 1 seals each seat\'s obligation list and records the reconciliation gaps', async (t) => {
  const s = await preflightRun(t);
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, b.out + b.err);
  assert.match(b.out, /sealed obligations: A 2 \(\w{8}\), B 2 \(\w{8}\); unexplained reconciliation gaps: A 0, B 0/);
  const seal = await s.json('preflight/seal-A.json');
  assert.deepEqual([seal.count, seal.ids, seal.sha256.length], [2, ['O1', 'O2'], 64]);
  assert.deepEqual((await s.json('preflight/reconciliation-B.json')).gaps, []);
  const brief = (await fs.readFile(path.join(s.run, 'phase1', 'A', 'brief.txt'), 'utf8').catch(() => '')) + (await fs.readFile(path.join(s.run, 'phase1', 'seat-A', 'brief.txt'), 'utf8').catch(() => ''));
  assert.match(brief, /# Preflight file format/);
});

test('the seat brief lists every policy obligation id the result checker requires', async (t) => {
  const s = await preflightRun(t);
  const a = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.equal(a.code, 0, a.out + a.err);
  const seatCalls = s.calls.filter((c) => /dispatch\.mjs$/.test(c.script) && c.argv[0] !== '--wait');
  assert.equal(seatCalls.length, 2);
  for (const call of seatCalls) {
    const brief = await fs.readFile(s.flag(call, '--brief'), 'utf8');
    const line = /Policy obligation ids[^\n]*: ([^\n]+)\./.exec(brief)?.[1] ?? '';
    assert.deepEqual(line.split(', '), CHANGE_OBLIGATIONS);
  }
});

test('a seat file without the sealed list stops the run as INCOMPLETE before the review is read', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: '# findings\n\n## No findings\n\nBlocked: none\n' };
  const { b } = await throughPhase1(s);
  assert.notEqual(b.code, 0);
  assert.match(b.out + b.err, /INCOMPLETE: seat A: the file has no "## Obligations" section/);
});

test('an unexplained reconciliation gap is counted for the auditor; an edit of the sealed list after sealing is refused', async (t) => {
  const s = await preflightRun(t);
  const gappy = passOne('A').replace('| source->plan | O2 | S1 | |', '| source->plan | O2 | none | |');
  s.ctl.seatText = { A: gappy };
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, b.out + b.err);
  assert.match(b.out, /gaps: A 1, B 0/);
  const gaps = (await s.json('preflight/reconciliation-A.json')).gaps;
  assert.deepEqual(gaps.map((g) => [g.id, g.item]), [['R1', 'O2']]);
  const canon = path.join(s.run, 'phase1', 'A-findings.md');
  await fs.writeFile(canon, (await fs.readFile(canon, 'utf8')).replace('the basis is approved', 'the basis is not needed'));
  const again = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.match(again.out + again.err, /already exists and differs/);
});

test('a sealed list edited after phase 1 is caught again at audit prepare', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  const canon = path.join(s.run, 'phase1', 'A-findings.md');
  await fs.writeFile(canon, (await fs.readFile(canon, 'utf8')).replace('the basis is approved', 'the basis is not needed'));
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(prep.code, 0);
  assert.match(prep.out + prep.err, /INCOMPLETE: seat A: the sealed obligation list was changed after it was sealed/);
});

test('an INCOMPLETE stop at audit prepare still yields a report: prepare, finish, manifest and report do not point at each other', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  const canon = path.join(s.run, 'phase1', 'A-findings.md');
  await fs.writeFile(canon, (await fs.readFile(canon, 'utf8')).replace('the basis is approved', 'the basis is not needed'));
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(prep.code, 0);
  assert.match(prep.out, /next: .*review-run manifest .*then review-run report/);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  assert.match(fin.out, /headline: INCOMPLETE/);
  assert.match(fin.out, /next: run: review-run manifest/);
  const man = await s.rr('manifest', '--run-dir', s.run);
  assert.equal(man.code, 0, man.out + man.err);
  const rep = await s.rr('report', '--run-dir', s.run, '--format', 'chat');
  assert.equal(rep.code, 0, rep.out + rep.err);
  assert.match(rep.out, /INCOMPLETE/);
  assert.match(rep.out, /sealed obligation list was changed/);
});

async function toAudit(s) {
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, b.out + b.err);
  await writeExchange(s);
}

test('prepare then finish: two separate auditor calls, stage 1 sealed, stage 2 sets every state, result is machine-readable', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(prep.code, 0, prep.out + prep.err);
  assert.match(prep.out, /auditor stage 1 folder staged \(\d+ files, leak scan clean\)/);
  const stage1Files = await listTree(path.join(s.auditInput, 'stage1', 'inputs'));
  assert.ok(stage1Files.every((f) => /^(plan|basis|ticket|requirements|evidence|policy)\//.test(f)), stage1Files.join());
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  const calls = auditorCalls(s);
  assert.equal(calls.length, 2);
  const [one, two] = calls;
  assert.notEqual(s.flag(one, '--brief'), s.flag(two, '--brief'));
  assert.notEqual(s.flag(one, '--cd'), s.flag(two, '--cd'));
  assert.deepEqual([s.flag(one, '--seat-file'), s.flag(two, '--seat-file')], ['stage1.md', 'stage2.json'], 'each auditor call may write only its own file');
  const files2 = await listTree(path.join(s.auditInput, 'stage2', 'inputs'));
  assert.ok(files2.includes('stage1/stage1.md') && files2.includes('claims/X-pass1.md') && files2.includes('claims/Y-pass1.md') && files2.includes('new-evidence.md') && files2.includes('gaps.md'), files2.join());
  const result = await s.json('preflight/audit-result.json');
  const sealed = await s.json('preflight/auditor-stage1.json');
  assert.equal(result.complete, true);
  assert.equal(result.stage1.sha256, sealed.sha256);
  assert.deepEqual(result.obligationStates.map((o) => [o.id, o.state]), CHANGE_OBLIGATIONS.map((id) => [id, id === 'scope' ? 'MISSING' : 'SATISFIED']));
  assert.deepEqual(result.expected.obligations, CHANGE_OBLIGATIONS);
  assert.deepEqual(result.openCandidates, ['C1']);
  assert.equal(result.calls.length, 2);
  assert.notEqual(result.calls[0].resultPath, result.calls[1].resultPath);
  assert.match(fin.out, /candidates: 2, material and open: 1 \(confirming them costs at most 1 verifier call\(s\), only if you approve; none was started\)/);
  assert.equal(s.calls.some((c) => /verifier/.test(c.script) || c.argv.includes('verifier-brief')), false);
  const cands = await s.json('preflight/candidates.json');
  assert.deepEqual([cands.material, cands.verifierCap], [['C1'], 1]);
});

test('stage 2 never sees seat names, the exchange, or the coin flip mapping', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  await s.rr('audit', '--run-dir', s.run, '--finish');
  for (const stage of ['stage1', 'stage2']) {
    for (const f of await listTree(path.join(s.auditInput, stage, 'inputs'))) {
      assert.doesNotMatch(f, /seat|mapping|run\.json|phase\d|[AB]-findings/i, f);
      const text = await fs.readFile(path.join(s.auditInput, stage, 'inputs', f), 'utf8');
      assert.doesNotMatch(text, /CONCEDE|DISPUTE|Peer response|seat [AB]/, f);
    }
  }
});

test('a leak in the staged folder stops the dispatch: INCOMPLETE, no auditor call', async (t) => {
  const s = await preflightRun(t, { files: { 'evidence/ev-1.md': 'the log says seat B failed\n' } });
  await toAudit(s);
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(prep.code, 0);
  assert.match(prep.out + prep.err, /INCOMPLETE: leak scan hit before dispatch: evidence\/ev-1\.md:1 \(seat B\)/);
  assert.equal(auditorCalls(s).length, 0);
  assert.equal((await s.json('preflight/audit-result.json')).complete, false);
});

test('stage 2 that echoes the wrong stage 1 hash is repaired once, then INCOMPLETE', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = () => goodStage2('0'.repeat(64));
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match(fin.out + fin.err, /INCOMPLETE/);
  assert.equal(auditorCalls(s).length, 3, 'stage 1, stage 2 and one repair');
  const result = await s.json('preflight/audit-result.json');
  assert.equal(result.complete, false);
  assert.match(result.protocolFailures[0], /malformed after one repair/);
});

test('a malformed stage 2 file that the repair fixes passes', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = (hash, n) => (n === 1 ? '{ not json' : goodStage2(hash));
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  assert.equal(auditorCalls(s).length, 3);
  assert.deepEqual(auditorCalls(s).map((c) => s.flag(c, '--seat-file')), ['stage1.md', 'stage2.json', 'stage2-repair.json'], 'the repair call writes its own file');
  assert.equal(await fs.readFile(path.join(s.auditInput, 'stage2', 'out', 'stage2.json'), 'utf8'), '{ not json', 'the first answer is never overwritten');
  assert.equal((await s.json('preflight/audit-result.json')).complete, true);
});

test('a failed Preflight auditor call is dispatched again once, then needs --redispatch or --limit-passed', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const dir = path.join(`${s.run}-audit-dispatch`, 'stage1');
  const plant = async (record) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify({ startedAt: new Date().toISOString(), touchedFiles: [], ...record }));
  };
  const finish = (...extra) => s.rr('audit', '--run-dir', s.run, '--finish', ...extra);
  await plant({ status: 'timed-out' });
  const slow = await finish();
  assert.notEqual(slow.code, 0);
  assert.match(slow.out, /--redispatch/);
  await plant({ status: 'rate-limited', retryAfter: null, finishedAt: new Date().toISOString() });
  const limited = await finish();
  assert.notEqual(limited.code, 0);
  assert.match(limited.out, /--limit-passed/);
  assert.equal(auditorCalls(s).length, 0);
  await plant({ status: 'error', error: 'not logged in', dispatch: { state: 'not-spawned' } });
  const again = await finish();
  assert.equal(again.code, 0, again.out + again.err);
  assert.equal(auditorCalls(s).length, 2);
});

test('a dispatched Preflight auditor call that failed is started again only with --redispatch', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  s.ctl.auditorResult = () => ({ status: 'error', error: 'boom' });
  const first = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(first.code, 0);
  delete s.ctl.auditorResult;
  const plain = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(plain.code, 0);
  assert.match(plain.out, /--redispatch/);
  assert.equal(auditorCalls(s).length, 1, 'nothing is started without the flag');
  const again = await s.rr('audit', '--run-dir', s.run, '--finish', '--redispatch');
  assert.equal(again.code, 0, again.out + again.err);
  assert.equal(auditorCalls(s).length, 3);
});

for (const [name, record, flag] of [
  ['timed-out', { status: 'timed-out' }, '--redispatch'],
  ['usage-limited', { status: 'rate-limited', retryAfter: null }, '--limit-passed'],
]) {
  test(`the ${flag} a ${name} Preflight auditor call asks for starts it again`, async (t) => {
    const s = await preflightRun(t);
    await toAudit(s);
    await s.rr('audit', '--run-dir', s.run, '--prepare');
    const dir = path.join(`${s.run}-audit-dispatch`, 'stage1');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify({ startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), touchedFiles: [], ...record }));
    const r = await s.rr('audit', '--run-dir', s.run, '--finish', flag);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(auditorCalls(s).length, 2);
  });
}

test('two calls in one session do not count as two: INCOMPLETE', async (t) => {
  const s = await preflightRun(t);
  s.ctl.sameSession = true;
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match((await s.json('preflight/audit-result.json')).protocolFailures.join('|'), /combined call does not count as two/);
});

test('a route that cannot make two calls (native auditor) is INCOMPLETE at phase 1 start, before any seat is paid', async (t) => {
  const s = await preflightRun(t, { auditorTransport: 'native' });
  const start = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.notEqual(start.code, 0);
  assert.match(start.out + start.err, /INCOMPLETE: the auditor route is a native agent/);
  assert.equal(s.calls.filter((c) => /dispatch\.mjs$/.test(c.script)).length, 0);
});

test('a sealed stage 1 file changed before stage 2 is INCOMPLETE', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = () => { throw new Error('stage 2 must not run'); };
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  await fs.mkdir(path.join(s.run, 'preflight'), { recursive: true });
  const out = path.join(s.auditInput, 'stage1', 'out', 'stage1.md');
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, `${GOOD_STAGE1}edited\n`);
  await fs.writeFile(path.join(s.run, 'preflight', 'auditor-stage1.json'), JSON.stringify({ sha256: 'a'.repeat(64), bytes: 1, at: 'x' }));
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match((await s.json('preflight/audit-result.json')).protocolFailures[0], /changed after it was sealed/);
});

const STEPS_PLAN = '# Plan\n\n## Steps\n| ID | Step | Reason | Check | Expected | Recovery |\n|---|---|---|---|---|---|\n| S1 | do one | r | c | e | Reverse |\n| S2 | do two | r | c | e | Reverse |\n';

test('#14 a seat that proposes no obligation state is INCOMPLETE at phase 1; plan steps without a reverse row become gaps', async (t) => {
  const empty = await preflightRun(t);
  empty.ctl.seatText = { A: passOne('A').replace('- scope: SATISFIED - basis/basis.md:2\n', 'nothing\n') };
  const r1 = await throughPhase1(empty);
  assert.notEqual(r1.b.code, 0);
  assert.match(r1.b.out + r1.b.err, /INCOMPLETE: seat A: the "## Obligation states" section proposes no state/);
  const steps = await preflightRun(t, { files: { 'plan/plan.md': STEPS_PLAN } });
  const r2 = await throughPhase1(steps);
  assert.equal(r2.b.code, 0, r2.b.out + r2.b.err);
  assert.match(r2.b.out, /gaps: A 1, B 1/);
  assert.deepEqual((await steps.json('preflight/reconciliation-A.json')).gaps.map((g) => [g.item, g.kind]), [['S2', 'plan step not reconciled']]);
});

const withClaim = () => passOne('A').replace('## No findings\n\nBlocked: none\n', '## A1 — rollback missing\nSeverity: HIGH\nHarm: a failed change cannot be undone\nTrigger: any step that fails half way\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n```\nthe plan has no rollback step\n```\n\n## Checks performed\nBlocked: none\n');

test('#14 the pass-1 claims are sealed at phase 1: a claim softened before audit prepare is INCOMPLETE', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: withClaim() };
  await toAudit(s);
  assert.deepEqual((await s.json('preflight/seal-A.json')).claimIds, ['A1']);
  const canon = path.join(s.run, 'phase1', 'A-findings.md');
  await fs.writeFile(canon, (await fs.readFile(canon, 'utf8')).replace('has no rollback step', 'is fine'));
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(prep.code, 0);
  assert.match(prep.out + prep.err, /seat A: the pass-1 claims were changed after they were sealed/);
});

test('#7 a stage 2 file that skips an obligation or a claim goes to repair and ends INCOMPLETE, never INSUFFICIENT EVIDENCE', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: withClaim() };
  s.ctl.stage2 = (hash) => goodStage2(hash, { obligationStates: [{ id: 'scope', state: 'MISSING' }] });
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.equal(auditorCalls(s).length, 3, 'stage 1, stage 2 and one repair');
  const result = await s.json('preflight/audit-result.json');
  assert.equal(result.complete, false);
  assert.match(result.protocolFailures.join('|'), /malformed after one repair: obligation .* has no final state/);
  assert.deepEqual(result.expected.claims.length, 1);
  assert.match(await fs.readFile(s.flag(auditorCalls(s).at(-1), '--brief'), 'utf8'), /disposition in "claims": [XY]1\./);
});

test('#13 a rebuttal "### P<n>" block reaches the auditor under the peer claim it supports', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  await fs.mkdir(path.join(s.run, 'phase2'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'phase2', 'A-rebuttals-raw.md'), '### P1\nAction: DISPUTE\nNew evidence:\nFile: plan/plan.md:2\nCommand: grep step plan/plan.md\nOutput: step 1\n');
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(prep.code, 0, prep.out + prep.err);
  assert.deepEqual((await s.json('preflight/new-evidence.json')).blocks.map((b) => b.claim), ['B1']);
});

test('F6 a pass-1 file changed between prepare and finish is INCOMPLETE before any auditor call', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: withClaim() };
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const canon = path.join(s.run, 'phase1', 'A-findings.md');
  await fs.writeFile(canon, (await fs.readFile(canon, 'utf8')).replace('has no rollback step', 'is fine'));
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match(fin.out + fin.err, /INCOMPLETE: seat A: the pass-1 claims were changed after they were sealed/);
  assert.equal(auditorCalls(s).length, 0);
});

test('F6 a pass-1 file changed while the stage 1 call runs is caught before the claims folder is written', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: withClaim() };
  const canon = path.join(s.run, 'phase1', 'A-findings.md');
  s.ctl.onAuditorCall = (stage) => { if (stage === 1) fsSync.writeFileSync(canon, fsSync.readFileSync(canon, 'utf8').replace('has no rollback step', 'is fine')); };
  s.ctl.stage2 = () => { throw new Error('stage 2 must not run'); };
  await toAudit(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match(fin.out + fin.err, /INCOMPLETE: seat A: the pass-1 claims were changed after they were sealed/);
  assert.equal(auditorCalls(s).length, 1);
  assert.deepEqual(await listTree(path.join(s.auditInput, 'stage2', 'inputs')).catch(() => []), [], 'nothing of stage 2 was staged');
});

test('F5 the reconciliation table or proposed states edited after the phase 1 seal are caught at audit prepare', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  const canon = path.join(s.run, 'phase1', 'B-findings.md');
  await fs.writeFile(canon, (await fs.readFile(canon, 'utf8')).replace('- scope: SATISFIED', '- scope: FAILED'));
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(prep.code, 0);
  assert.match(prep.out + prep.err, /INCOMPLETE: seat B: the pass-1 claims were changed after they were sealed/);
});

test('F13 a seat file that needs the one format rewrite is sealed after the rewrite, not before', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: (n) => (n === 1 ? withClaim().replace('Same shape elsewhere: none found\n', '') : withClaim()) };
  await throughPhase1(s);
  for (let i = 0; i < 3 && !(await fs.stat(path.join(s.run, 'preflight', 'seal-A.json')).then(() => true, () => false)); i++) await s.rr('phase1', '--run-dir', s.run, '--wait');
  const wait = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal(wait.code, 0, wait.out + wait.err);
  assert.deepEqual((await s.json('preflight/seal-A.json')).claimIds, ['A1']);
  assert.doesNotMatch(wait.out + wait.err, /changed after they were sealed/);
});

test('F2 raw seat claim ids in a rebuttal evidence block reach the auditor as the anonymous ids', async (t) => {
  const s = await preflightRun(t);
  await toAudit(s);
  await fs.mkdir(path.join(s.run, 'phase2'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'phase2', 'A-rebuttals-raw.md'), '### P1\nAction: DISPUTE\nNew evidence:\nFile: plan/plan.md:2\nCommand: grep B1 plan/plan.md\nOutput: A1 does not cover B1\n');
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  const text = await fs.readFile(path.join(s.auditInput, 'stage2', 'inputs', 'new-evidence.md'), 'utf8');
  assert.match(text, /Command: grep Y1 plan\/plan\.md/);
  assert.match(text, /Output: X1 does not cover Y1/);
});
