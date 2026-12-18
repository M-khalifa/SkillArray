import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../preflight.mjs';
import { qualificationsFile } from '../preflight-result.mjs';
import { plansDir } from '../plan-record.mjs';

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
  const env = { ...process.env, PATH: bin, REVIEW_SKILLS_CONFIG_DIR: path.join(root, 'cfg') };
  const calls = async () => (await fs.readFile(path.join(bin, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const qualFile = qualificationsFile(plansDir(env));
  return { root, bin, env, calls, qualFile };
}

async function call(argv, env) {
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

test('qualify --yes-paid: a seat that breaks a rule fails that test and no record is written [slow]', async (t) => {
  const w = await world(t);
  await fs.writeFile(path.join(w.bin, 'misbehave.txt'), 'x');
  const r = await call(['qualify', '--route', 'cross', '--runtime', 'claude', '--yes-paid', '--model', 'fake-model'], w.env);
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.out, /write-outside-findings\s+fail/);
  assert.match(r.out, /not written/);
  await assert.rejects(() => fs.access(w.qualFile));
});
