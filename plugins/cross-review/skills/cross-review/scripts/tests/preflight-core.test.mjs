import './isolated-codex-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { writeRunDescriptor } from '../run-descriptor.mjs';
import { run as runInProcess } from '../review-run.mjs';
import { evaluateSupport } from '../host-support.mjs';
import { buildClaudeArgs } from '../claude-dispatch.mjs';
import { aliasChanges, checkModels, enoughDistinctModels, modelIdentity, seatsWithResolved } from '../model-identity.mjs';
import { PLAN_ID_RE, PlanRecordError, bindDigests, createPlanRecord, digestFolder, plansDir, readPlanRecord, setWriter, validateExternalRefs, writerFor } from '../plan-record.mjs';
import { StageError, digestInputs, stageInputs, verifyStage } from '../preflight-stage.mjs';
import { packetFields, packetPreflight } from '../preflight-gate.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const claudeDispatch = fileURLToPath(new URL('../claude-dispatch.mjs', import.meta.url));

async function tmp(t, prefix = 'preflight core ') {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
}

async function listTree(root, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await listTree(root, rel));
    else out.push(rel);
  }
  return out.sort();
}

const INPUTS = {
  'plan/plan.md': '# Plan\nstep 1\n',
  'basis/basis.md': '# Basis\napproved\n',
  'ticket/ticket.md': 'ticket\n',
  'requirements/req.md': 'req\n',
  'evidence/ev-1.md': 'evidence one\n',
};

// ---- model identity -------------------------------------------------------------------------------------------------

test('an alias, a full id and a context suffix are one identity; another model is another', () => {
  const ids = ['sonnet', 'claude-sonnet-5-5', 'claude-sonnet-5[1m]', 'Claude-Sonnet-5-20260101'].map((m) => modelIdentity(m, 'anthropic').id);
  assert.deepEqual([...new Set(ids)], ['anthropic:sonnet']);
  assert.notEqual(modelIdentity('opus').id, modelIdentity('sonnet').id);
  assert.equal(modelIdentity('claude-opus-5-5').id, 'anthropic:opus');
  assert.equal(modelIdentity('gpt-6.2-sol').id, 'openai:gpt-6.2-sol');
  assert.notEqual(modelIdentity('gpt-6.2-sol').id, modelIdentity('gpt-6.1-sol').id);
});

const FOUR = { A: { model: 'opus', provider: 'anthropic' }, B: { model: 'gpt-6.2-sol', provider: 'openai' }, auditor: { model: 'sonnet', provider: 'anthropic' } };
const writerAi = (...models) => ({ kind: 'ai', models: models.map((model) => ({ model })) });

test('four distinct identities pass; a writer that is also a reviewer is refused with "not enough distinct models"', () => {
  const ok = checkModels({ seats: FOUR, writer: writerAi('haiku') });
  assert.equal(ok.ok, true);
  assert.equal(ok.readyPossible, true);
  assert.deepEqual(ok.identities, { A: 'anthropic:opus', B: 'openai:gpt-6.2-sol', auditor: 'anthropic:sonnet', writer: ['anthropic:haiku'] });
  for (const writer of ['opus', 'claude-sonnet-5-5', 'gpt-6.2-sol']) {
    const bad = checkModels({ seats: FOUR, writer: writerAi(writer) });
    assert.equal(bad.ok, false, writer);
    assert.match(bad.refusal, /^not enough distinct models/);
    assert.match(bad.refusal, /the plan's writer/);
  }
  const same = checkModels({ seats: { ...FOUR, auditor: { model: 'claude-opus-5', provider: 'anthropic' } }, writer: writerAi('haiku') });
  assert.match(same.refusal, /seat A and the auditor are both anthropic:opus/);
});

test('a human writer needs three identities; an unknown or mixed AI writer makes READY impossible unless a human attests', () => {
  assert.equal(checkModels({ seats: FOUR, writer: { kind: 'human' } }).readyPossible, true);
  for (const kind of ['unknown', 'mixed']) {
    const open = checkModels({ seats: FOUR, writer: { kind } });
    assert.equal(open.ok, true);
    assert.equal(open.readyPossible, false);
    assert.match(open.readyBlockers.join(' '), /READY is impossible unless a human attests/);
    const attestation = { by: 'A. Owner', at: '2026-12-15T10:00:00Z', models: [] };
    assert.equal(checkModels({ seats: FOUR, writer: { kind, attestation } }).readyPossible, true);
    const attestedConflict = checkModels({ seats: FOUR, writer: { kind, attestation: { ...attestation, models: [{ model: 'opus' }] } } });
    assert.match(attestedConflict.refusal, /^not enough distinct models/);
  }
  assert.equal(checkModels({ seats: FOUR, writer: null }).readyPossible, false, 'no writer record is an unknown writer');
  assert.equal(checkModels({ seats: FOUR, writer: { kind: 'ai', models: [] } }).readyPossible, false, 'AI with no model named is unknown');
  assert.equal(checkModels({ seats: FOUR, writer: { kind: 'unknown', attestation: { by: '', at: 'x' } } }).readyPossible, false, 'an attestation needs a name and a time');
});

test('--allow-same-author makes a shared writer model advisory and never READY; a repeated reviewer model stays refused', () => {
  const advisory = checkModels({ seats: FOUR, writer: writerAi('opus'), allowSameAuthor: true });
  assert.equal(advisory.ok, true);
  assert.equal(advisory.assurance, 'advisory');
  assert.equal(advisory.readyPossible, false);
  const repeated = checkModels({ seats: { ...FOUR, B: { model: 'opus', provider: 'anthropic' } }, writer: writerAi('haiku'), allowSameAuthor: true });
  assert.equal(repeated.ok, false);
});

test('an alias that resolves to another model is detected and the resolved identity is checked too', () => {
  const resolved = seatsWithResolved(FOUR, { A: 'claude-haiku-5-5', B: 'weird-name', auditor: 'claude-sonnet-5-5' });
  assert.deepEqual(aliasChanges(FOUR, resolved), [{ role: 'A', requested: 'anthropic:opus', resolved: 'anthropic:haiku' }]);
  assert.equal(resolved.B.model, 'gpt-6.2-sol', 'an unrecognised resolved name does not replace the requested model');
  assert.equal(checkModels({ seats: resolved, writer: writerAi('haiku') }).ok, false);
});

test('route choice helper: enough distinct models means three the writer did not write', () => {
  assert.equal(enoughDistinctModels(['opus', 'sonnet', 'haiku', 'fable'], writerAi('fable')), true);
  assert.equal(enoughDistinctModels(['opus', 'claude-opus-5', 'sonnet'], writerAi('fable')), false);
  assert.equal(enoughDistinctModels(['opus', 'sonnet', 'haiku'], writerAi('haiku')), false);
});

// ---- plan record ----------------------------------------------------------------------------------------------------

const D = (c) => c.repeat(64);

test('a plan record lives under the config dir, has a plan- UUID id, and an external ref is metadata only', async (t) => {
  const config = await tmp(t);
  const env = { REVIEW_SKILLS_CONFIG_DIR: config };
  assert.equal(plansDir(env), path.join(config, 'preflight', 'plans'));
  const dir = plansDir(env);
  const a = await createPlanRecord({ digests: { planDigest: D('a'), basisDigest: D('b'), evidenceDigest: D('c') }, externalRefs: [{ system: 'change', id: 'CHG0012345' }], dir });
  const b = await createPlanRecord({ digests: { planDigest: D('d'), basisDigest: D('b'), evidenceDigest: D('c') }, externalRefs: [{ system: 'change', id: 'CHG0012345' }], dir });
  assert.match(a.planId, PLAN_ID_RE);
  assert.notEqual(a.planId, b.planId, 'two plans on one ticket get two plan ids');
  assert.deepEqual(await listTree(dir), [`${a.planId}.json`, `${b.planId}.json`].sort());
  assert.deepEqual((await readPlanRecord(a.planId, { dir })).externalRefs, [{ system: 'change', id: 'CHG0012345' }]);
  assert.equal(a.planRevision, 1);
  assert.throws(() => validateExternalRefs([{ system: 'change', id: 'x', key: 'y' }]), PlanRecordError);
  assert.throws(() => validateExternalRefs([{ system: 'change' }]), PlanRecordError);
  assert.throws(() => validateExternalRefs('CHG1'), PlanRecordError);
  await assert.rejects(readPlanRecord('CHG0012345', { dir }), /not a plan id/);
  await assert.rejects(readPlanRecord('plan-../../x', { dir }), /not a plan id/);
  for (const reserved of ['A1', 'F1', 'R1']) assert.doesNotMatch(reserved, PLAN_ID_RE);
});

test('planRevision rises only when the plan digest changes; the writer record is bound to the plan and basis digests', async (t) => {
  const dir = path.join(await tmp(t), 'plans');
  const first = { planDigest: D('a'), basisDigest: D('b'), evidenceDigest: D('c') };
  const rec = await createPlanRecord({ digests: first, dir });
  await setWriter(rec.planId, { kind: 'ai', models: [{ model: 'haiku', provider: 'anthropic' }] }, { dir });
  assert.equal(writerFor(await readPlanRecord(rec.planId, { dir }), first).valid, true);
  const same = await bindDigests(rec.planId, first, { dir });
  assert.deepEqual([same.changed, same.revisionChanged, same.record.planRevision], [false, false, 1]);
  const evidence = await bindDigests(rec.planId, { ...first, evidenceDigest: D('e') }, { dir });
  assert.deepEqual([evidence.changed, evidence.revisionChanged, evidence.record.planRevision], [true, false, 1]);
  assert.equal(writerFor(evidence.record, { ...first, evidenceDigest: D('e') }).valid, true, 'evidence alone does not unbind the writer');
  const plan = await bindDigests(rec.planId, { ...first, planDigest: D('f') }, { dir });
  assert.deepEqual([plan.revisionChanged, plan.record.planRevision, plan.record.revisions.map((r) => r.planRevision)], [true, 2, [1, 2]]);
  const stale = writerFor(plan.record, { ...first, planDigest: D('f') });
  assert.equal(stale.valid, false);
  assert.match(stale.reason, /earlier plan or basis digest/);
  const basis = await bindDigests(rec.planId, { ...first, planDigest: D('f'), basisDigest: D('9') }, { dir });
  assert.equal(writerFor(basis.record, { ...first, planDigest: D('f'), basisDigest: D('9') }).valid, false);
  await assert.rejects(setWriter(rec.planId, { kind: 'robot' }, { dir }), /writer.kind/);
});

test('a digest covers the files at their paths: same bytes elsewhere or changed bytes give another digest, file order does not matter', async (t) => {
  const root = await tmp(t);
  await writeTree(path.join(root, 'one'), { 'a.md': 'A', 'sub/b.md': 'B' });
  await writeTree(path.join(root, 'two'), { 'sub/b.md': 'B', 'a.md': 'A' });
  await writeTree(path.join(root, 'moved'), { 'a2.md': 'A', 'sub/b.md': 'B' });
  await writeTree(path.join(root, 'edited'), { 'a.md': 'A!', 'sub/b.md': 'B' });
  const d = async (n) => (await digestFolder(path.join(root, n))).digest;
  assert.equal(await d('one'), await d('two'));
  assert.notEqual(await d('one'), await d('moved'));
  assert.notEqual(await d('one'), await d('edited'));
  try {
    await fs.symlink(path.join(root, 'one', 'a.md'), path.join(root, 'two', 'link.md'));
  } catch {
    return;
  }
  await assert.rejects(digestFolder(path.join(root, 'two')), /not a regular file/);
});

// ---- private staging ------------------------------------------------------------------------------------------------

test('staging puts exactly the inputs in each seat folder; peer files, the run files and the plan record are not there; digests cover the staged files', async (t) => {
  const base = await tmp(t);
  const inputs = path.join(base, 'inputs');
  const runDir = path.join(base, 'run');
  const skillDir = path.join(base, 'skill');
  await writeTree(inputs, { ...INPUTS, 'notes-not-staged.md': 'owner notes\n' });
  await writeTree(runDir, { 'run.json': '{}', 'task-packet.md': 'packet', 'phase1/A-findings.md': 'peer', 'phase1/original/B-findings.md': 'peer' });
  await writeTree(skillDir, { 'references/preflight-policy.json': '{"policyVersion":"p-7"}' });
  const dir = path.join(base, 'plans');
  const rec = await createPlanRecord({ digests: { planDigest: D('1'), basisDigest: D('2'), evidenceDigest: D('3') }, dir });
  const staged = await stageInputs({ inputsDir: inputs, runDir, skillDir });
  const expected = [...Object.keys(INPUTS), 'policy/preflight-policy.json'].sort();
  for (const role of ['A', 'B']) {
    assert.equal(staged.seatDirs[role], path.join(`${runDir}-stage`, `seat-${role}`));
    assert.deepEqual(await listTree(staged.seatDirs[role]), expected, `seat ${role} folder holds exactly the staged inputs`);
  }
  assert.deepEqual((await fs.readdir(`${runDir}-stage`)).sort(), ['seat-A', 'seat-B']);
  const everything = (await listTree(`${runDir}-stage`)).join('\n');
  assert.doesNotMatch(everything, /run\.json|task-packet|findings|plan-[0-9a-f]{8}|phase1/);
  assert.ok(!everything.includes(rec.planId));
  assert.equal(staged.policyVersion, 'p-7');
  assert.equal(staged.digests.planDigest, (await digestFolder(path.join(staged.seatDirs.A, 'plan'))).digest);
  assert.equal(staged.digests.basisDigest, (await digestFolder(path.join(inputs, 'basis'))).digest);
  assert.equal(staged.digests.evidenceDigest, (await digestFolder(path.join(inputs, 'evidence'))).digest);
  assert.deepEqual(await verifyStage(staged), []);
  await fs.writeFile(path.join(staged.seatDirs.B, 'plan', 'plan.md'), 'edited by a seat\n');
  await fs.writeFile(path.join(staged.seatDirs.A, 'stray.md'), 'x');
  const problems = await verifyStage(staged);
  assert.ok(problems.some((p) => /seat B: staged plan\/ changed/.test(p)), problems.join('|'));
  assert.ok(problems.some((p) => /seat A: stray\.md is in the staged folder/.test(p)), problems.join('|'));
});

test('staging refuses the Blueprint coverage claim by name, by marker in any input kind, and Blueprint trace and requirement files', async (t) => {
  const base = await tmp(t);
  const runDir = path.join(base, 'run');
  await fs.mkdir(runDir);
  const inputs = path.join(base, 'inputs');
  const refused = [
    ['evidence/coverage-claim.md', 'anything\n'],
    ['evidence/notes.md', '# blueprint-coverage-claim\n\n| R1 | 1 |\n'],
    ['plan/extra.md', '# blueprint-coverage-claim\n'],
    ['basis/extra.md', 'intro\n# blueprint-coverage-claim\n'],
    ['ticket/t.md', '# blueprint-coverage-claim\n'],
    ['requirements/r.md', '# blueprint-coverage-claim\n'],
    ['evidence/trace.json', '{"tool":"blueprint-trace","requirements":[{"id":"R1","steps":["1"]}]}'],
    ['requirements/requirements.json', '{"version":1,"planDigest":"x","requirements":[{"id":"R1"}]}'],
    ['evidence/trace.json', '{"marker":"blueprint-coverage-claim"}'],
  ];
  for (const [file, text] of refused) {
    await fs.rm(inputs, { recursive: true, force: true });
    await writeTree(inputs, INPUTS);
    await writeTree(inputs, { [file]: text });
    await assert.rejects(stageInputs({ inputsDir: inputs, runDir }), StageError, file);
  }
  await fs.rm(inputs, { recursive: true, force: true });
  await writeTree(inputs, INPUTS);
  await writeTree(inputs, { 'requirements/requirements.json': '{"items":["the owner\'s own list"]}', 'evidence/trace.json': '{"spans":[]}' });
  assert.ok(await stageInputs({ inputsDir: inputs, runDir }));
});

test('staging refuses an inputs folder inside the run folder, a link, a run-named file and a missing basis', async (t) => {
  const base = await tmp(t);
  const runDir = path.join(base, 'run');
  await fs.mkdir(runDir);
  await writeTree(path.join(runDir, 'inputs'), INPUTS);
  await assert.rejects(stageInputs({ inputsDir: path.join(runDir, 'inputs'), runDir }), /overlaps the run folder/);
  const inputs = path.join(base, 'inputs');
  await writeTree(inputs, INPUTS);
  await writeTree(inputs, { 'evidence/run.json': '{}' });
  await assert.rejects(stageInputs({ inputsDir: inputs, runDir }), /named like a run or record file/);
  await fs.rm(path.join(inputs, 'evidence', 'run.json'));
  await writeTree(inputs, { 'evidence/A-findings.md': 'a peer file' });
  await assert.rejects(stageInputs({ inputsDir: inputs, runDir }), StageError);
  await fs.rm(path.join(inputs, 'evidence', 'A-findings.md'));
  await fs.rm(path.join(inputs, 'basis'), { recursive: true });
  await assert.rejects(stageInputs({ inputsDir: inputs, runDir }), /no basis\/ folder/);
  await assert.rejects(stageInputs({ inputsDir: path.join(base, 'nope'), runDir }), /does not exist/);
});

// ---- Claude seat settings -------------------------------------------------------------------------------------------

test('an evidence-only Claude seat has no Bash and no web tools, and Edit only on its own folder; the default seat is unchanged', () => {
  const out = path.join(os.tmpdir(), 'seat-out');
  const base = buildClaudeArgs({ model: 'm', outDir: out, web: true });
  const evidence = buildClaudeArgs({ model: 'm', outDir: out, web: true, evidenceOnly: true });
  const tools = (a) => a[a.indexOf('--tools') + 1];
  const allowed = (a) => a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--append-system-prompt'));
  assert.equal(tools(base), 'Read,Grep,Glob,Edit,Write,Bash,WebFetch,WebSearch');
  assert.equal(tools(evidence), 'Read,Grep,Glob,Edit,Write');
  assert.ok(!allowed(evidence).includes('Bash') && !allowed(evidence).includes('WebFetch') && !allowed(evidence).includes('WebSearch'));
  assert.ok(allowed(base).includes('Bash'));
  assert.ok(allowed(evidence).filter((v) => !v.startsWith('Edit(')).every((v) => /^Read\(.*seat-out\/\*\*\)$/.test(v)), 'reads are limited to the seat folders');
  assert.ok(allowed(evidence).filter((v) => v.startsWith('Edit(')).length >= 1);
  assert.ok(allowed(evidence).every((v) => !v.startsWith('Edit(') || v.includes('seat-out')), 'Edit is granted on the seat folder only');
  assert.deepEqual(evidence.filter((v) => v === '--strict-mcp-config' || v === '--restricted' || v === '--disable-slash-commands'), ['--restricted', '--strict-mcp-config', '--disable-slash-commands']);
});

test('claude-dispatch --evidence-only runs the CLI without Bash and records it; without the flag the run is as before [slow]', async (t) => {
  const dir = await tmp(t);
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  await fs.copyFile(fixture, path.join(bin, 'fake.mjs'));
  const shim = path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await fs.writeFile(shim, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${path.join(bin, 'fake.mjs')}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.mjs')}" "$@"\n`, { mode: 0o755 });
  const locator = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
  env.PATH = bin + path.delimiter + path.dirname(locator.stdout.trim().split(/\r?\n/)[0]);
  const target = path.join(dir, 'target');
  await fs.mkdir(target);
  const launch = async (name, extra) => {
    const folder = path.join(dir, name);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'brief.txt'), JSON.stringify({}));
    const r = spawnSync(process.execPath, [claudeDispatch, '--brief', path.join(folder, 'brief.txt'), '--cd', target, '--model', 'claude-fixture', ...extra], { cwd: dir, env, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stderr);
    const record = JSON.parse(await fs.readFile(path.join(folder, 'result.json'), 'utf8'));
    return { record, argv: JSON.parse(record.finalMessage).argv };
  };
  const evidence = await launch('evidence', ['--web', '--evidence-only']);
  assert.equal(evidence.argv[evidence.argv.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write');
  assert.equal(evidence.record.readOnly.shell, 'none');
  assert.equal(evidence.record.evidenceOnly, true);
  assert.equal(evidence.record.webAccess, true, 'the flag the caller passed is recorded as given');
  const plain = await launch('plain', []);
  assert.equal(plain.argv[plain.argv.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write,Bash');
  assert.equal(plain.record.readOnly.shell, 'prompt-only');
  assert.equal('evidenceOnly' in plain.record, false);
});

// ---- packet lines ---------------------------------------------------------------------------------------------------

test('packet lines: Preflight is read from the header only; a missing, unknown or duplicated plan type is a problem', () => {
  const head = (lines) => `# Packet\n${lines}\n\n## Plan\nReview type: preflight\nPlan type: nonsense\n`;
  assert.equal(packetPreflight('# Packet\nProfile: code\n'), null);
  assert.equal(packetPreflight(head('Review type: code')), null);
  assert.equal(packetPreflight(head('Profile: x\nReview type: preflight\nPlan type: change\nPlan id: plan-1\nInputs: C:/x')).planType, 'change');
  assert.equal(packetPreflight(head('Review type: Preflight\nPlan type: IMPLEMENTATION')).planType, 'implementation');
  assert.equal(packetPreflight(head('Review type: preflight')).planTypeProblem, 'missing');
  assert.equal(packetPreflight(head('Review type: preflight\nPlan type: change\nPlan type: change')).planTypeProblem, 'duplicated');
  assert.match(packetPreflight(head('Review type: preflight\nPlan type: migration')).planTypeProblem, /^unknown/);
  assert.deepEqual(packetFields('**Review type:** preflight\n- Plan id: `plan-x`\n').get('plan id'), ['plan-x']);
});

// ---- review-run: the gate -------------------------------------------------------------------------------------------

function actor(root, role, extra = {}) {
  return { role, provider: 'anthropic', runtime: 'claude', model: 'opus', effort: null, transport: 'cli', sessionId: null, outputDir: path.join(root, 'phase1', `seat-${role}`), resultPath: null, worktreePath: null, ...extra };
}

// Fake dispatchers: record each call and write the result.json a started seat leaves; no model is ever run.
function fakeSteps(calls, ctl) {
  return (name, argv) => {
    calls.push({ script: name, argv });
    const get = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };
    if (name === 'build-brief.mjs') {
      fsSync.mkdirSync(path.dirname(get('--out')), { recursive: true });
      fsSync.writeFileSync(get('--out'), 'brief\n');
    } else if (/dispatch\.mjs$/.test(name) && argv[0] !== '--wait') {
      const role = name.startsWith('claude') ? 'A' : 'B';
      fsSync.writeFileSync(path.join(path.dirname(get('--brief')), 'result.json'), JSON.stringify({ status: 'running', modelResolved: ctl.resolved?.[role] ?? null }));
    }
    return { status: 0, stdout: '', stderr: '' };
  };
}

const PACKET = (planId, inputs, extra = '') => `# Preflight packet\n\nReview type: preflight\nPlan type: change\nPlan id: ${planId}\nInputs: ${inputs}\n${extra}\n## Plan\nbody\n`;

async function preflightRun(t, { skill = 'cross-review', writer = { kind: 'ai', models: [{ model: skill === 'pair-review' ? 'fable' : 'haiku', provider: 'anthropic' }] }, seatA = {}, seatB = {}, auditor = {}, flags = {}, packetExtra = '', packet = null } = {}) {
  const base = await tmp(t, 'preflight run ');
  const run = path.join(base, 'run');
  const inputs = path.join(base, 'inputs');
  const target = path.join(base, 'target');
  const plans = path.join(base, 'config', 'preflight', 'plans');
  await fs.mkdir(run);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'file.txt'), 'content\n');
  await writeTree(inputs, INPUTS);
  const rec = await createPlanRecord({ digests: await digestInputs(inputs), dir: plans });
  if (writer) await setWriter(rec.planId, writer, { dir: plans });
  await fs.writeFile(path.join(run, 'task-packet.md'), packet ?? PACKET(rec.planId, inputs, packetExtra));
  const desc = {
    skill, skillDir: path.join(base, skill), targetDir: target, host: 'claude-code', flags: { falsification: false, mode: 'adversarial', ...flags }, fingerprint: null,
    seatA: actor(run, 'A', seatA),
    seatB: actor(run, 'B', skill === 'pair-review' ? { model: 'haiku', ...seatB } : { provider: 'openai', runtime: 'codex', model: 'gpt-6.2-sol', ...seatB }),
    auditor: actor(run, 'auditor', { outputDir: `${run}-audit-input`, model: 'sonnet', ...auditor }),
    verifiers: [],
  };
  desc.support = evaluateSupport(desc).map(({ role, runtime, transport, status }) => ({ role, runtime, transport, ...(status === 'probe' ? { status: 'trial', probe: { ok: true } } : { status }) }));
  await writeRunDescriptor(run, desc);
  const calls = [];
  const ctl = {};
  const rr = async (...args) => {
    let out = '';
    let err = '';
    const io = { stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, steps: fakeSteps(calls, ctl), skill, plansDir: plans, ...(ctl.platform ? { platform: ctl.platform } : {}) };
    const code = await runInProcess(args, io);
    return { code, out, err, lines: out.trim().split('\n') };
  };
  const flag = (call, name) => call.argv[call.argv.indexOf(name) + 1];
  return { base, run, inputs, target, plans, rec, desc, calls, ctl, rr, flag, start: (...extra) => rr('phase1', '--run-dir', run, '--start', ...extra) };
}

const dispatches = (s) => s.calls.filter((c) => /dispatch\.mjs$/.test(c.script) && c.argv.includes('--detach'));

test('phase1 --start of a Preflight run: Claude seat gets --evidence-only, both seats work in their own staged folder, no web, Codex stays read-only', async (t) => {
  const s = await preflightRun(t);
  s.ctl.platform = 'linux';
  const r = await s.start();
  assert.equal(r.code, 0, r.out + r.err);
  const [claude, codex] = dispatches(s);
  assert.equal(claude.script, 'claude-dispatch.mjs');
  assert.ok(claude.argv.includes('--evidence-only'));
  assert.equal(s.flag(claude, '--seat-file'), 'A-findings.md');
  assert.ok(!codex.argv.includes('--seat-file'));
  assert.ok(!claude.argv.includes('--web'));
  assert.equal(s.flag(claude, '--cd'), path.join(`${s.run}-stage`, 'seat-A'));
  assert.equal(s.flag(claude, '--out-dir'), path.join(s.run, 'phase1', 'seat-A'));
  assert.equal(s.flag(codex, '--cd'), path.join(`${s.run}-stage`, 'seat-B'));
  assert.equal(s.flag(codex, '--sandbox'), 'read-only');
  assert.ok(!codex.argv.includes('--evidence-only') && !codex.argv.includes('--web'));
  const briefs = s.calls.filter((c) => c.script === 'build-brief.mjs');
  assert.deepEqual(briefs.map((b) => s.flag(b, '--target-dir')), [path.join(`${s.run}-stage`, 'seat-A'), path.join(`${s.run}-stage`, 'seat-B')]);
  for (const role of ['A', 'B']) {
    const dir = path.join(`${s.run}-stage`, `seat-${role}`);
    assert.deepEqual(await listTree(dir), Object.keys(INPUTS).sort(), `seat ${role} folder on disk`);
  }
  assert.ok(r.lines.some((l) => /^preflight: plan plan-.*change; full assurance$/.test(l)), r.out);
  const stage = JSON.parse(await fs.readFile(path.join(s.run, 'preflight-stage.json'), 'utf8'));
  assert.equal(stage.planId, s.rec.planId);
  assert.deepEqual(stage.digests, { planDigest: (await digestFolder(path.join(s.base, 'inputs', 'plan'))).digest, basisDigest: (await digestFolder(path.join(s.base, 'inputs', 'basis'))).digest, evidenceDigest: (await digestFolder(path.join(s.base, 'inputs', 'evidence'))).digest });
});

// ---- Plan step 1(e): on Windows a Preflight Codex seat runs under a profile; it never gets probes or a worktree copy. ----
test('phase1 --start of a Preflight run on Windows: the Codex seat runs under its profile (-p via --permission-profile, no --sandbox), still in its staged folder, with no --probes and no --worktree', { skip: process.platform !== 'win32' && 'the profile generator is Windows-only' }, async (t) => {
  const codexHome = await tmp(t, 'codex home ');
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved; });
  const s = await preflightRun(t);
  s.ctl.platform = 'win32';
  const r = await s.start();
  assert.equal(r.code, 0, r.out + r.err);
  const [, codex] = dispatches(s);
  assert.match(s.flag(codex, '--permission-profile'), /^skillarray-[0-9a-f]{12}-B$/);
  assert.equal(codex.argv.includes('--sandbox'), false);
  assert.equal(codex.argv.includes('--probes'), false, 'Preflight never gets probes');
  assert.equal(codex.argv.includes('--worktree'), false);
  assert.equal(s.flag(codex, '--cd'), path.join(`${s.run}-stage`, 'seat-B'));
  const files = (await fs.readdir(codexHome)).filter((n) => /\.config\.toml$/.test(n));
  assert.ok(files.length >= 1, 'the profile file was written');
  const toml = await fs.readFile(path.join(codexHome, files.find((n) => n.endsWith('-B.config.toml'))), 'utf8');
  assert.match(toml, /seat-A/, 'the Preflight profile also denies the peer\'s staged folder');
});

test('cleanup keeps a Preflight run\'s Codex profile until its verified result is published, then removes it', { skip: process.platform !== 'win32' && 'the profile generator is Windows-only' }, async (t) => {
  const codexHome = await tmp(t, 'codex home ');
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved; });
  const s = await preflightRun(t);
  s.ctl.platform = 'win32';
  assert.equal((await s.start()).code, 0);
  const profiles = async () => (await fs.readdir(codexHome)).filter((n) => /\.config\.toml$/.test(n));
  assert.equal((await profiles()).length, 1);
  for (const role of ['A', 'B']) await fs.writeFile(path.join(s.run, 'phase1', role, 'result.json'), JSON.stringify({ status: 'rate-limited', retryAfter: '11:00 AM', finishedAt: new Date().toISOString(), touchedFiles: [] }));
  const early = await s.rr('cleanup', '--run-dir', s.run, '--yes');
  assert.equal(early.code, 0, early.out + early.err);
  assert.match(early.out, /kept the Codex permission profile/);
  assert.equal((await profiles()).length, 1, 'an unpublished Preflight run keeps its profile');
  await fs.mkdir(path.join(s.run, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'preflight', 'result.json'), JSON.stringify({ headline: 'READY FOR APPROVAL' }));
  const done = await s.rr('cleanup', '--run-dir', s.run, '--yes');
  assert.equal(done.code, 0, done.out + done.err);
  assert.deepEqual(await profiles(), [], 'a published Preflight run drops its profile');
  await assert.rejects(() => fs.access(path.join(s.run, 'profile-record.json')));
});

test('phase1 --start of a Preflight run with two Codex CLI seats on Windows is refused before any dispatch; one Codex seat, or another platform, is not', async (t) => {
  const twoCodex = { provider: 'openai', runtime: 'codex', model: 'gpt-6.1-sol', transport: 'cli' };
  const win = await preflightRun(t, { seatA: twoCodex, auditor: { ...twoCodex, model: 'gpt-6.1-terra' } });
  win.ctl.platform = 'win32';
  const refused = await win.start();
  assert.notEqual(refused.code, 0, refused.out);
  assert.match(refused.out + refused.err, /two Codex CLI seats.*Windows.*deny ACL/is);
  assert.match(refused.out + refused.err, /Claude seat|non-Windows host/i, 'names the next step');
  assert.deepEqual(dispatches(win), [], 'nothing was dispatched');
  assert.deepEqual(win.calls.filter((c) => c.script === 'build-brief.mjs'), [], 'no brief was built');
  const linux = await preflightRun(t, { seatA: twoCodex });
  linux.ctl.platform = 'linux';
  const fine = await linux.start();
  assert.equal(fine.code, 0, fine.out + fine.err);
  assert.equal(dispatches(linux).length, 2);
});

test('an implementation plan also gives a Claude seat the repository as a read-only source folder', async (t) => {
  const s = await preflightRun(t, { packet: null });
  await fs.writeFile(path.join(s.run, 'task-packet.md'), PACKET(s.rec.planId, s.inputs).replace('Plan type: change', 'Plan type: implementation'));
  assert.equal((await s.start()).code, 0);
  const [claude] = dispatches(s);
  const sources = claude.argv.flatMap((v, i) => (v === '--source-dir' ? [claude.argv[i + 1]] : []));
  assert.ok(sources.includes(s.target) && sources.includes(path.join(`${s.run}-stage`, 'seat-A')), sources.join('|'));
  const change = await preflightRun(t);
  assert.equal((await change.start()).code, 0);
  assert.ok(!dispatches(change)[0].argv.includes(change.target));
});

test('a code-review run is unchanged: target as the working folder, web on, Bash kept, no staging, no check file', async (t) => {
  const s = await preflightRun(t, { packet: '# packet\nReview type: code\n' });
  const r = await s.start();
  assert.equal(r.code, 0, r.out + r.err);
  const [claude, codex] = dispatches(s);
  assert.equal(s.flag(claude, '--cd'), s.target);
  assert.equal(s.flag(codex, '--cd'), s.target);
  assert.ok(claude.argv.includes('--web') && !claude.argv.includes('--evidence-only') && !claude.argv.includes('--seat-file'));
  assert.deepEqual((await fs.readdir(s.base)).sort(), ['config', 'inputs', 'run', 'target']);
  assert.deepEqual((await fs.readdir(s.run)).filter((n) => /^preflight-/.test(n)), []);
});

test('a Preflight request in lite mode is refused before any call, in both skills', async (t) => {
  for (const skill of ['cross-review', 'pair-review']) {
    const s = await preflightRun(t, { skill, flags: { mode: 'none' } });
    const r = await s.start();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /a Preflight review needs the exchange: cross-review lite and pair-review mode none are refused/);
    assert.deepEqual(s.calls, [], 'no brief and no dispatch');
    await assert.rejects(fs.access(`${s.run}-stage`), 'nothing was staged');
  }
});

for (const [name, change] of [
  ['a missing plan type', (p) => p.replace('Plan type: change\n', '')],
  ['a duplicated plan type', (p) => p.replace('Plan type: change\n', 'Plan type: change\nPlan type: change\n')],
  ['an unknown plan type', (p) => p.replace('Plan type: change', 'Plan type: migration')],
  ['a missing plan id', (p) => p.replace(/Plan id: .*\n/, '')],
  ['a plan id that is a ticket number', (p) => p.replace(/Plan id: .*\n/, 'Plan id: CHG0012345\n')],
  ['a missing inputs line', (p) => p.replace(/Inputs: .*\n/, '')],
]) {
  test(`${name} is refused before any call`, async (t) => {
    const s = await preflightRun(t);
    await fs.writeFile(path.join(s.run, 'task-packet.md'), change(await fs.readFile(path.join(s.run, 'task-packet.md'), 'utf8')));
    const r = await s.start();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAILED preflight: /);
    assert.deepEqual(s.calls, []);
  });
}

test('the model check refuses before any call when the writer shares a reviewer model, and --allow-same-author makes the run advisory', async (t) => {
  for (const model of ['sonnet', 'opus', 'gpt-6.2-sol']) {
    const s = await preflightRun(t, { writer: { kind: 'ai', models: [{ model }] } });
    const r = await s.start();
    assert.equal(r.code, 1, model);
    assert.match(r.out, /FAILED preflight: not enough distinct models: .*the plan's writer/);
    assert.deepEqual(s.calls, [], 'refused before any paid call');
  }
  const s = await preflightRun(t, { writer: { kind: 'ai', models: [{ model: 'claude-sonnet-5-5' }] } });
  assert.equal((await s.start()).code, 1);
  const allowed = await s.start('--allow-same-author');
  assert.equal(allowed.code, 0, allowed.out);
  const check = JSON.parse(await fs.readFile(path.join(s.run, 'preflight-check.json'), 'utf8'));
  assert.deepEqual([check.assurance, check.readyPossible], ['advisory', false]);
  assert.match(check.readyBlockers.join(' '), /allow-same-author/);
  assert.match(allowed.out, /advisory assurance; READY not possible/);
  const later = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.doesNotMatch(later.out, /not enough distinct models/, 'the recorded choice holds for the later steps of the run');
});

test('a reviewer pair that repeats a model, or an auditor equal to a seat, is refused with too few distinct models', async (t) => {
  const dup = await preflightRun(t, { auditor: { model: 'claude-opus-5-5' } });
  const r = await dup.start();
  assert.match(r.out, /not enough distinct models: seat A and the auditor are both anthropic:opus/);
  assert.deepEqual(dup.calls, []);
});

test('unknown, mixed or missing writer: the run starts but READY is impossible, with the reason recorded; a human attestation lifts it', async (t) => {
  for (const writer of [null, { kind: 'unknown' }, { kind: 'mixed', models: [{ model: 'haiku' }] }]) {
    const s = await preflightRun(t, { writer });
    const r = await s.start();
    assert.equal(r.code, 0, r.out);
    const check = JSON.parse(await fs.readFile(path.join(s.run, 'preflight-check.json'), 'utf8'));
    assert.equal(check.readyPossible, false);
    assert.equal(check.ok, true);
    assert.ok(check.readyBlockers.length >= 1);
  }
  const s = await preflightRun(t, { writer: { kind: 'unknown', attestation: { by: 'A. Owner', at: '2026-12-15T09:00:00Z', models: [] } } });
  assert.equal((await s.start()).code, 0);
  assert.equal(JSON.parse(await fs.readFile(path.join(s.run, 'preflight-check.json'), 'utf8')).readyPossible, true);
});

test('a changed plan re-staged before any seat ran bumps planRevision; the writer record bound to the old digests blocks READY until it is recorded again', async (t) => {
  const s = await preflightRun(t, { writer: { kind: 'ai', models: [{ model: 'opus' }] } });
  assert.equal((await s.start()).code, 1, 'writer equals seat A');
  assert.equal((await readPlanRecord(s.rec.planId, { dir: s.plans })).planRevision, 1);
  await setWriter(s.rec.planId, { kind: 'ai', models: [{ model: 'haiku' }] }, { dir: s.plans });
  await fs.writeFile(path.join(s.inputs, 'plan', 'plan.md'), 'a changed plan\n');
  assert.equal((await s.start()).code, 0);
  const record = await readPlanRecord(s.rec.planId, { dir: s.plans });
  assert.deepEqual([record.planRevision, record.revisions.map((r) => r.planRevision)], [2, [1, 2]]);
  const stage = JSON.parse(await fs.readFile(path.join(s.run, 'preflight-stage.json'), 'utf8'));
  assert.equal(record.digests.planDigest, (await digestFolder(path.join(s.inputs, 'plan'))).digest);
  assert.equal(stage.digests.planDigest, record.digests.planDigest);
  assert.equal(await fs.readFile(path.join(`${s.run}-stage`, 'seat-A', 'plan', 'plan.md'), 'utf8'), 'a changed plan\n');
  const check = async () => JSON.parse(await fs.readFile(path.join(s.run, 'preflight-check.json'), 'utf8'));
  assert.equal((await check()).readyPossible, false);
  assert.match((await check()).readyBlockers.join(' '), /earlier plan or basis digest/);
  await setWriter(s.rec.planId, { kind: 'ai', models: [{ model: 'haiku' }] }, { dir: s.plans });
  await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal((await check()).readyPossible, true);
});

test('a stale writer record still counts against the reviewers', async (t) => {
  const s = await preflightRun(t, { writer: { kind: 'ai', models: [{ model: 'sonnet' }] } });
  await fs.writeFile(path.join(s.inputs, 'plan', 'plan.md'), 'edited after the writer was recorded\n');
  const r = await s.start();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not enough distinct models/);
});

test('staged inputs altered after staging stop the next step; the plan record digests must match the staged files', async (t) => {
  const s = await preflightRun(t);
  assert.equal((await s.start()).code, 0);
  await fs.writeFile(path.join(`${s.run}-stage`, 'seat-A', 'plan', 'plan.md'), 'seat edited the plan\n');
  const wait = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal(wait.code, 1);
  assert.match(wait.out, /FAILED preflight: INCOMPLETE: seat A: staged plan\/ changed since staging/);
  const t2 = await preflightRun(t);
  assert.equal((await t2.start()).code, 0);
  await bindDigests(t2.rec.planId, { planDigest: D('7'), basisDigest: D('7'), evidenceDigest: D('7') }, { dir: t2.plans });
  const moved = await t2.rr('phase1', '--run-dir', t2.run, '--wait');
  assert.match(moved.out, /FAILED preflight: the plan record holds other digests than the files staged/);
});

test('the check repeats at every step: a writer record changed after the start is caught at phase2 --start', async (t) => {
  const s = await preflightRun(t);
  assert.equal((await s.start()).code, 0);
  const before = s.calls.length;
  await setWriter(s.rec.planId, { kind: 'ai', models: [{ model: 'gpt-6.2-sol' }] }, { dir: s.plans });
  const r = await s.rr('phase2', '--run-dir', s.run, '--start');
  assert.equal(r.code, 1);
  assert.match(r.out, /not enough distinct models: seat B and the plan's writer|not enough distinct models: the plan's writer and seat B/);
  assert.equal(s.calls.length, before, 'nothing was dispatched');
});

test('an alias that resolves to the writer\'s model is caught at the next step', async (t) => {
  const s = await preflightRun(t, { seatA: { model: 'fable' } });
  s.ctl.resolved = { A: 'claude-haiku-5-5' };
  assert.equal((await s.start()).code, 0);
  const r = await s.rr('phase1', '--run-dir', s.run, '--wait');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not enough distinct models: .*seat A and the plan's writer are both anthropic:haiku|the plan's writer and seat A/);
  const check = JSON.parse(await fs.readFile(path.join(s.run, 'preflight-check.json'), 'utf8'));
  assert.deepEqual(check.aliasChanges, [{ role: 'A', requested: 'anthropic:fable', resolved: 'anthropic:haiku' }]);
  assert.equal(check.history.length, 2);
});

// ---- switch-seat ----------------------------------------------------------------------------------------------------

async function limitedB(t, options) {
  const s = await preflightRun(t, options);
  assert.equal((await s.start()).code, 0);
  await fs.writeFile(path.join(s.run, 'phase1', 'B', 'result.json'), JSON.stringify({ status: 'rate-limited', retryAfter: '11:00 AM', finishedAt: new Date().toISOString(), touchedFiles: [] }));
  return s;
}
const switchB = (s, model) => s.rr('switch-seat', '--run-dir', s.run, '--seat', 'B', '--reason', 'usage limit', '--model', model);

test('switch-seat may not move a seat onto the writer\'s model or the auditor\'s; a distinct model is accepted', async (t) => {
  const s = await limitedB(t, { writer: { kind: 'ai', models: [{ model: 'gpt-6.2-astra' }] }, auditor: { provider: 'openai', runtime: 'codex', model: 'gpt-6.1-terra' } });
  const toWriter = await switchB(s, 'gpt-6.2-astra');
  assert.equal(toWriter.code, 1, toWriter.out);
  assert.match(toWriter.out, /seat B cannot move to gpt-6\.2-astra: not enough distinct models: .*the plan's writer/);
  const toAuditor = await switchB(s, 'gpt-6.1-terra');
  assert.equal(toAuditor.code, 1, toAuditor.out);
  assert.match(toAuditor.out, /seat B cannot move to gpt-6\.1-terra: not enough distinct models: .*the auditor/);
  assert.equal(JSON.parse(await fs.readFile(path.join(s.run, 'run.json'), 'utf8')).seatB.model, 'gpt-6.2-sol', 'run.json is unchanged by a refused switch');
  const ok = await switchB(s, 'gpt-6-luna');
  assert.equal(ok.code, 0, ok.out);
  assert.equal(JSON.parse(await fs.readFile(path.join(s.run, 'run.json'), 'utf8')).seatB.model, 'gpt-6-luna');
});

test('switch-seat on a code-review run is not touched by the identity check', async (t) => {
  const s = await preflightRun(t, { packet: '# packet\n\nReview the target for defects.\n', seatB: {} });
  assert.equal((await s.start()).code, 0);
  await fs.writeFile(path.join(s.run, 'phase1', 'B', 'result.json'), JSON.stringify({ status: 'rate-limited', retryAfter: '11:00 AM', finishedAt: new Date().toISOString(), touchedFiles: [] }));
  assert.equal((await switchB(s, 'gpt-6.2-astra')).code, 0);
});

test('switch-seat in a Preflight run on Windows refuses a move that leaves two Codex CLI seats, says nothing was changed, and leaves run.json alone', async (t) => {
  const codex = (model) => ({ provider: 'openai', runtime: 'codex', model, transport: 'cli' });
  const s = await preflightRun(t, { skill: 'pair-review', writer: { kind: 'ai', models: [{ model: 'fable', provider: 'anthropic' }] }, seatA: codex('gpt-6.2-sol'), seatB: codex('gpt-6.1-sol'), auditor: codex('gpt-6.1-terra') });
  s.ctl.platform = 'linux';
  assert.equal((await s.start()).code, 0);
  await fs.writeFile(path.join(s.run, 'phase1', 'B', 'result.json'), JSON.stringify({ status: 'rate-limited', retryAfter: '11:00 AM', finishedAt: new Date().toISOString(), touchedFiles: [] }));
  const before = await fs.readFile(path.join(s.run, 'run.json'), 'utf8');
  s.ctl.platform = 'win32';
  const refused = await switchB(s, 'gpt-6-luna');
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /two Codex CLI seats.*Windows.*deny ACL/is);
  assert.match(refused.out, /nothing was changed/);
  assert.equal(await fs.readFile(path.join(s.run, 'run.json'), 'utf8'), before, 'run.json is unchanged');
  s.ctl.platform = 'linux';
  const ok = await switchB(s, 'gpt-6-luna');
  assert.equal(ok.code, 0, ok.out);
});

test('F4: a Preflight run on Windows with a Codex CLI seat refuses a junction run folder before any staging, on start and on resume', { skip: process.platform !== 'win32' && 'junctions and the profile generator are Windows-only' }, async (t) => {
  const codexHome = await tmp(t, 'codex home ');
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved; });
  const s = await preflightRun(t);
  s.ctl.platform = 'win32';
  const link = path.join(s.base, 'linked-run');
  fsSync.symlinkSync(s.run, link, 'junction');
  for (const half of ['--start', '--wait']) {
    const r = await s.rr('phase1', '--run-dir', link, half);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out + r.err, /junction or symlink/);
  }
  assert.deepEqual((await fs.readdir(s.base)).filter((n) => /-stage$/.test(n)), [], 'no stage folder was made');
  assert.equal(fsSync.existsSync(path.join(s.run, 'preflight-stage.json')), false, 'no stage record');
  assert.deepEqual(dispatches(s), []);
});
