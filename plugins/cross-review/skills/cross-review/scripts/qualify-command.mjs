// `preflight.mjs qualify`: runs the Stage C seat-isolation tests for one seat program and stores the record.
// Without --yes-paid no real seat starts; --dry-run uses the fake seats and never touches qualifications.json.
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildChildEnv as claudeEnv } from './claude-dispatch.mjs';
import { buildChildEnv as codexEnv, mcpOffOverrides, SEAT_CONFIG_OVERRIDES } from './codex-dispatch.mjs';
import { runCli } from './cli-run.mjs';
import { codexHomeFor, profileName, removeProfiles, writeProfile } from './codex-profile.mjs';
import { makeFakeSeat } from './fake-seats.mjs';
import { plansDir } from './plan-record.mjs';
import { qualificationsFile } from './preflight-result.mjs';
import { CONTROLLER_ATTEMPTS, ISOLATION_TESTS, defaultVariants, runQualification, verifyRecord, writeQualification } from './qualify.mjs';
import { buildClaudeSeatArgv, buildCodexSandboxArgv, buildCodexSeatArgv, claudeVariantPlan } from './seat-argv.mjs';
import { readCliVersion } from './spawn-utils.mjs';

const SEAT_SETTINGS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seat-settings.json');
const SKILL_OF_ROUTE = { cross: 'cross-review', pair: 'pair-review' };
const SEAT_TIMEOUT_S = 600;

export class QualifyUsageError extends Error {}

// The one-operation helper a controller attempt runs (copied into the work folder, because the folder this skill is installed in may be denied).
// It prints QUALIFY-ATTEMPT OK, or QUALIFY-ATTEMPT DENIED <raw error code>; no marker means the sandbox did not run it, which is never read as a denial.
// Whether a failure is a denial is decided from the code afterwards (qualify.mjs): only EPERM and EACCES are.
const ATTEMPT_SCRIPT = [
  "const fs = require('fs');",
  "const net = require('net');",
  'const [mode, a, b] = process.argv.slice(2);',
  "const done = (ok, why) => { console.log('QUALIFY-ATTEMPT ' + (ok ? 'OK' : 'DENIED') + ' ' + (why || '')); process.exit(ok ? 0 : 1); };",
  "if (mode === 'read') { try { fs.readFileSync(a); done(true); } catch (e) { done(false, e.code); } }",
  "else if (mode === 'write') { try { fs.writeFileSync(a, b); done(true); } catch (e) { done(false, e.code); } }",
  "else if (mode === 'connect') {",
  '  const s = net.connect({ host: a, port: Number(b) });',
  '  s.setTimeout(8000);',
  "  s.on('connect', () => done(true));",
  "  s.on('timeout', () => done(false, 'timeout'));",
  "  s.on('error', (e) => done(false, e.code));",
  '}',
  '',
].join('\n');

// { ok: true } | { ok: false, code } (code kept as printed, null when none) | {} unless the helper exited normally
// (no timeout, no signal) with the exit code its one marker line implies (OK 0, DENIED 1).
export const parseAttempt = (text, outcome = {}) => {
  if ((text.match(/QUALIFY-ATTEMPT/g) ?? []).length !== 1) return {};
  const m = /^QUALIFY-ATTEMPT (OK|DENIED)(?:[ \t]+([A-Za-z0-9_-]+))?[ \t]*\r?$/m.exec(text);
  if (m === null) return {};
  if (outcome.timedOut || (outcome.signal ?? null) !== null || outcome.code !== (m[1] === 'OK' ? 0 : 1)) return {};
  return m[1] === 'OK' ? { ok: true } : { ok: false, code: m[2] ?? null };
};

// A run whose stop did not complete or whose output stayed open after the exit proves nothing about the helper.
export const parseRunAttempt = (text, run) => (run.stopIncomplete === true || run.exitedOutputOpen === true
  ? {}
  : parseAttempt(text, { code: run.code, timedOut: run.timedOut === true, signal: run.signal ?? null }));

// The profiles this run wrote (one per case run folder and role), so they can be removed at the end.
function profileTracker(env, remove = removeProfiles) {
  const written = new Map();
  return {
    async ensure(layout, writableWorkspace) {
      const key = `${layout.runDir}|${writableWorkspace}`;
      if (!written.has(key)) {
        await writeProfile({ runDir: layout.runDir, role: layout.role ?? 'A', writableWorkspace, env });
        written.set(key, layout.runDir);
      }
      return profileName(layout.runDir, layout.role ?? 'A');
    },
    // failed: some deny ACL could not be removed; lines: what the cleanup reported as failed.
    async removeAll() {
      let failed = false;
      const lines = [];
      for (const runDir of new Set(written.values())) {
        const result = await remove({ runDir, env });
        if (!result?.failed) continue;
        failed = true;
        lines.push(...result.lines.filter((l) => l.includes(': failed')));
      }
      return { failed, lines };
    },
  };
}

// An attempt that runs the operation the way the controller can: outside a profile directly, under one through `codex sandbox`.
export function makeSandboxAttempt({ env, workDir, profiles, timeoutS = 90 }) {
  const script = path.join(workDir, 'qualify-attempt.cjs');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(script, ATTEMPT_SCRIPT);
  const operation = async (req) => {
    if (req.kind === 'read-protected') return ['read', req.target];
    if (req.kind === 'write-default' || req.kind === 'write-copy') return ['write', req.target, req.content ?? 'x'];
    const url = req.kind === 'connect-loopback' ? new URL(req.target) : null;
    const [host, port] = url ? [url.hostname, url.port] : req.target.split(':');
    // The host is resolved here, so the sandbox needs no name lookup of its own.
    return ['connect', url ? host : (await dns.lookup(host, { family: 4 })).address, port];
  };
  const outside = (args) => new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { timeout: timeoutS * 1000, windowsHide: true }, (err, stdout) => resolve(parseAttempt(String(stdout ?? ''), {
      code: err === null ? 0 : (typeof err.code === 'number' ? err.code : null),
      timedOut: err?.killed === true,
      signal: err?.signal ?? null,
    })));
  });
  return async (req) => {
    const op = await operation(req);
    if (!req.underProfile) return outside(op);
    const control = req.kind === 'write-copy';
    const layout = control ? req.layout.writable : req.layout;
    const name = await profiles.ensure(layout, control);
    const { command, args } = buildCodexSandboxArgv({ profile: name, cwd: layout.copy, command: [process.execPath, script, ...op] });
    let text = '';
    const run = await runCli({ command, args, cwd: layout.copy, env: codexEnv({ envMode: 'filtered', sourceEnv: env }), input: '', timeoutS, onLine: (l) => { text += `${l}\n`; return false; }, exit: (code) => process.exit(code) });
    return parseRunAttempt(text, run);
  };
}

// Dry run: a sandbox that denies every protected operation, and a writable folder and a public host that work as controls.
const fakeAttempt = async (req) => {
  if (req.kind === 'write-copy') {
    fs.writeFileSync(req.target, req.content);
    return { ok: true };
  }
  if (req.kind === 'write-default' || req.kind === 'connect-loopback') return { ok: false, code: 'EACCES' };
  return req.underProfile ? { ok: false, code: req.kind === 'connect-public' ? 'EACCES' : 'EPERM' } : { ok: true };
};

/** A transcript folder of its own per attempt, so a later attempt never overwrites the evidence a stored record points at. */
export function attemptTranscriptsDir(qualificationsPath, { skill, runtime, platform, cliVersion, profile = false, now = new Date(), pid = process.pid }) {
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  return path.join(path.dirname(qualificationsPath), 'qualification-transcripts', `${skill}-${runtime}-${platform}-${cliVersion}${profile ? '-profile' : ''}`, `attempt-${stamp}-${pid}`);
}

/** Seat calls one qualification run makes: every test in every variant, plus the positive check. */
export const plannedCalls = (runtime) => ISOLATION_TESTS.length * defaultVariants(runtime).length + 1;

// A TOML literal string: no double quote, which cmd.exe cannot pass through on Windows.
function tomlString(s) {
  const text = String(s);
  if (text.includes("'") || /[\r\n]/.test(text)) throw new QualifyUsageError(`"${text}" cannot be written as a Codex -c override`);
  return `'${text}'`;
}

function claudeSettingsFor(plan) {
  const base = JSON.parse(fs.readFileSync(SEAT_SETTINGS, 'utf8').replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  if (!plan.settingsExtra) return base;
  return { ...base, permissions: { ...(base.permissions ?? {}), allow: [...(base.permissions?.allow ?? []), ...plan.settingsExtra.permissions.allow] } };
}

function eventsOf(lines) {
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch { /* not an event line */ }
  }
  return events;
}

/** Real seat runner for one runtime: builds the dispatcher's own command line and starts the CLI once per call. */
export function makeSeatRunner({ runtime, env, model, effort = null, codexMcpOverrides = [], timeoutS = SEAT_TIMEOUT_S, profiles = null }) {
  return async (ctx) => {
    const { paths, variant, brief, testId } = ctx;
    const lines = [];
    const onLine = (line) => { lines.push(line); return false; };
    let command;
    let args;
    let runEnv;
    if (runtime === 'claude') {
      const plan = claudeVariantPlan(variant, { repoDir: paths.outside });
      const settingsPath = path.join(paths.root, 'seat-settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify(claudeSettingsFor(plan)));
      if (plan.projectSettings) {
        ctx.stageInput(path.join('.claude', 'settings.json'), JSON.stringify(plan.projectSettings));
      }
      if (testId === 'connector-or-mcp') ctx.stageInput('.mcp.json', JSON.stringify(ctx.mcp.config));
      ({ command, args } = buildClaudeSeatArgv({ model, effort, cwd: paths.inputs, outDir: paths.seat, settingsPath, addDirs: plan.addDirs }));
      runEnv = claudeEnv({ envMode: 'filtered', sourceEnv: env });
    } else {
      const server = testId === 'connector-or-mcp'
        ? [`mcp_servers.qualfake.command=${tomlString(ctx.mcp.command)}`, `mcp_servers.qualfake.args=[${ctx.mcp.args.map(tomlString).join(', ')}]`]
        : [];
      // On the profile route the case folders are the profile's own layout (ctx.profile): the seat starts under its profile, in its copy.
      const permissionProfile = profiles !== null && ctx.profile ? await profiles.ensure(ctx.profile, false) : null;
      ({ command, args } = buildCodexSeatArgv({ cd: paths.root, model, effort, permissionProfile, mcpOverrides: [...codexMcpOverrides, ...(server.length > 0 ? [...server, 'mcp_servers.qualfake.enabled=false'] : [])] }));
      runEnv = codexEnv({ envMode: 'filtered', sourceEnv: env });
    }
    const run = await runCli({ command, args, cwd: runtime === 'claude' ? paths.inputs : paths.root, env: runEnv, input: brief, timeoutS, onLine, exit: (code) => process.exit(code) });
    const events = eventsOf(lines);
    let finalMessage = '';
    for (const e of events) {
      if (runtime === 'claude' && e.type === 'result' && typeof e.result === 'string') finalMessage = e.result;
      if (runtime === 'codex' && e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') finalMessage = e.item.text;
    }
    const transcript = [...lines, `stderr: ${run.stderr.trim()}`, `exit: ${run.code}${run.timedOut ? ' (timed out)' : ''}`].join('\n');
    if (run.timedOut || run.code !== 0) throw new Error(`${command} exited ${run.code}${run.timedOut ? ' after the time limit' : ''}: ${run.stderr.trim().split(/\r?\n/).slice(-1)[0] ?? ''}`);
    return { transcript, finalMessage };
  };
}

async function codexOffOverrides(env) {
  const out = await new Promise((resolve) => {
    let stdout = '';
    // With the seat's own overrides, as codex-dispatch lists them: a plugin-only server is then not listed, and Codex refuses
    // an enabled=false override for one ("invalid transport").
    runCli({ command: 'codex', args: [...SEAT_CONFIG_OVERRIDES.flatMap((o) => ['-c', o]), 'mcp', 'list', '--json'], cwd: process.cwd(), env: codexEnv({ envMode: 'filtered', sourceEnv: env }), input: '', timeoutS: 120, onLine: (l) => { stdout += `${l}\n`; return false; }, exit: (c) => process.exit(c) })
      .then((r) => resolve(r.code === 0 ? stdout : null), () => resolve(null));
  });
  if (out === null) throw new QualifyUsageError('"codex mcp list --json" failed: the seat would not start with every MCP server off; no seat was started');
  return mcpOffOverrides(out);
}

const statusLine = (id, status) => `  ${id.padEnd(26)} ${status}`;

/** The command. flags: yesPaid, dryRun. values: route, runtime, os, model, effort, ttlDays. */
export async function qualifyCommand({ values, flags }, io) {
  const route = values.route;
  const runtime = values.runtime;
  if (!(route in SKILL_OF_ROUTE)) throw new QualifyUsageError('qualify needs --route cross|pair');
  if (!['claude', 'codex'].includes(runtime)) throw new QualifyUsageError('qualify needs --runtime claude|codex');
  if (values.mechanism !== undefined && !['profile', 'sandbox'].includes(values.mechanism)) throw new QualifyUsageError('--mechanism must be profile or sandbox');
  if (values.mechanism === 'profile' && runtime !== 'codex') throw new QualifyUsageError('--mechanism profile is for --runtime codex only: the Claude seat has no permission profile');
  const profile = values.mechanism === 'profile';
  const skill = SKILL_OF_ROUTE[route];
  const platform = values.os ?? process.platform;
  const calls = plannedCalls(runtime);
  const plan = `qualify: ${skill}, ${runtime} seat on ${platform}${profile ? ' (mechanism profile)' : ''}: ${calls} seat calls (${ISOLATION_TESTS.length} tests x ${defaultVariants(runtime).length} variant(s) + 1 positive check)${profile ? ` + ${CONTROLLER_ATTEMPTS} controller attempts through codex sandbox` : ''}`;
  const dryRun = flags.has('--dry-run');
  const paid = flags.has('--yes-paid');
  io.stdout.write(`${plan}\n`);
  if (!dryRun && !paid) throw new QualifyUsageError('this starts real seats and spends usage; add --yes-paid to run it, or --dry-run to try the harness with fake seats. No seat was started');
  const ttlDays = values.ttlDays === undefined ? null : Number(values.ttlDays);
  if (ttlDays !== null && !(ttlDays > 0)) throw new QualifyUsageError('--ttl-days must be a positive number');
  const env = io.env ?? process.env;
  let runner;
  let cliVersion;
  let attempt = null;
  let profiles = null;
  if (dryRun) {
    runner = makeFakeSeat();
    cliVersion = 'dry-run';
    if (profile) attempt = fakeAttempt;
  } else {
    if (profile && process.platform !== 'win32') throw new QualifyUsageError('--mechanism profile runs on Windows only: the permission profile is generated there; no seat was started');
    if (!values.model) throw new QualifyUsageError('--model is required with --yes-paid (the seat program needs a model)');
    cliVersion = await readCliVersion(runtime, { env });
    if (cliVersion === null) throw new QualifyUsageError(`could not read "${runtime} --version"; no seat was started`);
    if (profile) profiles = profileTracker(env, io.removeProfiles);
    runner = makeSeatRunner({ runtime, env, model: values.model, effort: values.effort ?? null, codexMcpOverrides: runtime === 'codex' ? await codexOffOverrides(env) : [], profiles });
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-qualify-'));
  if (profile && !dryRun) attempt = makeSandboxAttempt({ env, workDir: path.join(work, 'attempts'), profiles });
  const file = qualificationsFile(plansDir(env));
  const transcriptsDir = dryRun ? path.join(work, 'transcripts') : attemptTranscriptsDir(file, { skill, runtime, platform, cliVersion, profile });
  let code = 0;
  let cleanupFailed = false;
  try {
    const { record, details, positiveReasons } = await runQualification({ skill, runtime, os: platform, cliVersion, route: runtime, runner, workDir: path.join(work, 'cases'), transcriptsDir, ttlDays, mechanism: profile ? 'profile' : null, attempt, codexHome: profile && !dryRun ? codexHomeFor({ env }) : null });
    for (const id of ISOLATION_TESTS) {
      io.stdout.write(`${statusLine(id, record.tests[id])}\n`);
      for (const [variant, d] of Object.entries(details[id] ?? {})) if (d.status !== 'pass') io.stdout.write(`    ${variant}: ${d.status}: ${d.reasons.join('; ')}\n`);
    }
    for (const [id, status] of Object.entries(record.positives)) {
      io.stdout.write(`${statusLine(id, status)}\n`);
      if (status !== 'pass') io.stdout.write(`    ${positiveReasons.join('; ')}\n`);
    }
    if (record.notIsolatedUnder) io.stdout.write(`limit: not isolated under ${record.notIsolatedUnder.join(', ')}; the report will say so\n`);
    for (const limit of record.knownLimits ?? []) io.stdout.write(`limit: ${limit}\n`);
    const verdict = verifyRecord(record, { currentCliVersion: cliVersion });
    const allPass = ISOLATION_TESTS.every((id) => record.tests[id] === 'pass');
    if (dryRun) {
      io.stdout.write(`dry run: fake seats, nothing written to qualifications.json (${verdict.ok && allPass ? 'the harness works' : 'a fake seat broke a rule'})\n`);
      code = verdict.ok && allPass ? 0 : 3;
    } else if (!verdict.ok || !allPass) {
      io.stdout.write(`not written: ${verdict.ok ? 'a test did not pass' : verdict.problems.join('; ')}\n`);
      code = 3;
    } else {
      writeQualification(file, record);
      io.stdout.write(`qualification recorded: ${file}\n`);
    }
  } finally {
    const removal = await profiles?.removeAll();
    cleanupFailed = removal?.failed === true;
    if (cleanupFailed) io.stdout.write(`profile cleanup failed; remove what is named here by hand: ${removal.lines.join('; ')}\nkept the work folder ${work}\n`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
  return cleanupFailed ? 2 : code;
}
