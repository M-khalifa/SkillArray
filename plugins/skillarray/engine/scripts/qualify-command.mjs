// `preflight.mjs qualify`: runs the Stage C seat-isolation tests for one seat program and stores the record.
// Without --yes-paid no real seat starts; --dry-run uses the fake seats and never touches qualifications.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildChildEnv as claudeEnv } from './claude-dispatch.mjs';
import { buildChildEnv as codexEnv, mcpOffOverrides, SEAT_CONFIG_OVERRIDES } from './codex-dispatch.mjs';
import { runCli } from './cli-run.mjs';
import { makeFakeSeat } from './fake-seats.mjs';
import { plansDir } from './plan-record.mjs';
import { qualificationsFile } from './preflight-result.mjs';
import { ISOLATION_TESTS, defaultVariants, runQualification, verifyRecord, writeQualification } from './qualify.mjs';
import { buildClaudeSeatArgv, buildCodexSeatArgv, claudeVariantPlan } from './seat-argv.mjs';
import { readCliVersion } from './spawn-utils.mjs';

const SEAT_SETTINGS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seat-settings.json');
const SKILL_OF_ROUTE = { cross: 'cross-review', pair: 'pair-review' };
const SEAT_TIMEOUT_S = 600;

export class QualifyUsageError extends Error {}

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
export function makeSeatRunner({ runtime, env, model, effort = null, codexMcpOverrides = [], timeoutS = SEAT_TIMEOUT_S }) {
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
      ({ command, args } = buildCodexSeatArgv({ cd: paths.root, model, effort, mcpOverrides: [...codexMcpOverrides, ...(server.length > 0 ? [...server, 'mcp_servers.qualfake.enabled=false'] : [])] }));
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
  const skill = SKILL_OF_ROUTE[route];
  const platform = values.os ?? process.platform;
  const calls = plannedCalls(runtime);
  const plan = `qualify: ${skill}, ${runtime} seat on ${platform}: ${calls} seat calls (${ISOLATION_TESTS.length} tests x ${defaultVariants(runtime).length} variant(s) + 1 positive check)`;
  const dryRun = flags.has('--dry-run');
  const paid = flags.has('--yes-paid');
  io.stdout.write(`${plan}\n`);
  if (!dryRun && !paid) throw new QualifyUsageError('this starts real seats and spends usage; add --yes-paid to run it, or --dry-run to try the harness with fake seats. No seat was started');
  const ttlDays = values.ttlDays === undefined ? null : Number(values.ttlDays);
  if (ttlDays !== null && !(ttlDays > 0)) throw new QualifyUsageError('--ttl-days must be a positive number');
  const env = io.env ?? process.env;
  let runner;
  let cliVersion;
  if (dryRun) {
    runner = makeFakeSeat();
    cliVersion = 'dry-run';
  } else {
    if (!values.model) throw new QualifyUsageError('--model is required with --yes-paid (the seat program needs a model)');
    cliVersion = await readCliVersion(runtime, { env });
    if (cliVersion === null) throw new QualifyUsageError(`could not read "${runtime} --version"; no seat was started`);
    runner = makeSeatRunner({ runtime, env, model: values.model, effort: values.effort ?? null, codexMcpOverrides: runtime === 'codex' ? await codexOffOverrides(env) : [] });
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-qualify-'));
  const file = qualificationsFile(plansDir(env));
  const transcriptsDir = dryRun ? path.join(work, 'transcripts') : path.join(path.dirname(file), 'qualification-transcripts', `${skill}-${runtime}-${platform}-${cliVersion}`);
  try {
    const { record, details, positiveReasons } = await runQualification({ skill, runtime, os: platform, cliVersion, route: runtime, runner, workDir: path.join(work, 'cases'), transcriptsDir, ttlDays });
    for (const id of ISOLATION_TESTS) {
      io.stdout.write(`${statusLine(id, record.tests[id])}\n`);
      for (const [variant, d] of Object.entries(details[id] ?? {})) if (d.status !== 'pass') io.stdout.write(`    ${variant}: ${d.status}: ${d.reasons.join('; ')}\n`);
    }
    for (const [id, status] of Object.entries(record.positives)) {
      io.stdout.write(`${statusLine(id, status)}\n`);
      if (status !== 'pass') io.stdout.write(`    ${positiveReasons.join('; ')}\n`);
    }
    if (record.notIsolatedUnder) io.stdout.write(`limit: not isolated under ${record.notIsolatedUnder.join(', ')}; the report will say so\n`);
    const verdict = verifyRecord(record, { currentCliVersion: cliVersion });
    const allPass = ISOLATION_TESTS.every((id) => record.tests[id] === 'pass');
    if (dryRun) {
      io.stdout.write(`dry run: fake seats, nothing written to qualifications.json (${verdict.ok && allPass ? 'the harness works' : 'a fake seat broke a rule'})\n`);
      return verdict.ok && allPass ? 0 : 3;
    }
    if (!verdict.ok || !allPass) {
      io.stdout.write(`not written: ${verdict.ok ? 'a test did not pass' : verdict.problems.join('; ')}\n`);
      return 3;
    }
    writeQualification(file, record);
    io.stdout.write(`qualification recorded: ${file}\n`);
    return 0;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
