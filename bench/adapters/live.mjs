// Live provider adapter for run-comparison.mjs -- makes real, costed calls.
// Gated by run-comparison.mjs itself (SKILLARRAY_LIVE_SMOKE=1 required); this
// module is only ever imported after that check has already passed.
//
// Arms:
//   claude-alone: a single Claude reviewer, no protocol, via `claude -p`.
//   codex-alone:  a single Codex reviewer, no protocol, via codex-dispatch.mjs.
//   union:        no live call -- unionFindings() merges claude-alone's and
//                 codex-alone's own findings from the SAME trial. Requires
//                 those two arms to have already run in this trial (the CLI's
//                 default --arms order lists them first for exactly this
//                 reason); run-comparison.mjs has no cross-arm data-passing
//                 mechanism today, so union's own runArm call reads their
//                 already-written result.json files from disk.
//   union-verify: no live call for the merge; one extra claude -p verification pass over
//                 union's findings (no exchange, no second reviewer). The control that
//                 tells whether the exchange stage earns its cost. Needs union in the same trial.
//   skillarray:   the full protocol via `claude -p "/cross-review -- ..."`. With
//                 config.pluginDir it loads that plugin folder (claude --plugin-dir) and
//                 records the folder's name, version and content hash in result.json.
//
// Output-contract design (advisor-reviewed): arms 1/2 have no shared skill
// dictating a findings schema, so the packet's rendered brief explicitly
// asks the solo reviewer to end its response with ONE fenced ```json block
// shaped `{"findings": [{"id": "...", "location": "...", "severity": "...",
// "evidence": ["..."]}]}`. This is a prompt instruction, not an LLM
// extraction pass -- parseFindingsBlock() below does a deterministic
// regex-find + JSON.parse + key-shape check, never a second model call. An
// LLM-based extractor would add an architectural variable arms 1/2 have and
// arm 4 (whose findings.json comes from the protocol's own translate step)
// does not -- exactly the confound the fairness invariance rule forbids.
// A missing/malformed block is scored as 'malformed', with the raw response
// preserved on disk and listed in artifacts so the failure is inspectable,
// never silently coerced into an empty findings array.

import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawnCli, killTree } from '../../plugins/cross-review/skills/cross-review/scripts/codex-dispatch.mjs';
import { combineUsage, looksRateLimited, sumModelUsage } from '../tokens.mjs';
import { describePlugin, hashTree, isInside } from '../plugin-info.mjs';

// Provisional -- matches codex-dispatch.mjs's own default, for the same
// reason: no measured live-run duration data exists yet.
const DEFAULT_TIMEOUT_S = 1800;

// Every child strips ANTHROPIC_API_KEY: a stray copy of this variable in the
// orchestrator's own shell (unrelated to the provider being dispatched) was
// this session's actual root cause of two separate "credit balance too low"
// failures on both the Claude CLI and OpenCode, misdiagnosed at the time as
// unfunded accounts. See project memory for the full incident.
function stripAnthropicKey(env) {
  const { ANTHROPIC_API_KEY, ...rest } = env;
  return rest;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// A reviewer started inside the repository could read bench/cases/<id>/ground-truth.json; refuse such a target.
async function assertOutsideRepo(target) {
  const real = (p) => realpath(p).catch(() => path.resolve(p));
  if (isInside(await real(REPO_ROOT), await real(target))) {
    throw new Error(`live adapter: target "${target}" is inside the repository; run it through run-comparison.mjs, which reviews an outside copy`);
  }
}

const FINDINGS_BLOCK_RE =/```json\s*\n([\s\S]*?)\n```/g;

// Deterministic, non-LLM extraction of a solo reviewer's requested fenced
// JSON block. Returns { findings: [...] } on success, or { error: "..." }
// on any parse/shape failure -- never throws, so a malformed live response
// is always representable as a 'malformed' ArmResult rather than a runner
// crash. The brief asks for exactly one fenced json block; a response with
// more than one is fail-closed as an error rather than guessing which one
// is the real findings list (e.g. a model quoting JSON earlier in its own
// prose), matching the brief's own "do not emit more than one" instruction.
export function parseFindingsBlock(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { error: 'response text is empty' };
  }
  const matches = [...text.matchAll(FINDINGS_BLOCK_RE)];
  if (matches.length === 0) {
    return { error: 'no fenced ```json block found in response' };
  }
  if (matches.length > 1) {
    return { error: `expected exactly one fenced \`\`\`json block, found ${matches.length}` };
  }
  const match = matches[0];
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    return { error: `fenced json block did not parse: ${err.message}` };
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.findings)) {
    return { error: 'parsed json block has no "findings" array' };
  }
  for (const f of parsed.findings) {
    if (f === null || typeof f !== 'object' || typeof f.id !== 'string' || f.id.length === 0) {
      return { error: `a finding is missing a non-empty string "id": ${JSON.stringify(f)}` };
    }
  }
  return { findings: parsed.findings };
}

// Renders the byte-identical brief text given to arms 1 and 2 from the same
// packet -- one place owns the output-contract paragraph, so neither arm can
// silently drift from the other's instructions.
export function renderBrief(packet) {
  const caseJson = packet?.case;
  if (!caseJson || typeof caseJson !== 'object') {
    throw new Error('renderBrief: packet.case is required');
  }
  if (!caseJson.target) {
    throw new Error(`renderBrief: case "${caseJson.id ?? '(unknown)'}" has no target -- refusing to render a brief with nothing to review`);
  }
  const description = caseJson.description ?? '';
  return [
    `# Code review task`,
    '',
    description,
    '',
    `Target: ${caseJson.target}`,
    caseJson.scope ? `Scope: ${caseJson.scope}` : null,
    '',
    'Review the target for real defects. When you are done, end your response',
    'with exactly one fenced code block labeled json, containing an object',
    'with a single "findings" array. Each finding must have at minimum:',
    '  - "id": a short string you choose, unique within your own response',
    '  - "location": file path, optionally ":<line>" or ":<start>-<end>"',
    '  - "severity": one of CRITICAL, HIGH, MEDIUM, LOW',
    '  - "evidence": an array of short strings quoting or describing what you found',
    'If you find nothing, still emit the block with an empty findings array.',
    'Do not emit more than one such fenced json block.',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

// Spawns via codex-dispatch.mjs's own spawnCli (win32-safe argv quoting +
// escape rejection, POSIX process-group detachment) rather than a bespoke
// spawn call -- a bare `shell: NEEDS_SHELL` with unescaped argv previously
// here would corrupt any argument containing a newline, quote, or space on
// Windows (cmd.exe truncates/misparses it), exactly the class of bug
// codex-dispatch.mjs already solved. The prompt/brief itself is always sent
// over stdin, never argv, for the same reason -- verified live that
// `claude -p` reads a piped prompt when no positional prompt is given.
// timeoutS: kills the whole process tree (killTree, also reused) if the
// child hasn't closed within that many seconds, resolving with
// timedOut:true instead of hanging forever -- matches codex-dispatch.mjs's
// own --timeout default and behavior, so neither of the two live CLIs this
// module drives has an unbounded arm while the other is bounded.
function spawnCapture(cmd, args, { cwd, env, stdin = null, timeoutS = DEFAULT_TIMEOUT_S }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnCli(cmd, args, { cwd, env });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    if (timeoutS) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child).finally(() => {
          if (settled) return;
          settled = true;
          resolve({ code: null, stdout, stderr, timedOut });
        });
      }, timeoutS * 1000);
    }
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.stdin.on('error', () => {});
    if (stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

// Test seam: the one place a provider process is started. Tests replace deps.spawn with a fake.
export const deps = { spawn: spawnCapture };

// Maps a `claude -p --output-format json` stdout string to the fields this
// adapter records: the assistant's rendered text (for parseFindingsBlock)
// and the real provider-reported usage (Claude's CLI reports a real,
// non-zero total_cost_usd directly -- unlike codex/OpenCode, no
// unavailable/unreliable-cost caveat applies here). Tokens come from
// modelUsage, which includes native subagents; the top-level usage field does
// not, and is only the fallback. rateLimited is true for a usage-limit result.
export function mapClaudeCliResult(stdoutText) {
  let parsed;
  try {
    parsed = JSON.parse(stdoutText);
  } catch (err) {
    return { error: `claude -p --output-format json did not parse: ${err.message}` };
  }
  const text = typeof parsed.result === 'string' ? parsed.result : '';
  const byModel = sumModelUsage(parsed.modelUsage);
  const u = byModel ?? parsed.usage ?? {};
  return {
    text,
    rateLimited: looksRateLimited({ stdout: stdoutText }),
    usage: {
      input_tokens: u.input_tokens ?? null,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: u.cache_read_input_tokens ?? null,
      output_tokens: u.output_tokens ?? null,
      thinking_tokens: byModel ? byModel.thinking_tokens : (parsed.usage?.output_tokens_details?.thinking_tokens ?? null),
      estimated_cost_usd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null,
      usage_basis: byModel ? 'modelUsage' : 'usage',
      models: byModel ? byModel.models : null,
      source: 'provider',
      raw: parsed,
    },
  };
}

const CLAUDE_ALONE_DEVIATIONS = [
  'claude-alone has Read, Grep, Glob and Bash but no Edit, Write or NotebookEdit (the skillarray seats and codex-alone can also run commands); the run fails if the target folder changed',
  'claude-alone\'s findings come from a prompt-requested fenced json block (parseFindingsBlock), not from the shipped protocol\'s translate step that produces arm 4\'s findings.json -- different schema producers, both deterministic',
];

export const CLAUDE_ALONE_ARGS = ['-p', '--output-format', 'json', '--permission-mode', 'bypassPermissions', '--allowedTools', 'Read,Grep,Glob,Bash', '--disallowedTools', 'Edit,Write,NotebookEdit'];

async function runClaudeAlone({ packet, runDir }) {
  const dispatchDir = path.join(runDir, 'dispatch');
  await mkdir(dispatchDir, { recursive: true });
  const brief = renderBrief(packet);
  await assertOutsideRepo(packet.case.target);
  await writeFile(path.join(dispatchDir, 'brief.md'), brief, 'utf8');

  const env = stripAnthropicKey(process.env);
  const before = await hashTree(packet.case.target);
  const { code, stdout, stderr, timedOut } = await deps.spawn(
    'claude',
    CLAUDE_ALONE_ARGS,
    { cwd: packet.case.target, env, stdin: brief }
  );
  await writeFile(path.join(dispatchDir, 'stdout.json'), stdout, 'utf8');
  if (stderr) await writeFile(path.join(dispatchDir, 'stderr.txt'), stderr, 'utf8');

  const artifacts = ['dispatch/brief.md', 'dispatch/stdout.json'];
  if ((await hashTree(packet.case.target)).sha256 !== before.sha256) {
    return { status: 'failed', findings: null, error: 'claude-alone changed files in the target folder; restore it before the next run', usage: { source: 'unavailable' }, artifacts, deviations: CLAUDE_ALONE_DEVIATIONS };
  }
  if (timedOut) {
    return { status: 'timed_out', findings: null, error: `claude -p exceeded ${DEFAULT_TIMEOUT_S}s timeout`, usage: { source: 'unavailable' }, artifacts, deviations: CLAUDE_ALONE_DEVIATIONS };
  }
  if (code !== 0) {
    const limited = looksRateLimited({ stdout, stderr });
    return { status: limited ? 'rate_limited' : 'failed', findings: null, error: limited ? 'claude -p hit a usage or rate limit' : `claude -p exited ${code}`, usage: { source: 'unavailable' }, artifacts, deviations: CLAUDE_ALONE_DEVIATIONS };
  }

  const mapped = mapClaudeCliResult(stdout);
  if (mapped.error) {
    return { status: 'malformed', findings: null, error: mapped.error, usage: { source: 'unavailable' }, artifacts, deviations: CLAUDE_ALONE_DEVIATIONS };
  }
  if (mapped.rateLimited) {
    return { status: 'rate_limited', findings: null, error: 'claude -p hit a usage or rate limit', usage: { source: 'unavailable' }, artifacts, deviations: CLAUDE_ALONE_DEVIATIONS };
  }
  await writeFile(path.join(dispatchDir, 'raw-response.md'), mapped.text, 'utf8');
  artifacts.push('dispatch/raw-response.md');

  const parsedFindings = parseFindingsBlock(mapped.text);
  if (parsedFindings.error) {
    return { status: 'malformed', findings: null, error: parsedFindings.error, usage: mapped.usage, artifacts, deviations: CLAUDE_ALONE_DEVIATIONS };
  }
  return {
    status: 'completed',
    findings: parsedFindings.findings,
    usage: mapped.usage,
    artifacts,
    deviations: CLAUDE_ALONE_DEVIATIONS,
  };
}

const CODEX_ALONE_DEVIATIONS = [
  'codex-alone runs with --sandbox read-only but still has command execution, unlike claude-alone\'s tool-restricted seat -- tool-surface parity between the two solo arms is not achievable, recorded here rather than silently absorbed',
  'codex-alone\'s findings come from a prompt-requested fenced json block (parseFindingsBlock), not from the shipped protocol\'s translate step that produces arm 4\'s findings.json -- different schema producers, both deterministic',
];

const THIS_FILE_DIR = path.dirname(fileURLToPath(import.meta.url));

async function runCodexAlone({ packet, runDir }) {
  const dispatchDir = path.join(runDir, 'dispatch');
  await mkdir(dispatchDir, { recursive: true });
  const brief = renderBrief(packet);
  await assertOutsideRepo(packet.case.target);
  const briefPath = path.join(dispatchDir, 'brief.md');
  await writeFile(briefPath, brief, 'utf8');

  // codex-dispatch.mjs is invoked as a subprocess (not imported) so its own
  // --timeout/--env-mode/stdin-piping/win32-quoting all apply unchanged --
  // only path arguments cross this boundary, never free-form text, so no
  // additional escaping is needed here.
  const dispatchScript = path.resolve(
    THIS_FILE_DIR,
    '../../plugins/cross-review/skills/cross-review/scripts/codex-dispatch.mjs'
  );
  const env = stripAnthropicKey(process.env);
  const { code, stderr } = await deps.spawn(
    process.execPath,
    [dispatchScript, '--brief', briefPath, '--cd', packet.case.target, '--sandbox', 'read-only'],
    { cwd: dispatchDir, env, timeoutS: 0 } // codex-dispatch.mjs enforces its own --timeout internally
  );
  if (stderr) await writeFile(path.join(dispatchDir, 'stderr.txt'), stderr, 'utf8');

  const resultPath = path.join(dispatchDir, 'result.json');
  const artifacts = ['dispatch/brief.md', 'dispatch/result.json'];
  let dispatchResult;
  try {
    dispatchResult = JSON.parse(await readFile(resultPath, 'utf8'));
  } catch (err) {
    const status = looksRateLimited({ stderr }) ? 'rate_limited' : 'failed';
    return { status, findings: null, error: `codex-dispatch.mjs produced no readable result.json (exit ${code}): ${err.message}`, usage: { source: 'unavailable' }, artifacts, deviations: CODEX_ALONE_DEVIATIONS };
  }

  const usage = dispatchResult.usage ?? { source: 'unavailable' };
  if (dispatchResult.status === 'timed-out') {
    return { status: 'timed_out', findings: null, error: dispatchResult.error ?? 'codex-dispatch.mjs status "timed-out"', usage, artifacts, deviations: CODEX_ALONE_DEVIATIONS };
  }
  if (dispatchResult.status !== 'completed') {
    const status = looksRateLimited({ error: dispatchResult.error ?? '', stderr }) ? 'rate_limited' : 'failed';
    return { status, findings: null, error: dispatchResult.error ?? `codex-dispatch.mjs status "${dispatchResult.status}"`, usage, artifacts, deviations: CODEX_ALONE_DEVIATIONS };
  }

  const parsedFindings = parseFindingsBlock(dispatchResult.finalMessage ?? '');
  if (parsedFindings.error) {
    return { status: 'malformed', findings: null, error: parsedFindings.error, usage, artifacts, deviations: CODEX_ALONE_DEVIATIONS };
  }
  return {
    status: 'completed',
    findings: parsedFindings.findings,
    usage,
    artifacts,
    deviations: CODEX_ALONE_DEVIATIONS,
  };
}

async function runUnion({ runDir }) {
  const { unionFindings } = await import('./union.mjs');
  const trialDir = path.dirname(runDir);
  const readArmResult = async (arm) => {
    try {
      return JSON.parse(await readFile(path.join(trialDir, arm, 'result.json'), 'utf8'));
    } catch (err) {
      throw new Error(`union: could not read "${arm}"'s result.json from this trial (must run before union): ${err.message}`);
    }
  };
  const a = await readArmResult('claude-alone');
  const b = await readArmResult('codex-alone');
  if (a.status !== 'completed' || b.status !== 'completed') {
    const limited = a.status === 'rate_limited' || b.status === 'rate_limited';
    return {
      status: limited ? 'rate_limited' : 'failed',
      findings: null,
      error: `union requires both claude-alone (status "${a.status}") and codex-alone (status "${b.status}") to have completed in this trial`,
      usage: { source: 'unavailable' },
      artifacts: [],
      deviations: [],
    };
  }
  const merged = unionFindings(a.findings, b.findings);
  return {
    status: 'completed',
    findings: merged,
    usage: combineUsage([{ label: 'claude-alone', usage: a.usage }, { label: 'codex-alone', usage: b.usage }]),
    artifacts: [],
    deviations: [
      'union has no live call of its own -- merges claude-alone\'s and codex-alone\'s already-produced findings from the same trial',
      'union\'s usage is claude-alone\'s plus codex-alone\'s from this same trial (usage.parts); a part that was not metered is listed in usage.unavailable_parts',
    ],
  };
}

const VERDICTS = ['confirmed', 'refuted'];

// The verification brief: the union's candidate findings, one JSON line each, and the one-block output contract.
export function renderVerifyBrief(packet, candidates) {
  const caseJson = packet?.case;
  if (!caseJson?.target) throw new Error('renderVerifyBrief: packet.case.target is required');
  return [
    '# Verification task',
    '',
    caseJson.description ?? '',
    '',
    `Target: ${caseJson.target}`,
    caseJson.scope ? `Scope: ${caseJson.scope}` : null,
    '',
    'Two reviewers independently produced the candidate findings below. Check each one against the target yourself',
    'and decide whether it is a real defect. Do not add findings of your own.',
    '',
    ...candidates.map((f) => JSON.stringify({ id: f.id, location: f.location ?? null, severity: f.severity ?? null, evidence: f.evidence ?? [] })),
    '',
    'End your response with exactly one fenced code block labeled json: an object with a single "findings" array',
    'holding one entry per candidate, with the candidate\'s id unchanged, "verdict" ("confirmed" or "refuted") and',
    '"reason" (one short sentence). Do not emit more than one such fenced json block.',
  ].filter((line) => line !== null).join('\n');
}

// Keeps the candidates the verifier confirmed. Every candidate needs exactly one verdict; ids the verifier invented are ignored.
export function applyVerdicts(candidates, entries) {
  const verdicts = new Map();
  for (const e of entries) {
    const v = typeof e.verdict === 'string' ? e.verdict.toLowerCase() : '';
    if (candidates.some((c) => c.id === e.id) && VERDICTS.includes(v)) verdicts.set(e.id, v);
  }
  const missing = candidates.filter((c) => !verdicts.has(c.id)).map((c) => c.id);
  if (missing.length > 0) return { error: `the verifier gave no confirmed/refuted verdict for: ${missing.join(', ')}` };
  return { findings: candidates.filter((c) => verdicts.get(c.id) === 'confirmed').map((c) => ({ ...c, verification: 'confirmed' })) };
}

const UNION_VERIFY_DEVIATIONS = [
  'union-verify = union\'s findings plus one claude -p verification pass (same tools as claude-alone, one call, no exchange between reviewers); the verifier only keeps or drops candidates',
  'union-verify\'s usage is union\'s usage plus the verification call (usage.parts)',
];

async function runUnionVerify({ packet, runDir }) {
  const trialDir = path.dirname(runDir);
  let union;
  try {
    union = JSON.parse(await readFile(path.join(trialDir, 'union', 'result.json'), 'utf8'));
  } catch (err) {
    throw new Error(`union-verify: could not read "union"'s result.json from this trial (must run before union-verify): ${err.message}`);
  }
  const base = { findings: null, usage: { source: 'unavailable' }, artifacts: [], deviations: UNION_VERIFY_DEVIATIONS };
  if (union.status !== 'completed') {
    return { ...base, status: union.status === 'rate_limited' ? 'rate_limited' : 'failed', error: `union-verify requires union to have completed in this trial (status "${union.status}")` };
  }
  if (union.findings.length === 0) {
    return { ...base, status: 'completed', findings: [], usage: union.usage ?? { source: 'unavailable' } };
  }

  await assertOutsideRepo(packet.case.target);
  const dispatchDir = path.join(runDir, 'dispatch');
  await mkdir(dispatchDir, { recursive: true });
  const brief = renderVerifyBrief(packet, union.findings);
  await writeFile(path.join(dispatchDir, 'brief.md'), brief, 'utf8');
  const artifacts = ['dispatch/brief.md', 'dispatch/stdout.json'];
  const before = await hashTree(packet.case.target);
  const { code, stdout, stderr, timedOut } = await deps.spawn('claude', CLAUDE_ALONE_ARGS, { cwd: packet.case.target, env: stripAnthropicKey(process.env), stdin: brief });
  await writeFile(path.join(dispatchDir, 'stdout.json'), stdout, 'utf8');
  if ((await hashTree(packet.case.target)).sha256 !== before.sha256) {
    return { ...base, artifacts, status: 'failed', error: 'union-verify changed files in the target folder; restore it before the next run' };
  }
  if (timedOut) return { ...base, artifacts, status: 'timed_out', error: `claude -p exceeded ${DEFAULT_TIMEOUT_S}s timeout` };
  if (code !== 0) {
    const limited = looksRateLimited({ stdout, stderr });
    return { ...base, artifacts, status: limited ? 'rate_limited' : 'failed', error: limited ? 'claude -p hit a usage or rate limit' : `claude -p exited ${code}` };
  }
  const mapped = mapClaudeCliResult(stdout);
  if (mapped.error) return { ...base, artifacts, status: 'malformed', error: mapped.error };
  if (mapped.rateLimited) return { ...base, artifacts, status: 'rate_limited', error: 'claude -p hit a usage or rate limit' };
  const usage = combineUsage([{ label: 'union', usage: union.usage }, { label: 'verification', usage: mapped.usage }]);
  const block = parseFindingsBlock(mapped.text);
  if (block.error) return { ...base, artifacts, usage, status: 'malformed', error: block.error };
  const applied = applyVerdicts(union.findings, block.findings);
  if (applied.error) return { ...base, artifacts, usage, status: 'malformed', error: applied.error };
  return { ...base, artifacts, usage, status: 'completed', findings: applied.findings };
}

export const SKILLARRAY_USAGE_DEVIATION = 'skillarray\'s usage sums the claude -p process (modelUsage: orchestrator, native seat and auditor subagents) and every reviewer seat with its own usage in manifest.json (Codex seats, both phases); a part that could not be read is listed in usage.unavailable_parts and the arm then has no new_tokens figure; estimated_cost_usd covers the Claude process only';

const numberOrNull = (v) => (Number.isFinite(v) ? v : null);

// A manifest reviewer's own usage as a provider record; null when the figures are missing.
function seatUsage(reviewer) {
  const u = reviewer?.usage;
  if (!u || numberOrNull(u.input_tokens) === null || numberOrNull(u.output_tokens) === null) return null;
  return { source: 'provider', input_tokens: u.input_tokens, cached_input_tokens: numberOrNull(u.cached_input_tokens), cache_write_input_tokens: numberOrNull(u.cache_write_input_tokens), output_tokens: u.output_tokens };
}

// Every part of one skillarray run: the claude -p process plus each manifest reviewer that has its own usage
// (a reviewer with usage_ref is a native seat already inside the process's modelUsage). unavailable when stdout does not parse.
export function skillarrayUsage(stdout, manifest = null) {
  const mapped = mapClaudeCliResult(stdout);
  if (mapped.error) return { source: 'unavailable' };
  const parts = [{ label: 'claude-process', usage: mapped.usage }];
  if (manifest === null || typeof manifest !== 'object' || !Array.isArray(manifest.reviewers)) {
    parts.push({ label: 'seats-manifest', usage: null });
  } else {
    for (const r of manifest.reviewers) {
      if (r?.usage_ref) continue;
      parts.push({ label: `seat-${r?.role ?? '?'}`, usage: seatUsage(r) });
    }
  }
  return {
    ...combineUsage(parts),
    usage_basis: mapped.usage.usage_basis,
    models: mapped.usage.models,
    estimated_cost_usd: mapped.usage.estimated_cost_usd,
  };
}

// Which skill folder the run really used (run.json skillDir) against the plugin folder asked for.
async function pluginRecord(runDirAbs, requested) {
  let usedSkillDir = null;
  try {
    usedSkillDir = JSON.parse(await readFile(path.join(runDirAbs, 'run.json'), 'utf8')).skillDir ?? null;
  } catch {
    // no run.json: the run never got far enough to name its skill folder
  }
  let skillVersion = null;
  try {
    skillVersion = JSON.parse(await readFile(path.join(runDirAbs, 'manifest.json'), 'utf8')).skill_version ?? null;
  } catch {
    // no manifest.json
  }
  const matches = requested === null || usedSkillDir === null ? null : isInside(requested.path, usedSkillDir);
  return { requested, used_skill_dir: usedSkillDir, used_matches_requested: matches, skill_version: skillVersion, source: requested === null ? 'installed plugin (no --plugin-dir)' : 'claude --plugin-dir' };
}

async function readManifest(runDirAbs) {
  try {
    return JSON.parse(await readFile(path.join(runDirAbs, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

// No double quote, percent sign, line break or trailing backslash: Windows spawn refuses those in an argument.
export function buildSkillarraySystemPrompt(runDirAbs) {
  return `Use the folder ${runDirAbs} as this review's run directory instead of choosing one yourself. ` +
    `The Codex model IDs configured for this account's reviewer seats are real and verified -- do not refuse or substitute one.`;
}

// The protocol's translate step writes phase3/findings.json; an older layout kept it at the run root.
export function skillarrayFindingsPath(runDirAbs) {
  const primary = path.join(runDirAbs, 'phase3', 'findings.json');
  return existsSync(primary) ? primary : path.join(runDirAbs, 'findings.json');
}

export function skillarrayArgs(systemPromptAppend, pluginDir = null) {
  return ['-p', ...(pluginDir ? ['--plugin-dir', pluginDir] : []), '--append-system-prompt', systemPromptAppend, '--output-format', 'json', '--permission-mode', 'bypassPermissions'];
}

async function runSkillarray({ packet, runDir, config = {} }) {
  const runDirAbs = path.resolve(runDir);
  await mkdir(runDirAbs, { recursive: true });
  const caseJson = packet.case;
  if (!caseJson.target) {
    throw new Error(`runSkillarray: case "${caseJson.id ?? '(unknown)'}" has no target -- refusing to run with nothing to review`);
  }
  await assertOutsideRepo(caseJson.target);
  const requestedPlugin = config.pluginDir ? await describePlugin(config.pluginDir) : null;
  const task = `/cross-review -- Review ${caseJson.target} for real defects.${caseJson.scope ? ` Scope: ${caseJson.scope}` : ''}`;

  // --append-system-prompt reaches the orchestrator's own context only, not a
  // subagent it spawns (verified live, this session) -- safe to inject a
  // fixed run directory here without leaking it into the task packet the
  // fresh-context auditor also receives (review-protocol.md's pathless-
  // auditor design). Also nudges the orchestrator that the configured Codex
  // catalog model IDs are real for this account, since a headless run
  // refused one during initial setup despite it dispatching cleanly via
  // direct codex exec (verified live, this session).
  const systemPromptAppend = buildSkillarraySystemPrompt(runDirAbs);

  const env = stripAnthropicKey(process.env);
  const { code, stdout, stderr, timedOut } = await deps.spawn(
    'claude',
    skillarrayArgs(systemPromptAppend, requestedPlugin?.path ?? null),
    { cwd: caseJson.target, env, stdin: task }
  );
  await writeFile(path.join(runDirAbs, 'orchestrator-stdout.json'), stdout, 'utf8');
  if (stderr) await writeFile(path.join(runDirAbs, 'orchestrator-stderr.txt'), stderr, 'utf8');
  const plugin = await pluginRecord(runDirAbs, requestedPlugin);

  const deviations = [
    'skillarray\'s task packet is skill-authored (a /cross-review invocation string), not the shared { case } packet arms 1-3 receive',
    'skillarray has no per-arm dispatcher result.json of its own at this layer -- its artifacts are whatever review-protocol.md\'s own run directory contains',
    'skillarray\'s run directory is externally fixed via --append-system-prompt, not orchestrator-chosen by default',
    '--append-system-prompt also carries a "the configured Codex model IDs are real" nudge, to prevent a refusal at dispatch time matching the one seen during interactive setup',
    SKILLARRAY_USAGE_DEVIATION,
  ];
  const artifacts = ['orchestrator-stdout.json'];

  const cut = { findings: null, usage: { source: 'unavailable' }, artifacts, deviations, plugin };
  if (timedOut) {
    return { ...cut, status: 'timed_out', error: `claude -p /cross-review exceeded ${DEFAULT_TIMEOUT_S}s timeout` };
  }
  if (code !== 0) {
    const limited = looksRateLimited({ stdout, stderr });
    return { ...cut, status: limited ? 'rate_limited' : 'failed', error: limited ? 'claude -p /cross-review hit a usage or rate limit' : `claude -p /cross-review exited ${code}` };
  }
  if (mapClaudeCliResult(stdout).rateLimited) {
    return { ...cut, status: 'rate_limited', error: 'claude -p /cross-review hit a usage or rate limit' };
  }
  if (plugin.used_matches_requested === false) {
    return { ...cut, status: 'malformed', error: `the run used the skill folder "${plugin.used_skill_dir}", not the requested plugin folder "${requestedPlugin.path}"` };
  }

  let findingsJson;
  try {
    findingsJson = JSON.parse(await readFile(skillarrayFindingsPath(runDirAbs), 'utf8'));
  } catch (err) {
    return { ...cut, status: 'malformed', error: `no readable findings.json in the run directory: ${err.message}` };
  }

  return {
    status: 'completed',
    findings: findingsJson.findings ?? [],
    usage: skillarrayUsage(stdout, await readManifest(runDirAbs)),
    artifacts,
    deviations,
    plugin,
  };
}

export async function runArm({ arm, packet, runDir, config = {} }) {
  if (arm === 'claude-alone') return runClaudeAlone({ packet, runDir });
  if (arm === 'codex-alone') return runCodexAlone({ packet, runDir });
  if (arm === 'union') return runUnion({ runDir });
  if (arm === 'union-verify') return runUnionVerify({ packet, runDir });
  if (arm === 'skillarray') return runSkillarray({ packet, runDir, config });
  throw new Error(`live adapter: unknown arm "${arm}"`);
}
