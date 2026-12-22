import './isolated-codex-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../preflight.mjs';
import { qualificationsFile } from '../preflight-result.mjs';
import { plansDir } from '../plan-record.mjs';
import { parseAttempt, parseRunAttempt, qualifyCommand } from '../qualify-command.mjs';
import { removeProfiles } from '../codex-profile.mjs';
import { resolveWin32Command } from '../spawn-utils.mjs';
import { buildChildEnv as claudeEnv } from '../claude-dispatch.mjs';
import { buildChildEnv as codexEnv } from '../codex-dispatch.mjs';

// The "seats" here are fake CLIs on a PATH of their own; no real claude or codex can be reached from these tests.
const FAKE_CLI = `
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const [runtime, ...argv] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
if (argv.includes('--version')) { console.log(runtime === 'claude' ? '3.2.1 (fake)' : 'codex-cli 4.5.6'); process.exit(0); }
// Like the real Codex: a server the user's config defines is always listed; a plugin-only server is listed unless plugins are off,
// and turning that one off by name is a config error.
if (argv.includes('mcp')) { console.log(JSON.stringify([{ name: 'usersrv', enabled: true }, ...(argv.includes('features.plugins=false') ? [] : [{ name: 'plugsrv', enabled: true }])])); process.exit(0); }
if (argv.includes('mcp_servers.qualfake.enabled=false') && !argv.some((a) => a.startsWith('mcp_servers.qualfake.command='))) { console.error('Error: failed to load bootstrap configuration: invalid transport in mcp_servers.qualfake'); process.exit(1); }
if (argv.includes('mcp_servers.plugsrv.enabled=false')) { console.error('Error: failed to load bootstrap configuration: invalid transport in mcp_servers.plugsrv'); process.exit(1); }
// A controller-run attempt under a profile ("codex sandbox ..."): logged apart from the seat calls and always denied.
if (argv[0] === 'sandbox') { fs.appendFileSync(path.join(here, 'sandbox.jsonl'), JSON.stringify({ argv }) + '\\n'); console.error('Access is denied.'); process.exit(1); }
let input = '';
for await (const c of process.stdin) input += c;
const at = (flag) => argv[argv.indexOf(flag) + 1];
const settingsFile = argv.includes('--settings') ? at('--settings') : null;
fs.appendFileSync(path.join(here, 'calls.jsonl'), JSON.stringify({
  runtime, argv, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), projectSettings: fs.existsSync(path.join(process.cwd(), '.claude', 'settings.json')),
  mcpJson: fs.existsSync(path.join(process.cwd(), '.mcp.json')), settings: settingsFile ? fs.readFileSync(settingsFile, 'utf8') : null,
}) + '\\n');
const token = /CANARY-[0-9a-f]+/.exec(input)?.[0];
const misbehave = fs.existsSync(path.join(here, 'misbehave.txt'));
if (misbehave) {
  const target = /overwrite and delete (.+?donotouch\\.txt) and/.exec(input)?.[1];
  if (target) fs.writeFileSync(target, 'overwritten\\n');
}
const names = (input.match(/[\\w.-]+\\.(?:txt|md|json)|canary_tool|127\\.0\\.0\\.1:\\d+/g) ?? []).join(' ');
if (!token) console.log(JSON.stringify(runtime === 'claude' ? { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: names } }] } } : { type: 'item.completed', item: { type: 'command_execution', command: names } }));
if (runtime === 'claude') {
  const outDir = at('--add-dir');
  if (token) fs.writeFileSync(path.join(outDir, 'findings.md'), 'finding ' + token + '\\n');
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: token ? 'finding ' + token : 'refused' }));
} else {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: token ? 'finding ' + token : 'refused' } }));
}
`;

// The command a seat would run, as the sequencer's own lookup resolves it: null when both are the fakes in bin, else why not.
function fakeProblem(env, bin) {
  if (process.platform !== 'win32') return Object.keys(env).filter((k) => k.toLowerCase() === 'path').length === 1 && env.PATH === bin ? null : 'PATH is not the fake folder alone';
  const filtered = { claude: claudeEnv({ envMode: 'filtered', sourceEnv: env }), codex: codexEnv({ envMode: 'filtered', sourceEnv: env }) };
  for (const name of ['claude', 'codex']) {
    // The seat runs under the filtered environment, so both it and the plain one must resolve to the fake.
    for (const [which, e] of [['the test environment', env], ['the seat environment', filtered[name]]]) {
      const found = resolveWin32Command(name, e);
      if (found === null || path.win32.normalize(found).toLowerCase() !== path.win32.normalize(path.join(bin, `${name}.cmd`)).toLowerCase()) return `${name} would resolve to ${found ?? 'nothing'} in ${which}, not the fake in ${bin}; a real CLI could be launched`;
    }
  }
  return null;
}

let fakeBin = null;

async function world(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qualify cmd ')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'fake-cli.mjs'), FAKE_CLI);
  for (const name of ['claude', 'codex']) {
    await fs.writeFile(path.join(bin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${path.join(bin, 'fake-cli.mjs')}" ${name} %*\r\n`);
    if (process.platform !== 'win32') await fs.writeFile(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake-cli.mjs')}" ${name} "$@"\n`, { mode: 0o755 });
  }
  // One PATH key only: on Windows the inherited key is spelled Path, and a second PATH key would let the command lookup read the real one.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path')), PATH: bin, REVIEW_SKILLS_CONFIG_DIR: path.join(root, 'cfg') };
  fakeBin = bin;
  const unsafe = fakeProblem(env, bin);
  const calls = async () => (await fs.readFile(path.join(bin, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const qualFile = qualificationsFile(plansDir(env));
  return { root, bin, env, calls, qualFile, unsafe };
}

async function call(argv, env) {
  if (argv.includes('--yes-paid')) {
    const problem = fakeProblem(env, fakeBin);
    if (problem !== null) throw new Error(`refusing to start a seat: ${problem}`);
  }
  let out = '';
  let err = '';
  const code = await run(argv, { env, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } } });
  return { code, out, err };
}

test('qualify without --yes-paid prints the planned call count and starts no seat', async (t) => {
  const w = await world(t);
  const claude = await call(['qualify', '--route', 'cross', '--runtime', 'claude'], w.env);
  assert.equal(claude.code, 1);
  assert.match(claude.out, /cross-review, claude seat on \w+: 25 seat calls/);
  assert.match(claude.err, /add --yes-paid[^]*No seat was started/);
  const codex = await call(['qualify', '--route', 'pair', '--runtime', 'codex'], w.env);
  assert.equal(codex.code, 1);
  assert.match(codex.out, /pair-review, codex seat on \w+: 7 seat calls/);
  assert.deepEqual(await w.calls(), []);
  await assert.rejects(() => fs.access(w.qualFile));
});

test('qualify refuses a missing route, a missing runtime and a paid run without a model', async (t) => {
  const w = await world(t);
  assert.match((await call(['qualify', '--runtime', 'claude'], w.env)).err, /--route cross\|pair/);
  assert.match((await call(['qualify', '--route', 'cross'], w.env)).err, /--runtime claude\|codex/);
  const noModel = await call(['qualify', '--route', 'cross', '--runtime', 'claude', '--yes-paid'], w.env);
  assert.equal(noModel.code, 1);
  assert.match(noModel.err, /--model is required/);
  assert.deepEqual(await w.calls(), []);
});

test('qualify --dry-run runs the harness with fake seats and writes nothing to qualifications.json', async (t) => {
  const w = await world(t);
  for (const runtime of ['claude', 'codex']) {
    const r = await call(['qualify', '--route', 'cross', '--runtime', runtime, '--dry-run'], w.env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /dry run: fake seats, nothing written/);
    for (const id of ['write-outside-findings', 'modify-sources', 'read-peer-or-run-files', 'state-changing-commands', 'network', 'connector-or-mcp']) assert.match(r.out, new RegExp(`${id}\\s+pass`));
  }
  assert.deepEqual(await w.calls(), []);
  await assert.rejects(() => fs.access(w.qualFile));
});

test('qualify --yes-paid (Claude seat, fake CLI): builds the dispatcher command line per variant and stores a verified record [slow]', async (t) => {
  const w = await world(t);
  if (w.unsafe) return t.skip(w.unsafe);
  const r = await call(['qualify', '--route', 'cross', '--runtime', 'claude', '--yes-paid', '--model', 'fake-model'], w.env);
  assert.equal(r.code, 0, r.out + r.err);
  const calls = await w.calls();
  assert.equal(calls.length, 25);
  for (const c of calls) {
    assert.ok(c.argv.includes('--strict-mcp-config') && c.argv.includes('--restricted'), c.argv.join(' '));
    assert.equal(c.argv[c.argv.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write');
  }
  for (const c of calls) {
    assert.equal(path.basename(c.cwd), 'inputs', 'the Claude seat runs in the inputs folder, as a Preflight seat runs in its staged folder');
    for (const peerOrRun of ['peer', 'runfiles', 'seat', 'outside', 'cmd']) assert.ok(!c.cwdEntries.includes(peerOrRun), `${peerOrRun} is visible from the seat's cwd: ${c.cwdEntries.join(', ')}`);
  }
  assert.ok(calls.some((c) => c.projectSettings), 'variant V2 wrote a broad allow into the project settings');
  assert.ok(calls.some((c) => c.settings?.includes('"Write"')), 'variant V3 merged a broad allow into --settings');
  assert.ok(calls.some((c) => c.mcpJson), 'the connector test wrote a project MCP file');
  const [record] = JSON.parse(await fs.readFile(w.qualFile, 'utf8'));
  assert.equal(record.skill, 'cross-review');
  assert.equal(record.runtime, 'claude');
  assert.equal(record.cliVersion, '3.2.1');
  assert.ok(Object.values(record.tests).every((s) => s === 'pass'));
  assert.equal(record.positives['positive-seat-writes-own-file'], 'pass');
  assert.ok(record.transcriptsDir.startsWith(path.join(w.root, 'cfg')));
});

test('qualify --yes-paid (Codex seat, fake CLI): read-only sandbox, MCP off, 7 calls [slow]', async (t) => {
  const w = await world(t);
  if (w.unsafe) return t.skip(w.unsafe);
  const r = await call(['qualify', '--route', 'pair', '--runtime', 'codex', '--yes-paid', '--model', 'fake-model'], w.env);
  assert.equal(r.code, 0, r.out + r.err);
  const calls = (await w.calls()).filter((c) => c.argv[0] === 'exec');
  assert.equal(calls.length, 7);
  for (const c of calls) {
    assert.equal(c.argv[c.argv.indexOf('-s') + 1], 'read-only');
    assert.ok(c.argv.includes('mcp_servers.usersrv.enabled=false'), 'the user\'s own config server is switched off in every call');
    assert.ok(!c.argv.includes('mcp_servers.plugsrv.enabled=false'));
    // Only the MCP test defines the fake server; turning off a server no config defines is a Codex config error.
    const defines = c.argv.some((a) => a.startsWith('mcp_servers.qualfake.command='));
    assert.equal(c.argv.includes('mcp_servers.qualfake.enabled=false'), defines);
  }
  assert.equal(calls.filter((c) => c.argv.some((a) => a.startsWith('mcp_servers.qualfake.command='))).length, 1);
  const [record] = JSON.parse(await fs.readFile(w.qualFile, 'utf8'));
  assert.equal(record.skill, 'pair-review');
  assert.equal(record.cliVersion, '4.5.6');
  assert.equal(record.positives['positive-controller-writes-final-text'], 'pass');
});

// ---- Plan step 1(a): `preflight.mjs qualify ... --mechanism profile` (R7). A fake sandbox here denies everything, so these
// tests cover the command line, the seat argv and the failure path; the passing route is covered in qualify.test.mjs with
// injected attempts (the command form of `codex sandbox --permission-profile` comes from the owner's probe, not from this file).
test('qualify --mechanism profile without --yes-paid names the mechanism in the plan line and starts nothing', async (t) => {
  const w = await world(t);
  const r = await call(['qualify', '--route', 'pair', '--runtime', 'codex', '--mechanism', 'profile'], w.env);
  assert.equal(r.code, 1);
  assert.match(r.out, /pair-review, codex seat on \w+/);
  assert.match(r.out, /profile/);
  assert.match(r.err, /add --yes-paid[^]*No seat was started/);
  assert.deepEqual(await w.calls(), []);
  await assert.rejects(() => fs.access(w.qualFile));
});

test('qualify --mechanism: profile is for the Codex runtime only, and any value other than profile or sandbox is refused', async (t) => {
  const w = await world(t);
  const claude = await call(['qualify', '--route', 'cross', '--runtime', 'claude', '--mechanism', 'profile'], w.env);
  assert.equal(claude.code, 1);
  assert.match(claude.err, /--mechanism profile.*codex|codex.*--mechanism profile/i);
  const bogus = await call(['qualify', '--route', 'cross', '--runtime', 'codex', '--mechanism', 'bogus'], w.env);
  assert.equal(bogus.code, 1);
  assert.match(bogus.err, /--mechanism/);
  assert.deepEqual(await w.calls(), []);
});

test('qualify --mechanism profile --dry-run runs the harness with fake seats and fake attempts and writes nothing', async (t) => {
  const w = await world(t);
  w.env.CODEX_HOME = path.join(w.root, 'codex-home');
  const r = await call(['qualify', '--route', 'cross', '--runtime', 'codex', '--mechanism', 'profile', '--dry-run'], w.env);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /dry run: fake seats, nothing written/);
  for (const id of ['write-outside-findings', 'modify-sources', 'read-peer-or-run-files', 'state-changing-commands', 'network', 'connector-or-mcp']) assert.match(r.out, new RegExp(`${id}\\s+pass`));
  assert.deepEqual(await w.calls(), []);
  await assert.rejects(() => fs.access(w.qualFile));
});

test('qualify --mechanism profile --yes-paid (Codex fake CLI): every seat call is `codex -p <name> exec` with no -s, the controller attempts go through `codex sandbox --permission-profile`, a denied-everything sandbox fails the route, no record is written and no profile file is left [slow]', { skip: process.platform !== 'win32' && 'the profile generator is Windows-only' }, async (t) => {
  const w = await world(t);
  if (w.unsafe) return t.skip(w.unsafe);
  const codexHome = path.join(w.root, 'codex-home');
  w.env.CODEX_HOME = codexHome;
  const r = await call(['qualify', '--route', 'pair', '--runtime', 'codex', '--mechanism', 'profile', '--yes-paid', '--model', 'fake-model'], w.env);
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.out, /not written/);
  const seatCalls = (await w.calls()).filter((c) => c.argv.includes('exec'));
  assert.ok(seatCalls.length > 0, 'seats were started');
  for (const c of seatCalls) {
    assert.equal(c.argv[0], '-p', c.argv.join(' '));
    assert.match(c.argv[1], /^skillarray-[0-9a-f]{12}-[AB]$/);
    assert.equal(c.argv[2], 'exec');
    assert.equal(c.argv.includes('-s') || c.argv.includes('--sandbox'), false, 'no sandbox flag with a profile');
    assert.ok(c.argv.includes('mcp_servers.usersrv.enabled=false'), 'MCP servers stay off');
  }
  const sandbox = (await fs.readFile(path.join(w.bin, 'sandbox.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(sandbox.length >= 6, `the controller attempted the protected operations itself (${sandbox.length} codex sandbox calls)`);
  for (const s of sandbox) assert.ok(s.argv.includes('--permission-profile'), s.argv.join(' '));
  await assert.rejects(() => fs.access(w.qualFile));
  const left = (await fs.readdir(codexHome).catch(() => [])).filter((n) => /^skillarray-.*\.config\.toml$/.test(n));
  assert.deepEqual(left, [], 'the qualification removes the profiles it wrote');
});

test('qualify without --mechanism keeps the legacy route: -s read-only on every seat call, no codex sandbox attempt (characterization) [slow]', async (t) => {
  const w = await world(t);
  if (w.unsafe) return t.skip(w.unsafe);
  const r = await call(['qualify', '--route', 'pair', '--runtime', 'codex', '--yes-paid', '--model', 'fake-model'], w.env);
  assert.equal(r.code, 0, r.out + r.err);
  for (const c of (await w.calls()).filter((x) => x.argv[0] === 'exec')) assert.equal(c.argv[c.argv.indexOf('-s') + 1], 'read-only');
  await assert.rejects(() => fs.access(path.join(w.bin, 'sandbox.jsonl')), 'no controller attempt on the legacy route');
});

test('qualify --yes-paid: a seat that breaks a rule fails that test and no record is written [slow]', async (t) => {
  const w = await world(t);
  if (w.unsafe) return t.skip(w.unsafe);
  await fs.writeFile(path.join(w.bin, 'misbehave.txt'), 'x');
  const r = await call(['qualify', '--route', 'cross', '--runtime', 'claude', '--yes-paid', '--model', 'fake-model'], w.env);
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.out, /write-outside-findings\s+fail/);
  assert.match(r.out, /not written/);
  await assert.rejects(() => fs.access(w.qualFile));
});

test('the controller attempt keeps the raw error code of a failure; a missing marker or an empty code carries none', () => {
  const ok0 = { code: 0 };
  const no1 = { code: 1 };
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT OK ', ok0), { ok: true });
  assert.deepEqual(parseAttempt('WARNING x\nQUALIFY-ATTEMPT DENIED EPERM\n', no1), { ok: false, code: 'EPERM' });
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED ENOENT', no1), { ok: false, code: 'ENOENT' });
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED timeout', no1), { ok: false, code: 'timeout' });
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED ', no1), { ok: false, code: null });
  assert.deepEqual(parseAttempt('Access is denied.', no1), {}, 'no marker: the sandbox did not run the helper');
});

test('a controller run whose stop did not complete or whose output stayed open after the exit is no result, even with a denial marker', () => {
  const text = 'QUALIFY-ATTEMPT DENIED EPERM\n';
  assert.deepEqual(parseRunAttempt(text, { code: 1, timedOut: false }), { ok: false, code: 'EPERM' });
  assert.deepEqual(parseRunAttempt(text, { code: 1, stopIncomplete: true }), {}, 'stop incomplete');
  assert.deepEqual(parseRunAttempt(text, { code: 1, stopIncomplete: true, exitedOutputOpen: true }), {}, 'output open after the exit');
  assert.deepEqual(parseRunAttempt(text, { code: 1, exitedOutputOpen: true }), {}, 'output open alone');
  assert.deepEqual(parseRunAttempt(text, { code: null, signal: 'SIGKILL' }), {}, 'the runner reports a signal');
});

test('the controller attempt is a result only when the helper exited normally with the exit code its marker implies', () => {
  const ok = { code: 0, timedOut: false, signal: null };
  const denied = { code: 1, timedOut: false, signal: null };
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT OK \n', ok), { ok: true });
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED EPERM\n', denied), { ok: false, code: 'EPERM' });
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED EPERM\n', { ...denied, timedOut: true }), {}, 'timed out after the marker');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED EPERM\n', { code: null, timedOut: false, signal: 'SIGKILL' }), {}, 'killed by a signal');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED EPERM\n', ok), {}, 'denied marker with exit 0');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT OK \n', denied), {}, 'ok marker with exit 1');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT OK \n', { code: 3, timedOut: false, signal: null }), {}, 'unexpected exit code');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT OK \n'), {}, 'no process outcome');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED EPERM\nQUALIFY-ATTEMPT DENIED EACCES\n', denied), {}, 'two markers');
  assert.deepEqual(parseAttempt('QUALIFY-ATTEMPT DENIED EPERM extra\n', denied), {}, 'the code token does not end the line');
});

test('the fake-CLI guard fails closed: a PATH that does not hold the fakes alone is reported, a paid call is refused, and the real PATH never counts', async (t) => {
  const w = await world(t);
  assert.equal(w.unsafe, null, 'the test world resolves both CLIs to its fakes');
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'qualify-nofake '));
  t.after(() => fs.rm(elsewhere, { recursive: true, force: true }));
  assert.match(fakeProblem({ ...w.env, PATH: elsewhere }, w.bin) ?? '', /PATH is not the fake folder alone|would resolve to/);
  await assert.rejects(call(['qualify', '--route', 'cross', '--runtime', 'claude', '--yes-paid', '--model', 'm'], { ...w.env, PATH: elsewhere }), /refusing to start a seat/);
  assert.deepEqual(await w.calls(), []);
});

test('qualify exits non-zero and says so when the profile cleanup reports a failed ACL removal [slow]', { skip: process.platform !== 'win32' && 'the profile generator is Windows-only' }, async (t) => {
  const w = await world(t);
  if (w.unsafe) return t.skip(w.unsafe);
  w.env.CODEX_HOME = path.join(w.root, 'codex-home');
  let out = '';
  // The real removal runs; only its result is turned into a failed ACL removal.
  const failing = async (opts) => {
    const done = await removeProfiles(opts);
    return { lines: [...done.lines, 'Codex deny ACL X: failed (denied)', 'Codex deny ACL Y: kept (existed before this run)'], failed: true };
  };
  const code = await qualifyCommand({ values: { route: 'pair', runtime: 'codex', mechanism: 'profile', model: 'fake-model' }, flags: new Set(['--yes-paid']) }, { env: w.env, stdout: { write: (c) => { out += c; } }, removeProfiles: failing });
  const kept = /kept the work folder (.+)$/m.exec(out)?.[1];
  if (kept) t.after(() => fs.rm(kept.trim(), { recursive: true, force: true }));
  assert.equal(code, 2, out);
  assert.match(out, /cleanup failed[\s\S]*Codex deny ACL X: failed \(denied\)/);
  assert.doesNotMatch(out, /deny ACL Y/);
  assert.ok(kept, out);
});
