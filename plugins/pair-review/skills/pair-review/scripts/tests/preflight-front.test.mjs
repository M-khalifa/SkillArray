import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { chooseRoute, run } from '../preflight.mjs';
import { configPath, writeConfig } from '../review-config.mjs';
import { plansDir, readPlanRecord } from '../plan-record.mjs';
import { packetFields } from '../preflight-gate.mjs';

const SCRIPTS = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const seat = (provider, model) => ({ provider, runtime: provider === 'anthropic' ? 'claude' : 'codex', model, effort: 'default' });
const CROSS = { version: 2, skill: 'cross-review', mode: 'adversarial', reviewers: { A: seat('anthropic', 'opus'), B: seat('openai', 'gpt-6.2-astra') } };
const PAIR = { version: 2, skill: 'pair-review', mode: 'collaborate', reviewers: { A: seat('anthropic', 'opus'), B: seat('anthropic', 'sonnet') } };

async function world(t, { cross = CROSS, pair = PAIR, inputs = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-front-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { ...process.env, REVIEW_SKILLS_CONFIG_DIR: path.join(root, 'cfg') };
  if (cross) await writeConfig(configPath('cross-review', env), cross);
  if (pair) await writeConfig(configPath('pair-review', env), pair);
  const dir = path.join(root, 'inputs');
  if (inputs) {
    await fs.mkdir(path.join(dir, 'plan'), { recursive: true });
    await fs.mkdir(path.join(dir, 'basis'), { recursive: true });
    await fs.writeFile(path.join(dir, 'plan', 'plan.md'), '# Plan\nstep 1: do the thing\n');
    await fs.writeFile(path.join(dir, 'basis', 'basis.md'), 'approved by the change board\n');
  }
  return { root, env, dir, header: path.join(root, 'out', 'header.md') };
}

async function call(argv, env) {
  let out = '';
  let err = '';
  const code = await run(argv, { env, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, now: () => '2026-12-15T10:00:00.000Z' });
  return { code, out, err };
}

const prep = (w, extra = []) => ['prepare', 'change', '--inputs', w.dir, '--header-out', w.header, ...extra];
const records = async (env) => (await fs.readdir(plansDir(env)).catch(() => [])).filter((n) => n.endsWith('.json'));

test('prepare: screen, plan record, writer record, route and header lines', async (t) => {
  const w = await world(t);
  const r = await call(prep(w, ['--writer', 'human', '--external-ref', 'change=CHG0012345']), w.env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /secret screen clean/);
  assert.match(r.out, /route: cross-review/);
  assert.match(r.out, /auditor fable/);
  assert.match(r.out, /READY is possible/);
  const header = await fs.readFile(w.header, 'utf8');
  const fields = packetFields(header);
  assert.deepEqual(fields.get('review type'), ['preflight']);
  assert.deepEqual(fields.get('plan type'), ['change']);
  assert.deepEqual(fields.get('inputs'), [w.dir]);
  const planId = fields.get('plan id')[0];
  assert.match(header, /Declared effects: runs-in-production/);
  const record = await readPlanRecord(planId, { dir: plansDir(w.env) });
  assert.equal(record.writer.kind, 'human');
  assert.deepEqual(record.externalRefs, [{ system: 'change', id: 'CHG0012345' }]);
  assert.equal(record.writer.boundTo.planDigest, record.digests.planDigest);
  assert.match(record.digests.policyVersion, /^preflight-policy-/);
});

test('words set plan type and declared effects; migration adds replication with --sync-data', async (t) => {
  const w = await world(t);
  for (const [word, type, effects, extra] of [
    ['implementation', 'implementation', 'none', []],
    ['migration', 'change', 'runs-in-production, data-bearing, destination-dependent', []],
    ['migration', 'change', 'runs-in-production, data-bearing, destination-dependent, replication-dependent', ['--sync-data']],
    ['recovery', 'change', 'runs-in-production, data-bearing, recovery', []],
  ]) {
    const r = await call(['prepare', word, '--inputs', w.dir, '--header-out', w.header, '--writer', 'human', ...extra], w.env);
    assert.equal(r.code, 0, r.err);
    const header = await fs.readFile(w.header, 'utf8');
    assert.match(header, new RegExp(`Plan type: ${type}\\n`));
    assert.ok(header.includes(`Declared effects: ${effects}\n`), header);
  }
  assert.equal((await call(['prepare', 'bogus', '--inputs', w.dir, '--header-out', w.header], w.env)).code, 1);
  const rc = await call(['prepare', 'recheck', '--inputs', w.dir, '--header-out', w.header], w.env);
  assert.equal(rc.code, 1);
  assert.match(rc.err, /preflight\.mjs recheck/);
});

test('a secret hit stops before any record, header or route work, and lists file:line only', async (t) => {
  const w = await world(t);
  await fs.mkdir(path.join(w.dir, 'evidence'));
  await fs.writeFile(path.join(w.dir, 'evidence', 'cfg.txt'), 'a\nb\npassword: Sup3rSecretValue\n');
  const r = await call(prep(w, ['--writer', 'human']), w.env);
  assert.equal(r.code, 3);
  assert.match(r.err, /evidence\/cfg\.txt:3 secret-assignment/);
  assert.ok(!r.err.includes('Sup3rSecretValue'));
  assert.deepEqual(await records(w.env), []);
  await assert.rejects(() => fs.access(w.header));
  const s = await call(['secret-screen', w.dir], w.env);
  assert.equal(s.code, 3);
  await fs.rm(path.join(w.dir, 'evidence'), { recursive: true });
  assert.equal((await call(['secret-screen', w.dir], w.env)).code, 0);
});

test('lite, quick and mode none are refused before anything is read', async (t) => {
  const w = await world(t);
  for (const extra of [['--lite'], ['--quick'], ['--mode', 'none'], ['--mode', 'lite']]) {
    const r = await call(prep(w, extra), w.env);
    assert.equal(r.code, 1, extra.join(' '));
    assert.match(r.err, /not allowed for Preflight/);
  }
  assert.deepEqual(await records(w.env), []);
});

test('missing plan or basis folder, bad flags and an unknown command are refused', async (t) => {
  const w = await world(t, { inputs: false });
  assert.match((await call(prep(w), w.env)).err, /does not exist/);
  await fs.mkdir(path.join(w.dir, 'plan'), { recursive: true });
  await fs.writeFile(path.join(w.dir, 'plan', 'p.md'), 'x\n');
  assert.match((await call(prep(w), w.env)).err, /no basis\/ folder/);
  assert.equal((await call(prep(w, ['--route', 'sideways']), w.env)).code, 1);
  assert.equal((await call(prep(w, ['--writer', 'robot']), w.env)).code, 1);
  assert.equal((await call(prep(w, ['--plan-id', 'plan-nope']), w.env)).code, 1);
  assert.equal((await call(['frobnicate'], w.env)).code, 1);
  assert.equal((await call([], w.env)).code, 0);
  assert.deepEqual(await records(w.env), []);
});

test('route choice: cross-review first, pair-review when cross cannot, refusal when neither can', async (t) => {
  const human = { kind: 'human', models: [] };
  const configs = { 'cross-review': CROSS, 'pair-review': PAIR };
  assert.equal(chooseRoute({ configs, writer: human }).route, 'cross');
  assert.equal(chooseRoute({ configs, writer: human, force: 'pair' }).route, 'pair');
  assert.equal(chooseRoute({ configs: { ...configs, 'cross-review': null }, writer: human }).route, 'pair');
  const none = chooseRoute({ configs: { 'cross-review': null, 'pair-review': null }, writer: human });
  assert.equal(none.ok, false);
  assert.match(none.refusal, /not enough distinct models/);
  assert.match(none.refusal, /No paid call was made/);
  // Writer is seat A's model: cross cannot run (seat A is fixed), pair cannot either; no route.
  const sameAsA = chooseRoute({ configs, writer: { kind: 'ai', models: [{ model: 'opus' }] } });
  assert.equal(sameAsA.ok, false);
  // Writer is a fourth model: the auditor avoids it.
  const writerFable = chooseRoute({ configs, writer: { kind: 'ai', models: [{ model: 'fable' }] } });
  assert.equal(writerFable.route, 'cross');
  assert.equal(writerFable.auditor, 'sonnet');
  // Pair-review of an Anthropic plan by a writer of that vendor uses the other families.
  const pairOnly = chooseRoute({ configs: { 'cross-review': null, 'pair-review': PAIR }, writer: { kind: 'ai', models: [{ model: 'haiku' }] } });
  assert.equal(pairOnly.route, 'pair');
  assert.equal(pairOnly.auditor, 'fable');
  // --allow-same-author keeps the route but is advisory and blocks READY.
  const advisory = chooseRoute({ configs, writer: { kind: 'ai', models: [{ model: 'opus' }] }, allowSameAuthor: true });
  assert.equal(advisory.ok, true);
  assert.equal(advisory.assurance, 'advisory');
  assert.equal(advisory.readyPossible, false);
});

test('an unknown writer is recorded and READY is reported impossible; an attestation makes it possible', async (t) => {
  const w = await world(t);
  const r = await call(prep(w), w.env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /READY is impossible/);
  const a = await call(prep(w, ['--writer', 'unknown', '--attest-by', 'M. Khalifa']), w.env);
  assert.match(a.out, /READY is possible/);
  const fields = packetFields(await fs.readFile(w.header, 'utf8'));
  const record = await readPlanRecord(fields.get('plan id')[0], { dir: plansDir(w.env) });
  assert.equal(record.writer.attestation.by, 'M. Khalifa');
  assert.equal(record.writer.attestation.at, '2026-12-15T10:00:00.000Z');
});

test('a refused route creates no plan record and no header', async (t) => {
  const w = await world(t, { cross: null, pair: null });
  const r = await call(prep(w, ['--writer', 'human']), w.env);
  assert.equal(r.code, 1);
  assert.match(r.err, /no saved reviewer choices/);
  assert.deepEqual(await records(w.env), []);
  await assert.rejects(() => fs.access(w.header));
});

test('an existing plan id keeps its id and raises planRevision only when the plan changed', async (t) => {
  const w = await world(t);
  await call(prep(w, ['--writer', 'human']), w.env);
  const planId = packetFields(await fs.readFile(w.header, 'utf8')).get('plan id')[0];
  await call(prep(w, ['--writer', 'human', '--plan-id', planId]), w.env);
  assert.equal((await readPlanRecord(planId, { dir: plansDir(w.env) })).planRevision, 1);
  await fs.writeFile(path.join(w.dir, 'plan', 'plan.md'), '# Plan\nstep 1: changed\n');
  const r = await call(prep(w, ['--writer', 'human', '--plan-id', planId]), w.env);
  assert.match(r.out, /revision 2/);
  assert.deepEqual(await records(w.env), [`${planId}.json`]);
});

async function earlierRun(w) {
  await call(prep(w, ['--writer', 'human']), w.env);
  const header = await fs.readFile(w.header, 'utf8');
  const planId = packetFields(header).get('plan id')[0];
  const run = path.join(w.root, 'run-1');
  await fs.mkdir(path.join(run, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(run, 'task-packet.md'), `${header}\n## Scope\nThe whole plan.\n\n## Checks performed\nnone\n`);
  await fs.writeFile(path.join(run, 'preflight', 'audit-result.json'), JSON.stringify({ findings: [{ id: 'F1', severity: 'HIGH', effect: 'defect', summary: 'Step 3 has no abort check.' }] }));
  return { run, planId };
}

test('recheck keeps the plan id, bumps the revision on a changed plan, and keeps earlier findings out of the packet', async (t) => {
  const w = await world(t);
  const { run, planId } = await earlierRun(w);
  await fs.writeFile(path.join(w.dir, 'plan', 'plan.md'), '# Plan\nstep 1: do the thing\nstep 2: abort check\n');
  const out = path.join(w.root, 'run-2', 'task-packet.md');
  const r = await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', out], w.env);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /revision 2 \(the plan changed\)/);
  assert.match(r.out, /packet only, not reviewed/);
  assert.ok(!/READY FOR APPROVAL|NO GO|INSUFFICIENT EVIDENCE/.test(r.out));
  const packet = await fs.readFile(out, 'utf8');
  const fields = packetFields(packet);
  assert.deepEqual(fields.get('plan id'), [planId]);
  assert.deepEqual(fields.get('review type'), ['preflight']);
  assert.ok(!/abort check/.test(packet.split('## ')[0]));
  assert.ok(!/Cutover step has no abort check/.test(packet));
  assert.ok(!/## Hypotheses/.test(packet));
  assert.match(packet, /recheck of an earlier Preflight review/);
  assert.ok(!packet.includes(run));
  const earlier = await fs.readFile(path.join(path.dirname(out), 'preflight', 'earlier-findings.md'), 'utf8');
  assert.equal(JSON.parse(await fs.readFile(path.join(path.dirname(out), 'previous-run.json'), 'utf8')).previousRun, run);
  await assert.rejects(() => fs.access(path.join(path.dirname(out), 'earlier-findings.md')));
  assert.match(earlier, /Step 3 has no abort check/);
  assert.match(earlier, /Not verified: /);
  assert.ok(!/Not a previous finding|edge values/.test(earlier));
  assert.equal((await readPlanRecord(planId, { dir: plansDir(w.env) })).planRevision, 2);
  await assert.rejects(() => fs.access(path.join(run, 'earlier-findings.md')));
});

test('result F2: a finding decided with --skip leaves the seats packet and goes to the earlier findings, not into Known deviations', async (t) => {
  const w = await world(t);
  const { run } = await earlierRun(w);
  const out = path.join(w.root, 'run-skip', 'task-packet.md');
  const r = await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', out, '--skip', 'F1'], w.env);
  assert.equal(r.code, 0, r.err + r.out);
  const packet = await fs.readFile(out, 'utf8');
  assert.ok(!/Step 3 has no abort check/.test(packet), packet);
  assert.ok(!/Previous finding/.test(packet), packet);
  const earlier = await fs.readFile(path.join(path.dirname(out), 'preflight', 'earlier-findings.md'), 'utf8');
  assert.match(earlier, /Decided findings[\s\S]*Previous finding F1[\s\S]*Step 3 has no abort check/);
  assert.match(r.out, /not verified/);
});

test('result F8: the usage names the answer and expiry commands', async () => {
  const r = await call(['help'], {});
  assert.match(r.out, /preflight\.mjs answer --run-dir/);
  assert.match(r.out, /preflight\.mjs expiry --run-dir/);
});

test('recheck: a secret in the new inputs stops it; the attestation is dropped when the plan changed; a non-Preflight run is refused', async (t) => {
  const w = await world(t);
  await call(prep(w, ['--writer', 'unknown', '--attest-by', 'M. Khalifa']), w.env);
  const header = await fs.readFile(w.header, 'utf8');
  const planId = packetFields(header).get('plan id')[0];
  const run = path.join(w.root, 'run-1');
  await fs.mkdir(path.join(run, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(run, 'task-packet.md'), `${header}\n## Scope\nx\n`);
  await fs.writeFile(path.join(run, 'preflight', 'audit-result.json'), JSON.stringify({ findings: [] }));
  await fs.writeFile(path.join(w.dir, 'plan', 'secret.txt'), 'token: Zk39sd8f7sdf9sd8\n');
  const blocked = await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', path.join(w.root, 'r2', 'task-packet.md')], w.env);
  assert.equal(blocked.code, 3);
  await fs.rm(path.join(w.dir, 'plan', 'secret.txt'));
  await fs.writeFile(path.join(w.dir, 'plan', 'plan.md'), '# Plan\nstep 1: new\n');
  const ok = await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', path.join(w.root, 'r3', 'task-packet.md')], w.env);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /attestation is dropped/);
  assert.match(ok.out, /READY is impossible/);
  assert.equal((await readPlanRecord(planId, { dir: plansDir(w.env) })).writer.attestation, undefined);
  const code = path.join(w.root, 'code-run');
  await fs.mkdir(code);
  await fs.writeFile(path.join(code, 'task-packet.md'), '# Task packet: code\n## Scope\nx\n');
  const bad = await call(['recheck', '--from-run', code, '--inputs', w.dir, '--out', path.join(w.root, 'r4', 'task-packet.md')], w.env);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not a Preflight run/);
});

test('recheck reads the Preflight result, not phase3/findings.json, and refuses a run with no result', async (t) => {
  const w = await world(t);
  const { run } = await earlierRun(w);
  await fs.rm(path.join(run, 'preflight'), { recursive: true });
  await fs.mkdir(path.join(run, 'phase3'), { recursive: true });
  await fs.writeFile(path.join(run, 'phase3', 'findings.json'), JSON.stringify({ findings: [{ id: 'F1', severity: 'HIGH', summary: 'legacy file' }] }));
  const r = await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', path.join(w.root, 'run-2', 'task-packet.md')], w.env);
  assert.equal(r.code, 1);
  assert.match(r.err, /no Preflight result/);
  await fs.mkdir(path.join(run, 'preflight'));
  await fs.writeFile(path.join(run, 'preflight', 'result.json'), '{"findings": 5}');
  assert.match((await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', path.join(w.root, 'run-3', 'task-packet.md')], w.env)).err, /no "findings" list/);
});

test('--allow-same-author with a reviewer on the writer\'s model writes advisory into the header; without a clash the header says full', async (t) => {
  const w = await world(t);
  const clash = await call(prep(w, ['--writer', 'ai', '--writer-model', 'opus', '--allow-same-author']), w.env);
  assert.equal(clash.code, 0, clash.err);
  const header = await fs.readFile(w.header, 'utf8');
  assert.match(header, /Allow same author: yes\n/);
  assert.match(header, /Assurance: advisory\n/);
  assert.match(clash.out, /\(advisory\)/);
  assert.match(clash.out, /READY is impossible/);
  const free = await call(prep(w, ['--writer', 'ai', '--writer-model', 'fable', '--allow-same-author']), w.env);
  assert.equal(free.code, 0, free.err);
  assert.match(await fs.readFile(w.header, 'utf8'), /Allow same author: yes\nAssurance: full\n/);
  const none = await call(prep(w, ['--writer', 'human']), w.env);
  assert.equal(none.code, 0);
  assert.match(await fs.readFile(w.header, 'utf8'), /Allow same author: no\nAssurance: full\n/);
  // Without the flag the same clash is a refusal.
  assert.equal((await call(prep(w, ['--writer', 'ai', '--writer-model', 'opus']), w.env)).code, 1);
});

test('a recheck packet carries the assurance lines of this call', async (t) => {
  const w = await world(t);
  const { run } = await earlierRun(w);
  const out = path.join(w.root, 'run-2', 'task-packet.md');
  const r = await call(['recheck', '--from-run', run, '--inputs', w.dir, '--out', out, '--writer', 'ai', '--writer-model', 'opus', '--allow-same-author'], w.env);
  assert.equal(r.code, 0, r.err);
  const packet = await fs.readFile(out, 'utf8');
  assert.match(packet, /Allow same author: yes\nAssurance: advisory\n/);
  assert.equal((packet.match(/^Assurance:/gm) ?? []).length, 1);
});

test('the old setup-check options print where the check moved, and the forwarder is gone', async () => {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'preflight.mjs'), '--target', 'x'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /setup check is ready\.mjs/);
  const src = await fs.readFile(path.join(SCRIPTS, 'preflight.mjs'), 'utf8');
  assert.ok(!/Forwarding file/.test(src));
  assert.ok(!/hostPreflight/.test(src));
});

test('the real policy file loads from the skill folder and its version is recorded', async (t) => {
  const w = await world(t);
  const r = await call(prep(w, ['--writer', 'human']), w.env);
  assert.equal(r.code, 0);
  const planId = packetFields(await fs.readFile(w.header, 'utf8')).get('plan id')[0];
  const policy = JSON.parse(await fs.readFile(path.join(SCRIPTS, '..', 'references', 'preflight-policy.json'), 'utf8'));
  assert.equal((await readPlanRecord(planId, { dir: plansDir(w.env) })).digests.policyVersion, policy.policyVersion);
});

test('route choice: two Codex reviewers are refused for Preflight on Windows with the layout reason; the same pair routes on Linux, and a Claude plus Codex pair routes everywhere', () => {
  const human = { kind: 'human', models: [] };
  const CODEX_PAIR = { version: 2, skill: 'pair-review', mode: 'collaborate', reviewers: { A: seat('openai', 'gpt-6.2-sol'), B: seat('openai', 'gpt-6.1-terra') } };
  const configs = { 'cross-review': null, 'pair-review': CODEX_PAIR };
  const win = chooseRoute({ configs, writer: human, platform: 'win32' });
  assert.equal(win.ok, false);
  assert.match(win.refusal, /two Codex CLI seats.*Windows.*deny ACL/is);
  assert.doesNotMatch(win.refusal, /not enough distinct models/, 'the reason is the layout, not the model count');
  assert.match(win.refusal, /No paid call was made/);
  assert.equal(chooseRoute({ configs, writer: human, platform: 'linux' }).route, 'pair');
  assert.equal(chooseRoute({ configs: { 'cross-review': CROSS, 'pair-review': null }, writer: human, platform: 'win32' }).route, 'cross');
});
