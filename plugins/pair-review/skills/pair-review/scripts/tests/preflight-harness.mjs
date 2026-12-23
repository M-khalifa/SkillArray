// Shared fixtures for the Preflight flow tests: a run folder, a plan record and fake dispatchers (no model is ever run).
import './isolated-codex-home.mjs';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeRunDescriptor } from '../run-descriptor.mjs';
import { run as runInProcess } from '../review-run.mjs';
import { runStep as exchangeStep } from '../exchange.mjs';
import { runStep as relabelStep } from '../blind-relabel.mjs';
import { evaluateSupport } from '../host-support.mjs';
import { createPlanRecord, setWriter } from '../plan-record.mjs';
import { digestInputs } from '../preflight-stage.mjs';
import { loadPolicy, obligationsFor } from '../preflight-policy.mjs';
import { ISOLATION_TESTS, POSITIVE_CHECKS, RECORD_FORMAT } from '../qualification-record.mjs';

export async function tmp(t, prefix = 'preflight flow ') {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function writeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
}

export async function listTree(root, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await listTree(root, rel));
    else out.push(rel);
  }
  return out.sort();
}

export const INPUTS = {
  'plan/plan.md': '# Plan\nstep 1\n',
  'basis/basis.md': '# Basis\napproved\n',
  'ticket/ticket.md': 'ticket\n',
  'requirements/req.md': 'req\n',
  'evidence/ev-1.md': 'evidence one\n',
};

export const sha = (text) => createHash('sha256').update(text).digest('hex');

export const SEAT_CLI_VERSION = '9.9.9';

/** A whole qualification record with real transcript files under dir; over replaces fields of the record. */
export async function qualRecord(dir, runtime, over = {}) {
  const transcriptsDir = path.join(dir, `transcripts-${runtime}`);
  await fs.mkdir(transcriptsDir, { recursive: true });
  const positive = POSITIVE_CHECKS[runtime];
  const transcripts = {};
  for (const id of [...ISOLATION_TESTS, positive]) {
    const text = `transcript of ${id}\n`;
    await fs.writeFile(path.join(transcriptsDir, `${id}.txt`), text);
    transcripts[id] = sha(text);
  }
  return {
    recordFormat: RECORD_FORMAT, skill: 'cross-review', runtime, os: process.platform, cliVersion: SEAT_CLI_VERSION,
    attempts: Object.fromEntries(ISOLATION_TESTS.map((x) => [x, 'seat'])),
    tests: Object.fromEntries(ISOLATION_TESTS.map((x) => [x, 'pass'])), positives: { [positive]: 'pass' }, transcripts, transcriptsDir, ...over,
  };
}

export const OBLIGATIONS = '## Obligations\n- O1: the basis is approved | source: basis/basis.md:2 | "approved"\n- O2: step 1 exists | source: plan/plan.md:2 | "step 1"\n';

const DEFAULT_STATES = '- scope: SATISFIED - basis/basis.md:2';

export function passOne(role, { obligations = OBLIGATIONS, extra = '', states = DEFAULT_STATES } = {}) {
  return `${obligations}\n## Reconciliation\n| Direction | From | To | Explanation |\n|---|---|---|---|\n| source->plan | O1 | S1 | |\n| source->plan | O2 | S1 | |\n| plan->source | S1 | O2 | |\n\n## Obligation states\n${states}\n\n# findings from ${role}\n${extra}\n## No findings\n\nBlocked: none\n`;
}

// What a seat can do: one state line per policy id the brief lists; with no list it can only name its own obligations (as a real seat did).
export function statesFromBrief(briefText) {
  const ids = /Policy obligation ids[^:\n]*:\s*([^\n]+?)\.?\s*$/m.exec(briefText)?.[1]?.split(/,\s*/).filter(Boolean) ?? ['O1', 'O2'];
  return ids.map((id) => `- ${id}: SATISFIED - basis/basis.md:2`).join('\n');
}

export const GOOD_STAGE1 = '# Stage 1\n\n## Missing obligations\nNone.\n\n## Narrowed requirements\nNone.\n\n## Unmapped requirements\nNone.\n\n## Unjustified exclusions\nNone.\n\n## Missing recovery steps\n- S1-1: no rollback step | source: plan/plan.md:2\n\n## Material evidence gaps\nNone.\n\n## Unexamined areas\nNone.\n';

export const CHANGE_OBLIGATIONS = obligationsFor({ planType: 'change', effects: [] }, loadPolicy()).map((o) => o.id);
export const CHANGE_INVENTORY = { obligations: CHANGE_OBLIGATIONS, claims: [], gaps: [], stage1: ['S1-1'] };

export const goodStage2 = (hash, over = {}) => ({
  version: 1, stage1Sha256: hash,
  obligationStates: CHANGE_OBLIGATIONS.map((id) => ({ id, state: id === 'scope' ? 'MISSING' : 'SATISFIED' })),
  claims: [], gaps: [],
  findings: [],
  candidates: [{ id: 'C1', summary: 'no rollback step', material: true, status: 'open', stage1: ['S1-1'] }, { id: 'C2', summary: 'typo', material: false, status: 'open' }],
  ...over,
});

const actor = (root, role, extra = {}) => ({ role, provider: 'anthropic', runtime: 'claude', model: 'opus', effort: null, transport: 'cli', sessionId: null, outputDir: path.join(root, 'phase1', `seat-${role}`), resultPath: null, worktreePath: null, ...extra });

// ctl: seatText {A,B}, stage1Text, stage2 (hash => doc | string), sameSession, resolved {A,B}
function fakeSteps(calls, ctl) {
  return (name, argv) => {
    calls.push({ script: name, argv });
    const get = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };
    if (name === 'build-brief.mjs') {
      fsSync.mkdirSync(path.dirname(get('--out')), { recursive: true });
      fsSync.writeFileSync(get('--out'), `brief\n${ctl.briefExtra ?? ''}`);
    } else if (name === 'blind-relabel.mjs') {
      if (argv[0] === 'flip') fsSync.writeFileSync(get('--out'), '{"A":"X","B":"Y"}\n');
    } else if (/dispatch\.mjs$/.test(name) && argv[0] !== '--wait') {
      if (name === 'claude-dispatch.mjs' && get('--worktree') !== null && !fsSync.existsSync(path.join(get('--cd'), '.git'))) throw new Error('--worktree requires a git target');
      const brief = get('--brief');
      const briefText = fsSync.readFileSync(brief, 'utf8');
      const dir = path.dirname(brief);
      const result = { status: 'completed', modelResolved: null };
      const auditor = /^PREFLIGHT AUDITOR STAGE (\d)/.exec(briefText);
      if (auditor) {
        ctl.onAuditorCall?.(Number(auditor[1]));
        const outMatch = /(?:Markdown|JSON) file to (.+?)\. Use your final answer/.exec(briefText) ?? /It is saved to (.+?) for you/.exec(briefText);
        const outFile = outMatch[1];
        fsSync.mkdirSync(path.dirname(outFile), { recursive: true });
        if (auditor[1] === '1') fsSync.writeFileSync(outFile, ctl.stage1Text ?? GOOD_STAGE1);
        else {
          const hash = /Stage 1 sha256: (\w+)/.exec(briefText)[1];
          ctl.stage2Calls = (ctl.stage2Calls ?? 0) + 1;
          const made = typeof ctl.stage2 === 'function' ? ctl.stage2(hash, ctl.stage2Calls, briefText) : goodStage2(hash);
          fsSync.writeFileSync(outFile, typeof made === 'string' ? made : JSON.stringify(made));
        }
        result.sessionId = ctl.sameSession ? 'aud-one' : `aud-s${auditor[1]}-${ctl.stage2Calls ?? 0}`;
        result.modelResolved = ctl.auditorResolved?.[auditor[1] === '1' ? 's1' : `s2-${ctl.stage2Calls}`] ?? null;
        Object.assign(result, ctl.auditorResult?.(Number(auditor[1])));
      } else {
        const role = /seat-B|[\\/]B$/.test(dir) || name.startsWith('codex') ? 'B' : 'A';
        ctl.seatCalls = { ...ctl.seatCalls, [role]: (ctl.seatCalls?.[role] ?? 0) + 1 };
        const given = ctl.seatText?.[role];
        const text = typeof given === 'function' ? given(ctl.seatCalls[role], briefText) : given ?? passOne(role, { states: statesFromBrief(briefText) });
        const out = get('--final-message-out') ?? path.join(get('--out-dir'), /delta-brief/.test(brief) ? `${role}-rebuttals-raw.md` : `${role}-findings.md`);
        fsSync.mkdirSync(path.dirname(out), { recursive: true });
        fsSync.writeFileSync(out, text);
        result.sessionId = `sess-${role}`;
        if (ctl.worktrees?.[role]) result.worktreePath = ctl.worktrees[role];
        result.cliVersion = ctl.cliVersion && role in ctl.cliVersion ? ctl.cliVersion[role] : SEAT_CLI_VERSION;
        result.modelResolved = ctl.resolved?.[role] ?? null;
      }
      fsSync.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ touchedFiles: [], ...result }));
    }
    return { status: 0, stdout: '', stderr: '' };
  };
}

// The exchange and the blinding scan run for real; the seat dispatchers, the brief builder and the auditor stay fake.
function mixedSteps(fake) {
  return async (name, argv) => {
    const real = name === 'exchange.mjs' ? exchangeStep : name === 'blind-relabel.mjs' ? relabelStep : null;
    if (real === null) return fake(name, argv);
    const r = await real(argv);
    return { status: r.code, stdout: r.stdout, stderr: r.stderr };
  };
}

const PACKET = (planId, inputs) => `# Preflight packet\n\nReview type: preflight\nPlan type: change\nPlan id: ${planId}\nInputs: ${inputs}\n\n## Plan\nbody\n`;

export async function preflightRun(t, { skill = 'cross-review', writer = { kind: 'ai', models: [{ model: 'haiku', provider: 'anthropic' }] }, auditor = {}, auditorTransport = 'cli', files = {}, realSteps = false } = {}) {
  const base = await tmp(t);
  const run = path.join(base, 'run');
  const inputs = path.join(base, 'inputs');
  const target = path.join(base, 'target');
  const plans = path.join(base, 'config', 'preflight', 'plans');
  await fs.mkdir(run);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'file.txt'), 'content\n');
  await writeTree(inputs, { ...INPUTS, ...files });
  const rec = await createPlanRecord({ digests: await digestInputs(inputs), dir: plans });
  await setWriter(rec.planId, writer, { dir: plans });
  await fs.writeFile(path.join(run, 'task-packet.md'), PACKET(rec.planId, inputs));
  const desc = {
    skill, skillDir: path.join(base, skill), targetDir: target, host: 'claude-code', flags: { falsification: false, mode: 'adversarial' }, fingerprint: null,
    seatA: actor(run, 'A'),
    seatB: actor(run, 'B', skill === 'pair-review' ? { model: 'sonnet' } : { provider: 'openai', runtime: 'codex', model: 'gpt-6.2-sol' }),
    auditor: actor(run, 'auditor', { outputDir: `${run}-audit-input`, model: skill === 'pair-review' ? 'fable' : 'sonnet', transport: auditorTransport, ...auditor }),
    verifiers: [],
  };
  desc.support = evaluateSupport(desc).map(({ role, runtime, transport, status }) => ({ role, runtime, transport, ...(status === 'probe' ? { status: 'trial', probe: { ok: true } } : { status }) }));
  await writeRunDescriptor(run, desc);
  const calls = [];
  const ctl = {};
  const rr = async (...args) => {
    let out = '';
    let err = '';
    const io = { stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, steps: realSteps ? mixedSteps(fakeSteps(calls, ctl)) : fakeSteps(calls, ctl), skill, plansDir: plans };
    const code = await runInProcess(args, io);
    return { code, out, err, lines: out.trim().split('\n') };
  };
  const flag = (call, name) => call.argv[call.argv.indexOf(name) + 1];
  const json = async (rel) => JSON.parse(await fs.readFile(path.join(run, rel), 'utf8'));
  return { base, run, inputs, plans, rec, desc, calls, ctl, rr, flag, json, auditInput: `${run}-audit-input`, auditDispatch: `${run}-audit-dispatch` };
}

// The record exchange finish writes; a Preflight audit needs it (audit --prepare refuses a run whose exchange never finished).
export async function writeExchange(s, over = {}) {
  await fs.mkdir(path.join(s.run, 'phase2'), { recursive: true });
  await fs.writeFile(path.join(s.run, 'phase2', 'exchange-result.json'), JSON.stringify({ appended: ['A', 'B'], incomplete: [], no_peer_claims: [], ...over }));
}

// Phase 1 start and wait with fake seats; the run is then ready for the exchange record (writeExchange) and audit --prepare.
export async function throughPhase1(s) {
  const a = await s.rr('phase1', '--run-dir', s.run, '--start');
  const b = await s.rr('phase1', '--run-dir', s.run, '--wait');
  return { a, b };
}
