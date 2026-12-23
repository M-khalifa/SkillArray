import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import path from 'node:path';

import { INPUTS, goodStage2, passOne, preflightRun, throughPhase1, tmp, writeExchange, writeTree } from './preflight-harness.mjs';
import { StageError, stageInputs } from '../preflight-stage.mjs';
import { packetPreflight } from '../preflight-gate.mjs';

const stageCalls = (s) => s.calls.filter((c) => /dispatch\.mjs$/.test(c.script) && c.argv[0] !== '--wait' && /[\\/]stage/.test(s.flag(c, '--brief') ?? ''));
const text = (r) => r.out + r.err;

async function toPrepared(s, over = {}) {
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, text(b));
  await writeExchange(s, over);
}

// ---- #2 exchange cannot be skipped ----

test('#2 audit --prepare needs a finished exchange; a seat the exchange declared incomplete makes the run INCOMPLETE; a seat with no peer claims is fine', async (t) => {
  const s = await preflightRun(t);
  const { b } = await throughPhase1(s);
  assert.equal(b.code, 0, text(b));
  const skipped = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(skipped.code, 0);
  assert.match(text(skipped), /the exchange has not finished/);
  assert.equal(stageCalls(s).length, 0);
  await writeExchange(s, { appended: ['A'], incomplete: ['B'] });
  const partial = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.notEqual(partial.code, 0);
  assert.match(text(partial), /the exchange is incomplete \(seat B gave no rebuttals\)/);
  assert.equal((await s.json('preflight/audit-result.json')).complete, false);
  await writeExchange(s, { appended: ['B'], incomplete: [], no_peer_claims: ['A'] });
  const ok = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(ok.code, 0, text(ok));
});

// ---- #4 resolved auditor identity ----

test('#4 an auditor call that resolved to a seat model, the writer or another model than its first call stops before the next paid call', async (t) => {
  const seatClash = await preflightRun(t);
  seatClash.ctl.auditorResolved = { s1: 'claude-opus-5' };
  await toPrepared(seatClash);
  await seatClash.rr('audit', '--run-dir', seatClash.run, '--prepare');
  const r1 = await seatClash.rr('audit', '--run-dir', seatClash.run, '--finish');
  assert.notEqual(r1.code, 0);
  assert.match(text(r1), /auditor stage 1: the auditor resolved to anthropic:opus, the same model as seat A/);
  assert.equal(stageCalls(seatClash).length, 1, 'no stage 2 call was paid');

  const writerClash = await preflightRun(t);
  writerClash.ctl.auditorResolved = { s1: 'sonnet', 's2-1': 'claude-haiku-5-5' };
  await toPrepared(writerClash);
  await writerClash.rr('audit', '--run-dir', writerClash.run, '--prepare');
  const r2 = await writerClash.rr('audit', '--run-dir', writerClash.run, '--finish');
  assert.notEqual(r2.code, 0);
  assert.match(text(r2), /auditor stage 2: .*(?:earlier call|the plan's writer)/);
  assert.equal(stageCalls(writerClash).length, 2, 'no repair call was paid');

  const drift = await preflightRun(t);
  drift.ctl.auditorResolved = { s1: 'sonnet', 's2-1': 'fable' };
  await toPrepared(drift);
  await drift.rr('audit', '--run-dir', drift.run, '--prepare');
  const r3 = await drift.rr('audit', '--run-dir', drift.run, '--finish');
  assert.notEqual(r3.code, 0);
  assert.match(text(r3), /resolved to anthropic:fable here but to anthropic:sonnet on an earlier call/);
});

test('#4 the gate reads the stage result files of the audit dispatch folder: a later call that differs from the first stops the next step', async (t) => {
  const s = await preflightRun(t);
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  for (const [stage, model] of [['stage1', 'sonnet'], ['stage2', 'fable']]) {
    await fs.mkdir(path.join(s.auditDispatch, stage), { recursive: true });
    await fs.writeFile(path.join(s.auditDispatch, stage, 'result.json'), JSON.stringify({ status: 'completed', modelResolved: model }));
  }
  const r = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(r.code, 0);
  assert.match(text(r), /the auditor resolved to anthropic:fable on stage2 but to anthropic:sonnet on stage1/);
  assert.equal(stageCalls(s).length, 0);
});

test('#4 a seat resolved by an alias still counts when a switch-seat checks the new model', async (t) => {
  const s = await preflightRun(t, { skill: 'pair-review', auditor: { provider: 'openai', runtime: 'codex', model: 'gpt-6.1-terra' } });
  s.ctl.resolved = { A: 'fable' };
  const start = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.equal(start.code, 0, text(start));
  await fs.writeFile(path.join(s.run, 'phase1', 'B', 'result.json'), JSON.stringify({ status: 'rate-limited', retryAfter: '11:00 AM', finishedAt: new Date().toISOString(), touchedFiles: [] }));
  const move = await s.rr('switch-seat', '--run-dir', s.run, '--seat', 'B', '--reason', 'usage limit', '--model', 'fable');
  assert.equal(move.code, 1, text(move));
  assert.match(text(move), /seat B cannot move to fable: not enough distinct models: .*seat A/);
});

// ---- #5 the dispatched bytes are screened and bound ----

test('#5 staging screens the copies it made, the policy copy included, not only the source folder', async (t) => {
  const base = await tmp(t);
  const inputs = path.join(base, 'inputs');
  const skillDir = path.join(base, 'skill');
  await writeTree(inputs, INPUTS);
  await writeTree(skillDir, { 'references/preflight-policy.json': JSON.stringify({ policyVersion: '1', note: 'api_key: abcdef0123456789abcdef' }) });
  await assert.rejects(stageInputs({ inputsDir: inputs, runDir: path.join(base, 'run'), skillDir }), (err) => err instanceof StageError && /files staged for seat A/.test(err.message) && /policy\/preflight-policy\.json:1/.test(err.message) && !/abcdef0123456789/.test(err.message));
  assert.equal(fsSync.existsSync(`${path.join(base, 'run')}-stage`), false, 'the staged copies of a stopped run are removed');
});

test('#5 a secret that reached the stage 2 payload (a seat file) stops the dispatch; the payload digest is recorded', async (t) => {
  const s = await preflightRun(t);
  s.ctl.seatText = { A: passOne('A', { extra: 'token: abcdef0123456789abcdef\n' }) };
  await toPrepared(s);
  const prep = await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.equal(prep.code, 0, text(prep));
  assert.equal((await s.json('preflight/payloads.json')).stage1.digest.length, 64);
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match((await s.json('preflight/audit-result.json')).protocolFailures[0], /the secret screen stopped the stage2 payload: claims\/X-pass1\.md:\d+ secret-assignment/);
  assert.equal(stageCalls(s).length, 1, 'only stage 1 was paid');
});

test('#5 the stage 1 payload changed after it was screened is not sent', async (t) => {
  const s = await preflightRun(t);
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  await fs.appendFile(path.join(s.auditInput, 'stage1', 'inputs', 'plan', 'plan.md'), 'changed\n');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match((await s.json('preflight/audit-result.json')).protocolFailures[0], /the stage1 payload changed after it was screened/);
  assert.equal(stageCalls(s).length, 0);
});

test('#5 the stage 2 payload edited between the first call and the repair is not sent again', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = (hash, n) => {
    if (n === 1) fsSync.appendFileSync(path.join(s.auditInput, 'stage2', 'inputs', 'gaps.md'), 'extra\n');
    return n === 1 ? 'not json' : goodStage2(hash);
  };
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match((await s.json('preflight/audit-result.json')).protocolFailures[0], /the stage2 payload changed after it was screened/);
  assert.equal(stageCalls(s).length, 2, 'stage 1 and the first stage 2 call only');
});

// ---- #6 output channel in the auditor prompts; native auditor refused before any seat is paid ----

const brief = (s, stage) => fs.readFile(path.join(s.auditDispatch, stage, 'brief.txt'), 'utf8');

test('#6 the auditor prompts follow the channel: a file for a Claude CLI auditor, the final message for a Codex auditor', async (t) => {
  const claude = await preflightRun(t);
  await toPrepared(claude);
  await claude.rr('audit', '--run-dir', claude.run, '--prepare');
  assert.equal((await claude.rr('audit', '--run-dir', claude.run, '--finish')).code, 0);
  for (const stage of ['stage1', 'stage2']) {
    const b = await brief(claude, stage);
    assert.match(b, /Write the (?:Markdown|JSON) file to .*Use your final answer only to say the file is written/);
    assert.doesNotMatch(b, /you cannot write files/);
  }
  const codex = await preflightRun(t, { auditor: { provider: 'openai', runtime: 'codex', model: 'gpt-6.1-terra' } });
  await toPrepared(codex);
  await codex.rr('audit', '--run-dir', codex.run, '--prepare');
  assert.equal((await codex.rr('audit', '--run-dir', codex.run, '--finish')).code, 0);
  for (const stage of ['stage1', 'stage2']) {
    const b = await brief(codex, stage);
    assert.match(b, /Your final answer is your output: reply with the complete (?:Markdown|JSON) file content and nothing else/);
    assert.doesNotMatch(b, /Use your final answer only to say/);
  }
  const argv = stageCalls(codex)[0].argv;
  assert.equal(argv[argv.indexOf('--final-message-out') + 1], path.join(codex.auditInput, 'stage1', 'out', 'stage1.md'));
});

// ---- #19 review type bound once ----

test('#19 a quoted line is not a packet field; an unreadable or changed packet cannot drop Preflight', async (t) => {
  assert.equal(packetPreflight('Profile: Code\n> Review type: preflight\n'), null);
  assert.equal(packetPreflight('Profile: Code\nSee the older note: Review type: preflight\n'), null);
  assert.equal(packetPreflight('**Review type:** preflight\n- Plan type: change\n').planType, 'change');
  const s = await preflightRun(t);
  const start = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.equal(start.code, 0, text(start));
  assert.equal((await s.json('preflight-binding.json')).reviewType, 'preflight');
  const packet = path.join(s.run, 'task-packet.md');
  const original = await fs.readFile(packet, 'utf8');
  await fs.writeFile(packet, original.replace('Review type: preflight', 'Profile: Code'));
  const drift = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.notEqual(drift.code, 0);
  assert.match(text(drift), /bound to Preflight, but its packet is unreadable or no longer says|request digest of authorization .* no longer matches this run/);
  await fs.rm(packet);
  await fs.mkdir(packet);
  const unreadable = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.notEqual(unreadable.code, 0);
  assert.match(text(unreadable), /bound to Preflight|request digest of authorization .* no longer matches this run/);
});

test('#19 a code-review run keeps its behavior: no binding file, an unreadable packet is not a Preflight stop', async (t) => {
  const s = await preflightRun(t);
  await fs.writeFile(path.join(s.run, 'task-packet.md'), 'Profile: Code\n> Review type: preflight\n\n## Scope\nbody\n');
  const r = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.doesNotMatch(text(r), /preflight: plan|bound to Preflight/);
  assert.equal(fsSync.existsSync(path.join(s.run, 'preflight-binding.json')), false);
  assert.equal(fsSync.existsSync(path.join(s.run, 'preflight-stage.json')), false);
});

// ---- round 3 ----

const SECRET = 'token: abcdef0123456789abcdef';
const paid = (s) => s.calls.filter((c) => /dispatch\.mjs$/.test(c.script) && c.argv[0] !== '--wait');

test('R3-F1 a stage 2 repair call that resolves to another model than the first stage 2 call stops the run even when stage 1 resolved none', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = (hash, n) => (n === 1 ? 'not json' : goodStage2(hash));
  s.ctl.auditorResolved = { 's2-1': 'sonnet', 's2-2': 'fable' };
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match(text(fin), /auditor stage 2: the auditor resolved to anthropic:fable here but to anthropic:sonnet on an earlier call/);
});

test('R3-F1 a call that reports no model after an earlier call reported one is not proven to be the same auditor', async (t) => {
  const s = await preflightRun(t);
  s.ctl.auditorResolved = { s1: 'sonnet' };
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match(text(fin), /auditor stage 2: .*reported no model.*not proven/);
});

test('R3-F2 a secret in the packet, in the review rules or in a rendered brief stops the run before any paid call, without echoing it', async (t) => {
  const packet = await preflightRun(t);
  const file = path.join(packet.run, 'task-packet.md');
  await fs.writeFile(file, `${await fs.readFile(file, 'utf8')}\n${SECRET}\n`);
  const r1 = await packet.rr('phase1', '--run-dir', packet.run, '--start');
  assert.notEqual(r1.code, 0);
  assert.match(text(r1), /secret screen stopped the task packet.*secret-assignment at line \d+/);
  assert.doesNotMatch(text(r1), /abcdef0123456789/);
  assert.equal(paid(packet).length, 0);

  const rules = await preflightRun(t);
  await fs.writeFile(path.join(rules.run, 'review-rules.md'), `# Rules\n${SECRET}\n`);
  const r2 = await rules.rr('phase1', '--run-dir', rules.run, '--start');
  assert.notEqual(r2.code, 0);
  assert.match(text(r2), /secret screen stopped the review rules.*secret-assignment at line 2/);
  assert.equal(paid(rules).length, 0);

  const rendered = await preflightRun(t);
  rendered.ctl.briefExtra = `${SECRET}\n`;
  const r3 = await rendered.rr('phase1', '--run-dir', rendered.run, '--start');
  assert.notEqual(r3.code, 0);
  assert.match(text(r3), /secret screen.*brief/);
  assert.doesNotMatch(text(r3), /abcdef0123456789/);
  assert.equal(paid(rendered).length, 0);
});

test('R3-F2 a secret in the repair diagnostics of an auditor brief is not sent', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = (hash, n) => {
    const doc = goodStage2(hash);
    if (n === 1) doc.obligationStates.push({ id: 'token=abcdef0123456789abcdef', state: 'SATISFIED' });
    return doc;
  };
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match((await s.json('preflight/audit-result.json')).protocolFailures.join(' '), /secret screen.*auditor/);
  assert.equal(stageCalls(s).length, 2, 'the repair call was not paid');
});

test('R3-F3 fenced, indented and repeated header lines do not make or change the review type', async () => {
  assert.equal(packetPreflight('# Packet\n\n```\nReview type: preflight\n```\n\n## Scope\nbody\n'), null);
  assert.equal(packetPreflight('# Packet\n\n    Review type: preflight\n\n## Scope\nbody\n'), null);
  assert.equal(packetPreflight('# Packet\n\n~~~\nReview type: preflight\n~~~\nProfile: Code\n'), null);
  assert.equal(packetPreflight('Review type: preflight\nReview type: preflight\nPlan type: change\n').reviewTypeCount, 2);
});

test('R3-F3 a header with two Review type lines, two Plan id lines or two Inputs lines is refused before any paid call', async (t) => {
  for (const extra of ['Review type: preflight', `Plan id: ${'plan-00000000-0000-4000-8000-000000000000'}`, 'Inputs: elsewhere']) {
    const s = await preflightRun(t);
    const file = path.join(s.run, 'task-packet.md');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('\n## Plan', `${extra}\n\n## Plan`));
    const r = await s.rr('phase1', '--run-dir', s.run, '--start');
    assert.notEqual(r.code, 0, extra);
    assert.match(text(r), /more than one/, extra);
    assert.equal(paid(s).length, 0);
  }
});

test('R3-F5 a packet body or header field changed after the run was bound stops the step; the original bytes work again', async (t) => {
  const s = await preflightRun(t);
  const start = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.equal(start.code, 0, text(start));
  const binding = await s.json('preflight-binding.json');
  assert.equal(binding.packetSha256.length, 64);
  const packet = path.join(s.run, 'task-packet.md');
  const original = await fs.readFile(packet, 'utf8');
  for (const changed of [original.replace('body', 'other body'), original.replace('Plan type: change', 'Plan type: implementation')]) {
    await fs.writeFile(packet, changed);
    const r = await s.rr('phase1', '--run-dir', s.run, '--wait');
    assert.notEqual(r.code, 0);
    assert.match(text(r), /packet changed after the run was bound|request digest of authorization .* no longer matches this run/);
  }
  await fs.writeFile(packet, original);
  assert.doesNotMatch(text(await s.rr('phase1', '--run-dir', s.run, '--wait')), /packet changed after/);
});

test('R3-F6 a resumed audit finish does not rebuild or refreeze a stage 2 payload whose call was made; a repeated prepare keeps the stage 1 digest', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = () => 'not json';
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const first = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(first.code, 0);
  const before = await s.json('preflight/payloads.json');
  await fs.writeFile(path.join(s.run, 'preflight', 'earlier-findings.md'), 'late\n');
  await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.deepEqual((await s.json('preflight/payloads.json')).stage2, before.stage2);
  assert.equal(fsSync.existsSync(path.join(s.auditInput, 'stage2', 'inputs', 'earlier-findings.md')), false);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  assert.deepEqual((await s.json('preflight/payloads.json')).stage1, before.stage1);
});

test('R3-F6 a stage 1 payload changed after its call was made is refused on resume', async (t) => {
  const s = await preflightRun(t);
  s.ctl.stage2 = () => 'not json';
  await toPrepared(s);
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  await s.rr('audit', '--run-dir', s.run, '--finish');
  await fs.rm(path.join(s.run, 'preflight', 'auditor-stage1.json'));
  await fs.appendFile(path.join(s.auditInput, 'stage1', 'inputs', 'plan', 'plan.md'), 'changed after the call\n');
  const again = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(again.code, 0);
  assert.match(text(again), /stage1 payload changed after it was screened/);
});

test('R3-F7 an auditor call that resolves to the identity a seat had in phase 1 is refused although the seat resolved elsewhere in phase 2', async (t) => {
  const s = await preflightRun(t);
  s.ctl.resolved = { A: 'fable' };
  s.ctl.auditorResolved = { s1: 'fable' };
  await toPrepared(s);
  await fs.mkdir(path.join(s.run, 'phase2', 'A'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'phase2', 'A', 'result.json'), JSON.stringify({ status: 'completed', modelResolved: 'opus', touchedFiles: [] }));
  await s.rr('audit', '--run-dir', s.run, '--prepare');
  const fin = await s.rr('audit', '--run-dir', s.run, '--finish');
  assert.notEqual(fin.code, 0);
  assert.match(text(fin), /auditor stage 1: the auditor resolved to anthropic:fable, the same model as seat A/);
  assert.equal(stageCalls(s).length, 1);
});

test('R3-F7 a switch-seat checks the seat identities of every phase, not only the latest', async (t) => {
  const s = await preflightRun(t, { skill: 'pair-review', auditor: { provider: 'openai', runtime: 'codex', model: 'gpt-6.1-terra' } });
  s.ctl.resolved = { A: 'fable' };
  const start = await s.rr('phase1', '--run-dir', s.run, '--start');
  assert.equal(start.code, 0, text(start));
  await fs.writeFile(path.join(s.run, 'phase1', 'B', 'result.json'), JSON.stringify({ status: 'rate-limited', retryAfter: '11:00 AM', finishedAt: new Date().toISOString(), touchedFiles: [] }));
  await fs.mkdir(path.join(s.run, 'phase2', 'A'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'phase2', 'A', 'result.json'), JSON.stringify({ status: 'completed', modelResolved: 'opus', touchedFiles: [] }));
  const move = await s.rr('switch-seat', '--run-dir', s.run, '--seat', 'B', '--reason', 'usage limit', '--model', 'fable');
  assert.equal(move.code, 1, text(move));
  assert.match(text(move), /seat B cannot move to fable: not enough distinct models: .*seat A/);
});

test('R3-F8 --allow-same-author alone makes the run advisory with a permanent READY blocker, with or without a clash', async (t) => {
  const s = await preflightRun(t);
  const start = await s.rr('phase1', '--run-dir', s.run, '--start', '--allow-same-author');
  assert.equal(start.code, 0, text(start));
  const check = await s.json('preflight-check.json');
  assert.equal(check.assurance, 'advisory');
  assert.equal(check.readyPossible, false);
  assert.match(check.readyBlockers.join(' '), /--allow-same-author/);
  const later = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal(later.code, 0, text(later));
  assert.equal((await s.json('preflight-check.json')).assurance, 'advisory');
});
