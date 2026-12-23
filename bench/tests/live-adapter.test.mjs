// Provider-independent tests for the PURE functions in ../adapters/live.mjs
// (parseFindingsBlock, renderBrief, mapClaudeCliResult) -- no spawned
// process, no provider credentials, no network. The spawn-based runArm
// itself is exercised only by bench/live-smoke.mjs under
// SKILLARRAY_LIVE_SMOKE=1, never here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFindingsBlock, renderBrief, mapClaudeCliResult, runArm, skillarrayUsage, skillarrayArgs, buildSkillarraySystemPrompt, skillarrayFindingsPath, renderVerifyBrief, applyVerdicts, deps, CLAUDE_ALONE_ARGS, SKILLARRAY_USAGE_DEVIATION } from '../adapters/live.mjs';
import { aggregateArms } from '../run-comparison.mjs';
import { newTokens } from '../tokens.mjs';

async function withTmpDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'live-adapter-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('parseFindingsBlock: a well-formed fenced json block with findings parses cleanly', () => {
  const text = [
    'Here is my review.',
    '',
    '```json',
    '{"findings": [{"id": "F1", "location": "src/x.py:10", "severity": "HIGH", "evidence": ["bad thing"]}]}',
    '```',
  ].join('\n');
  const result = parseFindingsBlock(text);
  assert.equal(result.error, undefined);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].id, 'F1');
});

test('parseFindingsBlock: an empty findings array is valid (reviewer found nothing)', () => {
  const text = '```json\n{"findings": []}\n```';
  const result = parseFindingsBlock(text);
  assert.deepEqual(result.findings, []);
});

test('parseFindingsBlock: no fenced json block at all is reported as an error, never silently empty', () => {
  const result = parseFindingsBlock('I reviewed the code and found nothing worth a structured block.');
  assert.ok(result.error);
  assert.equal(result.findings, undefined);
});

test('parseFindingsBlock: a fenced block that is not valid JSON is reported as an error', () => {
  const result = parseFindingsBlock('```json\n{not valid json\n```');
  assert.ok(result.error);
});

test('parseFindingsBlock: a fenced block missing the "findings" array is reported as an error', () => {
  const result = parseFindingsBlock('```json\n{"other_field": true}\n```');
  assert.ok(result.error);
});

test('parseFindingsBlock: a finding with no string id is reported as an error', () => {
  const result = parseFindingsBlock('```json\n{"findings": [{"location": "x.py"}]}\n```');
  assert.ok(result.error);
  assert.match(result.error, /id/);
});

test('parseFindingsBlock: empty/non-string input is reported as an error, never throws', () => {
  assert.ok(parseFindingsBlock('').error);
  assert.ok(parseFindingsBlock(null).error);
  assert.ok(parseFindingsBlock(undefined).error);
});

test('renderBrief: throws when packet.case has no target -- refuses to render a brief with nothing to review', () => {
  assert.throws(() => renderBrief({ case: { id: 'x', target: null } }), /no target/);
});

test('renderBrief: throws when packet.case is missing entirely', () => {
  assert.throws(() => renderBrief({}), /packet.case is required/);
});

test('renderBrief: includes the target path and the output-contract instructions', () => {
  const brief = renderBrief({ case: { id: 'x', target: '/some/repo', description: 'test case' } });
  assert.match(brief, /\/some\/repo/);
  assert.match(brief, /fenced code block labeled json/);
  assert.match(brief, /"findings"/);
});

test('renderBrief: identical packet produces byte-identical output on repeated calls (arms 1 and 2 must see the same brief)', () => {
  const packet = { case: { id: 'x', target: '/some/repo', description: 'test case', scope: 'src/' } };
  assert.equal(renderBrief(packet), renderBrief(packet));
});

test('renderBrief: omits the Scope line when the case has no scope', () => {
  const brief = renderBrief({ case: { id: 'x', target: '/some/repo' } });
  assert.doesNotMatch(brief, /Scope:/);
});

test('mapClaudeCliResult: extracts result text, usage, and total_cost_usd from a real-shaped claude -p --output-format json payload', () => {
  const payload = JSON.stringify({
    result: 'my review text\n```json\n{"findings":[]}\n```',
    total_cost_usd: 0.23178,
    usage: {
      input_tokens: 100,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 10,
      output_tokens: 50,
      output_tokens_details: { thinking_tokens: 20 },
    },
  });
  const mapped = mapClaudeCliResult(payload);
  assert.equal(mapped.error, undefined);
  assert.match(mapped.text, /my review text/);
  assert.equal(mapped.usage.source, 'provider');
  assert.equal(mapped.usage.estimated_cost_usd, 0.23178);
  assert.equal(mapped.usage.thinking_tokens, 20);
  assert.deepEqual(mapped.usage.raw, JSON.parse(payload));
});

test('mapClaudeCliResult: invalid JSON stdout is reported as an error, never throws', () => {
  const mapped = mapClaudeCliResult('not json at all');
  assert.ok(mapped.error);
});

test('mapClaudeCliResult: missing usage/total_cost_usd fields degrade to null, not a crash', () => {
  const mapped = mapClaudeCliResult(JSON.stringify({ result: 'text' }));
  assert.equal(mapped.usage.estimated_cost_usd, null);
  assert.equal(mapped.usage.input_tokens, null);
});

test('parseFindingsBlock: a response with more than one fenced json block is an error (fail-closed, never guesses which one)', () => {
  const text = '```json\n{"findings":[]}\n```\nsome text\n```json\n{"findings":[{"id":"F1"}]}\n```';
  const result = parseFindingsBlock(text);
  assert.ok(result.error);
  assert.match(result.error, /exactly one/);
});

// runArm's spawn-free paths (union, and a throw-before-spawn refusal) are
// exercised directly here -- no provider CLI involved, so no live gate needed.

test('runArm("union"): merges claude-alone\'s and codex-alone\'s already-written result.json from the same trial', async (t) => {
  const trialDir = await withTmpDir(t);
  await mkdir(path.join(trialDir, 'claude-alone'), { recursive: true });
  await mkdir(path.join(trialDir, 'codex-alone'), { recursive: true });
  await writeFile(
    path.join(trialDir, 'claude-alone', 'result.json'),
    JSON.stringify({ status: 'completed', findings: [{ id: 'F1', location: 'src/x.py:10-20' }] }),
    'utf8'
  );
  await writeFile(
    path.join(trialDir, 'codex-alone', 'result.json'),
    JSON.stringify({ status: 'completed', findings: [{ id: 'F1', location: 'src/x.py:15-25' }] }),
    'utf8'
  );
  const result = await runArm({ arm: 'union', packet: {}, runDir: path.join(trialDir, 'union') });
  assert.equal(result.status, 'completed');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].independently_discovered, true);
});

test('runArm("union"): refuses when claude-alone or codex-alone has not completed in this trial', async (t) => {
  const trialDir = await withTmpDir(t);
  await mkdir(path.join(trialDir, 'claude-alone'), { recursive: true });
  await mkdir(path.join(trialDir, 'codex-alone'), { recursive: true });
  await writeFile(
    path.join(trialDir, 'claude-alone', 'result.json'),
    JSON.stringify({ status: 'failed', findings: null }),
    'utf8'
  );
  await writeFile(
    path.join(trialDir, 'codex-alone', 'result.json'),
    JSON.stringify({ status: 'completed', findings: [] }),
    'utf8'
  );
  const result = await runArm({ arm: 'union', packet: {}, runDir: path.join(trialDir, 'union') });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /to have completed in this trial/);
});

test('runArm("union"): refuses (throws) when claude-alone/codex-alone have not run at all in this trial', async (t) => {
  const trialDir = await withTmpDir(t);
  await assert.rejects(
    () => runArm({ arm: 'union', packet: {}, runDir: path.join(trialDir, 'union') }),
    /must run before union/
  );
});

test('runArm("claude-alone"): a case with no target throws before any spawn is attempted', async (t) => {
  const runDir = await withTmpDir(t);
  await assert.rejects(
    () => runArm({ arm: 'claude-alone', packet: { case: { id: 'x', target: null } }, runDir }),
    /no target/
  );
});

test('runArm("skillarray"): a case with no target throws before any spawn is attempted', async (t) => {
  const runDir = await withTmpDir(t);
  await assert.rejects(
    () => runArm({ arm: 'skillarray', packet: { case: { id: 'x', target: null } }, runDir }),
    /no target/
  );
});

test('runArm: an unknown arm name throws', async (t) => {
  const runDir = await withTmpDir(t);
  await assert.rejects(() => runArm({ arm: 'not-a-real-arm', packet: {}, runDir }), /unknown arm/);
});

// Numbers from a real pilot run: top-level usage fresh 97,015; modelUsage fresh 256,684 (includes the native seat and auditor subagents).
const PILOT_STDOUT = JSON.stringify({
  result: 'done',
  total_cost_usd: 2.35,
  usage: { input_tokens: 40, cache_creation_input_tokens: 87858, cache_read_input_tokens: 1694754, output_tokens: 9117 },
  modelUsage: { 'claude-opus-5-5': { inputTokens: 70, outputTokens: 20169, cacheReadInputTokens: 2539562, cacheCreationInputTokens: 236445, thinkingTokens: 3323 } },
});
const PILOT_MANIFEST = {
  reviewers: [
    { role: 'A', provider: 'anthropic', usage_ref: 'seat_usage.A' },
    { role: 'B', provider: 'openai', usage: { source: 'summed-per-call', input_tokens: 149549, cached_input_tokens: 119619, cache_write_input_tokens: 0, output_tokens: 3902 } },
  ],
};

test('mapClaudeCliResult: tokens come from modelUsage (native subagents included), not the smaller top-level usage', () => {
  const mapped = mapClaudeCliResult(PILOT_STDOUT);
  assert.equal(mapped.usage.usage_basis, 'modelUsage');
  assert.deepEqual(mapped.usage.models, ['claude-opus-5-5']);
  assert.equal(newTokens(mapped.usage), 70 + 236445 + 20169);
  assert.equal(mapped.usage.cache_read_input_tokens, 2539562);
  assert.equal(mapped.usage.thinking_tokens, 3323);
  const fallback = mapClaudeCliResult(JSON.stringify({ result: 'x', usage: { input_tokens: 5, output_tokens: 7 }, modelUsage: {} }));
  assert.equal(fallback.usage.usage_basis, 'usage', 'an empty modelUsage falls back to usage');
  assert.equal(newTokens(fallback.usage), 12);
});

test('mapClaudeCliResult: a usage-limit result is flagged rateLimited, an ordinary result is not', () => {
  const limit = JSON.stringify({ is_error: true, api_error_status: 429, result: 'You\'ve hit your 5-hour limit', usage: {}, modelUsage: {} });
  assert.equal(mapClaudeCliResult(limit).rateLimited, true);
  assert.equal(mapClaudeCliResult(JSON.stringify({ is_error: true, result: 'You\'ve hit your 5-hour limit' })).rateLimited, true);
  assert.equal(mapClaudeCliResult(PILOT_STDOUT).rateLimited, false);
  assert.equal(mapClaudeCliResult(JSON.stringify({ result: 'a review of a rate limit bug: 429 handling', usage: {} })).rateLimited, false, 'review text about limits is not a limit');
});

test('skillarrayUsage: sums the claude process (modelUsage) and the Codex seat from the manifest; the native seat is not counted twice', () => {
  const usage = skillarrayUsage(PILOT_STDOUT, PILOT_MANIFEST);
  assert.equal(usage.source, 'provider-sum');
  assert.deepEqual(usage.parts, { 'claude-process': 256684, 'seat-B': 149549 - 119619 + 3902 });
  assert.equal(usage.fresh_tokens, 256684 + 33832);
  assert.deepEqual(usage.unavailable_parts, []);
  assert.equal(usage.estimated_cost_usd, 2.35);
  const arm = (name, u) => ({ arm: name, status: 'completed', score: { recall: 1, precision: 1, f1: 1 }, duration_ms: 1000, usage: u });
  const agg = aggregateArms([{ trial: 1, arms: [arm('skillarray', usage), arm('claude-alone', mapClaudeCliResult(PILOT_STDOUT).usage)] }]);
  assert.equal(agg.skillarray.new_tokens.mean, 290516);
  assert.equal(agg['claude-alone'].new_tokens.mean, 256684);
});

test('skillarrayUsage: a Claude CLI seat counts uncached input plus cache write plus output; its cache reads are not subtracted', () => {
  // A Claude manifest record keeps cache reads apart from input_tokens; a Codex record counts them inside input_tokens.
  const manifest = { reviewers: [{ role: 'A', provider: 'anthropic', usage: { source: 'summed-per-call', input_tokens: 46, cached_input_tokens: 2649496, cache_write_input_tokens: 168932, output_tokens: 43759 } }] };
  const usage = skillarrayUsage(PILOT_STDOUT, manifest);
  assert.deepEqual(usage.unavailable_parts, []);
  assert.equal(usage.parts['seat-A'], 46 + 168932 + 43759);
  const noReads = skillarrayUsage(PILOT_STDOUT, { reviewers: [{ role: 'A', provider: 'anthropic', usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 5, output_tokens: 5 } }] });
  assert.equal(noReads.parts['seat-A'], 20, 'the cache write counts even with no cache reads');
});

test('skillarrayUsage: a seat with no provider takes its cache format from the model name', () => {
  const usage = skillarrayUsage(PILOT_STDOUT, { reviewers: [{ role: 'A', model_resolved: 'claude-test-1', usage: { input_tokens: 10, cached_input_tokens: 100, cache_write_input_tokens: 5, output_tokens: 5 } }] });
  assert.equal(usage.parts['seat-A'], 20);
});

test('skillarrayUsage: a part that cannot be read is named and the arm gets no new_tokens figure', () => {
  const noManifest = skillarrayUsage(PILOT_STDOUT, null);
  assert.equal(noManifest.source, 'partial');
  assert.deepEqual(noManifest.unavailable_parts, ['seats-manifest']);
  assert.equal(noManifest.fresh_tokens, 256684, 'the metered part stays visible');
  const noSeatUsage = skillarrayUsage(PILOT_STDOUT, { reviewers: [{ role: 'B', provider: 'openai' }] });
  assert.deepEqual(noSeatUsage.unavailable_parts, ['seat-B']);
  const agg = aggregateArms([{ trial: 1, arms: [{ arm: 'skillarray', status: 'completed', score: { recall: 1, precision: 1, f1: 1 }, duration_ms: 1, usage: noManifest }] }]);
  assert.equal(agg.skillarray.new_tokens.metered_runs, 0);
  assert.equal(agg.skillarray.new_tokens.partial_runs, 1);
  assert.match(SKILLARRAY_USAGE_DEVIATION, /modelUsage.*manifest\.json.*unavailable_parts/);
  assert.deepEqual(skillarrayUsage('not json'), { source: 'unavailable' });
});

test('buildSkillarraySystemPrompt: no character Windows spawn refuses, also for a run directory with a space', () => {
  for (const dir of ['C:\\runs\\trial-1', 'C:\\my runs\\trial 1', '/tmp/my runs/trial-1']) {
    const text = buildSkillarraySystemPrompt(dir);
    assert.ok(text.includes(dir), 'the run directory is in the text');
    assert.doesNotMatch(text, /["%\r\n]|\\$/, `unsafe character in the prompt for ${dir}`);
  }
});

test('skillarrayFindingsPath: phase3/findings.json when present, else the run root findings.json', async (t) => {
  const a = await withTmpDir(t);
  await mkdir(path.join(a, 'phase3'), { recursive: true });
  await writeFile(path.join(a, 'phase3', 'findings.json'), '{"findings": []}', 'utf8');
  assert.equal(skillarrayFindingsPath(a), path.join(a, 'phase3', 'findings.json'));
  const b = await withTmpDir(t);
  await writeFile(path.join(b, 'findings.json'), '{"findings": []}', 'utf8');
  assert.equal(skillarrayFindingsPath(b), path.join(b, 'findings.json'));
});

// Fake provider process: replaces the one spawn seam, never starts a real CLI.
function fakeSpawn(t, handler) {
  const calls = [];
  const original = deps.spawn;
  deps.spawn = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return handler({ cmd, args, opts, calls });
  };
  t.after(() => { deps.spawn = original; });
  return calls;
}

const okStdout = (findings = []) => JSON.stringify({ result: `review\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\``, total_cost_usd: 0.5, modelUsage: { m: { inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 30, cacheReadInputTokens: 1000 } } });
const LIMIT_STDOUT = JSON.stringify({ is_error: true, api_error_status: 429, result: 'You\'ve hit your 5-hour limit', usage: {}, modelUsage: {} });
const spawned = (stdout, code = 0) => async () => ({ code, stdout, stderr: '', timedOut: false });

async function targetDir(t) {
  const dir = await withTmpDir(t);
  await writeFile(path.join(dir, 'a.py'), 'x = 1\n', 'utf8');
  return dir;
}

test('runArm("claude-alone"): Bash is allowed, Edit and Write are not, and tokens come from modelUsage', async (t) => {
  const target = await targetDir(t);
  const runDir = await withTmpDir(t);
  const calls = fakeSpawn(t, spawned(okStdout([{ id: 'F1', location: 'a.py:1' }])));
  const r = await runArm({ arm: 'claude-alone', packet: { case: { id: 'x', target } }, runDir });
  assert.equal(r.status, 'completed');
  assert.deepEqual(calls[0].args, CLAUDE_ALONE_ARGS);
  assert.ok(CLAUDE_ALONE_ARGS.includes('Read,Grep,Glob,Bash'));
  assert.ok(CLAUDE_ALONE_ARGS.includes('Edit,Write,NotebookEdit'));
  assert.equal(newTokens(r.usage), 60);
  assert.equal(calls[0].opts.cwd, target);
});

test('live arms refuse a target inside the repository, before any spawn', async (t) => {
  const target = fileURLToPath(new URL('../targets/pager', import.meta.url));
  const calls = fakeSpawn(t, spawned(okStdout()));
  const packet = { case: { id: 'x', target } };
  for (const arm of ['claude-alone', 'codex-alone', 'skillarray']) {
    const runDir = await withTmpDir(t);
    await assert.rejects(() => runArm({ arm, packet, runDir }), /inside the repository/, arm);
  }
  const trialDir = await withTmpDir(t);
  await writeTrial(trialDir, { union: { status: 'completed', findings: [{ id: 'F1', location: 'a.py:1' }], usage: { source: 'unavailable' } } });
  await assert.rejects(() => runArm({ arm: 'union-verify', packet, runDir: path.join(trialDir, 'union-verify') }), /inside the repository/);
  assert.equal(calls.length, 0);
});

test('runArm("claude-alone"): a run that changed a file in the target folder fails, even with a good answer', async (t) => {
  const target = await targetDir(t);
  const runDir = await withTmpDir(t);
  fakeSpawn(t, async () => {
    await writeFile(path.join(target, 'a.py'), 'x = 2\n', 'utf8');
    return { code: 0, stdout: okStdout(), stderr: '', timedOut: false };
  });
  const r = await runArm({ arm: 'claude-alone', packet: { case: { id: 'x', target } }, runDir });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /changed files in the target folder/);
});

test('runArm("claude-alone"): a usage-limit exit is rate_limited, any other non-zero exit stays failed, a limit result on exit 0 is rate_limited', async (t) => {
  const target = await targetDir(t);
  const packet = { case: { id: 'x', target } };
  fakeSpawn(t, spawned(LIMIT_STDOUT, 1));
  const a = await runArm({ arm: 'claude-alone', packet, runDir: await withTmpDir(t) });
  assert.equal(a.status, 'rate_limited');
  assert.equal(a.findings, null);
  deps.spawn = spawned('{"is_error":true,"result":"boom"}', 1);
  assert.equal((await runArm({ arm: 'claude-alone', packet, runDir: await withTmpDir(t) })).status, 'failed');
  deps.spawn = spawned(LIMIT_STDOUT, 0);
  assert.equal((await runArm({ arm: 'claude-alone', packet, runDir: await withTmpDir(t) })).status, 'rate_limited');
});

test('runArm("codex-alone"): a usage limit reported by the dispatcher is rate_limited, another failure stays failed', async (t) => {
  const target = await targetDir(t);
  const packet = { case: { id: 'x', target } };
  const dispatch = (error) => async ({ opts }) => {
    await writeFile(path.join(opts.cwd, 'result.json'), JSON.stringify({ status: 'failed', error, usage: { source: 'unavailable' } }), 'utf8');
    return { code: 1, stdout: '', stderr: '', timedOut: false };
  };
  fakeSpawn(t, dispatch('You\'ve hit your usage limit. Try again later.'));
  assert.equal((await runArm({ arm: 'codex-alone', packet, runDir: await withTmpDir(t) })).status, 'rate_limited');
  deps.spawn = (cmd, args, opts) => dispatch('exec crashed')({ opts });
  assert.equal((await runArm({ arm: 'codex-alone', packet, runDir: await withTmpDir(t) })).status, 'failed');
});

async function writeTrial(trialDir, arms) {
  for (const [arm, result] of Object.entries(arms)) {
    await mkdir(path.join(trialDir, arm), { recursive: true });
    await writeFile(path.join(trialDir, arm, 'result.json'), JSON.stringify(result), 'utf8');
  }
}

test('runArm("union"): usage is claude-alone plus codex-alone, and a rate-limited input makes union rate_limited', async (t) => {
  const trialDir = await withTmpDir(t);
  await writeTrial(trialDir, {
    'claude-alone': { status: 'completed', findings: [], usage: { source: 'provider', input_tokens: 10, cache_creation_input_tokens: 30, output_tokens: 20 } },
    'codex-alone': { status: 'completed', findings: [], usage: { source: 'provider', input_tokens: 1000, cached_input_tokens: 900, output_tokens: 50 } },
  });
  const ok = await runArm({ arm: 'union', packet: {}, runDir: path.join(trialDir, 'union') });
  assert.equal(ok.usage.source, 'provider-sum');
  assert.equal(newTokens(ok.usage), 60 + 150);
  assert.deepEqual(ok.usage.parts, { 'claude-alone': 60, 'codex-alone': 150 });
  const half = await withTmpDir(t);
  await writeTrial(half, {
    'claude-alone': { status: 'completed', findings: [], usage: { source: 'unavailable' } },
    'codex-alone': { status: 'completed', findings: [], usage: { source: 'provider', input_tokens: 5, output_tokens: 5 } },
  });
  const partial = await runArm({ arm: 'union', packet: {}, runDir: path.join(half, 'union') });
  assert.equal(partial.usage.source, 'partial');
  assert.deepEqual(partial.usage.unavailable_parts, ['claude-alone']);
  const limited = await withTmpDir(t);
  await writeTrial(limited, { 'claude-alone': { status: 'rate_limited', findings: null }, 'codex-alone': { status: 'completed', findings: [] } });
  assert.equal((await runArm({ arm: 'union', packet: {}, runDir: path.join(limited, 'union') })).status, 'rate_limited');
});

const CANDIDATES = [
  { id: 'A:F1', location: 'a.py:1', severity: 'HIGH', evidence: ['one'] },
  { id: 'B:F1', location: 'a.py:9', severity: 'LOW', evidence: ['two'] },
];

test('applyVerdicts: keeps confirmed candidates, needs a verdict for every one, ignores invented ids', () => {
  const kept = applyVerdicts(CANDIDATES, [{ id: 'A:F1', verdict: 'Confirmed' }, { id: 'B:F1', verdict: 'refuted' }, { id: 'Z:9', verdict: 'confirmed' }]);
  assert.deepEqual(kept.findings.map((f) => f.id), ['A:F1']);
  assert.equal(kept.findings[0].verification, 'confirmed');
  assert.match(applyVerdicts(CANDIDATES, [{ id: 'A:F1', verdict: 'confirmed' }]).error, /B:F1/);
  assert.match(applyVerdicts(CANDIDATES, [{ id: 'A:F1', verdict: 'maybe' }, { id: 'B:F1', verdict: 'confirmed' }]).error, /A:F1/);
});

test('renderVerifyBrief: lists every candidate and asks for one json block; needs a target', () => {
  const brief = renderVerifyBrief({ case: { id: 'x', target: '/t', description: 'd' } }, CANDIDATES);
  assert.match(brief, /"id":"A:F1"/);
  assert.match(brief, /"id":"B:F1"/);
  assert.match(brief, /"verdict"/);
  assert.throws(() => renderVerifyBrief({ case: { id: 'x' } }, CANDIDATES), /target/);
});

test('runArm("union-verify"): one verification call over union\'s findings; confirmed ones kept, usage = union + verification', async (t) => {
  const target = await targetDir(t);
  const trialDir = await withTmpDir(t);
  await writeTrial(trialDir, { union: { status: 'completed', findings: CANDIDATES, usage: { source: 'provider-sum', fresh_tokens: 500, parts: {}, unavailable_parts: [] } } });
  const verdicts = [{ id: 'A:F1', verdict: 'confirmed', reason: 'real' }, { id: 'B:F1', verdict: 'refuted', reason: 'no' }];
  const calls = fakeSpawn(t, spawned(okStdout(verdicts)));
  const r = await runArm({ arm: 'union-verify', packet: { case: { id: 'x', target } }, runDir: path.join(trialDir, 'union-verify') });
  assert.equal(r.status, 'completed');
  assert.deepEqual(r.findings.map((f) => f.id), ['A:F1']);
  assert.equal(calls.length, 1, 'exactly one extra call');
  assert.equal(newTokens(r.usage), 500 + 60);
  assert.match(calls[0].opts.stdin, /"id":"B:F1"/);
});

test('runArm("union-verify"): a missing verdict is malformed; no candidates means no call; a rate-limited union or call is rate_limited', async (t) => {
  const target = await targetDir(t);
  const packet = { case: { id: 'x', target } };
  const mk = async (union) => { const d = await withTmpDir(t); await writeTrial(d, { union }); return path.join(d, 'union-verify'); };
  const calls = fakeSpawn(t, spawned(okStdout([{ id: 'A:F1', verdict: 'confirmed' }])));
  const partial = await runArm({ arm: 'union-verify', packet, runDir: await mk({ status: 'completed', findings: CANDIDATES, usage: { source: 'unavailable' } }) });
  assert.equal(partial.status, 'malformed');
  const none = await runArm({ arm: 'union-verify', packet, runDir: await mk({ status: 'completed', findings: [], usage: { source: 'provider-sum', fresh_tokens: 7 } }) });
  assert.deepEqual([none.status, none.findings, calls.length], ['completed', [], 1], 'no second call for an empty union');
  const upstream = await runArm({ arm: 'union-verify', packet, runDir: await mk({ status: 'rate_limited', findings: null }) });
  assert.equal(upstream.status, 'rate_limited');
  deps.spawn = spawned(LIMIT_STDOUT, 1);
  const cut = await runArm({ arm: 'union-verify', packet, runDir: await mk({ status: 'completed', findings: CANDIDATES, usage: { source: 'unavailable' } }) });
  assert.equal(cut.status, 'rate_limited');
  const empty = await withTmpDir(t);
  await assert.rejects(() => runArm({ arm: 'union-verify', packet, runDir: path.join(empty, 'union-verify') }), /must run before union-verify/);
});

async function makePlugin(t, version = '9.9.9') {
  const dir = await withTmpDir(t);
  await mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
  await mkdir(path.join(dir, 'skills', 'cross-review'), { recursive: true });
  await writeFile(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'cross-review', version }), 'utf8');
  await writeFile(path.join(dir, 'skills', 'cross-review', 'SKILL.md'), 'skill text', 'utf8');
  return dir;
}

// What a finished /cross-review run leaves in its run directory.
async function writeSkillarrayRun(runDir, { skillDir, manifest = PILOT_MANIFEST }) {
  await mkdir(path.join(runDir, 'phase3'), { recursive: true });
  await writeFile(path.join(runDir, 'run.json'), JSON.stringify({ skillDir }), 'utf8');
  await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({ ...manifest, skill_version: '1.2.4' }), 'utf8');
  await writeFile(path.join(runDir, 'phase3', 'findings.json'), JSON.stringify({ findings: [{ id: 'F1' }] }), 'utf8');
}

test('skillarrayArgs: --plugin-dir only when a folder is given', () => {
  assert.ok(!skillarrayArgs('p').includes('--plugin-dir'));
  const args = skillarrayArgs('p', '/some/plugin');
  assert.deepEqual(args.slice(0, 3), ['-p', '--plugin-dir', '/some/plugin']);
});

test('runArm("skillarray"): --plugin-dir is passed, the plugin name, version and hash are recorded, usage sums every part', async (t) => {
  const target = await targetDir(t);
  const plugin = await makePlugin(t);
  const runDir = await withTmpDir(t);
  const calls = fakeSpawn(t, async () => {
    await writeSkillarrayRun(runDir, { skillDir: path.join(plugin, 'skills', 'cross-review') });
    return { code: 0, stdout: PILOT_STDOUT, stderr: '', timedOut: false };
  });
  const r = await runArm({ arm: 'skillarray', packet: { case: { id: 'x', target } }, runDir, config: { pluginDir: plugin } });
  assert.equal(r.status, 'completed');
  assert.deepEqual(calls[0].args.slice(0, 3), ['-p', '--plugin-dir', path.resolve(plugin)]);
  assert.equal(r.plugin.requested.name, 'cross-review');
  assert.equal(r.plugin.requested.version, '9.9.9');
  assert.match(r.plugin.requested.sha256, /^[0-9a-f]{64}$/);
  assert.equal(r.plugin.used_matches_requested, true);
  assert.equal(r.plugin.skill_version, '1.2.4');
  assert.equal(newTokens(r.usage), 290516);
});

test('runArm("skillarray"): a run that used another skill folder than the one asked for is malformed, not scored', async (t) => {
  const target = await targetDir(t);
  const plugin = await makePlugin(t);
  const installed = await makePlugin(t, '1.0.0');
  const runDir = await withTmpDir(t);
  fakeSpawn(t, async () => {
    await writeSkillarrayRun(runDir, { skillDir: path.join(installed, 'skills', 'cross-review') });
    return { code: 0, stdout: PILOT_STDOUT, stderr: '', timedOut: false };
  });
  const r = await runArm({ arm: 'skillarray', packet: { case: { id: 'x', target } }, runDir, config: { pluginDir: plugin } });
  assert.equal(r.status, 'malformed');
  assert.match(r.error, /not the requested plugin folder/);
  assert.equal(r.plugin.used_matches_requested, false);
});

test('runArm("skillarray"): without --plugin-dir the run is labelled as the installed plugin; a bad folder throws before any call; a usage limit is rate_limited', async (t) => {
  const target = await targetDir(t);
  const packet = { case: { id: 'x', target } };
  const runDir = await withTmpDir(t);
  const calls = fakeSpawn(t, async () => {
    await writeSkillarrayRun(runDir, { skillDir: 'C:\\somewhere\\installed' });
    return { code: 0, stdout: PILOT_STDOUT, stderr: '', timedOut: false };
  });
  const r = await runArm({ arm: 'skillarray', packet, runDir });
  assert.equal(r.plugin.requested, null);
  assert.match(r.plugin.source, /installed plugin/);
  assert.ok(!calls[0].args.includes('--plugin-dir'));
  const badRun = await withTmpDir(t);
  const notAPlugin = await withTmpDir(t);
  await assert.rejects(() => runArm({ arm: 'skillarray', packet, runDir: badRun, config: { pluginDir: notAPlugin } }), /no readable \.claude-plugin\/plugin\.json/);
  assert.equal(calls.length, 1, 'the bad folder stopped the run before a second call');
  deps.spawn = spawned(LIMIT_STDOUT, 1);
  const limited = await runArm({ arm: 'skillarray', packet, runDir: await withTmpDir(t) });
  assert.equal(limited.status, 'rate_limited');
});
