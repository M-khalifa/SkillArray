import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { goodStage2, passOne, preflightRun, statesFromBrief } from './preflight-harness.mjs';

// Fake seats and a fake auditor; the exchange and the blinding scan are the real ones.
const QUOTE_LINE = '- O1: run the plugin evaluation | source: plan/plan.md:2 | "run the claude plugin eval"';
const VENDOR_OBLIGATIONS = `## Obligations\n${QUOTE_LINE}\n- O2: step 1 exists | source: plan/plan.md:2 | "step 1"\n`;
const CLAIM = (id) => `## ${id} — rollback missing\nSeverity: HIGH\nHarm: a failed rollout cannot be undone, so the operators who run it lose the previous state\nTrigger: every deployment that fails midway\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n\`\`\`\nthe plan has no rollback step\n\`\`\`\n\n## Checks performed\nBlocked: none\n`;
const seatFile = (role, briefText) => passOne(role, { obligations: VENDOR_OBLIGATIONS, states: statesFromBrief(briefText) }).replace('## No findings\n\nBlocked: none\n', CLAIM(`${role}1`));
const REBUTTAL = '### P1\nClaim: P1\nAction: CONCEDE\n';

test('a Preflight run whose sources name a vendor finishes: phase 1, scan hit, redaction, phase 2, audit and report', async (t) => {
  const s = await preflightRun(t, { realSteps: true, files: { 'plan/plan.md': '# Plan\nstep 1: run the claude plugin eval\n' } });
  s.ctl.stage2 = (hash) => goodStage2(hash, { claims: ['X1', 'Y1'].map((id) => ({ id, disposition: 'refuted' })) });
  s.ctl.seatText = {
    A: (n, brief) => (n === 1 ? seatFile('A', brief) : REBUTTAL),
    B: (n, brief) => (n === 1 ? seatFile('B', brief) : REBUTTAL),
  };

  assert.equal((await s.rr('phase1', '--run-dir', s.run, '--start')).code, 0);
  const wait = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal(wait.code, 0, wait.out + wait.err);
  const sealBefore = (await s.json('preflight/seal-A.json')).sha256;

  const first = await s.rr('phase2', '--run-dir', s.run, '--start');
  assert.notEqual(first.code, 0, 'the vendor word in the sealed quote must stop the exchange');
  assert.match(first.out + first.err, /redaction round/);

  for (const role of ['A', 'B']) {
    const fixed = path.join(s.base, `fixed-${role}.txt`);
    await fs.writeFile(fixed, '- O1: run the plugin evaluation | source: plan/plan.md:2 | "[redacted: vendor name, line 2]"\n');
    const r = await s.rr('splice', '--file', path.join(s.run, 'phase1', `${role}-findings.md`), '--match-line', QUOTE_LINE, '--with', fixed);
    assert.equal(r.code, 0, r.out + r.err);
  }

  const second = await s.rr('phase2', '--run-dir', s.run, '--start');
  assert.equal(second.code, 0, second.out + second.err);
  assert.match(second.out, /seat A sealed again over its redacted text/);
  assert.notEqual((await s.json('preflight/seal-A.json')).sha256, sealBefore);
  const resumed = s.calls.filter((c) => c.script === 'claude-dispatch.mjs' && c.argv.includes('--session') && s.flag(c, '--out-dir') === path.join(s.run, 'phase2', 'seat-A'));
  assert.ok(resumed.length >= 1 && resumed.every((c) => s.flag(c, '--seat-file') === 'A-rebuttals-raw.md'), 'a resumed Preflight seat may write only its rebuttals file');
  const done = await s.rr('phase2', '--run-dir', s.run, '--wait');
  assert.equal(done.code, 0, done.out + done.err);
  assert.match(done.out, /exchange finish: done/);

  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(prep.code, 0, prep.out + prep.err);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.equal(fin.code, 0, fin.out + fin.err);
  assert.match(fin.out, /headline: /);
  assert.equal((await s.json('preflight/audit-result.json')).complete, true);
  const rep = await s.rr('report', '--run-dir', s.run, '--format', 'chat');
  assert.equal(rep.code, 0, rep.out + rep.err);
  assert.match(rep.out, /Preflight result/);
});

test('a Preflight Claude seat gets no --worktree in Phase 1 or Phase 2, even when the target is a git repository', async (t) => {
  const s = await preflightRun(t, { realSteps: true, files: { 'plan/plan.md': '# Plan\nstep 1: do the work\n' } });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: path.join(s.base, 'target') }).status, 0);
  s.ctl.worktrees = { A: path.join(s.base, 'recorded-wt') };
  s.ctl.stage2 = (hash) => goodStage2(hash, { claims: ['X1', 'Y1'].map((id) => ({ id, disposition: 'refuted' })) });
  const clean = (role, brief) => passOne(role, { obligations: '## Obligations\n- O1: do the work | source: plan/plan.md:2 | "do the work"\n- O2: step 1 exists | source: plan/plan.md:2 | "step 1"\n', states: statesFromBrief(brief) }).replace('## No findings\n\nBlocked: none\n', CLAIM(`${role}1`));
  s.ctl.seatText = { A: (n, brief) => (n === 1 ? clean('A', brief) : REBUTTAL), B: (n, brief) => (n === 1 ? clean('B', brief) : REBUTTAL) };
  assert.equal((await s.rr('phase1', '--run-dir', s.run, '--start')).code, 0);
  const wait = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal(wait.code, 0, wait.out + wait.err);
  const p2 = await s.rr('phase2', '--run-dir', s.run, '--start');
  assert.equal(p2.code, 0, p2.out + p2.err);
  const starts = s.calls.filter((c) => c.script === 'claude-dispatch.mjs' && c.argv.includes('--detach'));
  assert.ok(starts.some((c) => !c.argv.includes('--session')) && starts.some((c) => c.argv.includes('--session')), 'both a fresh and a resumed Claude seat start');
  assert.deepEqual(starts.filter((c) => c.argv.includes('--worktree')), []);
});
