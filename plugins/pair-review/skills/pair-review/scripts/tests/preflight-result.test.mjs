import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CHANGE_OBLIGATIONS, SEAT_CLI_VERSION, goodStage2, preflightRun, qualRecord, throughPhase1, tmp, writeExchange } from './preflight-harness.mjs';
import { POSITIVE_CHECKS } from '../qualification-record.mjs';
import { ISOLATION_TESTS, assembleRecord, currentBinding, finalizeRun, isolationFailures, qualificationsFile, readVerifiedResult, recordDecision, renderReport, verifyRecord } from '../preflight-result.mjs';
import { bindDigests, readPlanRecord, recordRun } from '../plan-record.mjs';
import { loadPolicy, obligationsFor } from '../preflight-policy.mjs';
import { INCOMPLETE, INSUFFICIENT, NO_GO, READY } from '../preflight-readiness.mjs';
import { runStep as recheckStep } from '../build-recheck-packet.mjs';

const policy = loadPolicy();
const PLAN_ID = 'plan-11111111-2222-3333-4444-555555555555';
const HASH = createHash('sha256').update('x').digest('hex');
const BINDING = { planDigest: 'p1', basisDigest: 'b1', evidenceDigest: 'e1', policyVersion: policy.policyVersion };
const NOW = new Date('2026-12-15T10:00:00Z');

const allStates = (planType, effects) => obligationsFor({ planType, effects }, policy).map((o) => ({ id: o.id, state: 'SATISFIED' }));
const audit = (over = {}) => ({ version: 1, complete: true, calls: [{ stage: 1 }, { stage: 2 }], obligationStates: allStates('change', ['runs-in-production']), claims: [], gaps: [], gapDispositions: [], findings: [], candidates: [], decisions: [], openCandidates: [], protocolFailures: [], ...over });
const base = (over = {}) => ({
  runId: 'run-1', planId: PLAN_ID, planRevision: 1, planType: 'change', word: 'change', declaredEffects: ['runs-in-production'], policy, audit: audit(), auditSha: HASH,
  writerCheck: { writer: { kind: 'human', models: [] }, valid: true }, assurance: 'full', vendors: ['anthropic', 'openai'], binding: BINDING, expiries: [],
  isolation: { failures: [], expiries: [] }, questions: [], now: () => NOW.toISOString(), ...over,
});

test('assembleRecord joins every input: a clean audit with isolation shown is READY and verifies', () => {
  const record = assembleRecord(base());
  assert.equal(record.headline, READY);
  assert.deepEqual(verifyRecord(record, { policy, auditSha: HASH }), []);
  assert.equal(record.headlineLine, 'READY FOR APPROVAL - two vendors');
});

test('isolation not shown is INCOMPLETE; a native seat has no qualification', async (t) => {
  const r = assembleRecord(base({ isolation: isolationFailures({ qualifications: [], skill: 'cross-review', seats: [{ role: 'A', runtime: 'claude', transport: 'cli' }], os: 'win32' }) }));
  assert.equal(r.headline, INCOMPLETE);
  assert.match(r.reasons[0].detail, /isolation not shown: no qualification for a claude seat on win32/);
  const dir = await tmp(t);
  const seats = [{ role: 'A', runtime: 'claude', transport: 'cli' }];
  const check = (record, extra = {}) => isolationFailures({ qualifications: [record], skill: 'cross-review', seats, os: process.platform, cliVersions: { claude: [SEAT_CLI_VERSION] }, now: NOW, ...extra });
  const ok = check(await qualRecord(dir, 'claude', { expiresAt: '2026-12-20T00:00:00Z' }));
  assert.deepEqual(ok, { failures: [], expiries: ['2026-12-20T00:00:00Z'], limits: [] });
  const whole = await qualRecord(dir, 'claude');
  const partial = check({ ...whole, tests: { ...whole.tests, network: 'fail', 'connector-or-mcp': undefined } });
  assert.match(partial.failures[0], /network fail, connector-or-mcp not run/);
  assert.match(isolationFailures({ qualifications: [], skill: 'cross-review', seats: [{ role: 'B', runtime: 'claude', transport: 'native' }], os: 'win32' }).failures[0], /native subagent/);
});

test('isolation: a record that cannot be backed is "isolation not shown" (version, transcripts, positive check, expiry, notIsolatedUnder)', async (t) => {
  const dir = await tmp(t);
  const seats = [{ role: 'A', runtime: 'claude', transport: 'cli' }];
  const run = (record, extra = {}) => isolationFailures({ qualifications: [record], skill: 'cross-review', seats, os: process.platform, cliVersions: { claude: [SEAT_CLI_VERSION] }, now: NOW, ...extra });
  const whole = await qualRecord(dir, 'claude');
  assert.deepEqual(run(whole).failures, []);
  assert.match(run({ ...whole, cliVersion: '1.0.0' }).failures[0], /isolation not shown: claude seat on .*: cliVersion 1\.0\.0 differs from current 9\.9\.9/);
  const noVersion = { ...whole };
  delete noVersion.cliVersion;
  assert.match(run(noVersion).failures[0], /record has no cliVersion/);
  assert.match(run(whole, { cliVersions: {} }).failures[0], /run did not record the claude CLI version/);
  assert.match(run(whole, { cliVersions: { claude: ['9.9.9', null] } }).failures[0], /run did not record the claude CLI version/);
  assert.match(run(whole, { cliVersions: { claude: ['9.9.9', '9.9.8'] } }).failures[0], /run used several claude CLI versions: 9\.9\.8, 9\.9\.9/);
  const handWritten = { ...whole, transcripts: {} };
  assert.match(run(handWritten).failures.join('\n'), /no transcript hash for network/);
  assert.match(run({ ...whole, transcriptsDir: path.join(dir, 'gone') }).failures.join('\n'), /transcript file missing for network/);
  await fs.writeFile(path.join(whole.transcriptsDir, 'network.txt'), 'edited\n');
  assert.match(run(whole).failures.join('\n'), /transcript hash differs for network/);
  const fresh = await qualRecord(path.join(dir, 'fresh'), 'claude');
  assert.match(run({ ...fresh, positives: { [POSITIVE_CHECKS.claude]: 'fail' } }).failures.join('\n'), /positive check positive-seat-writes-own-file is fail/);
  assert.match(run({ ...fresh, positives: {} }).failures.join('\n'), /positive check positive-seat-writes-own-file is missing/);
  assert.match(run({ ...fresh, expiresAt: '2026-12-01T00:00:00Z' }).failures.join('\n'), /record expired at 2026-12-01/);
  const limited = run({ ...fresh, notIsolatedUnder: ['V3'] });
  assert.deepEqual(limited.failures, []);
  assert.match(limited.limits[0], /V3/);
  const r = assembleRecord(base({ isolation: limited }));
  assert.equal(r.headline, READY);
  assert.match(renderReport(r, BINDING, NOW), /## Isolation\n- limit: .*V3/);
});

// ---- Plan step 1(a)/(R10): the reader matches the record on the mechanism the seat's result file records. ----
// isolationFailures takes the mechanism per seat (seat.mechanism: 'profile' or 'sandbox'; absent = legacy); that spelling is the test writer's reading.
const LOOPBACK_LIMIT = 'network: 127.0.0.1 (loopback) stayed reachable with the network off; a non-loopback host was blocked';

test('isolation: a Codex seat whose result says mechanism profile needs the profile record; a legacy record, or a result with no mechanism field, never satisfies it', async (t) => {
  const dir = await tmp(t);
  const legacy = await qualRecord(dir, 'codex');
  const profile = await qualRecord(path.join(dir, 'profile'), 'codex', { mechanism: 'profile' });
  const seatOf = (extra) => [{ role: 'B', runtime: 'codex', transport: 'cli', ...extra }];
  const check = (records, seats) => isolationFailures({ qualifications: records, skill: 'cross-review', seats, os: process.platform, cliVersions: { codex: [SEAT_CLI_VERSION] }, now: NOW });
  assert.deepEqual(check([profile], seatOf({ mechanism: 'profile' })).failures, [], 'the profile record covers a profile seat');
  const onlyLegacy = check([legacy], seatOf({ mechanism: 'profile' }));
  assert.match(onlyLegacy.failures.join('\n'), /isolation not shown: no qualification for a codex seat on .*profile/, 'a legacy record cannot satisfy the profile route');
  assert.deepEqual(check([legacy], seatOf({ mechanism: 'sandbox' })).failures, [], 'a legacy seat is covered by the legacy record (characterization)');
  assert.deepEqual(check([legacy], seatOf({})).failures, [], 'a result with no mechanism field is treated as legacy (characterization)');
  assert.match(check([profile], seatOf({})).failures.join('\n'), /isolation not shown: no qualification for a codex seat/, 'a profile record never satisfies a legacy seat');
  assert.match(check([profile], seatOf({ mechanism: 'sandbox' })).failures.join('\n'), /isolation not shown: no qualification for a codex seat/);
});

test('isolation: with both records on file each seat is checked against the record of its own mechanism', async (t) => {
  const dir = await tmp(t);
  const whole = await qualRecord(dir, 'codex');
  const brokenLegacy = { ...whole, tests: { ...whole.tests, network: 'fail' } };
  const profile = await qualRecord(path.join(dir, 'profile'), 'codex', { mechanism: 'profile' });
  const run = (seat) => isolationFailures({ qualifications: [brokenLegacy, profile], skill: 'cross-review', seats: [{ role: 'B', runtime: 'codex', transport: 'cli', ...seat }], os: process.platform, cliVersions: { codex: [SEAT_CLI_VERSION] }, now: NOW });
  assert.deepEqual(run({ mechanism: 'profile' }).failures, []);
  assert.match(run({ mechanism: 'sandbox' }).failures.join('\n'), /network fail/);
});

test('isolation: knownLimits of the profile record (the loopback limit) do not block, are returned as a limit line, and reach the report', async (t) => {
  const dir = await tmp(t);
  const profile = await qualRecord(dir, 'codex', { mechanism: 'profile', knownLimits: [LOOPBACK_LIMIT] });
  const res = isolationFailures({ qualifications: [profile], skill: 'cross-review', seats: [{ role: 'B', runtime: 'codex', transport: 'cli', mechanism: 'profile' }], os: process.platform, cliVersions: { codex: [SEAT_CLI_VERSION] }, now: NOW });
  assert.deepEqual(res.failures, []);
  assert.equal(res.limits.length, 1);
  assert.match(res.limits[0], /^limit: .*codex seat.*loopback/i);
  const r = assembleRecord(base({ isolation: res }));
  assert.equal(r.headline, READY, 'a recorded limit is not a failure');
  assert.match(renderReport(r, BINDING, NOW), /## Isolation\n- limit: .*loopback/i);
  const clean = isolationFailures({ qualifications: [await qualRecord(path.join(dir, 'clean'), 'codex', { mechanism: 'profile' })], skill: 'cross-review', seats: [{ role: 'B', runtime: 'codex', transport: 'cli', mechanism: 'profile' }], os: process.platform, cliVersions: { codex: [SEAT_CLI_VERSION] }, now: NOW });
  assert.deepEqual(clean.limits, [], 'no limit line without knownLimits');
});

test('the result reader takes the mechanism from the seat\'s result file: a profile seat with only the legacy record is INCOMPLETE; with the profile record it is accepted and the loopback limit is printed [slow]', async (t) => {
  const patchSeatResults = async (s, fields) => {
    for (const phase of ['phase1', 'phase2']) {
      const file = path.join(s.run, phase, 'B', 'result.json');
      const text = await fs.readFile(file, 'utf8').catch(() => null);
      if (text !== null) await fs.writeFile(file, JSON.stringify({ ...JSON.parse(text), ...fields }));
    }
  };
  for (const [name, withProfile] of [['legacy record only', false], ['profile record present', true]]) {
    const s = await preflightRun(t);
    const dir = path.dirname(s.run);
    await fs.mkdir(path.dirname(qualificationsFile(s.plans)), { recursive: true });
    const records = [await qualRecord(dir, 'claude'), await qualRecord(dir, 'codex')];
    if (withProfile) records.push(await qualRecord(path.join(dir, 'profile'), 'codex', { mechanism: 'profile', knownLimits: [LOOPBACK_LIMIT] }));
    await fs.writeFile(qualificationsFile(s.plans), JSON.stringify(records));
    await toFinish(s);
    await patchSeatResults(s, { mechanism: 'profile', permissionProfile: 'skillarray-abc-B' });
    await s.rr('audit', '--run-dir', s.run, '--finish');
    const record = await s.json('preflight/result.json');
    if (!withProfile) {
      assert.equal(record.headline, INCOMPLETE, name);
      assert.match(record.isolation.failures.join('\n'), /isolation not shown: no qualification for a codex seat.*profile/, name);
    } else {
      assert.deepEqual(record.isolation.failures, [], name);
      assert.match(record.isolation.limits.join('\n'), /loopback/i, name);
    }
  }
});

test('the qualification expiry becomes the validity limit, and a result past it is STALE', () => {
  const r = assembleRecord(base({ isolation: { failures: [], expiries: ['2026-12-20T00:00:00Z'] } }));
  assert.equal(r.validUntil, '2026-12-20T00:00:00.000Z');
  assert.match(renderReport(r, BINDING, NOW), /valid until 2026-12-20T00:00:00.000Z/);
  const stale = renderReport(r, BINDING, new Date('2026-12-21T00:00:00Z'));
  assert.match(stale, /^# Preflight result: run-1\n\nSTALE - evidence expired/);
});

test('timing from plan-check, the writer record and the advisory flag reach the headline', () => {
  const failed = assembleRecord(base({ planCheck: { timing: { applicable: true, status: 'fail' }, problems: [] } }));
  assert.equal(failed.headline, NO_GO);
  assert.ok(failed.reasons.some((r) => r.subject === 'critical-path-timing'));
  const stale = assembleRecord(base({ writerCheck: { writer: { kind: 'ai', models: [{ model: 'haiku' }], boundTo: {} }, valid: false, reason: 'the writer record belongs to an earlier plan' } }));
  assert.equal(stale.headline, INCOMPLETE);
  const mixed = assembleRecord(base({ writerCheck: { writer: { kind: 'mixed', models: [] }, valid: true } }));
  assert.equal(mixed.headline, INSUFFICIENT);
  const attested = assembleRecord(base({ writerCheck: { writer: { kind: 'mixed', models: [], attestation: { by: 'M' } }, valid: true } }));
  assert.equal(attested.headline, READY);
  assert.equal(assembleRecord(base({ assurance: 'advisory' })).headline, INSUFFICIENT);
});

test('an unanswered indicator question and a missing audit both block READY', () => {
  const q = [{ id: 'ind-x', question: 'q', effects: [], conditional: false }];
  assert.equal(assembleRecord(base({ questions: q })).headline, INSUFFICIENT);
  const none = assembleRecord(base({ audit: null, auditSha: null }));
  assert.equal(none.headline, INCOMPLETE);
  assert.match(verifyRecord(none, { policy }).join(), /audit result hash/);
});

test('verifyRecord refuses a headline the reasons do not give, a missing binding and a changed audit', () => {
  const record = assembleRecord(base());
  assert.match(verifyRecord({ ...record, headline: NO_GO }, { policy, auditSha: HASH }).join(), /not what the reasons give/);
  assert.match(verifyRecord({ ...record, binding: { ...record.binding, basisDigest: '' } }, { policy, auditSha: HASH }).join(), /binding.basisDigest/);
  assert.match(verifyRecord(record, { policy, auditSha: createHash('sha256').update('y').digest('hex') }).join(), /audit result changed/);
  assert.match(verifyRecord({ findings: [] }).join(), /not a Preflight result record/);
});

test('a decision of the auditor model is refused, a human one settles the candidate and the result changes', () => {
  const candidate = { id: 'C1', summary: 'no owner', material: true, status: 'open' };
  const open = assembleRecord(base({ audit: audit({ candidates: [candidate], openCandidates: ['C1'] }) }));
  assert.equal(open.headline, INSUFFICIENT);
  const same = assembleRecord(base({ audit: audit({ candidates: [candidate], openCandidates: ['C1'] }), auditorModels: ['sonnet'], decisions: [{ id: 'C1', status: 'confirmed', kind: 'verifier', by: 'v', evidence: 'e', effect: 'defect', verifierModel: 'sonnet' }] }));
  assert.ok(same.reasons.some((r) => /candidate decision C1 refused/.test(r.detail ?? '')));
  const human = assembleRecord(base({ audit: audit({ candidates: [candidate], openCandidates: ['C1'] }), decisions: [{ id: 'C1', status: 'confirmed', kind: 'human', by: 'M. Khalifa', evidence: 'ticket 12', effect: 'defect' }] }));
  assert.equal(human.headline, NO_GO);
  assert.deepEqual(human.decisions.map((d) => [d.id, d.by]), [['C1', 'M. Khalifa']]);
  const refuted = assembleRecord(base({ audit: audit({ candidates: [candidate], openCandidates: ['C1'] }), decisions: [{ id: 'C1', status: 'refuted', kind: 'human', by: 'M', evidence: 'e' }] }));
  assert.ok(!refuted.reasons.some((r) => r.kind === 'open candidate'));
});

// ---- end to end through review-run with fake seats ----

async function toFinish(s) {
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, b.out + b.err);
  await writeExchange(s);
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(prep.code, 0, prep.out + prep.err);
}

test('audit --finish ends with the headline and a verified preflight/result.json; the plan record names the run', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  assert.match(fin.out, /headline: (INCOMPLETE|INSUFFICIENT EVIDENCE|NO GO) - two vendors/);
  const record = await s.json('preflight/result.json');
  assert.equal(record.kind, 'preflight-result');
  assert.equal(record.runId, path.basename(s.run));
  assert.match(record.reasons.map((r) => r.detail).join('\n'), /isolation not shown/);
  assert.equal(record.headline, INCOMPLETE);
  assert.deepEqual(verifyRecord(await readVerifiedResult(s.run, { plansDirPath: s.plans }), { policy }), []);
  const plan = await readPlanRecord(record.planId, { dir: s.plans });
  assert.deepEqual(plan.runs.map((r) => [r.runId, r.headline]), [[path.basename(s.run), INCOMPLETE]]);
});

test('manifest and report work for a Preflight run and show STALE once a digest moved', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  const report = await s.rr('report', '--run-dir', s.run);
  assert.equal(report.code, 0, report.out + report.err);
  assert.match(report.out, /# Preflight result: run\n\nINCOMPLETE - two vendors/);
  assert.match(report.out, /## Seat opinions/);
  const manifest = await s.rr('manifest', '--run-dir', s.run);
  assert.equal(manifest.code, 0, manifest.out + manifest.err);
  const m = await s.json('manifest.json');
  assert.equal(m.kind, 'preflight-manifest');
  assert.ok(m.files['preflight/result.json'] && m.files['preflight/audit-result.json']);
  assert.equal(m.auditorCalls.length, 2);
  const record = await readPlanRecord((await s.json('preflight/result.json')).planId, { dir: s.plans });
  await bindDigests(record.planId, { ...record.digests, planDigest: 'f'.repeat(64) }, { policyVersion: record.digests.policyVersion, dir: s.plans });
  const stale = await s.rr('report', '--run-dir', s.run);
  assert.match(stale.out, /^# Preflight result: run\n\nSTALE - planDigest changed; run \/preflight recheck/);
  assert.ok(!/INCOMPLETE - two vendors/.test(stale.out.split('## Reasons')[0]));
});

test('a result that was not built from the audit file is refused by report and manifest', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  const file = path.join(s.run, 'preflight', 'result.json');
  const good = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, JSON.stringify({ findings: [], headline: 'READY FOR APPROVAL' }));
  const forged = await s.rr('report', '--run-dir', s.run);
  assert.equal(forged.code, 1);
  assert.match(forged.err, /did not verify/);
  await fs.writeFile(file, good);
  const audit = path.join(s.run, 'preflight', 'audit-result.json');
  await fs.writeFile(audit, `${(await fs.readFile(audit, 'utf8')).trimEnd()}\n\n`);
  const changed = await s.rr('manifest', '--run-dir', s.run);
  assert.equal(changed.code, 1);
  assert.match(changed.err, /audit result changed/);
});

test('with every isolation test passed the headline comes from the obligations and findings', async (t) => {
  const s = await preflightRun(t);
  await fs.mkdir(path.dirname(qualificationsFile(s.plans)), { recursive: true });
  await fs.writeFile(qualificationsFile(s.plans), JSON.stringify([await qualRecord(path.dirname(s.run), 'claude'), await qualRecord(path.dirname(s.run), 'codex')]));
  await toFinish(s);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  const record = await s.json('preflight/result.json');
  assert.deepEqual(record.isolation.failures, []);
  assert.ok(!record.reasons.some((r) => /isolation not shown/.test(r.detail ?? '')));
  assert.notEqual(record.headline, INCOMPLETE);
});

test('isolation is compared with the CLI version the seats of THIS run recorded', async (t) => {
  for (const [name, versions, expected] of [
    ['a newer CLI than the one tested', { A: '10.0.0', B: SEAT_CLI_VERSION }, /cliVersion 9\.9\.9 differs from current 10\.0\.0/],
    ['a seat that recorded no version', { A: null, B: SEAT_CLI_VERSION }, /run did not record the claude CLI version/],
  ]) {
    const s = await preflightRun(t);
    s.ctl.cliVersion = versions;
    await fs.mkdir(path.dirname(qualificationsFile(s.plans)), { recursive: true });
    await fs.writeFile(qualificationsFile(s.plans), JSON.stringify([await qualRecord(path.dirname(s.run), 'claude'), await qualRecord(path.dirname(s.run), 'codex')]));
    await toFinish(s);
    await s.rr('audit', '--run-dir', s.run, '--finish');
    const record = await s.json('preflight/result.json');
    assert.equal(record.headline, INCOMPLETE, name);
    assert.match(record.isolation.failures.join('\n'), expected, name);
  }
});

test('a recheck run hands earlier-findings.md to auditor stage 2 only', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  await fs.writeFile(path.join(s.run, 'preflight', 'earlier-findings.md'), '# Earlier findings to re-check\n\n- [H1] Previous finding F1 (HIGH, defect) is still present: step 3 has no abort check.\n');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  assert.match(await fs.readFile(path.join(s.auditInput, 'stage2', 'inputs', 'earlier-findings.md'), 'utf8'), /step 3 has no abort check/);
  await assert.rejects(() => fs.access(path.join(s.auditInput, 'stage1', 'inputs', 'earlier-findings.md')));
  const seatDirs = (await s.json('preflight-stage.json')).seatDirs;
  for (const dir of Object.values(seatDirs)) await assert.rejects(() => fs.access(path.join(dir, 'earlier-findings.md')));
});

test('recordDecision: a named human decision is recorded, republished and shown in the report; a refused one changes nothing', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  const firstRecord = await s.json('preflight/result.json');
  const candidates = firstRecord.candidates.filter((c) => c.material === true);
  assert.ok(candidates.length > 0, 'the fake stage 2 raises a material candidate');
  const id = candidates[0].id;
  assert.ok(firstRecord.reasons.some((r) => r.kind === 'open candidate' && r.subject === id));
  await assert.rejects(() => recordDecision(s.run, { id, status: 'confirmed', kind: 'human', by: '', evidence: 'e', effect: 'defect' }, { plansDirPath: s.plans }), /names who decided it/);
  assert.equal((await fs.readFile(path.join(s.run, 'preflight', 'decisions.json'), 'utf8').catch(() => 'none')), 'none');
  const { record } = await recordDecision(s.run, { id, status: 'confirmed', kind: 'human', by: 'M. Khalifa', evidence: 'ticket 12 shows no owner', effect: 'defect' }, { plansDirPath: s.plans });
  assert.ok(record.reasons.some((r) => r.kind === 'confirmed defect'));
  assert.ok(!record.reasons.some((r) => r.kind === 'open candidate' && r.subject === id));
  const text = renderReport(await readVerifiedResult(s.run, { plansDirPath: s.plans }), await currentBinding(record, { plansDirPath: s.plans }), NOW);
  assert.match(text, new RegExp(`${id} \\[confirmed, material\\].*decided by M. Khalifa, human`));
  assert.equal((await readPlanRecord(record.planId, { dir: s.plans })).runs.length, 1);
});

test('plan record: recordRun keeps one entry per run id and bindDigests can name the run', async (t) => {
  const s = await preflightRun(t);
  await recordRun(s.rec.planId, { runId: 'r1' }, { dir: s.plans });
  await recordRun(s.rec.planId, { runId: 'r1', headline: 'NO GO' }, { dir: s.plans });
  await recordRun(s.rec.planId, { runId: 'r2' }, { dir: s.plans });
  const r = await readPlanRecord(s.rec.planId, { dir: s.plans });
  assert.deepEqual(r.runs.map((x) => [x.runId, x.headline ?? null]), [['r1', 'NO GO'], ['r2', null]]);
  await assert.rejects(() => recordRun(s.rec.planId, {}, { dir: s.plans }), /needs a runId/);
  const bound = await bindDigests(s.rec.planId, r.digests, { policyVersion: r.digests.policyVersion, runId: 'r3', dir: s.plans });
  assert.equal(bound.changed, false);
  assert.ok(bound.record.runs.some((x) => x.runId === 'r3'));
});

test('build-recheck-packet reads the earlier Preflight result when the run has no phase3/findings.json', async (t) => {
  const s = await preflightRun(t);
  const old = path.join(s.base, 'old-run');
  await fs.mkdir(path.join(old, 'preflight'), { recursive: true });
  await fs.copyFile(path.join(s.run, 'task-packet.md'), path.join(old, 'task-packet.md'));
  await fs.writeFile(path.join(old, 'preflight', 'audit-result.json'), JSON.stringify({ findings: [{ id: 'F1', severity: 'HIGH', effect: 'defect', summary: 'Step 3 has no abort check.' }] }));
  const out = path.join(s.base, 'new-run', 'task-packet.md');
  const r = await recheckStep(['--from-run', old, '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(await fs.readFile(out, 'utf8'), /Previous finding F1 \(high, defect\) is still present: Step 3 has no abort check/);
  const none = path.join(s.base, 'none-run');
  await fs.mkdir(none);
  await fs.copyFile(path.join(s.run, 'task-packet.md'), path.join(none, 'task-packet.md'));
  const bad = await recheckStep(['--from-run', none, '--out', path.join(s.base, 'x', 'task-packet.md')]);
  assert.notEqual(bad.code, 0);
});

test('finalizeRun publishes nothing when the staged inputs changed after staging', async (t) => {
  const s = await preflightRun(t);
  await toFinish(s);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  const stage = await s.json('preflight-stage.json');
  await fs.writeFile(path.join(stage.seatDirs.A, 'plan', 'plan.md'), 'changed after staging\n');
  const { record } = await finalizeRun(s.run, { plansDirPath: s.plans });
  assert.equal(record.headline, INCOMPLETE);
  assert.ok(record.reasons.some((r) => /staged inputs: seat A: staged plan\/ changed/.test(r.detail ?? '')));
});

test('unverified claims and confirmed reconciliation gaps from the auditor are INSUFFICIENT EVIDENCE reasons', () => {
  const r = assembleRecord(base({ audit: audit({ claims: [{ id: 'X1', disposition: 'unverified' }, { id: 'X2', disposition: 'confirmed' }], gapDispositions: [{ id: 'R1', disposition: 'confirmed' }, { id: 'R2', disposition: 'explained' }] }) }));
  assert.equal(r.headline, INSUFFICIENT);
  assert.deepEqual(r.reasons.map((x) => [x.kind, x.subject]), [['unverified claim', 'X1'], ['confirmed gap', 'R1']]);
});

test('preflight.mjs show prints STALE for a moved digest; decide records a decision and republishes', async (t) => {
  const { run: front } = await import('../preflight.mjs');
  const s = await preflightRun(t);
  await toFinish(s);
  await s.rr('audit', '--run-dir', s.run, '--finish');
  const env = { ...process.env, REVIEW_SKILLS_CONFIG_DIR: path.join(s.base, 'config') };
  const call = async (argv) => {
    let out = '';
    let err = '';
    const code = await front(argv, { env, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, now: () => '2026-12-15T10:00:00.000Z' });
    return { code, out, err };
  };
  const shown = await call(['show', '--run-dir', s.run]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /^# Preflight result: run\n\nINCOMPLETE - two vendors/);
  const id = (await s.json('preflight/result.json')).candidates.find((c) => c.material === true).id;
  const decided = await call(['decide', '--run-dir', s.run, '--candidate', id, '--status', 'confirmed', '--kind', 'human', '--by', 'M. Khalifa', '--evidence', 'ticket 12', '--effect', 'evidence-gap']);
  assert.equal(decided.code, 0, decided.err);
  assert.match(decided.out, /decision on C1 recorded; result republished: INCOMPLETE - two vendors/);
  assert.ok((await s.json('preflight/result.json')).reasons.some((r) => r.kind === 'confirmed gap'));
  const bad = await call(['decide', '--run-dir', s.run, '--candidate', 'C9', '--status', 'confirmed', '--kind', 'human', '--by', 'x', '--evidence', 'e', '--effect', 'defect']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /no candidate C9/);
  const record = await readPlanRecord((await s.json('preflight/result.json')).planId, { dir: s.plans });
  await bindDigests(record.planId, { ...record.digests, evidenceDigest: 'e'.repeat(64) }, { policyVersion: record.digests.policyVersion, dir: s.plans });
  assert.match((await call(['show', '--run-dir', s.run])).out, /^# Preflight result: run\n\nSTALE - evidenceDigest changed/);
});

test('a policy row can be limited to an effect: sync status and lag bound only for replication-dependent plans', () => {
  const ids = (effects) => obligationsFor({ planType: 'change', effects }, policy).map((o) => o.id);
  assert.ok(!ids(['runs-in-production', 'destination-dependent']).includes('lag-bound'));
  assert.ok(ids(['runs-in-production', 'destination-dependent']).includes('headroom-in-comparable-units'));
  assert.ok(ids(['runs-in-production', 'destination-dependent', 'replication-dependent']).includes('lag-bound'));
});

test('an audit marked incomplete or with no call proof is INCOMPLETE; the inventory effects come from the run', async (t) => {
  assert.equal(assembleRecord(base({ audit: audit({ complete: false }) })).headline, INCOMPLETE);
  assert.equal(assembleRecord(base({ audit: audit({ calls: [] }) })).headline, INCOMPLETE);
  const s = await preflightRun(t);
  await toFinish(s);
  const { runEffects } = await import('../preflight-result.mjs');
  assert.deepEqual(await runEffects(s.run), []);
  await fs.mkdir(path.join(s.run, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'preflight', 'effects-input.json'), JSON.stringify({ raised: [{ effect: 'recovery', reason: 'a restore step' }] }));
  assert.deepEqual(await runEffects(s.run), ['recovery']);
});

// ---- fix round 3: result-path review findings ----

const finishRun = async (t, opts) => {
  const s = await preflightRun(t, opts);
  await toFinish(s);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  return s;
};

test('F1: an edited result.json that flips the headline to READY is refused even when its audit hash and bindings are kept', async (t) => {
  const s = await finishRun(t);
  const file = path.join(s.run, 'preflight', 'result.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.notEqual(record.headline, READY);
  const forged = { ...record, headline: READY, headlineLine: 'READY FOR APPROVAL - two vendors', reasons: [], obligations: [], findings: [], candidates: [], validUntil: null, audit: { ...record.audit, complete: true } };
  assert.deepEqual(verifyRecord(forged, { policy }), [], 'the forged record is self-consistent');
  await fs.writeFile(file, `${JSON.stringify(forged, null, 2)}\n`);
  await assert.rejects(() => readVerifiedResult(s.run, { plansDirPath: s.plans }), /changed after it was published/);
  assert.equal((await s.rr('report', '--run-dir', s.run)).code, 1);
  assert.equal((await s.rr('manifest', '--run-dir', s.run)).code, 1);
  await finalizeRun(s.run, { plansDirPath: s.plans });
  assert.notEqual((await readVerifiedResult(s.run, { plansDirPath: s.plans })).headline, READY);
});

test('F3: a verifier decision naming the plan writer or a seat is refused', () => {
  const candidate = { id: 'C1', summary: 'no owner', material: true, status: 'open' };
  const withVerifier = (model) => assembleRecord(base({
    audit: audit({ candidates: [candidate], openCandidates: ['C1'] }), auditorModels: ['sonnet'],
    writerCheck: { writer: { kind: 'ai', models: [{ model: 'haiku', provider: 'anthropic' }], attestation: { by: 'M' } }, valid: true },
    seatModels: [{ role: 'A', model: 'opus', provider: 'anthropic' }, { role: 'B', model: 'gpt-6.2-sol', provider: 'openai' }],
    decisions: [{ id: 'C1', status: 'refuted', kind: 'verifier', by: 'v', evidence: 'e', verifierModel: model }],
  }));
  assert.ok(withVerifier('haiku').reasons.some((r) => /candidate decision C1 refused.*plan's writer/.test(r.detail ?? '')));
  assert.ok(withVerifier('opus').reasons.some((r) => /candidate decision C1 refused.*seat A/.test(r.detail ?? '')));
  assert.ok(!withVerifier('some-other-model').reasons.some((r) => /refused/.test(r.detail ?? '')));
});

test('safety F8 and F4: a stored --allow-same-author keeps the result advisory; a missing model check is a protocol failure', async (t) => {
  const s = await finishRun(t);
  assert.equal((await s.json('preflight/result.json')).assurance, 'full');
  const stage = await s.json('preflight-stage.json');
  await fs.writeFile(path.join(s.run, 'preflight-stage.json'), JSON.stringify({ ...stage, allowSameAuthor: true }));
  const { record } = await finalizeRun(s.run, { plansDirPath: s.plans });
  assert.equal(record.assurance, 'advisory');
  assert.ok(record.reasons.some((r) => r.kind === 'advisory assurance'));
  await fs.writeFile(path.join(s.run, 'preflight-stage.json'), JSON.stringify(stage));
  await fs.rm(path.join(s.run, 'preflight-check.json'));
  const gone = (await finalizeRun(s.run, { plansDirPath: s.plans })).record;
  assert.equal(gone.headline, INCOMPLETE);
  assert.ok(gone.reasons.some((r) => /preflight-check\.json/.test(r.detail ?? '')));
});

test('F5: a late decision on an older run keeps that run on its own plan revision', async (t) => {
  const s = await finishRun(t);
  const plan = await readPlanRecord(s.rec.planId, { dir: s.plans });
  await bindDigests(plan.planId, { ...plan.digests, planDigest: 'f'.repeat(64) }, { policyVersion: plan.digests.policyVersion, dir: s.plans });
  assert.equal((await readPlanRecord(plan.planId, { dir: s.plans })).planRevision, 2);
  const id = (await s.json('preflight/result.json')).candidates.find((c) => c.material === true).id;
  const { record } = await recordDecision(s.run, { id, status: 'refuted', kind: 'human', by: 'M. Khalifa', evidence: 'ticket 12' }, { plansDirPath: s.plans });
  assert.equal(record.planRevision, 1);
  assert.deepEqual((await readPlanRecord(plan.planId, { dir: s.plans })).runs.map((r) => r.planRevision), [1]);
});

test('F6: an effect the auditor raises reaches the reducer; obligations outside the inventory make the run INCOMPLETE', () => {
  const raised = [{ effect: 'access-affecting', reason: 'the plan changes RBAC' }];
  const inventory = obligationsFor({ planType: 'change', effects: ['runs-in-production'] }, policy).map((o) => o.id);
  const r = assembleRecord(base({ audit: audit({ raisedEffects: raised, expected: { obligations: inventory, claims: [], gaps: [] } }) }));
  assert.ok(r.effects.includes('access-affecting'));
  assert.equal(r.headline, INCOMPLETE);
  assert.ok(r.reasons.some((x) => /effect access-affecting was raised after the inventory/.test(x.detail ?? '')));
  const full = obligationsFor({ planType: 'change', effects: ['runs-in-production', 'access-affecting'] }, policy);
  const covered = assembleRecord(base({ audit: audit({ raisedEffects: raised, expected: { obligations: full.map((o) => o.id), claims: [], gaps: [] }, obligationStates: full.map((o) => ({ id: o.id, state: 'SATISFIED' })) }) }));
  assert.ok(covered.effects.includes('access-affecting'));
  assert.equal(covered.headline, READY);
  const bad = assembleRecord(base({ audit: audit({ raisedEffects: [{ effect: 'access-affecting' }, 'x'] }) }));
  assert.notEqual(bad.headline, READY);
});

test('F7: an effect removal counts only when the auditor was shown it; one written after the audit does not', async (t) => {
  const removal = { effect: 'recovery', exclusion: { id: 'not-a-recovery-runbook', reason: 'not a runbook', evidence: 'ticket 9', auditorVisible: true } };
  const late = await finishRun(t);
  await fs.writeFile(path.join(late.run, 'preflight', 'effects-input.json'), JSON.stringify({ removals: [removal] }));
  const after = (await finalizeRun(late.run, { plansDirPath: late.plans })).record;
  assert.ok(after.reasons.some((r) => r.kind === 'invalid exclusion' && /not visible to the auditor/.test(r.detail ?? '')));
  const early = await preflightRun(t);
  await throughPhase1(early);
  await writeExchange(early);
  await fs.mkdir(path.join(early.run, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(early.run, 'preflight', 'effects-input.json'), JSON.stringify({ removals: [removal] }));
  assert.equal((await early.rr('audit', '--run-dir', early.run, '--prepare')).code, 0);
  assert.equal((await early.rr('audit', '--run-dir', early.run, '--finish')).code, 0);
  const staged = JSON.parse(await fs.readFile(path.join(early.auditInput, 'stage2', 'inputs', 'effect-removals.json'), 'utf8'));
  assert.equal(staged[0].exclusion.reason, 'not a runbook');
  assert.ok(!(await early.json('preflight/result.json')).reasons.some((r) => r.kind === 'invalid exclusion'));
});

test('F9: parseable stage 2 output that fails validation still keeps its FAILED obligation', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = (hash) => goodStage2(hash, { obligationStates: [...CHANGE_OBLIGATIONS.map((id) => ({ id, state: id === 'scope' ? 'FAILED' : 'SATISFIED' })), { id: 'not-in-policy', state: 'SATISFIED' }], findings: [] });
  await toFinish(s);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 1);
  const record = await s.json('preflight/result.json');
  assert.equal(record.headline, NO_GO);
  assert.ok(record.reasons.some((r) => r.kind === 'check failed: fix the plan' && r.subject === 'scope'));
  assert.ok(record.reasons.some((r) => /stage 2 output malformed/.test(r.detail ?? '')));
});

test('F12: publish, the manifest and the JSON report apply the validity check', async (t) => {
  const s = await preflightRun(t);
  await fs.mkdir(path.dirname(qualificationsFile(s.plans)), { recursive: true });
  await fs.writeFile(qualificationsFile(s.plans), JSON.stringify([await qualRecord(path.dirname(s.run), 'claude'), await qualRecord(path.dirname(s.run), 'codex')]));
  await fs.mkdir(path.join(s.run, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'preflight', 'expiries.json'), JSON.stringify(['2020-01-01T00:00:00Z']));
  await toFinish(s);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.match(fin.out, /headline: STALE - evidence expired/);
  await s.rr('manifest', '--run-dir', s.run);
  const m = await s.json('manifest.json');
  assert.equal(m.validity.stale, true);
  assert.equal(m.headline, 'STALE');
  await s.rr('report', '--run-dir', s.run, '--json');
  const j = JSON.parse(await fs.readFile(path.join(s.run, 'preflight', 'report.json'), 'utf8'));
  assert.equal(j.validity.stale, true);
  assert.match(j.validity.causes.join(), /evidence expired/);
});

test('safety F4: a run bound to Preflight whose packet lost its review type gets no code-review manifest or report', async (t) => {
  const s = await finishRun(t);
  await fs.writeFile(path.join(s.run, 'task-packet.md'), '# Plain packet\n\n## Plan\nbody\n');
  for (const cmd of ['report', 'manifest']) {
    const r = await s.rr(cmd, '--run-dir', s.run);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /bound to Preflight/);
  }
});

test('F8: the answer and expiry commands close a question, set the validity and republish; open questions are listed', async (t) => {
  const { run: front } = await import('../preflight.mjs');
  const s = await preflightRun(t, { files: { 'plan/plan.md': '# Plan\nDrop the old LUN\n' } });
  const ids = obligationsFor({ planType: 'change', effects: ['destructive'] }, policy).map((o) => o.id);
  s.ctl.stage2 = (hash) => goodStage2(hash, { obligationStates: ids.map((id) => ({ id, state: 'SATISFIED' })), findings: [] });
  await toFinish(s);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  const env ={ ...process.env, REVIEW_SKILLS_CONFIG_DIR: path.join(s.base, 'config') };
  const call = async (argv) => {
    let out = '';
    let err = '';
    const code = await front(argv, { env, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, now: () => '2026-12-15T10:00:00.000Z' });
    return { code, out, err };
  };
  const first = await s.json('preflight/result.json');
  const open = first.questions.find((q) => !q.answered);
  assert.ok(open, 'the destructive step opens a question');
  assert.match(renderReport(first, first.binding, NOW), new RegExp(`## Open questions[\\s\\S]*${open.id}`));
  const bad = await call(['answer', '--run-dir', s.run, '--question', 'ind-nope', '--reason', 'r', '--evidence', 'e']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, new RegExp(`no question ind-nope.*${open.id}`));
  const ok = await call(['answer', '--run-dir', s.run, '--question', open.id, '--reason', 'old LUN is empty', '--evidence', 'ticket 7']);
  assert.equal(ok.code, 0, ok.err);
  assert.ok((await s.json('preflight/result.json')).questions.find((q) => q.id === open.id).answered);
  const ex = await call(['expiry', '--run-dir', s.run, '--at', '2026-12-31T00:00:00Z', '--reason', 'evidence expires']);
  assert.equal(ex.code, 0, ex.err);
  assert.equal((await s.json('preflight/result.json')).validUntil, '2026-12-31T00:00:00.000Z');
  assert.equal((await call(['expiry', '--run-dir', s.run, '--at', 'soon'])).code, 1);
});

test('auditor F7: a required obligation the audit never answered makes the run INCOMPLETE, not UNKNOWN or READY', () => {
  const states = allStates('change', ['runs-in-production']);
  const record = assembleRecord(base({ audit: audit({ obligationStates: states.slice(1) }) }));
  assert.equal(record.headline, INCOMPLETE);
  assert.ok(record.reasons.some((r) => (r.detail ?? '').includes(`obligation ${states[0].id} is required now but the auditor never answered it`)), JSON.stringify(record.reasons));
  assert.equal(assembleRecord(base()).headline, READY, 'a complete audit stays READY');
});

test('sweep: a decision never makes an incomplete audit complete, and an audit without a complete flag is not complete', () => {
  const ids = allStates('change', ['runs-in-production']).map((o) => o.id);
  const material = { candidates: [{ id: 'C1', summary: 'omission', material: true, status: 'open' }], openCandidates: [{ id: 'C1' }], expected: { obligations: ids, claims: [], gaps: [], stage1: [] } };
  const refute = { id: 'C1', status: 'refuted', kind: 'human', by: 'reviewer', evidence: 'checked the runbook' };
  const notComplete = assembleRecord(base({ audit: audit({ ...material, complete: false }), decisions: [refute] }));
  assert.equal(notComplete.headline, INCOMPLETE, JSON.stringify(notComplete.reasons));
  const { complete, ...noFlag } = audit();
  assert.equal(complete, true);
  assert.equal(assembleRecord(base({ audit: noFlag })).headline, INCOMPLETE, 'an audit with no complete flag is never READY');
});

test('isolation: two Codex seats are covered by the Codex record alone; an auditor on another runtime needs none, and the model check keeps the cross-vendor auditor distinct from both seats and the writer', async (t) => {
  const dir = await tmp(t);
  const legacy = await qualRecord(dir, 'codex');
  const seats = ['A', 'B'].map((role) => ({ role, runtime: 'codex', transport: 'cli' }));
  assert.deepEqual(isolationFailures({ qualifications: [legacy], skill: 'cross-review', seats, os: process.platform, cliVersions: { codex: [SEAT_CLI_VERSION] }, now: NOW }).failures, []);
  const { checkModels } = await import('../model-identity.mjs');
  const roles = (auditor) => ({ A: { model: 'gpt-6.3-astra', provider: 'openai' }, B: { model: 'gpt-6.2-astra', provider: 'openai' }, auditor });
  assert.equal(checkModels({ seats: roles({ model: 'opus', provider: 'anthropic' }), writer: { kind: 'human', models: [] } }).ok, true);
  const writer = { kind: 'model', models: [{ model: 'opus', provider: 'anthropic' }] };
  assert.match(checkModels({ seats: roles({ model: 'opus', provider: 'anthropic' }), writer }).refusal, /the auditor and the plan's writer are both/);
  assert.equal(checkModels({ seats: roles({ model: 'opus', provider: 'anthropic' }), writer, allowSameAuthor: true }).assurance, 'advisory');
});
