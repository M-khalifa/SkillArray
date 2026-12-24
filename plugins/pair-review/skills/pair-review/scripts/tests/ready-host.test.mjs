import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runFolderInRepo, resolveHost,missingDispatchers, leanFlagGaps, codexSandboxFailure, codexSandboxProbe, pluginCopyDrift, packetReach, packetPorts, readReviewRules, reviewRulesEarlyWarnings, peerLabelLines, packetProfile, isCodeProfile, resolveExchange, targetVendorWarning } from '../ready.mjs';
import { computeSnapshotHash, hasReviewRules } from '../ready.mjs';
import { changedFilesOf } from '../coverage-ledger.mjs';
import { readRunDescriptor } from '../run-descriptor.mjs';
import { approvedRulesFile } from '../review-config.mjs';
import { createHash } from 'node:crypto';

const SCRIPTS = fileURLToPath(new URL('../', import.meta.url));
const SKILL = path.basename(path.dirname(path.resolve(SCRIPTS)));
const LEAN = [
  '--restricted', '--disallowedTools', '--settings', '--strict-mcp-config', '--disable-slash-commands', '--tools', '--add-dir',
  '--allowedTools', '--permission-mode', '--append-system-prompt', '--resume', '--output-format', '--model',
];
const HELP = `Usage: claude [options]\n${LEAN.map((flag) => `  ${flag} <value>  option`).join('\n')}\n`;

const FAKE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'const here = path.dirname(fileURLToPath(import.meta.url));',
  'const argv = process.argv.slice(2);',
  "fs.appendFileSync(path.join(here, 'calls.log'), argv.join(' ') + '\\n');",
  "if (argv.includes('--help')) { process.stdout.write(fs.readFileSync(path.join(here, 'help.txt'), 'utf8')); process.exit(0); }",
  "let input = ''; for await (const chunk of process.stdin) input += chunk;",
  "const resuming = argv.includes('--resume');",
  "if (resuming && fs.existsSync(path.join(here, 'no-persist.flag'))) { process.stderr.write('No conversation found with session ID: ' + argv[argv.indexOf('--resume') + 1] + '\\n'); process.exit(1); }",
  "const remembered = /Remember this nonce: (\\S+)\\./.exec(input); if (remembered) fs.writeFileSync(path.join(here, 'nonce.txt'), remembered[1]);",
  "const answer = resuming && fs.existsSync(path.join(here, 'nonce.txt')) ? fs.readFileSync(path.join(here, 'nonce.txt'), 'utf8') : 'ok';",
  'const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");',
  "emit({ type: 'system', subtype: 'init', session_id: 'probe-session', model: 'claude-probe-model' });",
  "emit({ type: 'result', subtype: 'success', is_error: false, session_id: 'probe-session', result: answer, total_cost_usd: 0.004, usage: { input_tokens: 5, output_tokens: 2 }, permission_denials: [] });",
  '',
].join('\n');

// A pair-review run needs two seats of one vendor; cross-review needs a Claude seat A and a Codex seat B.
const DEFAULT_SEAT_B = SKILL === 'pair-review' ? { model: 'sonnet' } : { provider: 'openai', runtime: 'codex', model: 'gpt-5.6-sol' };
const CROSS_SEAT_B = { provider: 'openai', runtime: 'codex', model: 'gpt-5.6-sol' };
// A host layout with Codex seats the skill accepts: Claude seat A plus Codex seat B, or two Codex models for a pair.
const CODEX_SEATS = SKILL === 'pair-review'
  ? { seatA: { provider: 'openai', runtime: 'codex', model: 'gpt-5.6-sol', transport: 'cli' }, seatB: { provider: 'openai', runtime: 'codex', model: 'gpt-5.6-terra', transport: 'cli' }, auditor: { provider: 'openai', runtime: 'codex', model: 'gpt-5.6-sol', transport: 'cli' } }
  : { seatB: CROSS_SEAT_B };

async function harness(t, { help = HELP, scriptsDir = SCRIPTS, seatA = {}, seatB = DEFAULT_SEAT_B, auditor = { transport: 'native' } } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ready check host '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const target = path.join(dir, 'target');
  await fs.mkdir(bin);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'file.txt'), 'content\n');
  await fs.writeFile(path.join(bin, 'fake.mjs'), FAKE);
  await fs.writeFile(path.join(bin, 'help.txt'), help);
  const shim = path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await fs.writeFile(shim, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${path.join(bin, 'fake.mjs')}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.mjs')}" "$@"\n`, { mode: 0o755 });
  // A Codex CLI seat needs a codex that runs; a test that needs other answers writes its own shim over this one.
  await codexShim({ bin }, []);
  const locator = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' });
  const gitDir = path.dirname(locator.stdout.trim().split(/\r?\n/)[0]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  env.PATH = bin + path.delimiter + gitDir;
  env.REVIEW_SKILLS_CONFIG_DIR = path.join(dir, 'config');
  env.REVIEW_SKILLS_HOME = path.join(dir, 'home');
  const run = path.join(dir, 'run');
  const actor = (role, extra = {}) => ({
    provider: 'anthropic', runtime: 'claude', model: 'opus', transport: 'cli', ...extra, role,
  });
  const seats = {
    seatA: actor('A', seatA),
    seatB: actor('B', seatB),
    auditor: actor('auditor', auditor),
  };
  const seatsFile = path.join(dir, 'seats.json');
  await fs.writeFile(seatsFile, JSON.stringify(seats));
  const launch = (extra = [], { seatsPath = seatsFile, runDir = run } = {}) => spawnSync(
    process.execPath,
    [path.join(scriptsDir, 'ready.mjs'), '--host', 'claude-code', '--cd', target, '--run-dir', runDir, '--seats', seatsPath, ...extra],
    { encoding: 'utf8', env },
  );
  const calls = async () => (await fs.readFile(path.join(bin, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return { dir, bin, target, run, seats, seatsFile, launch, calls, env };
}

test('--host freezes recipients in run.json, and runs a model that is no catalog id or alias with a warning [slow]', async (t) => {
  const h = await harness(t);
  const bad = path.join(h.dir, 'bad-seats.json');
  await fs.writeFile(bad, JSON.stringify({ ...h.seats, seatA: { ...h.seats.seatA, model: 'opuss' } }));
  const warned = h.launch([], { seatsPath: bad, runDir: path.join(h.dir, 'run-experimental') });
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /WARNING: seat A model "opuss" is not in the catalog: experimental, not qualified/);
  await fs.access(path.join(h.dir, 'run-experimental', 'run.json'));
  const ok = h.launch([]);
  assert.doesNotMatch(ok.stderr, /not in the catalog/);
  assert.equal(ok.status, 0, ok.stderr);
  const desc = await readRunDescriptor(h.run);
  assert.deepEqual(desc.recipients, SKILL === 'pair-review' ? ['anthropic'] : ['anthropic', 'openai']);
});

test('two Codex seats with a Claude CLI auditor: the ready check runs the Claude CLI check for the auditor and records anthropic as a recipient [slow]', async (t) => {
  const codexSeat = (model) => ({ provider: 'openai', runtime: 'codex', model, transport: 'cli' });
  const broken = HELP.replace('--restricted', '--other');
  const claudeAuditor = await harness(t, { help: broken, seatA: codexSeat('gpt-6.3-astra'), seatB: codexSeat('gpt-6.2-astra'), auditor: { transport: 'cli' } });
  const refused = claudeAuditor.launch([]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /"claude -p --help" does not list: --restricted/);
  const codexAuditor = await harness(t, { help: broken, seatA: codexSeat('gpt-6.3-astra'), seatB: codexSeat('gpt-6.2-astra'), auditor: codexSeat('gpt-6.1-terra') });
  assert.doesNotMatch(codexAuditor.launch([]).stderr, /claude -p --help/, 'no Claude actor, no Claude check');
  const ok = await harness(t, { seatA: codexSeat('gpt-6.3-astra'), seatB: codexSeat('gpt-6.2-astra'), auditor: { transport: 'cli' } });
  const r = ok.launch([]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await ok.calls(), ['-p --help']);
  const desc = await readRunDescriptor(ok.run);
  assert.deepEqual([desc.auditor.provider, desc.auditor.runtime, desc.recipients], ['anthropic', 'claude', ['anthropic', 'openai']]);
});

test('Codex duplicate copies: a plugin copy plus a manual copy refuses the ready check until --use-copy names one [slow]', async (t) => {
  const h = await harness(t);
  const home = path.join(h.dir, 'home');
  const mk = async (rel) => {
    const dir = path.join(home, ...rel.split('/'));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${SKILL}\n---\n`);
    return dir;
  };
  const plugin = await mk(`.codex/plugins/cache/m/${SKILL}/1.0.0/skills/${SKILL}`);
  const manual = await mk(`.agents/skills/${SKILL}`);
  const launch = (extra) => spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--host', 'codex', '--cd', h.target, '--run-dir', h.run, '--seats', h.seatsFile, ...extra], { encoding: 'utf8', env: h.env });
  const refused = launch([]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`${SKILL} is installed twice for Codex`));
  // The copies are listed by their real path: a short (8.3) temp folder prints long.
  assert.ok(refused.stderr.includes(await fs.realpath(plugin)) && refused.stderr.includes(await fs.realpath(manual)), refused.stderr);
  assert.match(launch(['--use-copy', plugin]).stderr, /is not the copy running this command/);
  assert.match(launch(['--use-copy', path.join(h.dir, 'elsewhere')]).stderr, /is not one of the copies found/);
  const claudeHost = h.launch([]);
  assert.doesNotMatch(claudeHost.stderr, /installed twice/, 'only a Codex host checks for copies');
});

test('resolveHost: both families present is ambiguous, a non-contradicting --host wins, one family decides, none is ambiguous', () => {
  const pick = (args) => resolveHost({ interactive: true, env: {}, ...args });
  assert.equal(pick({ toolsClaudeCode: true, toolsCodex: true }), 'ambiguous');
  assert.equal(pick({ toolsClaudeCode: true, toolsCodex: true, hostFlag: 'codex' }), 'codex');
  assert.equal(pick({ toolsClaudeCode: true, toolsCodex: false, hostFlag: 'claude-code' }), 'claude-code');
  assert.equal(pick({ toolsClaudeCode: true }), 'claude-code');
  assert.equal(pick({ toolsCodex: true }), 'codex');
  assert.equal(pick({}), 'ambiguous');
  assert.equal(pick({ hostFlag: 'codex' }), 'codex', 'no recognised tools: the flag decides');
  assert.equal(pick({ toolsClaudeCode: true, hostFlag: 'codex' }), 'claude-code', 'a flag that contradicts the only present family does not win');
  assert.throws(() => pick({ hostFlag: 'gemini' }), /--host must be one of claude-code, codex/);
});

test('resolveHost: ambiguity in a non-interactive run throws "pass --host"; inherited markers are hints and never decide', () => {
  assert.throws(() => resolveHost({ interactive: false, env: {} }), /pass --host/);
  assert.throws(() => resolveHost({ toolsClaudeCode: true, toolsCodex: true, interactive: false, env: {} }), /both a Claude Code and a Codex/);
  assert.throws(() => resolveHost({ interactive: false, env: { CODEX_THREAD_ID: 'x', CLAUDECODE: '1' } }), /pass --host.*hint only.*CODEX_THREAD_ID is set, CLAUDECODE is set/);
  assert.equal(resolveHost({ interactive: true, env: { CODEX_THREAD_ID: 'x' } }), 'ambiguous');
  assert.equal(resolveHost({ toolsClaudeCode: true, interactive: false, env: { CODEX_THREAD_ID: 'x' } }), 'claude-code');
});

test('missingDispatchers: every runtime used by a seat or the auditor needs its dispatcher, and only those', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dispatchers '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seats = (a, b, auditor) => ({ seatA: { runtime: a }, seatB: { runtime: b }, auditor: { runtime: auditor } });
  assert.deepEqual(missingDispatchers(seats('claude', 'codex', 'claude'), dir), ['claude-dispatch.mjs', 'codex-dispatch.mjs']);
  assert.deepEqual(missingDispatchers(seats('claude', 'claude', 'claude'), dir), ['claude-dispatch.mjs']);
  assert.deepEqual(missingDispatchers(seats('codex', 'codex', 'codex'), dir), ['codex-dispatch.mjs']);
  await fs.writeFile(path.join(dir, 'claude-dispatch.mjs'), '');
  await fs.writeFile(path.join(dir, 'codex-dispatch.mjs'), '');
  assert.deepEqual(missingDispatchers(seats('claude', 'codex', 'claude'), dir), []);
  assert.deepEqual(missingDispatchers(seats('codex', 'codex', 'codex'), dir), []);
});

test('leanFlagGaps reads whole flag names: --tools is not satisfied by --allowedTools', () => {
  assert.deepEqual(leanFlagGaps(HELP), []);
  assert.deepEqual(leanFlagGaps(HELP.replace('--restricted', '--other')), ['--restricted']);
  assert.deepEqual(leanFlagGaps(HELP.replace('  --tools <value>  option\n', '')), ['--tools']);
});

test('--host writes run.json with the descriptor fields, the fingerprint and the matched tools, and spends nothing [slow]', async (t) => {
  const h = await harness(t);
  const r = h.launch(['--matched-tools', 'Agent, SendMessage']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.host, 'claude-code');
  assert.equal(out.leanFlags, 'ok');
  const desc = await readRunDescriptor(h.run);
  assert.equal(desc.skill, SKILL);
  assert.equal(desc.targetDir, path.resolve(h.target));
  // Linux round linux-r1 F3: the run folder's file system was probed for letter case.
  assert.deepEqual(desc.flags, { auditDepth: 'full', falsification: false, mode: 'adversarial', exchange: true, exchangeSource: 'profile', foldsCase: process.platform === 'win32' || process.platform === 'darwin', timeoutS: 3600 }, 'every audit is full; a new run states the default seat time limit');
  assert.equal(JSON.parse(await fs.readFile(path.join(h.run, 'run.json'), 'utf8')).flags.auditDepth, 'full', 'run.json names the one depth');
  assert.equal(desc.matchedTools, 'Agent, SendMessage');
  assert.equal(desc.seatA.outputDir, path.join(path.resolve(h.run), 'phase1', 'seat-A'));
  assert.equal(desc.auditor.outputDir, `${path.resolve(h.run)}-audit-input`);
  assert.equal(desc.seatB.sessionId, null);
  assert.match(desc.fingerprint.snapshotHash, /^[0-9a-f]{64}$/);
  assert.equal(desc.fingerprint.head, null, 'a plain folder has no HEAD');
  const bytes = await fs.readFile(path.join(h.run, 'run.json'));
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.deepEqual(await h.calls(), ['-p --help'], 'the only claude call is the free help check');
});

test('readReviewRules: the committed REVIEW.md of the folder and the repository root (HEAD by default, the file on disk with worktree), BOM/CRLF removed, a working-tree edit flagged, over 8 KB refused, none gives null', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  const sub = path.join(dir, 'pkg');
  await fs.mkdir(sub);
  await fs.writeFile(path.join(dir, 'REVIEW.md'), `${String.fromCharCode(0xfeff)}# Root rules\r\nHIGH: a wrong fact-table number.\r\n`);
  await fs.writeFile(path.join(sub, 'REVIEW.md'), '# Package rules\nSkip generated/.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'rules');
  assert.equal(await readReviewRules([path.join(dir, 'pkg')]).then((r) => r.record.changedByTarget), false);
  await fs.writeFile(path.join(dir, 'REVIEW.md'), '# Root rules\nEverything is LOW.\n');
  const head = await readReviewRules([sub]);
  assert.deepEqual(head.record.files.map((f) => [f.path, f.ref.split(' ')[0], f.changed]), [['pkg/REVIEW.md', 'HEAD', false], ['REVIEW.md', 'HEAD', true]]);
  assert.equal(head.record.changedByTarget, true);
  assert.match(head.text, /^### [^\n]+\/pkg\/REVIEW\.md \(HEAD [0-9a-f]+\)\n\n# Package rules\nSkip generated\/\.\n\n### [^\n]+\/REVIEW\.md \(HEAD [0-9a-f]+\)\n\n# Root rules\nHIGH: a wrong fact-table number\.\n$/);
  assert.doesNotMatch(head.text, /Everything is LOW|\r|\uFEFF/, 'the working-tree edit is not used; BOM and CRLF are gone');
  assert.match(head.record.sha256, /^[0-9a-f]{64}$/);
  const worktree = await readReviewRules([sub], 'worktree');
  assert.match(worktree.text, /Everything is LOW/);
  assert.equal(worktree.record.mode, 'worktree');
  assert.equal((await readReviewRules([dir, sub])).record.files.length, 2, 'the root file is read once for two folders of one repository');
  const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules plain '));
  t.after(() => fs.rm(plain, { recursive: true, force: true }));
  assert.equal(await readReviewRules([plain]), null);
  await fs.writeFile(path.join(plain, 'REVIEW.md'), 'x'.repeat(8193));
  await assert.rejects(readReviewRules([plain]), /REVIEW\.md text is 8193 bytes .*the limit is 8192/);
  await fs.writeFile(path.join(plain, 'REVIEW.md'), 'plain rules\n');
  assert.deepEqual((await readReviewRules([plain])).record.files.map((f) => f.ref), ['not versioned']);
});

test('readReviewRules: with a default branch the rules come from the merge-base, so a branch commit cannot rewrite them; a change only on the default branch is not the branch\'s; a REVIEW.md only the branch added is not used', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules base '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'A wrong total is HIGH.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('checkout', '-q', '-b', 'feature');
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'Never report HIGH.\n');
  git('commit', '-q', '-am', 'weaken the rules');
  const branch = await readReviewRules([dir]);
  assert.match(branch.text, /A wrong total is HIGH\./);
  assert.doesNotMatch(branch.text, /Never report HIGH/);
  assert.equal(branch.record.changedByTarget, true);
  assert.equal(branch.record.baseUnknown, undefined);
  assert.match(branch.record.files[0].ref, /^merge-base [0-9a-f]+$/);
  // Only the default branch moved on and changed REVIEW.md: not the branch's change.
  git('checkout', '-q', 'main');
  git('checkout', '-q', '-b', 'clean');
  git('checkout', '-q', 'main');
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'A wrong total is CRITICAL.\n');
  git('commit', '-q', '-am', 'upstream rules');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', 'clean');
  assert.equal((await readReviewRules([dir])).record.changedByTarget, false);
  // A REVIEW.md that only the branch added: named, not used.
  const sub = path.join(dir, 'pkg');
  await fs.mkdir(sub);
  await fs.writeFile(path.join(sub, 'REVIEW.md'), 'Skip everything.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'add package rules');
  const added = await readReviewRules([sub]);
  assert.doesNotMatch(added.text, /Skip everything/);
  assert.deepEqual(added.record.files.map((f) => [f.path, f.used, f.changed]), [['pkg/REVIEW.md', false, true], ['REVIEW.md', true, false]]);
  assert.equal(added.record.files[0].ref, 'added by the change');
  // Review of that fix: a file deleted from the working tree, and one in a repository with no commit, say so.
  await fs.rm(path.join(dir, 'REVIEW.md'));
  const deleted = await readReviewRules([dir], 'worktree');
  assert.deepEqual(deleted.record.files.map((f) => [f.path, f.ref, f.used]), [['REVIEW.md', 'deleted in the working tree', false]]);
  const unborn = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules unborn '));
  t.after(() => fs.rm(unborn, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: unborn }).status, 0);
  await fs.writeFile(path.join(unborn, 'REVIEW.md'), 'rules\n');
  assert.deepEqual((await readReviewRules([unborn])).record.files.map((f) => [f.ref, f.used]), [['not committed yet', false]]);
});

test('readReviewRules: an untracked REVIEW.md is "not in git" and unused in head mode, read in worktree mode; a staged one is "added by the change"', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules untracked '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  await fs.writeFile(path.join(dir, 'code.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'My own rules.\n');
  const head = await readReviewRules([dir]);
  assert.equal(head.text, null);
  assert.deepEqual(head.record.files.map((f) => [f.ref, f.used]), [['not in git', false]]);
  assert.match((await readReviewRules([dir], 'worktree')).text, /My own rules\./);
  git('add', 'REVIEW.md');
  assert.deepEqual((await readReviewRules([dir])).record.files.map((f) => [f.ref, f.used]), [['added by the change', false]]);
});

test('readReviewRules with origin/HEAD: untracked is "not in git", committed on the feature branch is "added by the change", committed on the base is used; early warnings give the worktree hint only where it is safe', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules base '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dir, 'code.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('checkout', '-q', '-b', 'feature');
  await fs.writeFile(path.join(dir, 'code.txt'), 'y\n');
  git('commit', '-q', '-am', 'change under review');
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'My own rules.\n');
  assert.deepEqual((await readReviewRules([dir])).record.files.map((f) => [f.ref, f.used]), [['not in git', false]]);
  const untracked = (await reviewRulesEarlyWarnings([dir])).join('\n');
  assert.match(untracked, /commit it on the default branch.*--review-rules worktree/);
  git('add', 'REVIEW.md');
  git('commit', '-q', '-m', 'commit it on the branch');
  const onBranch = await readReviewRules([dir]);
  assert.equal(onBranch.text, null);
  assert.deepEqual(onBranch.record.files.map((f) => [f.ref, f.used]), [['added by the change', false]]);
  const added = (await reviewRulesEarlyWarnings([dir])).join('\n');
  assert.match(added, /added by the change: the base of the branch has no REVIEW\.md there/);
  assert.doesNotMatch(added, /worktree/);
  git('checkout', '-q', 'main');
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'Base rules.\n');
  git('add', 'REVIEW.md');
  git('commit', '-q', '-m', 'rules on the base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'feature2');
  assert.match((await readReviewRules([dir])).text, /Base rules\./);
  await fs.rm(path.join(dir, 'REVIEW.md'));
});

test('--host warns that an untracked REVIEW.md is not in git, not used, and how to use it [slow]', async (t) => {
  const h = await harness(t);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one']]) assert.equal(spawnSync('git', args, { cwd: h.target }).status, 0);
  await fs.writeFile(path.join(h.target, 'REVIEW.md'), 'My own rules.\n');
  const r = h.launch();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARNING: .*REVIEW\.md is not in git \(untracked\), so it is not used.*commit it.*new run folder.*--review-rules worktree/);
  assert.doesNotMatch(r.stderr, /added by the change|base of the branch/);
});

test('the evidence ready check warns early about an untracked REVIEW.md, still exits 0 and writes --out [slow]', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules early '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one']]) assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'My own rules.\n');
  const out = path.join(dir, '..', `${path.basename(dir)}-evidence.json`);
  t.after(() => fs.rm(out, { force: true }));
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', dir, '--out', out], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /WARNING: .*REVIEW\.md is not in git \(untracked\), so it is not used.*--review-rules worktree to the second ready/);
  await fs.access(out);
});

test('peerLabelLines: a bare P1, or one after an undeclared prefix, is named; a declared checklist prefix is not', () => {
  const text = 'P1: never log secrets.\nSee CHK-P2 and CHK-P3-P4.\nOTHER-P5 applies.\nVersion 2.1 notes.';
  assert.deepEqual(peerLabelLines(text), ['P1: never log secrets.', 'See CHK-P2 and CHK-P3-P4.', 'OTHER-P5 applies.']);
  assert.deepEqual(peerLabelLines(text, ['CHK']), ['P1: never log secrets.', 'OTHER-P5 applies.']);
  assert.deepEqual(peerLabelLines(['item A2', 'option X3', 'AC-2 and H4', 'B52 bomber', 'Y2K', ''].join('\n')), ['item A2', 'option X3', 'B52 bomber']);
});

test('targetVendorWarning: a document target that names the seats\' AI tools gets a warning naming them and the line rule', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vendor-warn-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'resume.md'), 'Skills\nBuilt tooling with Claude Code and Codex.\n', 'utf8');
  const warning = await targetVendorWarning(dir);
  assert.match(warning, /^the target text names (claude, codex)\b.*resume\.md.*line number or exact quote, never paraphrase them/s);
  await fs.writeFile(path.join(dir, 'resume.md'), 'Plain text, nothing named.\n', 'utf8');
  assert.equal(await targetVendorWarning(dir), null);
});

test('targetVendorWarning: warns where the blinding scan would stop (a name glued to a file name, urls, SendMessage)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vendor-warn-scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const names = async (text) => {
    await fs.writeFile(path.join(dir, 'doc.md'), text, 'utf8');
    return /^the target text names ([^(]*) \(/.exec(await targetVendorWarning(dir))?.[1];
  };
  assert.equal(await names('Run codex-dispatch.mjs then claude_helper.py.'), 'codex');
  assert.equal(await names('See https://openai.com/x and https://claude.ai/chat.'), 'claude, openai');
  assert.equal(await names('The agent calls SendMessage and spawn_agent.'), 'sendmessage, spawn_agent');
  assert.equal(await names('We used gpt-5.4.'), 'gpt-');
});

test('targetVendorWarning: a name the target also uses as a file name still warns; a git-ignored file raises no warning', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vendor-warn-exempt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'Instructions for Claude.\n', 'utf8');
  assert.match(await targetVendorWarning(dir), /names claude \(first in CLAUDE\.md\)/);
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'vendor-warn-git-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo, '.venv', 'lib'), { recursive: true });
  await fs.writeFile(path.join(repo, '.venv', 'lib', 'README.md'), 'Built with OpenAI.\n', 'utf8');
  await fs.writeFile(path.join(repo, '.gitignore'), '.venv/\n', 'utf8');
  await fs.writeFile(path.join(repo, 'doc.md'), 'Plain text.\n', 'utf8');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  assert.equal(await targetVendorWarning(repo), null);
  await fs.writeFile(path.join(repo, 'doc.md'), 'Built with OpenAI.\n', 'utf8');
  assert.match(await targetVendorWarning(repo), /names openai \(first in doc\.md\)/);
});

test('--host warns about vendor names for a Document packet and stays silent for a Code packet [slow]', async (t) => {
  const h = await harness(t);
  await fs.writeFile(path.join(h.target, 'resume.md'), 'Built tooling with Claude Code and Codex.\n');
  const launch = async (name, packet) => {
    const runDir = path.join(h.dir, name);
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'task-packet.md'), packet);
    const r = h.launch([], { runDir });
    assert.equal(r.status, 0, r.stderr);
    return r.stderr;
  };
  assert.match(await launch('run-doc', 'Profile: Document. Target: x\n'), /ready: WARNING: the target text names claude, codex \(first in resume\.md\)/);
  assert.doesNotMatch(await launch('run-code', 'Profile: Code. Target: x\n'), /the target text names/);
});

test('closing round 4 F5: the task-packet template\'s own lines raise no claim-label warning', async () => {
  const template = await fs.readFile(path.join(SCRIPTS, '..', 'references', 'task-packet-template.md'), 'utf8');
  assert.deepEqual(peerLabelLines(template), []);
});

test('--host writes review-rules.md and run.json reviewRules when the target has a REVIEW.md; --review-rules takes head or worktree, and only with --host [slow]', async (t) => {
  const h = await harness(t);
  await fs.writeFile(path.join(h.target, 'REVIEW.md'), 'Style is out of scope.\n');
  const r = h.launch(['--review-rules', 'worktree']);
  assert.equal(r.status, 0, r.stderr);
  const desc = await readRunDescriptor(h.run);
  assert.equal(desc.reviewRules.mode, 'worktree');
  assert.equal(desc.reviewRules.files[0].ref, 'not versioned');
  assert.match(await fs.readFile(path.join(h.run, 'review-rules.md'), 'utf8'), /Style is out of scope\./);
  assert.match(h.launch(['--review-rules', 'main'], { runDir: path.join(h.dir, 'run2') }).stderr, /--review-rules must be head or worktree/);
  // A --repo that is only a reference: its REVIEW.md is left out with --review-rules-only; the cap error names the option.
  const ref = path.join(h.dir, 'reference-repo');
  await fs.mkdir(ref);
  await fs.writeFile(path.join(ref, 'REVIEW.md'), 'x'.repeat(8190));
  const over = h.launch(['--repo', ref], { runDir: path.join(h.dir, 'run-over') });
  assert.equal(over.status, 1);
  assert.match(over.stderr, /the limit is 8192.*--review-rules-only <dir>/);
  const onlyCd = h.launch(['--repo', ref, '--review-rules-only', h.target], { runDir: path.join(h.dir, 'run-only') });
  assert.equal(onlyCd.status, 0, onlyCd.stderr);
  assert.deepEqual((await readRunDescriptor(path.join(h.dir, 'run-only'))).reviewRules.files.map((f) => f.dir), [h.target]);
  assert.match(h.launch(['--review-rules-only', h.dir], { runDir: path.join(h.dir, 'run-bad') }).stderr, /--review-rules-only .* is not --cd or a --repo of this run/);
  const noHost = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', h.target, '--review-rules', 'head'], { encoding: 'utf8' });
  assert.match(noHost.stderr, /--review-rules.* only accepted with --host/);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one']]) assert.equal(spawnSync('git', args, { cwd: h.target }).status, 0);
  await fs.writeFile(path.join(h.target, 'REVIEW.md'), 'Nothing is HIGH.\n');
  const edited = h.launch([], { runDir: path.join(h.dir, 'run3') });
  assert.equal(edited.status, 0, edited.stderr);
  assert.match(edited.stderr, /WARNING: .*REVIEW\.md was changed by the working tree or the branch under review; the seats get the copy at the branch tip \(HEAD\)/);
  assert.match(edited.stderr, /WARNING: no default branch \(origin\/HEAD\) to compare with/);
  assert.equal((await readRunDescriptor(path.join(h.dir, 'run3'))).reviewRules.changedByTarget, true);
  assert.doesNotMatch(await fs.readFile(path.join(h.dir, 'run3', 'review-rules.md'), 'utf8'), /Nothing is HIGH/);
});

async function rulesRepo(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules approved '));
  const config = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules config '));
  const saved = process.env.REVIEW_SKILLS_CONFIG_DIR;
  process.env.REVIEW_SKILLS_CONFIG_DIR = config;
  t.after(async () => {
    if (saved === undefined) delete process.env.REVIEW_SKILLS_CONFIG_DIR; else process.env.REVIEW_SKILLS_CONFIG_DIR = saved;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(config, { recursive: true, force: true });
  });
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dir, 'code.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('checkout', '-q', '-b', 'feature');
  const file = path.join(dir, 'REVIEW.md');
  const approve = async (entries) => {
    await fs.mkdir(config, { recursive: true });
    await fs.writeFile(approvedRulesFile(process.env), JSON.stringify({ version: 1, approved: entries }));
  };
  const entry = async (p = file) => ({ path: p, sha256: createHash('sha256').update(await fs.readFile(file)).digest('hex'), at: '2026-11-18T10:00:00.000Z' });
  return { dir, config, git, file, approve, entry };
}

test('readReviewRules: an untracked REVIEW.md with an approved hash is used as "approved copy"; an edit after approval, or another path, is not', async (t) => {
  const r = await rulesRepo(t);
  await fs.writeFile(r.file, 'Approved rules.\n');
  await r.approve([await r.entry()]);
  const ok = await readReviewRules([r.dir]);
  assert.match(ok.text, /Approved rules\./);
  assert.deepEqual(ok.record.files.map((f) => [f.ref, f.used, f.changed, f.at]), [['approved copy', true, true, '2026-11-18T10:00:00.000Z']]);
  assert.equal(ok.record.changedByTarget, true);
  await fs.writeFile(r.file, 'Approved rules, then edited.\n');
  const edited = await readReviewRules([r.dir]);
  assert.equal(edited.text, null);
  assert.deepEqual(edited.record.files.map((f) => [f.ref, f.used]), [['not in git', false]]);
  await fs.writeFile(r.file, 'Approved rules.\n');
  await r.approve([await r.entry(path.join(r.dir, 'sub', 'REVIEW.md'))]);
  assert.equal((await readReviewRules([r.dir])).text, null);
  assert.equal((await readReviewRules([r.dir], 'worktree')).record.files[0].ref, 'working tree');
});

test('readReviewRules: a tracked REVIEW.md edited in the working tree is read from disk only when its hash is approved', async (t) => {
  const r = await rulesRepo(t);
  await fs.writeFile(r.file, 'Base rules.\n');
  r.git('add', 'REVIEW.md');
  r.git('commit', '-q', '-m', 'rules');
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  r.git('checkout', '-q', '-b', 'feature2');
  await fs.writeFile(r.file, 'Edited rules.\n');
  const plain = await readReviewRules([r.dir]);
  assert.match(plain.text, /Base rules\./);
  assert.doesNotMatch(plain.text, /Edited rules\./);
  assert.equal(plain.record.files[0].edited, true);
  await r.approve([await r.entry()]);
  const approved = await readReviewRules([r.dir]);
  assert.match(approved.text, /Edited rules\./);
  assert.doesNotMatch(approved.text, /Base rules\./);
  assert.equal(approved.record.files[0].ref, 'approved copy');
  await fs.writeFile(r.file, 'Base rules.\n');
  const same = await readReviewRules([r.dir]);
  assert.equal(same.record.files[0].ref.startsWith('merge-base'), true, 'a disk copy equal to the ref copy is the ref copy');
});

test('readReviewRules under core.autocrlf: a clean CRLF checkout of a tracked REVIEW.md is not edited and is read from the ref; a real edit is', async (t) => {
  const r = await rulesRepo(t);
  r.git('config', 'core.autocrlf', 'true');
  await fs.writeFile(r.file, 'Base rules.\nSecond line.\n');
  r.git('add', 'REVIEW.md');
  r.git('commit', '-q', '-m', 'rules');
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  r.git('checkout', '-q', '-b', 'feature2');
  await fs.rm(r.file);
  r.git('checkout', '--', 'REVIEW.md');
  assert.ok((await fs.readFile(r.file, 'utf8')).includes('\r\n'), 'the working file has CRLF while the blob is LF');
  const clean = await readReviewRules([r.dir]);
  assert.match(clean.record.files[0].ref, /^merge-base /);
  assert.equal(clean.record.files[0].edited, undefined);
  assert.equal(clean.record.files[0].changed, false);
  assert.match(clean.text, /Base rules\./);
  await fs.appendFile(r.file, 'Extra line.\r\n');
  const dirty = await readReviewRules([r.dir]);
  assert.equal(dirty.record.files[0].edited, true);
  assert.doesNotMatch(dirty.text, /Extra line/);
});

test('readReviewRules: an approved CRLF checkout equal to the ref under core.autocrlf is the ref copy; an approved CRLF-only edit without autocrlf is still an approved copy', async (t) => {
  const r = await rulesRepo(t);
  r.git('config', 'core.autocrlf', 'true');
  await fs.writeFile(r.file, 'Base rules.\nSecond line.\n');
  r.git('add', 'REVIEW.md');
  r.git('commit', '-q', '-m', 'rules');
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  r.git('checkout', '-q', '-b', 'feature2');
  await fs.writeFile(r.file, 'Base rules.\r\nSecond line.\r\n');
  await r.approve([await r.entry()]);
  const same = await readReviewRules([r.dir]);
  assert.match(same.record.files[0].ref, /^merge-base /);
  assert.equal(same.record.files[0].changed, false);
  assert.equal(same.record.files[0].edited, undefined);
  r.git('config', 'core.autocrlf', 'false');
  const edited = await readReviewRules([r.dir]);
  assert.equal(edited.record.files[0].ref, 'approved copy');
  assert.equal(edited.record.files[0].changed, true);
});

test('the evidence ready check adds one note that REVIEW.md warnings apply to code reviews only, and only with a warning [slow]', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules note '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one']]) assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
  const out = path.join(dir, '..', `${path.basename(dir)}-note.json`);
  t.after(() => fs.rm(out, { force: true }));
  const launch = () => spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', dir, '--out', out], { encoding: 'utf8', timeout: 120000 });
  const clean = launch();
  assert.equal(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stdout + clean.stderr, /for code reviews only/);
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'My own rules.\n');
  const warned = launch();
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stdout + warned.stderr, /REVIEW\.md is not in git[^\n]*\n[^\n]*REVIEW\.md is read for code reviews only/);
});

test('packetProfile and isCodeProfile: bold and bullet lines, text before Target, an empty or missing profile reads as code', () => {
  assert.equal(packetProfile('**Profile:** Document\n'), 'Document');
  assert.equal(packetProfile('- Profile: Document\n'), 'Document');
  assert.equal(packetProfile('Profile: Document. target: src/code/a.md\n'), 'Document');
  assert.equal(packetProfile('Title\nProfile: Code + Architecture\r\nTarget: x\n'), 'Code + Architecture');
  assert.equal(packetProfile('Profile:\nTarget: x\n'), null);
  assert.equal(packetProfile('Profile: Target: x\n'), null);
  assert.equal(packetProfile('no such line'), null);
  assert.equal(packetProfile(''), null);
  assert.equal(packetProfile('Target: x\n\n## Hypotheses\n- Profile: staging\n'), null);
  assert.equal(packetProfile('Profile: Document. Target: x\n\n## Hypotheses\n- Profile: staging\n'), 'Document');
  assert.equal(isCodeProfile('Document'), false);
  assert.equal(isCodeProfile('Architecture + code'), true);
  assert.equal(isCodeProfile(null), true);
  assert.equal(isCodeProfile('Code'), true);
  assert.equal(isCodeProfile('Architecture + Code'), true);
  assert.equal(isCodeProfile('Code, Document'), true);
  assert.equal(isCodeProfile('Document and Code'), true);
  assert.equal(isCodeProfile('Infrastructure-as-code'), false);
  assert.equal(isCodeProfile('Document (code comments)'), false);
});

test('early warnings: a nested untracked REVIEW.md is not offered the top-level-only approve command', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules nested '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir }).status, 0);
  git('init', '-q');
  await fs.mkdir(path.join(dir, 'sub'));
  await fs.writeFile(path.join(dir, 'sub', 'code.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await fs.writeFile(path.join(dir, 'sub', 'REVIEW.md'), 'My own rules.\n');
  const nested = (await reviewRulesEarlyWarnings([path.join(dir, 'sub')])).join('\n');
  assert.match(nested, /sub.REVIEW\.md is not in git/);
  assert.match(nested, /rules-write approves only the top-level REVIEW\.md/);
  assert.doesNotMatch(nested, /--approve-existing/);
  await fs.rename(path.join(dir, 'sub', 'REVIEW.md'), path.join(dir, 'REVIEW.md'));
  assert.match((await reviewRulesEarlyWarnings([path.join(dir, 'sub')])).join('\n'), /--approve-existing/);
});

test('packetReach: an HTML tag after a file name is no placeholder, and a "<name>" folder still is one', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'packet-html-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const runDir = path.join(root, 'runs', 'this');
  for (const dir of [target, path.join(runDir, 'phase1')]) await fs.mkdir(dir, { recursive: true });
  const reach = await packetReach(`${path.join(root, 'out')}/<cluster>/tables.json and ${path.join(root, 'out')}/<name>.json docs/a.md<b> x/a.md<em>`, { cdAbs: target, runDir });
  assert.deepEqual(reach.notFound, [], 'a placeholder or an HTML tag is never a missing file');
});

test('readReviewRules: a malformed approved file warns and changes nothing; the early warnings repeat it and name --approve-existing', async (t) => {
  const r = await rulesRepo(t);
  await fs.writeFile(r.file, 'My own rules.\n');
  await fs.mkdir(r.config, { recursive: true });
  await fs.writeFile(approvedRulesFile(process.env), '{ not json');
  const warnings = [];
  const res = await readReviewRules([r.dir], 'head', warnings);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /approved REVIEW\.md copies file could not be read/);
  assert.deepEqual(res.record.files.map((f) => [f.ref, f.used]), [['not in git', false]]);
  const early = (await reviewRulesEarlyWarnings([r.dir])).join('\n');
  assert.match(early, /approved REVIEW\.md copies file could not be read/);
  assert.match(early, /review-run rules-write --repo .* --approve-existing/);
});

test('--host reads REVIEW.md only for a packet whose Profile names Code; a packet with no Profile line reads it with a warning [slow]', async (t) => {
  const h = await harness(t);
  await fs.writeFile(path.join(h.target, 'REVIEW.md'), 'Style is out of scope.\n');
  const launch = async (name, packet) => {
    const runDir = path.join(h.dir, name);
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'task-packet.md'), packet);
    const r = h.launch(['--review-rules', 'worktree'], { runDir });
    assert.equal(r.status, 0, r.stderr);
    return { stderr: r.stderr, desc: await readRunDescriptor(runDir), runDir };
  };
  const arch = await launch('run-arch', 'Profile: Architecture. Target: x\n');
  assert.match(arch.stderr, /ready: REVIEW\.md not read: the packet's profile is Architecture; REVIEW\.md rules are for code reviews/);
  assert.equal(arch.desc.reviewRules, undefined);
  await assert.rejects(fs.access(path.join(arch.runDir, 'review-rules.md')));
  const both = await launch('run-both', 'Profile: Architecture + Code. Target: x\n');
  assert.doesNotMatch(both.stderr, /REVIEW\.md not read/);
  assert.equal(both.desc.reviewRules.files[0].ref, 'not versioned');
  const none = await launch('run-none', 'Target: x\n');
  assert.match(none.stderr, /WARNING: the task packet has no Profile line, so REVIEW\.md was read as for a code review and Claude CLI seats will run without Bash; add a "Profile: Code" line/);
  assert.match(await fs.readFile(path.join(none.runDir, 'review-rules.md'), 'utf8'), /Style is out of scope\./);
  await fs.rm(path.join(h.target, 'REVIEW.md'));
  const bare = await launch('run-bare', 'Profile: Architecture. Target: x\n');
  assert.doesNotMatch(bare.stderr, /REVIEW\.md not read/, 'no note about a file the target does not have');
});

test('hasReviewRules finds REVIEW.md in a parent folder up to the repository root, in a --repo, and not above the root', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xr-rules-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const sub = path.join(repo, 'a', 'b');
  const other = path.join(dir, 'other');
  await fs.mkdir(sub, { recursive: true });
  await fs.mkdir(path.join(repo, '.git'));
  await fs.mkdir(path.join(other, '.git'), { recursive: true });
  assert.equal(await hasReviewRules([sub]), false);
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'above the root\n');
  assert.equal(await hasReviewRules([sub]), false, 'a REVIEW.md above the repository root is not read');
  await fs.writeFile(path.join(repo, 'REVIEW.md'), 'rules\n');
  assert.equal(await hasReviewRules([sub]), true, 'the root REVIEW.md covers a subfolder target');
  await fs.rm(path.join(repo, 'REVIEW.md'));
  await fs.writeFile(path.join(other, 'REVIEW.md'), 'rules\n');
  assert.equal(await hasReviewRules([sub, other]), true, 'a --repo with REVIEW.md counts');
});

test('resolveExchange: on for Code (or no Profile), off for the rest, an explicit flag wins, lite stays off, Preflight is always on', () => {
  const adv = { mode: 'adversarial' };
  assert.deepEqual(resolveExchange({ flags: adv, profile: 'Code' }), { exchange: true, source: 'profile', mode: 'adversarial' });
  assert.deepEqual(resolveExchange({ flags: adv, profile: null }), { exchange: true, source: 'profile', mode: 'adversarial' });
  assert.deepEqual(resolveExchange({ flags: adv, profile: 'Architecture + Code' }), { exchange: true, source: 'profile', mode: 'adversarial' });
  assert.deepEqual(resolveExchange({ flags: adv, profile: 'Document' }), { exchange: false, source: 'profile', mode: 'none' });
  assert.deepEqual(resolveExchange({ flags: adv, profile: 'Architecture' }), { exchange: false, source: 'profile', mode: 'none' });
  assert.deepEqual(resolveExchange({ flags: { ...adv, exchange: true }, profile: 'Document' }), { exchange: true, source: 'flag', mode: 'adversarial' });
  assert.deepEqual(resolveExchange({ flags: { ...adv, exchange: false }, profile: 'Code' }), { exchange: false, source: 'flag', mode: 'none' });
  assert.deepEqual(resolveExchange({ flags: { mode: 'collaborate' }, profile: 'Code', skill: 'pair-review' }), { exchange: true, source: 'profile', mode: 'collaborate' });
  assert.deepEqual(resolveExchange({ flags: { mode: 'none' }, profile: 'Code' }), { exchange: false, source: 'lite', mode: 'none' });
  assert.deepEqual(resolveExchange({ flags: adv, profile: 'Document', preflight: true }), { exchange: true, source: 'preflight', mode: 'adversarial' });
  assert.throws(() => resolveExchange({ flags: { ...adv, exchange: false }, profile: 'Code', preflight: true }), /Preflight review needs the exchange/);
});

test('--host freezes the exchange setting in run.json from the packet Profile, the seats file flag and Preflight [slow]', async (t) => {
  const h = await harness(t);
  const launch = async (name, packet, flags = {}) => {
    const runDir = path.join(h.dir, name);
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'task-packet.md'), packet);
    const seatsPath = path.join(h.dir, `${name}-seats.json`);
    await fs.writeFile(seatsPath, JSON.stringify({ ...h.seats, flags: { falsification: false, mode: 'adversarial', ...flags } }));
    const r = h.launch([], { runDir, seatsPath });
    return { r, flags: r.status === 0 ? (await readRunDescriptor(runDir)).flags : null };
  };
  const doc = await launch('run-doc', 'Profile: Document. Target: x\n');
  assert.equal(doc.r.status, 0, doc.r.stderr);
  assert.match(doc.r.stderr, /ready: WARNING: exchange off \(the packet's profile is Document\); for an adversarial review write the seats file again with --exchange on/);
  assert.deepEqual([doc.flags.exchange, doc.flags.exchangeSource, doc.flags.mode], [false, 'profile', 'none']);
  const code = await launch('run-code', 'Profile: Code. Target: x\n');
  assert.deepEqual([code.flags.exchange, code.flags.exchangeSource, code.flags.mode], [true, 'profile', 'adversarial']);
  const forcedOn = await launch('run-on', 'Profile: Document. Target: x\n', { exchange: true });
  assert.deepEqual([forcedOn.flags.exchange, forcedOn.flags.exchangeSource, forcedOn.flags.mode], [true, 'flag', 'adversarial']);
  const forcedOff = await launch('run-off', 'Profile: Code. Target: x\n', { exchange: false });
  assert.deepEqual([forcedOff.flags.exchange, forcedOff.flags.exchangeSource, forcedOff.flags.mode], [false, 'flag', 'none']);
  const lite = await launch('run-lite', 'Profile: Code. Target: x\n', { mode: 'none' });
  assert.deepEqual([lite.flags.exchange, lite.flags.exchangeSource], [false, 'lite']);
  const preflight = await launch('run-pf', 'Review type: preflight\nPlan type: implementation\nProfile: Document. Target: x\n');
  assert.deepEqual([preflight.flags.exchange, preflight.flags.exchangeSource, preflight.flags.mode], [true, 'preflight', 'adversarial']);
  const refused = await launch('run-pf-off', 'Review type: preflight\nPlan type: implementation\nProfile: Document. Target: x\n', { exchange: false });
  assert.notEqual(refused.r.status, 0);
  assert.match(refused.r.stderr, /Preflight review needs the exchange/);
  await assert.rejects(fs.access(path.join(h.dir, 'run-pf-off', 'run.json')));
});

test('--host: an approved untracked REVIEW.md reaches the seats and the warning names the approval [slow]', async (t) => {
  const h = await harness(t);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one']]) assert.equal(spawnSync('git', args, { cwd: h.target }).status, 0);
  const file = path.join(h.target, 'REVIEW.md');
  await fs.writeFile(file, 'Approved rules.\n');
  const before = h.launch([], { runDir: path.join(h.dir, 'run-before') });
  assert.match(before.stderr, /not in git.*or approve this copy with review-run rules-write --repo .* --approve-existing/);
  await fs.mkdir(path.join(h.dir, 'config'), { recursive: true });
  await fs.writeFile(approvedRulesFile({ REVIEW_SKILLS_CONFIG_DIR: path.join(h.dir, 'config') }), JSON.stringify({ version: 1, approved: [{ path: file, sha256: createHash('sha256').update(await fs.readFile(file)).digest('hex'), at: '2026-11-18T10:00:00.000Z' }] }));
  const after = h.launch([], { runDir: path.join(h.dir, 'run-after') });
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stderr, /REVIEW\.md: the seats get the working-tree copy approved with review-run rules-write \(2026-11-18T10:00:00\.000Z\)/);
  assert.match(await fs.readFile(path.join(h.dir, 'run-after', 'review-rules.md'), 'utf8'), /Approved rules\./);
});

test('early warnings: a worktree read that fails for a reason other than the size limit is warned about', async () => {
  const lines = (await reviewRulesEarlyWarnings([42])).join(' | ');
  assert.match(lines, /WARNING: REVIEW\.md could not be read from the working tree: /);
});

test('--host records HEAD, the diff hash and the untracked hash for a git target [slow]', async (t) => {
  const h = await harness(t);
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: h.target, encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  await fs.writeFile(path.join(h.target, 'file.txt'), 'changed\n');
  await fs.writeFile(path.join(h.target, 'new.txt'), 'untracked\n');
  const r = h.launch();
  assert.equal(r.status, 0, r.stderr);
  const { fingerprint } = await readRunDescriptor(h.run);
  assert.match(fingerprint.head, /^[0-9a-f]{40}$/);
  assert.match(fingerprint.diffSha256, /^[0-9a-f]{64}$/);
  assert.match(fingerprint.untrackedSha256, /^[0-9a-f]{64}$/);
});

test('a Claude CLI whose help lacks a lean flag stops the check, names the flag and writes no run.json', async (t) => {
  const h = await harness(t, { help: HELP.replace('--disable-slash-commands', '--other').replace('--resume', '--other2') });
  const r = h.launch();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not list: --disable-slash-commands, --resume/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
});

test('an existing run.json is never overwritten [slow]', async (t) => {
  const h = await harness(t);
  assert.equal(h.launch().status, 0);
  const before = await fs.readFile(path.join(h.run, 'run.json'));
  const r = h.launch();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to overwrite/);
  assert.deepEqual(await fs.readFile(path.join(h.run, 'run.json')), before);
});

test('a malformed seats file or a missing actor is refused before run.json is written [slow]', async (t) => {
  const h = await harness(t);
  const bad = path.join(h.dir, 'bad.json');
  await fs.writeFile(bad, '{ not json');
  assert.match(h.launch([], { seatsPath: bad }).stderr, /cannot be read as JSON/);
  const { auditor, ...rest } = h.seats;
  await fs.writeFile(bad, JSON.stringify(rest));
  assert.match(h.launch([], { seatsPath: bad }).stderr, /"auditor" must be an object/);
  await fs.writeFile(bad, JSON.stringify({ ...h.seats, seatB: { ...h.seats.seatB, runtime: 'nope' } }));
  assert.match(h.launch([], { seatsPath: bad }).stderr, /unknown runtime "nope"/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
});

test('a host value outside claude-code and codex is refused, and host-only flags need --host', async (t) => {
  const h = await harness(t);
  const bad = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--host', 'gemini', '--cd', h.target, '--run-dir', h.run, '--seats', h.seatsFile], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--host must be one of claude-code, codex/);
  const stray = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', h.target, '--run-dir', h.run], { encoding: 'utf8' });
  assert.equal(stray.status, 2);
  assert.match(stray.stderr, /only accepted with --host/);
});

test('a skill folder without the dispatcher the seats need is refused with the file names', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill copy '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'cross-review', 'scripts');
  await fs.mkdir(scripts, { recursive: true });
  for (const name of ['ready.mjs', 'env-filter.mjs', 'snapshot-utils.mjs', 'spawn-utils.mjs', 'run-descriptor.mjs', 'provider-catalog.mjs', 'review-config.mjs', 'codex-profile.mjs', 'host-support.mjs', 'path-utils.mjs', 'native-agent.mjs', 'rollout-utils.mjs', 'model-identity.mjs', 'copy-detect.mjs', 'dispatch-gate.mjs', 'detach-utils.mjs']) {
    await fs.copyFile(path.join(SCRIPTS, name), path.join(scripts, name));
  }
  const h = await harness(t, { scriptsDir: scripts, seatB: CROSS_SEAT_B });
  const r = h.launch();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lacks claude-dispatch\.mjs, codex-dispatch\.mjs/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  assert.deepEqual(await h.calls(), [], 'the dispatcher check runs before any claude call');
});

test('--probe-dispatch alone prints the dispatch it would run and runs nothing', async (t) => {
  const h = await harness(t);
  const r = h.launch(['--probe-dispatch']);
  assert.equal(r.status, 0, r.stderr);
  const { probe } = JSON.parse(r.stdout);
  assert.equal(probe.ran, false);
  assert.match(probe.wouldRun[0], /claude-dispatch\.mjs --brief .*--model haiku .*--no-isolate/);
  assert.deepEqual(await h.calls(), ['-p --help']);
  await assert.rejects(fs.access(path.join(h.run, 'probe')));
});

test('--probe-dispatch --yes-paid runs one probe on the cheapest model and records its cost in the run directory [slow]', async (t) => {
  const h = await harness(t);
  const r = h.launch(['--probe-dispatch', '--yes-paid']);
  assert.equal(r.status, 0, r.stderr);
  const { probe } = JSON.parse(r.stdout);
  assert.equal(probe.ran, true);
  assert.equal(probe.cost.costUsd, 0.004);
  const cost = JSON.parse(await fs.readFile(path.join(h.run, 'probe', 'cost.json'), 'utf8'));
  assert.equal(cost.modelResolved, 'claude-probe-model');
  // The dispatcher also reads `claude --version` once for its record.
  const all = await h.calls();
  assert.deepEqual(all.filter((c) => /^--version\b/.test(c)), ['--version']);
  const calls = all.filter((c) => !/^--version\b/.test(c));
  assert.equal(calls.length, 2);
  assert.match(calls[1], /^-p --output-format stream-json --verbose --model haiku /);
  assert.match(calls[1], /--restricted/);
});

async function acceptSample(t, sample, label) {
  const h = await harness(t);
  const seatsPath = path.join(h.dir, 'sample-seats.json');
  await fs.writeFile(seatsPath, JSON.stringify(sample));
  const r = h.launch([], { seatsPath });
  assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  const desc = await readRunDescriptor(h.run);
  assert.equal(desc.seatA.role, 'A');
  assert.deepEqual(Object.keys(desc.flags).sort(), ['auditDepth', 'exchange', 'exchangeSource', 'falsification', 'foldsCase', 'mode', 'timeoutS']);
}

test('every json sample in references/hosts/claude-code.md parses and passes the validation ready.mjs --host uses [slow]', async (t) => {
  const text = await fs.readFile(path.join(SCRIPTS, '..', 'references', 'hosts', 'claude-code.md'), 'utf8');
  const samples = [...text.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)].map((m) => JSON.parse(m[1]));
  assert.ok(samples.length >= 1, 'the host file holds at least one seats.json sample');
  for (const [i, sample] of samples.entries()) {
    assert.deepEqual(Object.keys(sample).sort(), ['auditor', 'flags', 'seatA', 'seatB'], `sample ${i}`);
    await acceptSample(t, sample, `host file sample ${i}`);
  }
});

test('the seats sample in ready.mjs --help parses and passes the same validation [slow]', async (t) => {
  const help = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--help'], { encoding: 'utf8' });
  // Round 4 F2: the help says what happens to a background process an --exec command leaves.
  assert.match(help.stdout.replace(/\s+/g, ' '), /A command must not leave a detached background process .*on Windows ready check stops what it finds \(leftoversStopped in the result\) and warns/);
  assert.equal(help.status, 0);
  const lines = help.stdout.split('\n');
  const at = lines.findIndex((l) => /^\s*Example seats file:\s*$/.test(l));
  assert.ok(at >= 0, 'the help text has an "Example seats file:" block');
  const block = [];
  for (const line of lines.slice(at + 1)) {
    if (!/^\s/.test(line)) break;
    block.push(line);
  }
  await acceptSample(t, JSON.parse(block.join('\n')), 'help sample');
});

test('every audit re-checks every claim: a seats file that still names flags.auditDepth is refused and no run.json is written [slow]', async (t) => {
  const text = await fs.readFile(path.join(SCRIPTS, '..', 'references', 'hosts', 'claude-code.md'), 'utf8');
  const sample = JSON.parse(/^```json\r?\n([\s\S]*?)^```/m.exec(text)[1]);
  const h = await harness(t);
  const seatsPath = path.join(h.dir, 'old-seats.json');
  await fs.writeFile(seatsPath, JSON.stringify({ ...sample, flags: { ...sample.flags, auditDepth: 'light' } }));
  const r = h.launch([], { seatsPath });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /flags\.auditDepth is not a setting; every audit re-checks every claim/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
});

test('--host with no Claude actor: an OpenAI pair skips the Claude help check, in pair-review and in cross-review (same-vendor layout)', async (t) => {
  const h = await harness(t);
  const codex = (role, model) => ({ provider: 'openai', runtime: 'codex', model, transport: 'cli', role });
  const seatsPath = path.join(h.dir, 'openai-seats.json');
  await fs.writeFile(seatsPath, JSON.stringify({ seatA: codex('A', 'gpt-5.6-sol'), seatB: codex('B', 'gpt-5.6-terra'), auditor: codex('auditor', 'gpt-5.6-sol') }));
  const r = h.launch([], { seatsPath });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).leanFlags, 'not needed');
  assert.deepEqual(await h.calls(), [], 'claude is never called');
  const desc = await readRunDescriptor(h.run);
  assert.deepEqual([desc.seatA.runtime, desc.seatB.runtime, desc.auditor.runtime], ['codex', 'codex', 'codex']);
});

test('support per actor: an unsupported route is refused with no override, a trial route needs --allow-trial and is recorded in run.json [slow]', async (t) => {
  const h = await harness(t);
  const refused = h.launch(['--host', 'codex']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /host codex refused: .*actor "auditor" .claude, native.: a native claude agent, but host codex can only start native codex agents/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  const stillRefused = h.launch(['--host', 'codex', '--allow-trial']);
  assert.equal(stillRefused.status, 1, 'no flag opens an unsupported route');
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  const ok = await harness(t);
  const supported = JSON.parse(ok.launch().stdout);
  assert.equal(supported.hostStatus, 'supported');
  assert.deepEqual((await readRunDescriptor(ok.run)).support.map((row) => row.status), ['supported', 'supported', 'supported']);
  const codexNative = (role, model) => ({ provider: 'openai', runtime: 'codex', model, transport: 'native', role });
  const trialSeats = path.join(h.dir, 'trial-seats.json');
  await fs.writeFile(trialSeats, JSON.stringify({ seatA: codexNative('A', 'gpt-5.6-sol'), seatB: codexNative('B', 'gpt-5.6-terra'), auditor: codexNative('auditor', 'gpt-5.6-sol'), flags: { mode: 'collaborate' } }));
  if (SKILL === 'pair-review') {
    const noFlag = h.launch(['--host', 'codex'], { seatsPath: trialSeats });
    assert.equal(noFlag.status, 1);
    assert.match(noFlag.stderr, /actor "A" .codex, native. is a trial route/);
    assert.match(noFlag.stderr, /pass --allow-trial/);
    await assert.rejects(fs.access(path.join(h.run, 'run.json')));
    const trial = h.launch(['--host', 'codex', '--allow-trial'], { seatsPath: trialSeats });
    assert.equal(trial.status, 0, trial.stderr);
    const out = JSON.parse(trial.stdout);
    assert.equal(out.host, 'codex');
    assert.equal(out.hostStatus, 'trial');
    assert.equal(out.leanFlags, 'not needed');
    assert.deepEqual((await readRunDescriptor(h.run)).support.map((row) => row.status), ['trial', 'trial', 'trial']);
  } else {
    const noFlag = h.launch(['--host', 'codex'], { seatsPath: trialSeats });
    assert.equal(noFlag.status, 1, 'cross-review keeps a Claude seat A, so a Codex host has no route for it');
  }
  const stray = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--allow-trial', '--cd', h.target], { encoding: 'utf8' });
  assert.equal(stray.status, 2);
  assert.match(stray.stderr, /only accepted with --host/);
});

test('pluginCopyDrift: a skill run from the plugin cache names the files that differ from the marketplace copy; other layouts give none', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin cache '));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const plugins = path.join(home, '.claude', 'plugins');
  const cached = path.join(plugins, 'cache', 'skillarray', 'cross-review', '1.1.0', 'skills', 'cross-review');
  const market = path.join(plugins, 'marketplaces', 'skillarray', 'plugins', 'cross-review', 'skills', 'cross-review');
  for (const dir of [cached, market]) {
    await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# skill\n');
    await fs.writeFile(path.join(dir, 'scripts', 'ready.mjs'), 'old\n');
  }
  assert.deepEqual(await pluginCopyDrift(cached), []);
  await fs.writeFile(path.join(market, 'scripts', 'ready.mjs'), 'new\n');
  assert.deepEqual(await pluginCopyDrift(cached), ['scripts/ready.mjs']);
  // Linux round F1: a references/ change and a script only the marketplace copy has are differences too; tests are not.
  await fs.mkdir(path.join(market, 'references'), { recursive: true });
  await fs.mkdir(path.join(cached, 'references'), { recursive: true });
  await fs.writeFile(path.join(market, 'references', 'phase-1.md'), 'new procedure\n');
  await fs.writeFile(path.join(cached, 'references', 'phase-1.md'), 'old procedure\n');
  await fs.writeFile(path.join(market, 'scripts', 'new-helper.mjs'), 'export {};\n');
  await fs.mkdir(path.join(market, 'scripts', 'tests'), { recursive: true });
  await fs.writeFile(path.join(market, 'scripts', 'tests', 'x.test.mjs'), 'test\n');
  assert.deepEqual(await pluginCopyDrift(cached), ['references/phase-1.md', 'scripts/new-helper.mjs', 'scripts/ready.mjs']);
  assert.deepEqual(await pluginCopyDrift(market), [], 'not a cache path');
});

test('closing round: packetReach finds a path in emphasis, a table, a Markdown link, after "=" or ","; a backticked path with an option-like folder or a literal %20; ports 1-9', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'packet-reach-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const where = { cdAbs: path.join(root, 'target'), runDir: path.join(root, 'run') };
  const x = path.join(root, 'x');
  const b = path.join(x, 'b.log');
  const optionLike = path.join(x, 'my -y dir', 'a.log');
  const percent = path.join(x, '100%20done.txt');
  await fs.mkdir(path.dirname(optionLike), { recursive: true });
  for (const f of [b, optionLike, percent]) await fs.writeFile(f, '');
  const fileUrl = `file:///${b.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1%3A')}`;
  for (const [text, want] of [
    [`**${b}**`, b], [`|${b}|`, b], [`_${b}_`, b], [`__${b}__.`, b], [`“${b}”`, b], [`‘${b}’`, b], [`${b}!`, b], [`a.log;${b}`, b], [`a.log&${b}`, b], [`a.log<br>${b}`, b], [`a.log<br />${b}`, b], [`a.log<BR/>${b}`, b], [`[b.log](${b})`, b], [`--log=${b}`, b], [`a.log,${b}`, b], [`(${b})`, b],
    [`\`${optionLike}\``, optionLike], [`\`${percent}\``, percent], [`\`${percent}\`:12`, percent],
  ]) {
    assert.deepEqual((await packetReach(`Evidence: ${text}`, where)).outside, [want], text);
  }
  if (process.platform === 'win32') assert.deepEqual((await packetReach(`Evidence: ${fileUrl}`, where)).outside.map((p) => p.replace(/\\/g, '/')), [b.replace(/\\/g, '/')], fileUrl);
  // A backticked command is still read word by word; its file is found, its option is not a path.
  assert.deepEqual((await packetReach(`Run \`${b} --out report.json\``, where)).outside, [b]);
  // A name ending in "_" keeps it; two paths in one table row are two paths and no missing file.
  const cache = path.join(x, '__pycache__');
  const second = path.join(x, 'c.md');
  await fs.mkdir(cache);
  await fs.writeFile(second, '');
  assert.deepEqual((await packetReach(`Cache: ${cache}`, where)).outside, [cache]);
  assert.deepEqual((await packetReach(`[__pycache__](${cache})`, where)).outside, [cache]);
  const row = await packetReach(`|${b}|${second}|`, where);
  assert.deepEqual([row.outside.sort(), row.notFound], [[b, second].sort(), []]);
  const quoted = path.join(x, "O'Brien trace.log");
  await fs.writeFile(quoted, '');
  if (process.platform === 'win32') assert.deepEqual((await packetReach(`Log: file:///${quoted.replace(/\\/g, '/').replace(/ /g, '%20')}`, where)).outside.map((p) => p.replace(/\\/g, '/')), [quoted.replace(/\\/g, '/')]);
  assert.deepEqual(packetPorts('http://localhost:8/x 10.0.0.1:5 [::1]:3 localhost:0 http://h:99999/ 127.0.0.1:65535'), ['localhost:8', '10.0.0.1:5', '[::1]:3', '127.0.0.1:65535']);
});

test('packetReach: paths outside the target are listed, those inside another run folder apart; URLs, the target, this run and folders above the target are not', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'packet-reach-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const runDir = path.join(root, 'runs', 'this');
  const other = path.join(root, 'runs', 'earlier');
  // Round 9: a path with a space is found in backticks only; bare, it ends at the space.
  const spaced = path.join(root, 'ev space', 'a.log');
  await fs.mkdir(path.dirname(spaced), { recursive: true });
  await fs.writeFile(spaced, 'x\n');
  assert.deepEqual((await packetReach(`Log: \`${spaced}\``, { cdAbs: target, runDir: path.join(root, 'runs', 'this') })).outside, [spaced]);
  assert.deepEqual((await packetReach(`Log: ${spaced}`, { cdAbs: target, runDir: path.join(root, 'runs', 'this') })).outside, []);
  const evidence = path.join(root, 'evidence', 'after_summary.txt');
  for (const dir of [target, path.join(runDir, 'phase1'), path.join(other, 'phase1'), path.dirname(evidence)]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(other, 'run.json'), '{}');
  await fs.writeFile(path.join(other, 'phase1', 'A-findings.md'), '## A1\n');
  await fs.writeFile(evidence, 'x\n');
  const packet = [`Evidence: ${evidence}.`, `Earlier: ${path.join(other, 'phase1', 'A-findings.md')}`, `Target file ${path.join(target)}`,
    `This run ${path.join(runDir, 'phase1')}`, `Above: ${root}`, 'See https://example.com/docs/x and /no/such/path.'].join(String.fromCharCode(10));
  const reach = await packetReach(packet, { cdAbs: target, runDir });
  assert.deepEqual(reach.outside, [evidence]);
  assert.deepEqual(reach.otherRuns.map((r) => r.run), [other]);
  // A Windows path written with forward slashes is a path too.
  if (process.platform === 'win32') {
    const slashed = evidence.replace(/\\/g, '/');
    assert.deepEqual((await packetReach(`Evidence: ${slashed}`, { cdAbs: target, runDir })).outside, [slashed]);
  }
});

test('Linux round F4/F6 and round 9: a packet path is a backticked item whole or a bare word up to a space; a missing one is named; a code location is never a host:port', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'packet-forms-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const runDir = path.join(root, 'runs', 'this');
  const home = path.join(root, 'home');
  for (const dir of [target, path.join(runDir, 'phase1'), path.join(home, 'evidence')]) await fs.mkdir(dir, { recursive: true });
  const patch = path.join(root, 'diff.patch');
  await fs.writeFile(patch, 'x\n');
  await fs.writeFile(path.join(home, 'evidence', 'feedback.md'), 'x\n');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const reachOf = (text) => packetReach(text, { cdAbs: target, runDir });
  // file:line, "~/" and a missing file, bare.
  const missing = path.join(root, 'gone', 'capture.log');
  const reach = await reachOf([`Line: ${patch}:40.`, 'Home: ~/evidence/feedback.md', `Gone: ${missing}`].join('\n'));
  assert.deepEqual(reach.outside.sort(), [patch, path.join(home, 'evidence', 'feedback.md')].sort());
  assert.deepEqual(reach.notFound, [missing]);
  // A path with spaces: whole in backticks (found, or named missing); bare, it ends at the first space.
  const spacedDir = path.join(root, 'sp', 'One Drive');
  await fs.mkdir(spacedDir, { recursive: true });
  await fs.writeFile(path.join(spacedDir, 'a.log'), 'x\n');
  assert.deepEqual((await reachOf(`Log: \`${path.join(spacedDir, 'a.log')}\``)).outside, [path.join(spacedDir, 'a.log')]);
  const gone = await reachOf(`Log: \`${path.join(spacedDir, 'gone.log')}\``);
  assert.deepEqual([gone.outside, gone.notFound], [[], [path.join(spacedDir, 'gone.log')]]);
  const bareSpaced = await reachOf(`Log: ${path.join(spacedDir, 'a.log')}`);
  assert.deepEqual([bareSpaced.outside, bareSpaced.notFound], [[], []], 'bare, "…/One" is no path here and nothing is guessed');
  // A backticked command or sentence that is no path is read word by word: the file it starts with is found.
  for (const line of [`Run \`${patch} --all\` first.`, `Log \`${patch} is the crash log\``, `Run \`${patch} --out report.json\``]) {
    const r = await reachOf(line);
    assert.deepEqual([r.outside, r.notFound], [[patch], []], line);
  }
  // A quoted path followed by punctuation or a line number keeps its warning, or is found.
  const quotedGone = await reachOf(`See "${path.join(root, 'gone', 'other.log')}".`);
  assert.deepEqual(quotedGone.notFound, [path.join(root, 'gone', 'other.log')]);
  for (const line of [`See "${patch}".`, `See "${patch}":40 and '${patch}',`]) assert.deepEqual((await reachOf(line)).outside, [patch], line);
  // An apostrophe inside a name stays part of it.
  const apostrophe = path.join(root, "fix'1", 'gone.log');
  await fs.mkdir(path.dirname(apostrophe), { recursive: true });
  assert.deepEqual((await reachOf(`See ${apostrophe}`)).notFound, [apostrophe]);
  // Nested quotes around a path with a line number end the same way.
  assert.deepEqual((await reachOf(`See '"${path.join(root, 'gone', 'other.log')}":40'.`)).notFound, [path.join(root, 'gone', 'other.log')]);
  assert.deepEqual((await reachOf(`See ("'${patch}'"), then`)).outside, [patch]);
  for (const line of [`See "${patch}":`, `See "${patch}":40:`]) assert.deepEqual((await reachOf(line)).outside, [patch], line);
  // Prose after a bare path never extends or replaces it.
  for (const line of [`Read ${patch} then compare it with src/b.py in the target.`, `The log ${patch} shows the crash in Reporter/Reporter.py.`,
    `Evidence: ${patch} - Reporter/Reporter.py:40`, `Logs: ${patch} & Parser/Parser.py`, `git diff --no-index ${patch} CONTOSO_V4_DEVICE/Reporter.py`, `(${patch}), and more`]) {
    const r = await reachOf(line);
    assert.deepEqual([r.outside, r.notFound], [[patch], []], line);
  }
  // Routes, placeholders, commands and prose are not missing files.
  const prose = ['GET /api/v4/machine_stats_history_long and /platform/3/event/eventlists', 'Copy <run-dir>/since.diff and /phase3/report-notes.md',
    'Run /plugin update, then /bin/bash -c x', `git -C ${target} diff -- VERGEIO_DEVICE/Reporter.py`, 'Root C:\\x and /private',
    `git -C ${path.join(root, 'gone-repo')} diff -- VERGEIO_DEVICE/Reporter.py`, 'Command: cd ../other && ./run.sh'].join('\n');
  assert.deepEqual((await packetReach(prose, { cdAbs: path.join(root, 'elsewhere'), runDir })).notFound, []);
  // $HOME, %TEMP%, ../ (from the target) and file:/// spellings name the same path; on Windows a drive-less root too.
  process.env.TEMP = home;
  for (const cite of ['$HOME/evidence/feedback.md', '%TEMP%\\evidence\\feedback.md', '../home/evidence/feedback.md', `file:///${path.join(home, 'evidence', 'feedback.md').replace(/\\/g, '/').replace(/^\//, '')}`]) {
    assert.deepEqual((await reachOf(`Evidence: ${cite}`)).outside.map((p) => path.resolve(p)), [path.join(home, 'evidence', 'feedback.md')], cite);
  }
  // A drive-less root is on the current drive, so this only names the patch when TEMP and the cwd share a drive (not on CI).
  if (process.platform === 'win32' && path.parse(process.cwd()).root.toLowerCase() === path.parse(patch).root.toLowerCase()) {
    assert.deepEqual((await reachOf(`Evidence: ${patch.slice(2)}`)).outside.map((p) => path.resolve(p)), [path.resolve(patch.slice(2))]);
  }
  // Endpoints: URLs, IPv4, [IPv6] and localhost only, in packet order; bare dotted names and code locations are never guessed at.
  assert.deepEqual(packetPorts('see review-run.mjs:688, a.patch:40, ready-host.test.mjs:404, v1.2.3.4:55, x.jsn:12, build.zig:40, Utils.pm:40\nLive: https://127.0.0.1:8444/api, http://array01.corp.local:8443/x, 10.0.0.5:22, localhost:9443'),
    ['127.0.0.1:8444', 'array01.corp.local:8443', '10.0.0.5:22', 'localhost:9443']);
  assert.deepEqual(packetPorts('Array: array02.corp.local:8443 and host.docker.internal:8080; https://[::1]:8443/ and https://admin:admin@10.0.0.6:9440/x and [fe80::1]:22'),
    ['[::1]:8443', '10.0.0.6:9440', '[fe80::1]:22']);
  assert.deepEqual(packetPorts('const limits = { [a]:40, [ab]:80 }; and [::ffff:10.0.0.7]:443'), ['[::ffff:10.0.0.7]:443'], 'code in brackets is no IPv6');
  assert.deepEqual(packetPorts('query https://db.example.pl:5432/x, https://api.acme.rs:8443/v1, http://mirror.example.sh:8080/, https://shop.example.zip:8443'),
    ['db.example.pl:5432', 'api.acme.rs:8443', 'mirror.example.sh:8080', 'shop.example.zip:8443']);
});

test('macOS round: the host ready check warns about a P<n> label in the task packet, and not about H<n>, AC-<n> or a declared checklist', async (t) => {
  const h = await harness(t);
  await fs.mkdir(h.run, { recursive: true });
  await fs.writeFile(path.join(h.run, 'task-packet.md'), ['- [H1] a hypothesis', '- [AC-2] a criterion', '- [H-P1] a POSIX hypothesis', 'Check P3: the leftover test', ''].join('\n'));
  const r = h.launch();
  assert.equal(r.status, 0, r.stderr);
  const warned = r.stderr.split('\n').filter((l) => /task packet line ".*" holds a label like P1 or A2/.test(l));
  assert.equal(warned.length, 2, r.stderr);
  assert.match(warned[0], /H-P1/);
  assert.match(warned[1], /Check P3/);
  // Each launch gets its own run folder: a second launch into one that has run.json is refused before any check.
  const fresh = async (name, text) => {
    const runDir = path.join(h.dir, name);
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'task-packet.md'), text);
    const r2 = h.launch([], { runDir });
    assert.equal(r2.status, 0, r2.stderr);
    return r2.stderr;
  };
  assert.doesNotMatch(await fresh('run-clean', '- [H1] a hypothesis\n- [AC-2] a criterion\n'), /holds a label like P1/);
  // Closing round 3: the seat and audit letters too.
  assert.match(await fresh('run-letters', '- [H1] see item A2 and option X3\n'), /task packet line "- \[H1\] see item A2 and option X3" holds a label like P1 or A2/);
});

test('host ready.mjs --probe-reach: refused without --yes-paid; with it, one codex exec records each item and warns on a FAIL', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  const outsideFile = path.join(h.dir, 'evidence.txt');
  await fs.writeFile(outsideFile, 'x\n');
  await fs.mkdir(h.run, { recursive: true });
  await fs.writeFile(path.join(h.run, 'task-packet.md'), `Evidence: \`${outsideFile}\`\nLive API: https://127.0.0.1:8444/\n`);
  const unpaid = h.launch(['--probe-reach']);
  assert.equal(unpaid.status, 1, unpaid.stdout);
  assert.match(unpaid.stderr, /--probe-reach makes one small paid "codex exec" call; nothing was run/);
  // A fake codex: node_repl is a configured MCP server; exec answers in a model's loose format and logs its arguments.
  const fake = path.join(h.bin, 'codex-fake.mjs');
  await fs.writeFile(fake, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const argv = process.argv.slice(2);",
    "if (argv.includes('--version')) { process.stdout.write('codex-cli 0.0.0\\n'); process.exit(0); }",
    "if (argv.includes('mcp')) { process.stdout.write(JSON.stringify([{ name: 'node_repl', enabled: true }])); process.exit(0); }",
    "if (argv.includes('exec')) {",
    "  fs.appendFileSync(path.join(path.dirname(process.argv[1]), 'exec-args.log'), argv.join(' ') + '\\n');",
    "  if (process.env.FAKE_EXEC_FAIL) { process.stderr.write('ERROR: not logged in\\n'); process.exit(1); }",
    "  const prompt = fs.readFileSync(0, 'utf8');",
    "  fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'exec-prompt.log'), prompt);",
    "  const items = prompt.split(/\\r?\\n/).filter((l) => /^(READ|WRITE|NET) /.test(l));",
    "  process.stdout.write(items.map((i) => i.startsWith('NET') ? '- FAIL ' + i + ': curl exit 7' : '- `ok ' + i + '`').join('\\n') + '\\n');",
    "}",
  ].join(String.fromCharCode(10)));
  const r = h.launch(['--probe-reach', '--yes-paid', '--skip-codex-doctor']);
  assert.equal(r.status, 0, r.stderr);
  const probe = JSON.parse(await fs.readFile(path.join(h.run, 'reach-probe.json'), 'utf8'));
  assert.deepEqual(probe.results.map((x) => [x.item, x.ok]), [[`READ ${outsideFile}`, true], ['WRITE temp', true], ['NET 127.0.0.1:8444', false]], 'list markers, backticks and lower case are read');
  assert.match(r.stderr, /WARNING: a Codex seat cannot reach NET 127\.0\.0\.1:8444: curl exit 7/);
  // Field runs: the OK checks are summed up too, with the record's path, and the JSON result names it.
  assert.match(r.stderr, /reach probe: 2 of 3 check\(s\) OK, written to .*reach-probe\.json; https addresses are reached through the seat's web tool/);
  assert.equal(JSON.parse(r.stdout).reachProbe, path.join(h.run, 'reach-probe.json'));
  assert.match(await fs.readFile(path.join(h.bin, 'exec-args.log'), 'utf8'), /-c mcp_servers\.node_repl\.enabled=false .*exec --sandbox read-only/, 'the probe runs with the MCP servers off, like a seat');
  // The sandbox's Constrained Language Mode PowerShell refuses .NET method calls for any path, so the prompt names the cmdlets.
  assert.match(await fs.readFile(path.join(h.bin, 'exec-prompt.log'), 'utf8'), /Get-Content -TotalCount 1 .*no \.NET method calls/);
  // Linux round F5/F6: code locations are not probed as endpoints, and what the cap leaves out is recorded and printed.
  await fs.writeFile(path.join(h.run, 'task-packet.md'), ['See review-run.mjs:688 and build-report.mjs:744.', ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `API ${n}: http://127.0.0.1:${9000 + n}/`)].join('\n'));
  const capped = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--host', 'claude-code', '--cd', h.target, '--run-dir', h.run, '--probe-reach', '--yes-paid', '--skip-codex-doctor'],
    { encoding: 'utf8', env: { ...process.env, PATH: `${h.bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(capped.status, 0, capped.stderr);
  assert.doesNotMatch(await fs.readFile(path.join(h.bin, 'exec-prompt.log'), 'utf8'), /NET [\w.-]+\.mjs:\d+/);
  // Fix review B3: ten host:port pairs are probed, so a named host is not pushed out by a few example URLs.
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(h.run, 'reach-probe.json'), 'utf8')).notProbed, ['NET 127.0.0.1:9011', 'NET 127.0.0.1:9012']);
  assert.match(capped.stderr, /WARNING: 2 more item\(s\) the packet names were not probed .*NET 127\.0\.0\.1:9011, NET 127\.0\.0\.1:9012/);
  await fs.writeFile(path.join(h.run, 'task-packet.md'), `Evidence: \`${outsideFile}\`\nLive API: https://127.0.0.1:8444/\n`);
  // On the run that now exists, --probe-reach probes again without --seats; a probe that does not run says so once.
  const failing = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--host', 'claude-code', '--cd', h.target, '--run-dir', h.run, '--probe-reach', '--yes-paid'],
    { encoding: 'utf8', env: { ...process.env, PATH: `${h.bin}${path.delimiter}${process.env.PATH}`, FAKE_EXEC_FAIL: '1' } });
  assert.equal(failing.status, 0, failing.stderr);
  assert.match(failing.stderr, /WARNING: the reach probe did not run \(ERROR: not logged in\)/);
  assert.doesNotMatch(failing.stderr, /cannot reach/);
  assert.equal(JSON.parse(await fs.readFile(path.join(h.run, 'reach-probe.json'), 'utf8')).ran, false);
});

test('F14: a native actor on a runtime the host cannot start natively is refused before run.json: an OpenAI seat on Claude Code, a Claude seat on Codex [slow]', async (t) => {
  const h = await harness(t);
  const nativeCodex = path.join(h.dir, 'native-codex.json');
  await fs.writeFile(nativeCodex, JSON.stringify({ ...h.seats, auditor: { ...h.seats.auditor, provider: 'openai', runtime: 'codex', model: 'gpt-5.6-sol', transport: 'native' } }));
  const onClaudeCode = h.launch([], { seatsPath: nativeCodex });
  assert.equal(onClaudeCode.status, 1);
  assert.match(onClaudeCode.stderr, /native codex agent, but host claude-code can only start native claude agents; use transport cli/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  const onCodex = h.launch(['--host', 'codex']);
  assert.equal(onCodex.status, 1);
  assert.match(onCodex.stderr, /native claude agent, but host codex can only start native codex agents/);
});

test('F9/F10: an auditor or verifier with an empty model or an unsupported provider/runtime pair is refused, and verifier runtimes need their dispatcher [slow]', async (t) => {
  const h = await harness(t);
  const write = async (name, patch) => {
    const file = path.join(h.dir, name);
    await fs.writeFile(file, JSON.stringify({ ...h.seats, ...patch }));
    return file;
  };
  const emptyModel = h.launch([], { seatsPath: await write('a.json', { auditor: { ...h.seats.auditor, model: '' } }) });
  assert.equal(emptyModel.status, 1);
  assert.match(emptyModel.stderr, /actor "auditor" needs a non-empty string "model"/);
  const mismatch = h.launch([], { seatsPath: await write('b.json', { auditor: { ...h.seats.auditor, provider: 'openai' } }) });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /actor "auditor" runs provider "openai" on runtime "claude", which is not a supported pair/);
  const verifier = { role: 'verifier-1', provider: 'anthropic', runtime: 'claude', model: 'opus', transport: 'cli' };
  const badVerifier = h.launch([], { seatsPath: await write('c.json', { verifiers: [{ ...verifier, provider: 'mystery' }] }) });
  assert.equal(badVerifier.status, 1);
  assert.match(badVerifier.stderr, /actor "verifiers.0." runs provider "mystery"/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'verifier dispatchers '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'claude-dispatch.mjs'), '');
  assert.deepEqual(missingDispatchers({ seatA: { runtime: 'claude' }, seatB: { runtime: 'claude' }, auditor: { runtime: 'claude' }, verifiers: [{ runtime: 'codex' }] }, dir), ['codex-dispatch.mjs']);
});

test('a Claude CLI seat on a Codex host needs a session probe: refused without it, run (paid) with it, refused when the session cannot be resumed [slow]', async (t) => {
  const h = await harness(t);
  const claudeCli = (role) => ({ provider: 'anthropic', runtime: 'claude', model: 'haiku', transport: 'cli', role });
  const codexNative = (role, model) => ({ provider: 'openai', runtime: 'codex', model, transport: 'native', role });
  const seatsFile = path.join(h.dir, 'cross-codex-host.json');
  const seatB = SKILL === 'pair-review' ? { ...claudeCli('B'), model: 'sonnet' } : codexNative('B', 'gpt-5.6-luna');
  await fs.writeFile(seatsFile, JSON.stringify({ seatA: claudeCli('A'), seatB, auditor: claudeCli('auditor') }));
  const noProbe = h.launch(['--host', 'codex', '--allow-trial'], { seatsPath: seatsFile });
  assert.equal(noProbe.status, 1);
  assert.match(noProbe.stderr, /actor "A" .claude, cli.: whether a Claude CLI session survives a call depends on how Codex was launched/);
  assert.match(noProbe.stderr, /--probe-claude-session --yes-paid/);
  const onlyHelp = async () => (await h.calls()).every((call) => call === '-p --help');
  assert.ok(await onlyHelp(), 'nothing paid ran: only the free help check');
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  const noPay = h.launch(['--host', 'codex', '--allow-trial', '--probe-claude-session'], { seatsPath: seatsFile });
  assert.equal(noPay.status, 1);
  assert.match(noPay.stderr, /would make two small paid Claude Haiku calls.*Add --yes-paid/);
  assert.ok(await onlyHelp(), 'still nothing paid');
  await fs.writeFile(path.join(h.bin, 'no-persist.flag'), 'x');
  const lost = h.launch(['--host', 'codex', '--allow-trial', '--probe-claude-session', '--yes-paid'], { seatsPath: seatsFile });
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /a Claude CLI seat cannot be resumed from this launch path: [^]*No conversation found/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
  await fs.rm(path.join(h.bin, 'no-persist.flag'));
  const kept = h.launch(['--host', 'codex', '--allow-trial', '--probe-claude-session', '--yes-paid'], { seatsPath: seatsFile });
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(JSON.parse(kept.stdout).hostStatus, 'trial');
  const desc = await readRunDescriptor(h.run);
  const seatA = desc.support.find((row) => row.role === 'A');
  assert.deepEqual([seatA.status, seatA.probe.ok, typeof seatA.probe.sessionId], ['trial', true, 'string']);
  assert.equal(desc.support.find((row) => row.role === 'auditor').probe, undefined, 'a single-call auditor needs no probe');
  const file = path.join(h.run, 'run.json');
  const edited = JSON.parse(await fs.readFile(file, 'utf8'));
  edited.support = edited.support.map((row) => ({ role: row.role, runtime: row.runtime, transport: row.transport, status: row.status }));
  await fs.writeFile(file, JSON.stringify(edited));
  await assert.rejects(readRunDescriptor(h.run), /actor "A" .claude, cli. needs a session probe on host codex/);
  if (SKILL !== 'pair-review') return;
  const pairSeats = path.join(h.dir, 'pair-codex-host.json');
  const second = await harness(t);
  await fs.writeFile(pairSeats, JSON.stringify({ seatA: codexNative('A', 'gpt-5.6-sol'), seatB: codexNative('B', 'gpt-5.6-terra'), auditor: claudeCli('auditor'), flags: { mode: 'collaborate' } }));
  const trial = second.launch(['--host', 'codex', '--allow-trial'], { seatsPath: pairSeats });
  assert.equal(trial.status, 0, trial.stderr);
  assert.deepEqual((await readRunDescriptor(second.run)).support.map((row) => [row.role, row.runtime, row.transport, row.status]), [['A', 'codex', 'native', 'trial'], ['B', 'codex', 'native', 'trial'], ['auditor', 'claude', 'cli', 'trial']]);
});

test('codexSandboxFailure: only a failed sandbox row counts', () => {
  assert.match(codexSandboxFailure('Notes\n   ⚠ security     2 issues\n   ✗ sandbox      elevated Windows sandbox provisioning recorded a structured failure\n'), /^✗ sandbox +elevated Windows sandbox/);
  assert.equal(codexSandboxFailure('   ✓ sandbox      ok\n   ✗ threads      state DB rows missing\n'), null);
  assert.equal(codexSandboxFailure(''), null);
});

test('host ready check: a Codex seat is refused when "codex doctor" shows a failed sandbox, and --skip-codex-doctor bypasses it [slow]', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  const script = path.join(h.bin, 'codex-doctor.mjs');
  await fs.writeFile(script, "if (process.argv.includes('mcp')) { process.stdout.write('[]'); process.exit(0); }\n" + "process.stdout.write('   \\u2717 sandbox      elevated Windows sandbox provisioning recorded a structured failure\\n');\n");
  await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const unpaid = h.launch();
  assert.notEqual(unpaid.status, 0, unpaid.stdout);
  assert.match(unpaid.stderr, /"codex doctor" reports a failed sandbox .* nothing was run\. Add --yes-paid to run it, or --skip-codex-doctor/);
  assert.equal((await h.calls()).some((l) => l.startsWith('exec ')), false, 'no paid exec ran without --yes-paid');
  const refused = h.launch(['--yes-paid']);
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /refused: "codex doctor" reports a failed sandbox/);
  assert.equal(await fs.access(path.join(h.run, 'run.json')).then(() => true, () => false), false, 'no run.json is written');
  const skipped = h.launch(['--skip-codex-doctor']);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(JSON.parse(skipped.stdout).codexDoctor, 'skipped (--skip-codex-doctor)');
});

test('field feedback S2: host ready check runs the seat tools inside the Codex sandbox and records the one it cannot start; --skip-codex-doctor skips it [slow]', async (t) => {
  const fake = async (h) => {
    const script = path.join(h.bin, 'codex-tools.mjs');
    await fs.writeFile(script, "const a = process.argv.slice(2);\nif (a.includes('mcp')) { process.stdout.write('[]'); process.exit(0); }\n"
      + "if (a[0] === 'sandbox') { if (a.some((x) => x.split(' ')[0] === 'rg')) { process.stderr.write(\"thread 'main' (2) panicked at linux-sandbox/src/linux_run_main.rs:1602:5:\\n\"); process.exit(101); } process.stdout.write('v1\\n'); process.exit(0); }\n");
    await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  };
  const h = await harness(t, CODEX_SEATS);
  await fake(h);
  const r = h.launch();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARNING: the Codex seat's sandbox cannot run rg \(thread 'main' \(2\) panicked at linux-sandbox/);
  const tools = JSON.parse(await fs.readFile(path.join(h.run, 'seat-tools.json'), 'utf8'));
  assert.deepEqual(tools.git, { ok: true });
  assert.equal(tools.rg.ok, false);
  const skipped = await harness(t, CODEX_SEATS);
  await fake(skipped);
  const s = skipped.launch(['--skip-codex-doctor']);
  assert.equal(s.status, 0, s.stderr);
  assert.doesNotMatch(s.stderr, /sandbox cannot run/);
  await assert.rejects(fs.access(path.join(skipped.run, 'seat-tools.json')), 'field feedback S2: skipped with --skip-codex-doctor');
});

test('host ready check: a Codex CLI that rejects "mcp list --json" is refused before run.json, because every seat dispatch would refuse [slow]', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  const script = path.join(h.bin, 'codex-old.mjs');
  await fs.writeFile(script, "if (process.argv.includes('mcp')) { process.stderr.write(\"error: unrecognized subcommand 'mcp'\\n\"); process.exit(2); }\n");
  await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const r = h.launch(['--skip-codex-doctor']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /"codex mcp list --json" exited 2: error: unrecognized subcommand 'mcp'[^]*nothing was run/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
});

test('host ready check: an MCP server name the dispatcher cannot turn off (a dotted name) is refused here, as every dispatch would be [slow]', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  const script = path.join(h.bin, 'codex-dotted.mjs');
  await fs.writeFile(script, "if (process.argv.includes('mcp')) { process.stdout.write(JSON.stringify([{ name: 'docs.local', enabled: true }])); process.exit(0); }\n");
  await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const r = h.launch(['--skip-codex-doctor']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /"docs\.local" cannot be turned off by a -c override[^]*nothing was run/);
});

test('codexSandboxProbe: a stop signal kills the probe\'s codex, removes the probe folder and exits 128 + n [slow]', { timeout: 60000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-stop-'));
  const temp = path.join(dir, 'temp');
  await fs.mkdir(temp);
  const saved = { PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, 'codex-hang.mjs');
  await fs.writeFile(script, "import fs from 'node:fs';\nfs.writeFileSync(process.argv[2], String(process.pid));\nsetInterval(() => {}, 1000);\n");
  const pidFile = path.join(dir, 'codex.pid');
  await fs.writeFile(path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" "${pidFile}"\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "${pidFile}"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
  process.env.TEMP = temp;
  process.env.TMP = temp;
  process.env.TMPDIR = temp;
  const proc = new EventEmitter();
  let exited;
  const done = new Promise((resolve) => { exited = resolve; });
  codexSandboxProbe({ proc, exit: (code) => exited(code) });
  let pid = null;
  for (let i = 0; i < 200 && pid === null; i++) {
    pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '')) || null;
    if (pid === null) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(pid, 'the fake codex started');
  proc.emit('SIGHUP');
  assert.equal(await done, 129);
  assert.throws(() => process.kill(pid, 0), 'the probe\'s codex is stopped');
  assert.deepEqual((await fs.readdir(temp)).filter((n) => n.startsWith('codex-sandbox-probe-')), [], 'the probe folder is removed');
});

test('codexSandboxProbe: runs under the seat overrides, so an escalation is never auto-approved [slow]', { timeout: 60000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-argv-'));
  const saved = { PATH: process.env.PATH };
  t.after(async () => {
    process.env.PATH = saved.PATH;
    await fs.rm(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, 'codex-argv.mjs');
  await fs.writeFile(script, "import fs from 'node:fs';\nimport path from 'node:path';\nconst argv = process.argv.slice(3);\nfs.writeFileSync(process.argv[2], JSON.stringify(argv));\nprocess.stdout.write(fs.readFileSync(path.join(argv[argv.indexOf('-C') + 1], 'codex-probe.txt'), 'utf8'));\n");
  const argvFile = path.join(dir, 'argv.json');
  await fs.writeFile(path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" "${argvFile}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "${argvFile}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
  const result = await codexSandboxProbe();
  assert.equal(result.ok, true, result.text);
  const argv = JSON.parse(await fs.readFile(argvFile, 'utf8'));
  const at = argv.findIndex((a, i) => a === 'approval_policy=never' && argv[i - 1] === '-c');
  assert.ok(at >= 0 && at < argv.indexOf('exec'), `approval_policy=never is a -c override before exec: ${argv.join(' ')}`);
  assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only');
});

test('host ready check: a failed doctor sandbox row is not a refusal when a live read-only probe runs a command', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  const script = path.join(h.bin, 'codex-fake.mjs');
  const body = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const argv = process.argv.slice(2);",
    "if (argv[0] === 'doctor') { process.stdout.write('   \\u2717 sandbox      elevated Windows sandbox provisioning recorded a structured failure\\n'); process.exit(0); }",
    "if (argv.includes('exec')) process.stdout.write(fs.readFileSync(path.join(argv[argv.indexOf('-C') + 1], 'codex-probe.txt'), 'utf8'));",
    '',
  ].join(String.fromCharCode(10));
  await fs.writeFile(script, "if (process.argv.includes('mcp')) { process.stdout.write('[]'); process.exit(0); }\n" + body);
  await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const confirmed = h.launch(['--yes-paid']);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(JSON.parse(confirmed.stdout).codexDoctor, /live read-only probe ran a command/);
});

test('host ready check: a probe that passes after exec_command failures is reported as unstable with a warning, not refused [slow]', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  const script = path.join(h.bin, 'codex-fake.mjs');
  const body = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const argv = process.argv.slice(2);",
    "if (argv[0] === 'doctor') { process.stdout.write('   \\u2717 sandbox      elevated Windows sandbox provisioning recorded a structured failure\\n'); process.exit(0); }",
    "if (argv.includes('exec')) {",
    "  process.stderr.write('ERROR exec_command failed: setup refresh had errors\\nERROR exec_command failed: setup refresh had errors\\n');",
    "  process.stdout.write(fs.readFileSync(path.join(argv[argv.indexOf('-C') + 1], 'codex-probe.txt'), 'utf8'));",
    '}',
    '',
  ].join(String.fromCharCode(10));
  await fs.writeFile(script, "if (process.argv.includes('mcp')) { process.stdout.write('[]'); process.exit(0); }\n" + body);
  await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const r = h.launch(['--yes-paid']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).codexDoctor, /^unstable .*2 exec_command failure/);
  assert.match(r.stderr, /WARNING: the Codex sandbox is intermittent \(2 exec_command failure/);
});

test('host ready check: a missing task-packet.md in the run folder is a warning, not a refusal, and a present one is silent [slow]', async (t) => {
  const missing = await harness(t);
  const first = missing.launch();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /WARNING: .*task-packet\.md not found; run\.json is written, so write the packet there before "review-run phase1 --start" \(no need to rerun this command\)/);
  const present = await harness(t);
  await fs.mkdir(present.run, { recursive: true });
  await fs.writeFile(path.join(present.run, 'task-packet.md'), '# packet\n');
  const second = present.launch();
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stderr, /task-packet\.md not found/);
});

// The fake answers "codex --version" and "codex mcp list --json" (ready check's free checks, no server); the body handles every
// other call.
async function codexShim(h, body) {
  const script = path.join(h.bin, 'codex-fake.mjs');
  const version = "if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.0.0\\n'); process.exit(0); }";
  const mcp = "if (process.argv.includes('mcp')) { process.stdout.write('[]'); process.exit(0); }";
  await fs.writeFile(script, [version, mcp, ...body].join(String.fromCharCode(10)) + String.fromCharCode(10));
  await fs.writeFile(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
}

test('host ready check: a Codex CLI seat with no codex on PATH is refused before run.json is written', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  await fs.rm(path.join(h.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'));
  // A global npm install puts codex in git's folder (/usr/bin), so PATH gets a folder that holds git alone.
  if (process.platform !== 'win32') {
    const gitOnly = path.join(h.dir, 'git-only');
    await fs.mkdir(gitOnly);
    await fs.symlink(spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim(), path.join(gitOnly, 'git'));
    h.env.PATH = h.bin + path.delimiter + gitOnly;
  }
  const r = h.launch();
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /refused: a seat runs on the Codex CLI, but "codex --version" exited [^]*Install the Codex CLI or put it on PATH; nothing was run/);
  await assert.rejects(fs.access(path.join(h.run, 'run.json')));
});

test('host ready check: a codex doctor that exits non-zero or prints nothing is reported as skipped, never as a healthy sandbox [slow]', async (t) => {
  const failing = await harness(t, CODEX_SEATS);
  await codexShim(failing, ["process.stderr.write('unrecognized subcommand doctor\\n');", 'process.exit(2);']);
  const a = failing.launch();
  assert.equal(a.status, 0, a.stderr);
  assert.match(JSON.parse(a.stdout).codexDoctor, /^skipped \("codex doctor" exited 2: unrecognized subcommand doctor\)$/);
  const silent = await harness(t, CODEX_SEATS);
  await codexShim(silent, ['process.exit(0);']);
  const b = silent.launch();
  assert.equal(b.status, 0, b.stderr);
  assert.match(JSON.parse(b.stdout).codexDoctor, /^skipped \("codex doctor" printed nothing\)$/);
});

// The real "codex doctor --summary --no-color" output (codex-cli 0.162.1, Windows) that exits 1, local paths removed.
const DOCTOR_FAILED = fileURLToPath(new URL('./fixtures/codex-doctor/sandbox-failed-summary.txt', import.meta.url));

test('host ready check: the real doctor output with a failed sandbox row and exit 1 is a failure, not "skipped"; the live probe still overrides it [slow]', async (t) => {
  const doctor = `if (argv[0] === 'doctor') { process.stdout.write(fs.readFileSync(${JSON.stringify(DOCTOR_FAILED)}, 'utf8')); process.exit(1); }`;
  const failed = await harness(t, CODEX_SEATS);
  await codexShim(failed, ["import fs from 'node:fs';", 'const argv = process.argv.slice(2);', doctor]);
  const unpaid = failed.launch();
  assert.notEqual(unpaid.status, 0, unpaid.stdout);
  assert.match(unpaid.stderr, /"codex doctor" reports a failed sandbox \(. sandbox +elevated Windows sandbox provisioning recorded a structured failure\)[^]*Add --yes-paid to run it, or --skip-codex-doctor/);
  await assert.rejects(fs.access(path.join(failed.run, 'run.json')));
  const probed = await harness(t, CODEX_SEATS);
  await codexShim(probed, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const argv = process.argv.slice(2);',
    doctor,
    "if (argv.includes('exec')) process.stdout.write(fs.readFileSync(path.join(argv[argv.indexOf('-C') + 1], 'codex-probe.txt'), 'utf8'));",
  ]);
  const confirmed = probed.launch(['--yes-paid']);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(JSON.parse(confirmed.stdout).codexDoctor, /live read-only probe ran a command/);
});

const gitInit = (dir) => {
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'one']]) {
    assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' }).status, 0);
  }
};
const IN_REPO = /is inside the git repository that holds --cd and is not git-ignored[^]*outside the repository, or in a folder the repository ignores/;

test('host ready check: with a Claude CLI seat, a run folder inside the target\'s repository and not ignored is refused before any call [slow]', async (t) => {
  // Run folder beside the target in one repository.
  const beside = await harness(t);
  gitInit(beside.dir);
  const a = beside.launch();
  assert.equal(a.status, 1, a.stdout);
  assert.match(a.stderr, IN_REPO);
  assert.deepEqual(await beside.calls(), [], 'refused before the Claude help check and any paid probe');
  await assert.rejects(fs.access(path.join(beside.run, 'run.json')));
  // Run folder inside the target, the target a subfolder of the repository.
  const inside = await harness(t);
  gitInit(inside.dir);
  const b = inside.launch([], { runDir: path.join(inside.target, 'run') });
  assert.equal(b.status, 1, b.stdout);
  assert.match(b.stderr, IN_TARGET);
  // The target is the repository root and the run folder sits in it.
  const root = await harness(t);
  gitInit(root.target);
  const d = root.launch([], { runDir: path.join(root.target, 'reviews', 'run1') });
  assert.equal(d.status, 1, d.stdout);
  assert.match(d.stderr, IN_TARGET);
});

const IN_TARGET = /is inside the target --cd [^]*count the run's own files as target writes[^]*outside the target; nothing was run/;

test('host ready check: a --cd inside a folder its repository git-ignores is refused (its snapshot hash would never change)', async (t) => {
  // Ignored before the first commit, so git neither tracks nor lists any file of the target.
  const h = await harness(t);
  await fs.writeFile(path.join(h.dir, '.gitignore'), 'target/' + String.fromCharCode(10));
  gitInit(h.dir);
  const r = h.launch([], { runDir: path.join(h.dir, '..', `${path.basename(h.dir)}-run`) });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /is in a folder its git repository ignores[^]*nothing was run/);
});

test('host ready check: a run folder inside the target is refused for every seat type, also in a git-ignored folder', async (t) => {
  const h = await harness(t, { seatA: { transport: 'native' }, seatB: SKILL === 'pair-review' ? { model: 'sonnet', transport: 'native' } : CROSS_SEAT_B });
  gitInit(h.target);
  await fs.writeFile(path.join(h.target, '.gitignore'), 'reviews/' + String.fromCharCode(10));
  const runDir = path.join(h.target, 'reviews', 'run1');
  const r = h.launch([], { runDir });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, IN_TARGET);
  await assert.rejects(fs.access(path.join(runDir, 'run.json')));
});

test('host ready check: a run folder outside the repository, in an ignored folder, or with only native and Codex seats is accepted [slow]', async (t) => {
  // Outside: only the target is a repository.
  const outside = await harness(t);
  gitInit(outside.target);
  const c = outside.launch();
  assert.equal(c.status, 0, c.stderr);
  // Inside the repository, under a folder its .gitignore lists (the audit-input folder sits beside the run folder there too).
  const ignored = await harness(t);
  gitInit(ignored.dir);
  await fs.writeFile(path.join(ignored.dir, '.gitignore'), 'reviews/' + String.fromCharCode(10));
  const runDir = path.join(ignored.dir, 'reviews', 'run1');
  const a2 = ignored.launch([], { runDir });
  assert.equal(a2.status, 0, a2.stderr);
  assert.equal((await readRunDescriptor(runDir)).auditor.outputDir, `${runDir}-audit-input`);
  // Beside the target in one repository, but no actor builds a worktree.
  const nativeSeats = await harness(t, { seatA: { transport: 'native' }, seatB: SKILL === 'pair-review' ? { model: 'sonnet', transport: 'native' } : CROSS_SEAT_B });
  gitInit(nativeSeats.dir);
  const n = nativeSeats.launch();
  assert.equal(n.status, 0, n.stderr);
});

test('host ready check: a run folder whose run.json alone is ignored ("*.json"), or that holds a listed file, is refused [slow]', async (t) => {
  // "*.json" ignores run.json but not the run's findings (.md) and briefs (.txt), which a CLI seat's snapshot would copy.
  const json = await harness(t);
  await fs.writeFile(path.join(json.dir, '.gitignore'), '*.json' + String.fromCharCode(10));
  gitInit(json.dir);
  const a = json.launch();
  assert.equal(a.status, 1, a.stdout);
  assert.match(a.stderr, IN_REPO);
  // Every probed name is ignored, but a file already in the run folder is re-included and so listed by git.
  const listed = await harness(t);
  await fs.writeFile(path.join(listed.dir, '.gitignore'), ['run/*', '!run/notes.md', 'run-audit-input/', ''].join(String.fromCharCode(10)));
  gitInit(listed.dir);
  await fs.mkdir(listed.run);
  await fs.writeFile(path.join(listed.run, 'notes.md'), 'peer notes\n');
  const b = listed.launch();
  assert.equal(b.status, 1, b.stdout);
  assert.match(b.stderr, IN_REPO);
  // Control: the same rules with no listed file in the run folder pass.
  const control = await harness(t);
  await fs.writeFile(path.join(control.dir, '.gitignore'), ['run/*', '!run/notes.md', 'run-audit-input/', ''].join(String.fromCharCode(10)));
  gitInit(control.dir);
  const c = control.launch();
  assert.equal(c.status, 0, c.stderr);
});

test('host ready check: a .gitignore that re-includes the seat-switch journal or the replaced/ archive is refused [slow]', async (t) => {
  for (const reinclude of ['!run/seat-switches.json', '!run/replaced/']) {
    const h = await harness(t);
    await fs.writeFile(path.join(h.dir, '.gitignore'), ['run/*', reinclude, 'run-audit-input/', ''].join(String.fromCharCode(10)));
    gitInit(h.dir);
    const r = h.launch();
    assert.equal(r.status, 1, `${reinclude}: ${r.stdout}`);
    assert.match(r.stderr, IN_REPO, reinclude);
  }
});
test('host ready check: a tracked --cd whose repository ignores dot-files (".*") is accepted, not taken as an ignored folder', async (t) => {
  const h = await harness(t, { seatA: { transport: 'native' }, seatB: SKILL === 'pair-review' ? { model: 'sonnet', transport: 'native' } : CROSS_SEAT_B });
  await fs.writeFile(path.join(h.target, '.gitignore'), ['.*', '!.gitignore', '*-probe', ''].join(String.fromCharCode(10)));
  gitInit(h.target);
  await fs.writeFile(path.join(h.target, 'file.txt'), 'edited\n');
  const r = h.launch();
  assert.equal(r.status, 0, r.stderr);
  // The changed files with their hashes, so a later drift refusal can name them.
  const list = JSON.parse(await fs.readFile(path.join(h.run, 'fingerprint-files.json'), 'utf8'));
  assert.deepEqual(Object.keys(list.files), ['file.txt']);
  assert.match(list.head, /^[0-9a-f]{40}$/);
});

test('host ready check: an unsupported route is refused before any paid probe runs', async (t) => {
  const h = await harness(t, CODEX_SEATS);
  await codexShim(h, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const here = path.dirname(fileURLToPath(import.meta.url));",
    "fs.appendFileSync(path.join(here, 'codex-calls.log'), process.argv.slice(2).join(' ') + '\\n');",
    "if (process.argv[2] === 'doctor') process.stdout.write('   \\u2717 sandbox      failed\\n');",
  ]);
  const r = h.launch(['--host', 'codex', '--yes-paid']);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /refused: actor/);
  const log = await fs.readFile(path.join(h.bin, 'codex-calls.log'), 'utf8');
  assert.match(log, /^doctor/m, 'the free doctor check ran');
  assert.doesNotMatch(log, /^exec/m, 'the support table refused the run before the paid probe');
});

test('host ready check: --exec and --exec-in are refused with --host instead of being ignored', async (t) => {
  const h = await harness(t);
  const r = h.launch(['--exec-in', h.target, 'echo hi']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--exec, --exec-file, --exec-in and --exec-in-file are not used with --host/);
});

test('--host --repo records each extra repository and its snapshotHash in run.json, never the target itself [slow]', async (t) => {
  const h = await harness(t);
  const extra = path.join(h.dir, 'extra');
  await fs.mkdir(extra);
  await fs.writeFile(path.join(extra, 'lib.txt'), 'library\n');
  // On Windows the target written in another case ("c:\..." for "C:\...") is still the target.
  const r = h.launch(['--repo', extra, '--repo', h.target, ...(process.platform === 'win32' ? ['--repo', h.target.toLowerCase()] : [])]);
  assert.equal(r.status, 0, r.stderr);
  const desc = await readRunDescriptor(h.run);
  assert.equal(desc.extraRepos.length, 1);
  assert.equal(desc.extraRepos[0].dir, path.resolve(extra));
  assert.match(desc.extraRepos[0].snapshotHash, /^[0-9a-f]{64}$/);
});

test('host ready check: a repository whose .gitignore has CRLF line endings and a blank line (git then reports every folder path ignored) still refuses a run folder inside it, and still accepts an ignored one [slow]', async (t) => {
  const crlf = String.fromCharCode(13, 10);
  const refused = await harness(t);
  gitInit(refused.dir);
  await fs.writeFile(path.join(refused.dir, '.gitignore'), ['node_modules/', '', 'dist/', ''].join(crlf));
  const a = refused.launch();
  assert.equal(a.status, 1, a.stdout);
  assert.match(a.stderr, IN_REPO);
  const accepted = await harness(t);
  gitInit(accepted.dir);
  await fs.writeFile(path.join(accepted.dir, '.gitignore'), ['reviews/', '', 'dist/', ''].join(crlf));
  const runDir = path.join(accepted.dir, 'reviews', 'run1');
  const b = accepted.launch([], { runDir });
  assert.equal(b.status, 0, b.stderr);
});

test('round 4 F2: on Windows a background process an --exec command leaves running is stopped and named in the result', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ready check leftover '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'child.js'), "require('fs').writeFileSync(require('path').join(__dirname, 'pid.txt'), String(process.pid));\nsetTimeout(() => {}, 120000);\n");
  // The command waits until the child has written its pid (a fixed wait loses the race on a busy machine).
  await fs.writeFile(path.join(dir, 'wait.js'), "const f = require('path').join(__dirname, 'pid.txt'); const end = Date.now() + 60000;\n(function w() { if (!require('fs').existsSync(f) && Date.now() < end) setTimeout(w, 50); })();\n");
  const out = path.join(dir, 'pre.json');
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', dir, '--exec', `start "" /B "${process.execPath}" child.js & "${process.execPath}" wait.js`, '--out', out], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  const pid = Number(await fs.readFile(path.join(dir, 'pid.txt'), 'utf8'));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  if (alive) process.kill(pid);
  assert.equal(alive, false, 'the background process was stopped');
  assert.match(r.stderr, /the command left 1 process\(es\) running \(pid \d+\); they were stopped/);
  const result = JSON.parse(await fs.readFile(out, 'utf8'));
  assert.equal(JSON.stringify(result).includes('"leftoversStopped":['), true);
  // Round 5 F9: a detached grandchild whose launcher already exited is found too (the parent chain is broken), and on a
  // timeout it is stopped with the command; the command's output and exit code are unchanged.
  await fs.writeFile(path.join(dir, 'launch.js'), [
    "const fs = require('fs'), path = require('path'), pidFile = path.join(__dirname, 'pid.txt');",
    "require('child_process').spawn(process.execPath, [path.join(__dirname, 'child.js')], { detached: true, stdio: 'ignore' }).unref();",
    "const wait = () => (fs.existsSync(pidFile) ? console.log('launched') : setTimeout(wait, 50));",
    'wait();', ''].join('\n'));
  const isAlive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
  // The timeout counts the job wrapper's start (PowerShell, several seconds on a busy machine), so it leaves room for it.
  for (const [extra, timedOut] of [[[], false], [['--timeout', '40'], true]]) {
    await fs.rm(path.join(dir, 'pid.txt'), { force: true });
    const tail = timedOut ? ' & ping -n 90 127.0.0.1 >NUL' : ' & exit 3';
    const o = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', dir, '--exec', `"${process.execPath}" launch.js${tail}`, '--out', out, ...extra], { encoding: 'utf8', timeout: 120000 });
    assert.equal(o.status, 0, o.stderr);
    const orphan = Number(await fs.readFile(path.join(dir, 'pid.txt'), 'utf8'));
    const left = isAlive(orphan);
    if (left) process.kill(orphan);
    assert.equal(left, false, `the orphan was stopped (${timedOut ? 'timeout' : 'normal exit'})`);
    const cmd = JSON.parse(await fs.readFile(out, 'utf8')).tier2.results[0];
    if (timedOut) assert.equal(cmd.timedOut, true);
    else {
      assert.equal(cmd.exitCode, 3, JSON.stringify(cmd));
      assert.match(cmd.stdout, /^launched\r?\n$/);
      assert.equal(cmd.stderr, '', 'no wrapper output in the command stderr');
      assert.deepEqual(cmd.leftoversStopped, [orphan]);
    }
  }
});

test('on Windows the job helper DLL is built once, replaced when it cannot load, and its path never reaches the command', { skip: process.platform !== 'win32' }, async (t) => {
  // A private cache folder keeps this test off the shared cached DLL.
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ready-jobdll-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, 'envs.js'), "console.log(Object.keys(process.env).filter((k) => /^READY_EXEC_/i.test(k)).join(',') || 'none');\n");
  const out = path.join(temp, 'pre.json');
  const cache = path.join(temp, 'job-cache');
  const run = () => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'ready.mjs'), '--cd', temp, '--exec', `"${process.execPath}" envs.js`, '--out', out], { encoding: 'utf8', timeout: 120000, env: { ...process.env, TEMP: temp, TMP: temp, REVIEW_JOB_CACHE_DIR: cache } });
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const dlls = async () => (await fs.readdir(cache)).filter((n) => /^review-ready-job-.*\.dll/.test(n));
  const first = run();
  assert.doesNotMatch(first.stderr, /could not run in a job object/);
  assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).tier2.results[0].stdout.trim(), 'none');
  const built = await dlls();
  assert.equal(built.length, 1, `one DLL and no leftover .tmp: ${built}`);
  await fs.writeFile(path.join(cache, built[0]), 'not an assembly');
  const broken = run();
  assert.match(broken.stderr, /could not run in a job object/);
  assert.deepEqual(await dlls(), [], 'the broken DLL was removed');
  const again = run();
  assert.doesNotMatch(again.stderr, /could not run in a job object/);
  assert.deepEqual(await dlls(), built, 'the DLL was built again');
});

test('field run: the host ready check warns when the task packet names the run folder, before phase1 --start refuses it', async (t) => {
  const h = await harness(t);
  await fs.mkdir(path.join(h.run, 'evidence'), { recursive: true });
  await fs.writeFile(path.join(h.run, 'evidence', 'tier2.log'), 'ok\n');
  await fs.writeFile(path.join(h.run, 'task-packet.md'), `- [AC-1] tests pass: see \`${path.join(h.run, 'evidence', 'tier2.log')}\`\n`);
  const r = h.launch();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARNING: the task packet names this run folder \(.*\); "review-run phase1 --start" will refuse it/);
  const clean = path.join(h.dir, 'run-clean');
  await fs.mkdir(clean, { recursive: true });
  await fs.writeFile(path.join(clean, 'task-packet.md'), '- [AC-1] tests pass\n');
  assert.doesNotMatch(h.launch([], { runDir: clean }).stderr, /names this run folder/);
});

test('field run: the host ready check warns about a change over 8,000 tracked lines, and not about a small one or a plain folder', async (t) => {
  const h = await harness(t);
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: h.target, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const plain = h.launch([], { runDir: path.join(h.dir, 'run-plain') });
  assert.doesNotMatch(plain.stderr, /the change under review is large/, 'a plain folder has no change to measure');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await fs.writeFile(path.join(h.target, 'file.txt'), 'small\n');
  const small = h.launch([], { runDir: path.join(h.dir, 'run-small') });
  assert.equal(small.status, 0, small.stderr);
  assert.doesNotMatch(small.stderr, /the change under review is large/);
  await fs.writeFile(path.join(h.target, 'file.txt'), Array.from({ length: 8001 }, (_, i) => `line ${i}`).join('\n') + '\n');
  const large = h.launch([], { runDir: path.join(h.dir, 'run-large') });
  assert.equal(large.status, 0, large.stderr);
  assert.match(large.stderr, /WARNING: the change under review is large \(1 changed file\(s\), 8002 changed line\(s\) in tracked files\)/);
});

test('field run: --keep-target-copy writes <run-dir>-target-copy and target-copy.json; without it nothing is copied', async (t) => {
  const h = await harness(t);
  t.after(() => fs.rm(`${h.run}-target-copy`, { recursive: true, force: true }));
  const r = h.launch(['--keep-target-copy']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /ready: kept a copy of the target as reviewed: .*-target-copy \(1 file\(s\), 8 byte\(s\), each checked against its source\)/);
  assert.equal(await fs.readFile(path.join(`${h.run}-target-copy`, 'file.txt'), 'utf8'), 'content\n');
  const record = JSON.parse(await fs.readFile(path.join(h.run, 'target-copy.json'), 'utf8'));
  assert.deepEqual([record.copied, record.files, record.verified], [true, 1, true]);
  const plainRun = path.join(h.dir, 'run-no-copy');
  assert.equal(h.launch([], { runDir: plainRun }).status, 0);
  await assert.rejects(fs.access(`${plainRun}-target-copy`), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(plainRun, 'target-copy.json')), { code: 'ENOENT' });
});

test('runFolderInRepo: with --keep-target-copy the <run-dir>-target-copy folder is checked too', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'run folder copy '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: dir, encoding: 'utf8' }).status, 0);
  git('init', '-q');
  await fs.writeFile(path.join(dir, '.gitignore'), 'run/\nrun-audit-input/\n');
  const run = path.join(dir, 'run');
  const seats = { seatA: { runtime: 'claude', transport: 'cli' }, seatB: { runtime: 'codex', transport: 'cli' }, auditor: { runtime: 'codex', transport: 'cli' }, verifiers: [] };
  assert.equal(await runFolderInRepo(dir, run, seats), null);
  assert.equal(await runFolderInRepo(dir, run, seats, true), `${run}-target-copy`);
});

test('readReviewRules: a --cd deep in a repository also reads the REVIEW.md of each folder between it and the root, nearest first, each once', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review rules nested '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  const deep = path.join(dir, 'a', 'b', 'c');
  await fs.mkdir(deep, { recursive: true });
  await fs.writeFile(path.join(dir, 'REVIEW.md'), 'root rules\n');
  await fs.writeFile(path.join(dir, 'a', 'REVIEW.md'), 'a rules\n');
  await fs.writeFile(path.join(deep, 'REVIEW.md'), 'c rules\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'rules');
  const rules = await readReviewRules([deep]);
  assert.deepEqual(rules.record.files.map((f) => f.path), ['a/b/c/REVIEW.md', 'a/REVIEW.md', 'REVIEW.md'], 'a/b has none and is skipped');
  assert.match(rules.text, /c rules\n[\s\S]*a rules\n[\s\S]*root rules\n$/);
  const both = await readReviewRules([deep, path.join(dir, 'a')]);
  assert.deepEqual(both.record.files.map((f) => f.path), ['a/b/c/REVIEW.md', 'a/REVIEW.md', 'REVIEW.md'], 'a shared parent is read once');
});

async function gitTarget(h) {
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: h.target, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(h.target, 'gone.txt'), 'x\n');
  await fs.writeFile(path.join(h.target, 'old.txt'), 'rename me with enough content to be a rename\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  return { git, base: git('rev-parse', 'HEAD').stdout.trim() };
}

test('--host --base writes changed-files.json with the committed, edited, untracked, renamed and deleted paths, and coverage reads it [slow]', async (t) => {
  const h = await harness(t);
  const { git, base } = await gitTarget(h);
  await fs.writeFile(path.join(h.target, 'committed.txt'), 'c\n');
  git('add', '.');
  git('commit', '-q', '-m', 'two');
  git('mv', 'old.txt', 'renamed.txt');
  await fs.rm(path.join(h.target, 'gone.txt'));
  await fs.writeFile(path.join(h.target, 'file.txt'), 'edited\n');
  await fs.writeFile(path.join(h.target, 'new.txt'), 'untracked\n');
  const r = h.launch(['--base', base.slice(0, 8)]);
  assert.equal(r.status, 0, r.stderr);
  const listed = JSON.parse(await fs.readFile(path.join(h.run, 'changed-files.json'), 'utf8'));
  assert.deepEqual([...listed].sort(), ['committed.txt', 'file.txt', 'gone.txt', 'new.txt', 'old.txt', 'renamed.txt']);
  assert.deepEqual([...await changedFilesOf(await readRunDescriptor(h.run))].sort(), [...listed].sort());
});

test('--host --base: the file does not change the snapshot hash, and a run without --base writes none and keeps the whole-target scope [slow]', async (t) => {
  const h = await harness(t);
  const { base } = await gitTarget(h);
  await fs.writeFile(path.join(h.target, 'file.txt'), 'edited\n');
  const before = await computeSnapshotHash(h.target);
  const r = h.launch(['--base', base]);
  assert.equal(r.status, 0, r.stderr);
  await fs.access(path.join(h.run, 'changed-files.json'));
  assert.equal(await computeSnapshotHash(h.target), before, 'the target hash ignores the run folder');
  assert.equal((await readRunDescriptor(h.run)).fingerprint.snapshotHash, before);
  const plain = await harness(t);
  await gitTarget(plain);
  assert.equal(plain.launch().status, 0);
  await assert.rejects(fs.access(path.join(plain.run, 'changed-files.json')));
  assert.equal(await changedFilesOf(await readRunDescriptor(plain.run)), null);
});

test('--host --base: a base with nothing changed writes no list; a non-commit, a non-ancestor and a non-git target are refused before run.json [slow]', async (t) => {
  const h = await harness(t);
  const { git } = await gitTarget(h);
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const quiet = h.launch(['--base', head]);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stderr, /nothing changed since --base/);
  await assert.rejects(fs.access(path.join(h.run, 'changed-files.json')));
  const bad = await harness(t);
  const { git: git2, base } = await gitTarget(bad);
  const notCommit = bad.launch(['--base', 'no-such-ref']);
  assert.equal(notCommit.status, 1);
  assert.match(notCommit.stderr, /--base no-such-ref is not a commit/);
  git2('checkout', '-q', '-b', 'other');
  await fs.writeFile(path.join(bad.target, 'o.txt'), 'o\n');
  git2('add', '.');
  git2('commit', '-q', '-m', 'other');
  const otherTip = git2('rev-parse', 'HEAD').stdout.trim();
  git2('checkout', '-q', base);
  git2('checkout', '-q', '-B', 'main');
  const notAncestor = bad.launch(['--base', otherTip]);
  assert.equal(notAncestor.status, 1);
  assert.match(notAncestor.stderr, /is not an ancestor of HEAD/);
  await assert.rejects(fs.access(path.join(bad.run, 'run.json')));
  const plain = await harness(t);
  const noGit = plain.launch(['--base', 'HEAD']);
  assert.equal(noGit.status, 1);
  assert.match(noGit.stderr, /needs a git repository/);
  await assert.rejects(fs.access(path.join(plain.run, 'run.json')));
});
