// Tests for ../shadow-fork.mjs on a synthetic run built by the skill's own exchange and audit --prepare. No model call:
// nothing is launched. Run: node --test bench/tests/shadow-fork.test.mjs
// Kept first: the skill's scripts get a throwaway Codex home and never touch the real one.
import '../../plugins/cross-review/skills/cross-review/scripts/tests/isolated-codex-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { forkRun, main } from '../shadow-fork.mjs';
import { buildReport, importRuns } from '../evolution.mjs';
import { runStep as exchangeStep } from '../../plugins/cross-review/skills/cross-review/scripts/exchange.mjs';
import { run as reviewRun } from '../../plugins/cross-review/skills/cross-review/scripts/review-run.mjs';
import { computeSnapshotHash } from '../../plugins/cross-review/skills/cross-review/scripts/ready.mjs';
import { beginLaunch, endLaunch, readAttempts, writeAuthorization } from '../../plugins/cross-review/skills/cross-review/scripts/dispatch-gate.mjs';
import { readRunDescriptor, writeRunDescriptor } from '../../plugins/cross-review/skills/cross-review/scripts/run-descriptor.mjs';
import { evaluateSupport } from '../../plugins/cross-review/skills/cross-review/scripts/host-support.mjs';

const SKILL = fileURLToPath(new URL('../../plugins/cross-review/skills/cross-review/', import.meta.url));

const claim = (id, n) => `## ${id} [AC-1] - synthetic claim ${id}\nSeverity: HIGH\nHarm: a customer loses data\nTrigger: every run with a long input\nBasis: EXECUTED\nEvidence strength: REPRODUCED\nSame shape elsewhere: none found\nEvidence:\n\`\`\`text\napp.js:${n} ran it\n\`\`\`\n\n`;
const seatFile = (seat, ids) => `# Seat ${seat} findings\n\n${ids.map((id, i) => claim(id, i + 1)).join('')}## Checks performed\n\n- read app.js\nBlocked: none\n`;

async function snapshot(dir) {
  const out = {};
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out[path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')] = await readFile(path.join(e.parentPath, e.name), 'utf8');
  }
  return out;
}

async function reviewStep(base, run, ...args) {
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { out += s; } }, activeRunsDir: path.join(base, 'active'), plansDir: path.join(base, 'plans'), allowLayout: true };
  const code = await reviewRun([args[0], '--run-dir', run, ...args.slice(1)], io);
  return { code, out };
}

const exchange = (run, target, half) => exchangeStep([half, '--run-dir', run, '--target-dir', target, ...(half === 'prepare' ? ['--tokens', 'model-A,gpt-test'] : [])]);

// What audit-prep stages for the auditor; audit --finish adds its own brief and answer beside them.
const STAGED = ['X-findings.md', 'Y-findings.md', 'review-protocol.md', 'task-packet.md'];

// A finished full adversarial run: seat files, a real exchange, a real audit, and hand-written results. A native
// auditor also gets a real --finish (it only prints the spawn line) and a written answer.
async function fullRun(t, { auditor = {}, callLimit = null, seatA = ['A1', 'A2'] } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'shadow fork '));
  t.after(() => rm(base, { recursive: true, force: true }));
  const run = path.join(base, 'run');
  const target = path.join(base, 'target');
  await mkdir(path.join(run, 'phase1'), { recursive: true });
  await mkdir(target);
  await writeFile(path.join(target, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
  await writeFile(path.join(run, 'task-packet.md'), '# packet\n\nReview the target for defects.\n');
  await writeFile(path.join(run, 'phase1-done.json'), '{}\n');
  const actor = (role, extra) => ({ role, provider: 'anthropic', runtime: 'claude', model: `model-${role}`, effort: null, transport: 'native', sessionId: null,
    outputDir: path.join(run, 'phase1', `seat-${role}`), resultPath: null, worktreePath: null, ...extra });
  const desc = {
    skill: 'cross-review', skillDir: path.resolve(SKILL), targetDir: target, host: 'claude-code',
    flags: { falsification: false, mode: 'adversarial' }, fingerprint: { snapshotHash: await computeSnapshotHash(target) },
    seatA: actor('A'), seatB: actor('B', { provider: 'openai', runtime: 'codex', model: 'gpt-test', transport: 'cli' }),
    auditor: actor('auditor', { outputDir: `${run}-audit-input`, ...auditor }), verifiers: [],
  };
  desc.recipients = ['anthropic', 'openai'];
  desc.support = evaluateSupport(desc).map(({ role, runtime, transport }) => ({ role, runtime, transport, status: 'trial' }));
  await writeRunDescriptor(run, desc);
  await writeAuthorization({ ...desc, runDir: run }, { callLimit });
  await writeFile(path.join(run, 'phase1', 'A-findings.md'), seatFile('A', seatA));
  await writeFile(path.join(run, 'phase1', 'B-findings.md'), seatFile('B', ['B1']));
  const prepared = await exchange(run, target, 'prepare');
  assert.equal(prepared.code, 0, prepared.all);
  await writeFile(path.join(run, 'phase2', 'B-rebuttals-raw.md'), '### P1\nClaim: P1\nAction: CONCEDE\n\n### P2\nClaim: P2\nAction: DISPUTE\nCounter-fact: not reproduced\n');
  await writeFile(path.join(run, 'phase2', 'A-rebuttals-raw.md'), '### P1\nClaim: P1\nAction: CONCEDE\n');
  const finished = await exchange(run, target, 'finish');
  assert.equal(finished.code, 0, finished.all);
  const audit = await reviewStep(base, run, 'audit', '--prepare');
  assert.equal(audit.code, 0, audit.out);
  if (desc.auditor.transport === 'native') {
    const finish = await reviewStep(base, run, 'audit', '--finish');
    assert.equal(finish.code, 0, finish.out);
    await writeFile(path.join(`${run}-audit-input`, 'findings.audit.json'), '{"findings":[]}\n');
  }
  await mkdir(path.join(run, 'phase3'), { recursive: true });
  await writeFile(path.join(run, 'phase3', 'findings.json'), JSON.stringify({ findings: [] }));
  await writeFile(path.join(run, 'manifest.json'), '{"status":"completed"}');
  await writeFile(path.join(run, 'report.md'), 'full run results\n');
  await writeFile(path.join(run, 'native-agents.json'), '{"auditor":"old-agent"}\n');
  return { base, run, target, out: path.join(base, 'run-shadow') };
}

const withoutRebuttals = (text) => text.split(/^## Rebuttals /m)[0].trimEnd();

test('the fork keeps the coin flip, moves its paths, drops the full run results, and prepares the same audit input', async (t) => {
  const s = await fullRun(t);
  const source = await snapshot(s.run);
  assert.match(source['phase1/A-findings.md'], /## Rebuttals \(from B\)/, 'the fixture ran a real exchange');
  await forkRun(s.run, s.out);
  const desc = await readRunDescriptor(s.out);
  assert.deepEqual([desc.flags.mode, desc.flags.exchangeSource, desc.auditor.outputDir, desc.seatA.outputDir],
    ['none', 'lite', `${s.out}-audit-input`, path.join(s.out, 'phase1', 'seat-A')]);
  const fork = await snapshot(s.out);
  assert.deepEqual(Object.keys(fork).filter((f) => /native-agents|manifest|report|^phase2|^phase3\/|original/.test(f)), []);
  assert.equal(fork['phase1/A-findings.md'], source['phase1/original/A-findings.md']);
  assert.equal(fork['auth.json'], source['auth.json']);
  assert.equal(JSON.parse(fork['shadow-source.json']).source_run, s.run);

  const prep = await reviewStep(s.base, s.out, 'audit', '--prepare');
  assert.equal(prep.code, 0, prep.out);
  assert.match(prep.out, /flip: kept the earlier coin flip/);
  assert.equal(await readFile(path.join(s.out, 'phase3-private', 'seat-to-audit-label.json'), 'utf8'), source['phase3-private/seat-to-audit-label.json']);
  const [full, lite] = [await snapshot(`${s.run}-audit-input`), await snapshot(`${s.out}-audit-input`)];
  assert.deepEqual(Object.keys(lite).sort(), STAGED);
  assert.ok(Object.keys(full).includes('auditor-brief.txt'), 'the source audit finished');
  for (const name of STAGED) assert.equal(lite[name].trimEnd(), withoutRebuttals(full[name]), name);
  assert.ok(Object.values(full).some((text) => /^## Rebuttals /m.test(text)));
  assert.deepEqual(await snapshot(s.run), source, 'the source run is only read');
});

test('the gate gives a native shadow auditor its own launch only with --redispatch', async (t) => {
  const s = await fullRun(t);
  // The source's own --finish recorded its native auditor's prompt: a begin line that is never confirmed.
  assert.equal((await readAttempts(s.run)).filter((e) => e.event === 'begin' && e.role === 'auditor').length, 1);
  const text = await main(['--from', s.run, '--out', s.out]);
  assert.match(text, /--finish --redispatch {3}\(one paid auditor run\)/);
  assert.equal((await reviewStep(s.base, s.out, 'audit', '--prepare')).code, 0);
  const begins = async () => (await readAttempts(s.out)).filter((e) => e.event === 'begin' && e.role === 'auditor').map((e) => e.generation);
  const plain = await reviewStep(s.base, s.out, 'audit', '--finish');
  assert.equal(plain.code, 0, plain.out);
  assert.deepEqual(await begins(), [1], 'without the flag the shadow prompt attaches to the full run\'s launch');
  const again = await reviewStep(s.base, s.out, 'audit', '--finish', '--redispatch');
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(await begins(), [1, 2]);
});

test('a used call limit: the fork says the gate will refuse, and it does; a confirmed CLI launch opens generation 2', async (t) => {
  const s = await fullRun(t, { auditor: { transport: 'cli' }, callLimit: 1 });
  const desc = await readRunDescriptor(s.run);
  const launch = { phase: 'audit', role: 'auditor', dir: path.join(s.run, 'phase3'), payload: 'p', provider: 'anthropic' };
  await endLaunch(desc, (await beginLaunch(desc, launch)).key, 'launched');
  const text = await main(['--from', s.run, '--out', s.out]);
  assert.match(text, /WARNING: the call limit 1 is used \(1 launches recorded\), so the auth gate will refuse the shadow audit/);
  assert.doesNotMatch(text, /--redispatch/);
  await assert.rejects(beginLaunch(await readRunDescriptor(s.out), launch), /the call limit 1 .* is used/);

  const free = await fullRun(t, { auditor: { transport: 'cli' } });
  const first = await readRunDescriptor(free.run);
  await endLaunch(first, (await beginLaunch(first, launch)).key, 'launched');
  await forkRun(free.run, free.out);
  assert.match((await beginLaunch(await readRunDescriptor(free.out), launch)).key, /:audit:auditor:2$/);
});

test('the fork refuses a run that does not qualify, and an --out that overlaps or is in use', async (t) => {
  const s = await fullRun(t);
  const edit = async (change) => {
    const file = path.join(s.run, 'run.json');
    const value = JSON.parse(await readFile(file, 'utf8'));
    change(value);
    await writeFile(file, JSON.stringify(value));
  };
  const clean = await readFile(path.join(s.run, 'run.json'), 'utf8');
  const refused = async (message, out = s.out, options = undefined) => {
    await assert.rejects(forkRun(s.run, out, options), message);
    assert.deepEqual(await readdir(s.base).then((n) => n.filter((x) => x.startsWith('run-shadow'))), []);
  };
  for (const [change, message] of [
    [(d) => { d.flags.mode = 'none'; }, /ran in mode none/],
    [(d) => { d.flags.falsification = true; }, /had a falsification pass/],
    [(d) => { d.fingerprint = null; }, /recorded no snapshot/],
  ]) {
    await edit(change);
    await refused(message);
    await writeFile(path.join(s.run, 'run.json'), clean);
  }
  for (const [name, message] of [['verification-F1.md', /had a falsification pass/], ['drift-accepted.json', /accepted a target drift/]]) {
    await writeFile(path.join(s.run, 'phase3', name), '{}');
    await refused(message);
    await rm(path.join(s.run, 'phase3', name));
  }
  await writeFile(path.join(s.run, 'manifest.json'), '{"status":"running"}');
  await refused(/is not a finished review/);
  await writeFile(path.join(s.run, 'manifest.json'), '{"status":"completed"}');
  await writeFile(path.join(s.target, 'app.js'), 'changed\n');
  await refused(/changed since the review/);
  await writeFile(path.join(s.target, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
  await edit((d) => { d.targetDir = path.join(s.base, 'gone'); });
  await refused(/no longer exists/);
  await writeFile(path.join(s.run, 'run.json'), clean);
  const original = path.join(s.run, 'phase1', 'original', 'A-findings.md');
  const text = await readFile(original, 'utf8');
  await writeFile(original, `${text}- see ${path.join(s.run, 'phase3', 'findings.json')}\n`);
  await refused(/names the run folder/);
  await writeFile(original, text);
  await refused(/overlaps/, path.join(s.run, 'fork'));
  await refused(/overlaps/, path.join(s.target, 'fork'));
  await refused(/inside the SkillArray repository/, path.join(s.base, 'repo', 'fork'), { repoRoot: path.join(s.base, 'repo') });
  await mkdir(`${s.out}-audit-input`);
  await writeFile(path.join(`${s.out}-audit-input`, 'old.md'), 'old');
  await assert.rejects(forkRun(s.run, s.out), /-audit-input is not empty/);
  await rm(`${s.out}-audit-input`, { recursive: true });
  await rm(path.join(s.run, 'phase3-private'), { recursive: true });
  await refused(/no phase3-private/);
});

test('--check passes when the two audit inputs differ only by the exchange text, and names any other difference', async (t) => {
  const s = await fullRun(t);
  await forkRun(s.run, s.out);
  await assert.rejects(main(['--check', s.out]), /run audit --prepare on the fork first/);
  assert.equal((await reviewStep(s.base, s.out, 'audit', '--prepare')).code, 0);
  assert.match(await main(['--check', s.out]), /differ only by the exchange text/);
  const dir = `${s.out}-audit-input`;
  const name = 'Y-findings.md';
  const text = await readFile(path.join(dir, name), 'utf8');
  await writeFile(path.join(dir, name), `${text}\nextra line\n`);
  await assert.rejects(main(['--check', s.out]), (err) => err.message.includes(name));
  await writeFile(path.join(dir, name), text);
  // Every staged file must be in both folders; what audit --finish adds is not compared.
  await writeFile(path.join(dir, 'findings.audit.json'), '{}');
  assert.match(await main(['--check', s.out]), /differ only by the exchange text/);
  for (const folder of [dir, `${s.run}-audit-input`]) {
    const file = path.join(folder, 'review-protocol.md');
    const kept = await readFile(file, 'utf8');
    await rm(file);
    await assert.rejects(main(['--check', s.out]), /review-protocol\.md is missing/);
    await writeFile(file, kept);
  }
});

test('the fork refuses a source with a redaction after the exchange', async (t) => {
  const s = await fullRun(t);
  const refused = async (message) => {
    for (const extra of [[], ['--repeat']]) await assert.rejects(main(['--from', s.run, '--out', s.out, ...extra]), message);
    assert.deepEqual(await readdir(s.base).then((n) => n.filter((x) => x.startsWith('run-shadow'))), []);
  };
  await mkdir(path.join(s.run, 'phase3', 'redact-B'));
  await refused(/redaction round \(phase3\/redact-B\)/);
  await rm(path.join(s.run, 'phase3', 'redact-B'), { recursive: true });
  // A native seat's redaction leaves no folder: the claim block no longer matches the pre-exchange copy.
  const file = path.join(s.run, 'phase1', 'A-findings.md');
  const current = await readFile(file, 'utf8');
  await writeFile(file, current.replace('app.js:1 ran it', '[redacted: name, line 1]'));
  await refused(/A-findings\.md was changed after the exchange/);
  await writeFile(file, current);
  await forkRun(s.run, s.out);
});

test('--repeat keeps the mode and the exchange text, checks byte for byte, and is not imported', async (t) => {
  const s = await fullRun(t);
  const source = await snapshot(s.run);
  const text = await main(['--from', s.run, '--out', s.out, '--repeat']);
  assert.match(text, /must be byte-identical/);
  assert.doesNotMatch(text, /evolution\.mjs import/);
  const desc = await readRunDescriptor(s.out);
  assert.deepEqual([desc.flags.mode, desc.flags.exchangeSource, desc.auditor.outputDir], ['adversarial', undefined, `${s.out}-audit-input`]);
  const fork = await snapshot(s.out);
  for (const file of ['phase1/A-findings.md', 'phase1/B-findings.md', 'phase1/original/A-findings.md', 'phase2/A-rebuttals-raw.md']) assert.equal(fork[file], source[file], file);
  assert.deepEqual(Object.keys(fork).filter((f) => /native-agents|manifest\.json|report\.md|^phase3\//.test(f)), []);
  assert.equal(JSON.parse(fork['shadow-source.json']).kind, 'repeat');

  const prep = await reviewStep(s.base, s.out, 'audit', '--prepare');
  assert.equal(prep.code, 0, prep.out);
  const dir = `${s.out}-audit-input`;
  for (const name of STAGED) assert.equal(await readFile(path.join(dir, name), 'utf8'), await readFile(path.join(`${s.run}-audit-input`, name), 'utf8'), name);
  assert.match(await main(['--check', s.out]), /byte-identical/);
  const finish = await reviewStep(s.base, s.out, 'audit', '--finish', '--redispatch');
  assert.equal(finish.code, 0, finish.out);
  const file = path.join(dir, 'X-findings.md');
  const staged = await readFile(file, 'utf8');
  await writeFile(file, `${staged}\n`);
  await assert.rejects(main(['--check', s.out]), /X-findings\.md is not byte-identical/);

  const exp = path.join(s.base, 'exp');
  await assert.rejects(importRuns([s.out], exp), /repeat fork/);
  assert.deepEqual(await snapshot(s.run), source, 'the source run is only read');
  // With a source that imports on its own, the repeat listed after it is still refused and nothing is written.
  await writeFile(path.join(s.run, 'phase3', 'findings.json'), JSON.stringify({ findings: ['A1', 'A2', 'B1'].map((id, i) => ({ id: `F${i + 1}`, origins: [id], final_state: 'settled-agree' })) }));
  await writeFile(path.join(s.run, 'manifest.json'), '{"mode":"adversarial","status":"completed"}');
  await assert.rejects(importRuns([s.run, s.out], exp), /repeat fork/);
  await assert.rejects(readdir(exp), { code: 'ENOENT' });

  // The repeat's auditor reads the current files, so a run-folder path in the exchange text is refused.
  const current = path.join(s.run, 'phase1', 'A-findings.md');
  await writeFile(current, `${source['phase1/A-findings.md']}- see ${path.join(s.run, 'phase3', 'findings.json')}\n`);
  await assert.rejects(forkRun(s.run, path.join(s.base, 'other'), { repeat: true }), /names the run folder/);
});

test('import pairs the full run with its fork', async (t) => {
  const s = await fullRun(t);
  await forkRun(s.run, s.out);
  assert.equal(JSON.parse(await readFile(path.join(s.out, 'shadow-source.json'), 'utf8')).kind, 'lite');
  const findings = (state) => JSON.stringify({ findings: ['A1', 'A2', 'B1'].map((id, i) => ({ id: `F${i + 1}`, origins: [id], final_state: state })) });
  for (const [dir, mode, state] of [[s.run, 'adversarial', 'settled-refuted'], [s.out, 'none', 'unresolved-high-stakes']]) {
    await mkdir(path.join(dir, 'phase3'), { recursive: true });
    await writeFile(path.join(dir, 'phase3', 'findings.json'), findings(state));
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ mode, status: 'completed' }));
  }
  const exp = path.join(s.base, 'exp');
  await importRuns([s.run, s.out], exp);
  const plan = JSON.parse(await readFile(path.join(exp, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.cases.map((c) => [c.case_id, c.source_run, c.lite_run]), [['run', s.run, s.out]]);
  const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
  assert.equal((await json(path.join(s.out, 'shadow-source.json'))).phase1_digest, (await json(path.join(exp, 'cases', 'run', 'trial-1', 'phase1.json'))).target_digest);
  // A HIGH finding refuted in the full run and unresolved in lite is a difference and also a downgrade.
  const d = (await buildReport(exp)).aggregate.decision_differences;
  assert.deepEqual([d.rows.length, d.downgrades], [3, 3]);
});
