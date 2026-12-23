import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readConfig, validateConfig, resolveConfig, configPath, canonicalSkill, PAIR_REVIEW_DEPRECATION, deprecationFor } from '../review-config.mjs';
import { unresolvedModels, modelIdentity, inferProviderByPrefix, experimentalWarnings, checkModels } from '../model-identity.mjs';
import { findCopies, duplicateCopyProblem } from '../copy-detect.mjs';
import { readRunDescriptor, writeRunDescriptor, allowedRecipients, actorProviders, RunDescriptorError } from '../run-descriptor.mjs';
import { buildReport, renderText, renderMarkdown, renderHtml, renderChat } from '../build-report.mjs';

const SCRIPTS = fileURLToPath(new URL('../', import.meta.url));

async function tmp(t, prefix = 'compat route ') {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// saved-cross-none: setup refuses mode none for cross-review, and readConfig must refuse it too.
test('saved-cross-none: a hand-made cross-review config with mode none is refused by readConfig; pair-review keeps none', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'cross-review.json');
  const config = (mode) => ({
    version: 2, skill: 'cross-review', mode,
    reviewers: { A: { provider: 'anthropic', runtime: 'claude', model: 'opus', effort: 'default' }, B: { provider: 'openai', runtime: 'codex', model: 'gpt-6.2-sol', effort: 'default' } },
  });
  await fs.writeFile(file, JSON.stringify(config('none')));
  await assert.rejects(readConfig(file, 'cross-review'), /holds saved choices this version cannot use \(.*mode none.*\); run reset, then setup/);
  await fs.writeFile(file, JSON.stringify(config('adversarial')));
  assert.equal((await readConfig(file, 'cross-review')).mode, 'adversarial');
  // A run (not a saved default) may still be lite: validateConfig without the saved flag accepts none.
  assert.equal(validateConfig(config('none'), 'cross-review').mode, 'none');
  const pair = path.join(dir, 'pair-review.json');
  await fs.writeFile(pair, JSON.stringify({
    version: 2, skill: 'pair-review', mode: 'none',
    reviewers: { A: { provider: 'anthropic', runtime: 'claude', model: 'opus', effort: 'default' }, B: { provider: 'anthropic', runtime: 'claude', model: 'sonnet', effort: 'default' } },
  }));
  assert.equal((await readConfig(pair, 'pair-review')).mode, 'none');
});

test('every historical skill name is accepted: cross-array is cross-review, config and run.json alike', async (t) => {
  assert.equal(canonicalSkill('cross-array'), 'cross-review');
  assert.equal(canonicalSkill('pair-review'), 'pair-review');
  assert.equal(path.basename(configPath('cross-array', { REVIEW_SKILLS_CONFIG_DIR: path.resolve('x') })), 'cross-review.json');
  const config = {
    version: 2, skill: 'cross-array', mode: 'adversarial',
    reviewers: { A: { provider: 'anthropic', runtime: 'claude', model: 'opus', effort: 'default' }, B: { provider: 'openai', runtime: 'codex', model: 'gpt-6.2-sol', effort: 'default' } },
  };
  assert.equal(validateConfig(config, 'cross-review').skill, 'cross-review');
  assert.equal(validateConfig(config, 'cross-array').skill, 'cross-review');
  const dir = await tmp(t);
  const desc = descriptorFor(dir, { skill: 'cross-array', flags: { falsification: false, mode: 'adversarial' } });
  await writeRunDescriptor(path.join(dir, 'run'), desc);
  const read = await readRunDescriptor(path.join(dir, 'run'));
  assert.equal(read.skill, 'cross-array', 'an old run.json is read as written, never rewritten');
});

test('Cross-Array same-vendor mode: two distinct models of one vendor are accepted by cross-review, adversarial; a repeat is refused', () => {
  const claude = resolveConfig(null, 'cross-review', { a: 'opus', 'b-provider': 'anthropic', b: 'sonnet' });
  assert.deepEqual([claude.reviewers.A.runtime, claude.reviewers.B.runtime, claude.mode], ['claude', 'claude', 'adversarial']);
  const codex = resolveConfig(null, 'cross-review', { 'a-provider': 'openai', a: 'gpt-6.2-astra', b: 'gpt-6.2-sol' });
  assert.deepEqual([codex.reviewers.A.runtime, codex.reviewers.B.runtime], ['codex', 'codex']);
  assert.throws(() => resolveConfig(null, 'cross-review', { a: 'opus', 'b-provider': 'anthropic', b: 'opus', 'b-effort': 'high' }), /two distinct models/);
  assert.throws(() => resolveConfig(null, 'cross-review', { a: 'opus', 'b-provider': 'anthropic', b: 'claude-opus-5-5' }), /two distinct models/, 'an alias of the same model is the same model');
  assert.throws(() => resolveConfig(null, 'cross-review', { a: 'opus', 'b-provider': 'anthropic', b: 'sonnet', mode: 'collaborate' }), /Invalid review mode/);
  assert.throws(() => resolveConfig(null, 'cross-review', { 'a-provider': 'openai', a: 'gpt-6.2-sol', 'b-provider': 'anthropic', b: 'sonnet' }), /seat A to run on the Claude harness/);
  // The two-vendor default is unchanged.
  const mixed = resolveConfig(null, 'cross-review', { a: 'opus', b: 'gpt-6.2-sol' });
  assert.deepEqual([mixed.reviewers.A.provider, mixed.reviewers.B.provider], ['anthropic', 'openai']);
  // Pair-review: aliases of one model are the same model too.
  assert.throws(() => resolveConfig(null, 'pair-review', { a: 'sonnet', b: 'claude-sonnet-5-5' }), /two distinct models/);
});

test('alias resolution: an unresolved model name is reported, a catalog name or a family alias resolves', () => {
  const seats = (a, b) => ({ A: { model: a, provider: 'anthropic', runtime: 'claude' }, B: { model: b, provider: 'openai', runtime: 'codex' } });
  assert.deepEqual(unresolvedModels(seats('opus', 'gpt-6.2-sol')), []);
  assert.deepEqual(unresolvedModels(seats('claude-opus-5-5', 'gpt-6.2-sol')), []);
  const bad = unresolvedModels(seats('opuss', 'gpt-9-future'));
  assert.deepEqual(bad.map((b) => [b.role, b.model]), [['A', 'opuss'], ['B', 'gpt-9-future']]);
  assert.equal(modelIdentity('claude-opus-5-5', 'anthropic').id, modelIdentity('opus', 'anthropic').id);
});

test('a model outside the catalog runs with a warning but blocks a qualified READY claim; the provider is told by prefix', () => {
  assert.deepEqual(['gpt-99-uncataloged', 'o4-mini', 'codex-x', 'claude-new-9', 'fable-7', 'my-own'].map((m) => inferProviderByPrefix(m)), ['openai', 'openai', 'openai', 'anthropic', 'anthropic', null]);
  const actors = { A: { model: 'opus', provider: 'anthropic', runtime: 'claude' }, B: { model: 'gpt-99-uncataloged', provider: 'openai', runtime: 'codex' }, auditor: { model: 'sonnet', provider: 'anthropic', runtime: 'claude' } };
  assert.deepEqual(experimentalWarnings(actors), ['seat B model "gpt-99-uncataloged" is not in the catalog: experimental, not qualified']);
  const check = checkModels({ seats: actors, writer: { kind: 'human' } });
  assert.equal(check.ok, true);
  assert.equal(check.readyPossible, false);
  assert.match(check.readyBlockers.join(' '), /seat B model "gpt-99-uncataloged" is not in the catalog: experimental, not qualified: READY is impossible/);
  const listed = checkModels({ seats: { ...actors, B: { ...actors.B, model: 'gpt-6.2-sol' } }, writer: { kind: 'human' } });
  assert.equal(listed.readyPossible, true);
});

test('the Pair-Review notice is one text, only for pair-review, and review-config show/setup print it on stdout [slow]', async (t) => {
  assert.equal(deprecationFor('cross-review'), null);
  assert.equal(deprecationFor('pair-review'), PAIR_REVIEW_DEPRECATION);
  assert.match(PAIR_REVIEW_DEPRECATION, /^Pair-Review is deprecated and still works in this release\. For new reviews use cross-review \(\/cross-review\) and pick two different models from the same vendor\./);
  const dir = await tmp(t);
  const env = { ...process.env, REVIEW_SKILLS_CONFIG_DIR: dir, REVIEW_SKILLS_HOME: dir };
  const run = (...args) => spawnSync(process.execPath, [path.join(SCRIPTS, 'review-config.mjs'), ...args], { encoding: 'utf8', env });
  const pair = path.basename(path.resolve(SCRIPTS, '..')) === 'pair-review';
  const setup = pair ? ['setup', '--a', 'opus', '--b', 'sonnet'] : ['setup', '--a', 'opus', '--b', 'gpt-6.2-sol'];
  const saved = run(...setup);
  assert.equal(saved.status, 0, saved.stderr);
  const show = run('show');
  assert.equal(show.status, 0, show.stderr);
  for (const out of [saved, show]) {
    const json = JSON.parse(out.stdout);
    assert.equal(json.deprecation ?? null, pair ? PAIR_REVIEW_DEPRECATION : null);
    assert.equal(out.stderr, '', 'nothing on stderr: PowerShell 5.1 turns stderr into a failure');
  }
});

test('the report carries the Pair-Review notice in its footer and as a deprecation field, in every format', () => {
  const manifest = {
    status: 'completed', mode: 'adversarial', topology: 'same-vendor', run_id: 'abcdef123456',
    reviewers: [{ role: 'A', provider: 'anthropic', transport: 'native' }, { role: 'B', provider: 'anthropic', transport: 'cli' }],
    exchange: { blinded: true, auditor: 'fresh-context', audit_depth: 'full' }, falsification: { requested: false, verifiers_run: 0 },
    support: [{ role: 'A', runtime: 'claude', transport: 'native', status: 'supported' }], seat_usage: { A: {}, B: {}, auditor: {} },
  };
  const own = buildReport({ findingsDoc: { findings: [] }, manifest, packetText: '', seatTexts: {} });
  assert.equal(own.deprecation, deprecationFor(own.generator.skill), 'a report names the notice of the skill that built it');
  const report = { ...own, generator: { ...own.generator, skill: 'pair-review' }, deprecation: PAIR_REVIEW_DEPRECATION };
  for (const text of [renderText(report), renderMarkdown(report), renderHtml(report), renderChat(report)]) assert.ok(text.includes('Pair-Review is deprecated and still works in this release'), text.slice(-400));
  assert.match(renderText(report), /same vendor, two distinct models \| adversarial mode/);
  assert.doesNotMatch(renderText({ ...report, topology: 'cross-vendor' }), /same vendor, two distinct models/);
  const none = { ...report, deprecation: null };
  for (const text of [renderText(none), renderMarkdown(none), renderHtml(none), renderChat(none)]) assert.ok(!text.includes('deprecated'));
});

function descriptorFor(dir, over = {}) {
  const actor = (role, extra = {}) => ({
    role, provider: 'anthropic', runtime: 'claude', model: 'opus', effort: null, transport: 'cli', sessionId: null, resultPath: null, worktreePath: null,
    outputDir: path.join(dir, 'run', role), ...extra,
  });
  return {
    skill: 'pair-review', skillDir: SCRIPTS, targetDir: dir, host: 'claude-code', flags: { falsification: false, mode: 'collaborate' }, fingerprint: null,
    seatA: actor('A', { model: 'opus' }), seatB: actor('B', { model: 'sonnet' }), auditor: actor('auditor', { model: 'opus', transport: 'native' }), verifiers: [],
    ...over,
  };
}

// hand-edited-auditor-vendor: an OpenAI auditor on a Claude pair is refused once the run froze its recipients.
test('hand-edited-auditor-vendor: an auditor on a vendor the run was not authorized for is refused on read, with the way out', async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, 'run');
  const desc = descriptorFor(dir, { recipients: ['anthropic'] });
  await writeRunDescriptor(runDir, desc);
  assert.deepEqual(allowedRecipients(await readRunDescriptor(runDir)), ['anthropic']);
  const file = path.join(runDir, 'run.json');
  const edited = JSON.parse(await fs.readFile(file, 'utf8'));
  edited.auditor = { ...edited.auditor, provider: 'openai', runtime: 'codex', model: 'gpt-6.2-sol', transport: 'cli' };
  await fs.writeFile(file, JSON.stringify(edited));
  await assert.rejects(readRunDescriptor(runDir), (err) => {
    assert.ok(err instanceof RunDescriptorError);
    assert.match(err.message, /actor "auditor" runs on provider "openai", which is not allowed by the request record of this run \(recipients: anthropic\)/);
    assert.match(err.message, /start a new run: review-config seats, then ready check/);
    return true;
  });
  // A verifier counts too.
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(path.join(runDir, 'run.json'), 'utf8')), auditor: desc.auditor, verifiers: [{ ...desc.auditor, role: 'verifier-1', provider: 'openai', runtime: 'codex', model: 'gpt-6.2-sol', transport: 'cli', outputDir: path.join(dir, 'v1') }] }));
  await assert.rejects(readRunDescriptor(runDir), /actor "verifiers\[0\]" runs on provider "openai"/);
});

test('a run.json from before recipients existed reads as written, and its recipients are the vendors its actors use', async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, 'run');
  await writeRunDescriptor(runDir, descriptorFor(dir));
  const desc = await readRunDescriptor(runDir);
  assert.equal(desc.recipients, undefined);
  assert.deepEqual(actorProviders(desc), ['anthropic']);
  assert.deepEqual(allowedRecipients(desc), ['anthropic']);
  const bad = descriptorFor(dir, { recipients: [] });
  await assert.rejects(writeRunDescriptor(path.join(dir, 'run2'), bad), /"recipients" must be a non-empty list of providers/);
  await assert.rejects(writeRunDescriptor(path.join(dir, 'run3'), descriptorFor(dir, { recipients: ['nobody'] })), /"recipients" must be a non-empty list of providers/);
});

// Codex duplicate copies: a plugin install plus a manual copy of the same skill.
async function skillCopy(root, rel, skill) {
  const dir = path.join(root, ...rel.split('/'));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\ndescription: x\n---\n`);
  return dir;
}

test('duplicate copies: a plugin install plus a manual ~/.agents/skills or ~/.codex/skills copy is found, one copy alone is not', async (t) => {
  const home = await tmp(t);
  const plugin = await skillCopy(home, '.codex/plugins/cache/skillarray/cross-review/1.2.4/skills/cross-review', 'cross-review');
  assert.equal(duplicateCopyProblem(await findCopies({ skill: 'cross-review', home }), { running: plugin }), null);
  const manual = await skillCopy(home, '.agents/skills/cross-review', 'cross-review');
  const other = await skillCopy(home, '.codex/skills/cross-review', 'cross-review');
  await skillCopy(home, '.agents/skills/pair-review', 'pair-review');
  await skillCopy(home, '.agents/skills/notes', 'notes');
  const found = await findCopies({ skill: 'cross-review', home });
  assert.deepEqual(found.plugin, [plugin]);
  assert.deepEqual([...found.manual].sort(), [manual, other].sort());
  const problem = duplicateCopyProblem(found, { running: plugin });
  assert.match(problem, /cross-review is installed twice/);
  assert.match(problem, /--use-copy <path>/);
  assert.ok([plugin, manual, other].every((p) => problem.includes(p)), problem);
  // Choosing a listed copy that is the running one clears the stop; choosing another names the command to run from it.
  assert.equal(duplicateCopyProblem(found, { running: plugin, useCopy: plugin }), null);
  assert.match(duplicateCopyProblem(found, { running: plugin, useCopy: manual }), /is not the copy running this command .*run the ready check from that copy's scripts folder/);
  assert.match(duplicateCopyProblem(found, { running: plugin, useCopy: path.join(home, 'elsewhere') }), /is not one of the copies found/);
});

test('duplicate copies: a copy another skill name owns, or a manual copy alone, is not a duplicate', async (t) => {
  const home = await tmp(t);
  const manual = await skillCopy(home, '.agents/skills/cross-review', 'cross-review');
  assert.equal(duplicateCopyProblem(await findCopies({ skill: 'cross-review', home }), { running: manual }), null);
  await skillCopy(home, '.codex/plugins/cache/m/pair-review/1.0.0/skills/pair-review', 'pair-review');
  assert.equal(duplicateCopyProblem(await findCopies({ skill: 'cross-review', home }), { running: manual }), null);
});
