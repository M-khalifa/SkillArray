import './isolated-codex-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../', import.meta.url));

// A copy of the scripts in a folder named "engine" (the bundled layout: the skill name is not in the folder name).
async function engineCopy(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'engine copy '));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const scripts = path.join(base, 'engine', 'scripts');
  await fs.mkdir(scripts, { recursive: true });
  for (const name of await fs.readdir(SCRIPTS)) {
    if (name.endsWith('.mjs')) await fs.copyFile(path.join(SCRIPTS, name), path.join(scripts, name));
  }
  return { base, scripts };
}

const node = (script, args, env) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('review-config in a folder named engine: refused without --skill, the flag names the skill', async (t) => {
  const { base, scripts } = await engineCopy(t);
  const env = { REVIEW_SKILLS_CONFIG_DIR: path.join(base, 'config') };
  const bare = node(path.join(scripts, 'review-config.mjs'), ['show'], env);
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /--skill cross-review or --skill pair-review/);
  const shown = node(path.join(scripts, 'review-config.mjs'), ['show', '--skill', 'cross-review'], env);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(path.basename(JSON.parse(shown.stdout).path), 'cross-review.json');
  const pair = node(path.join(scripts, 'review-config.mjs'), ['show', '--skill', 'pair-review'], env);
  assert.equal(path.basename(JSON.parse(pair.stdout).path), 'pair-review.json');
  const catalog = node(path.join(scripts, 'review-config.mjs'), ['catalog'], env);
  assert.equal(catalog.status, 0, 'catalog does not depend on the skill');
  const named = node(path.join(scripts, 'review-config.mjs'), ['show', '--skill', 'something-else'], env);
  assert.notEqual(named.status, 0);
});

test('ready.mjs host check in a folder named engine names --skill when it is missing', async (t) => {
  const { base, scripts } = await engineCopy(t);
  const r = node(path.join(scripts, 'ready.mjs'), ['--host', 'claude-code', '--cd', base, '--run-dir', path.join(base, 'run'), '--seats', path.join(base, 'seats.json')], {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--skill cross-review or --skill pair-review/);
});

test('review-run in a folder named engine takes the skill from run.json, and switch-seat needs --skill', async (t) => {
  const { base, scripts } = await engineCopy(t);
  const url = (name) => pathToFileURL(path.join(scripts, name)).href;
  const { writeRunDescriptor } = await import(url('run-descriptor.mjs'));
  const { evaluateSupport } = await import(url('host-support.mjs'));
  const { run } = await import(url('review-run.mjs'));
  const runDir = path.join(base, 'run');
  const target = path.join(base, 'target');
  await fs.mkdir(runDir);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'file.txt'), 'x\n');
  await fs.writeFile(path.join(runDir, 'task-packet.md'), '# packet\n\nReview the target for defects.\n');
  const actor = (role, extra = {}) => ({ role, provider: 'anthropic', runtime: 'claude', model: `model-${role}`, effort: null, transport: 'cli', sessionId: null, outputDir: path.join(runDir, 'phase1', `seat-${role}`), resultPath: null, worktreePath: null, ...extra });
  const desc = {
    skill: 'cross-review', skillDir: path.dirname(scripts), targetDir: target, host: 'claude-code', flags: { falsification: false, mode: 'adversarial' }, fingerprint: null,
    seatA: actor('A'), seatB: actor('B', { provider: 'openai', runtime: 'codex', model: 'gpt-5.5' }), auditor: actor('auditor', { outputDir: `${runDir}-audit-input` }), verifiers: [],
  };
  desc.support = evaluateSupport(desc).map(({ role, runtime, transport, status }) => ({ role, runtime, transport, status }));
  await writeRunDescriptor(runDir, desc);
  const calls = [];
  const steps = (name, argv) => {
    calls.push({ name, argv });
    if (name === 'build-brief.mjs') {
      const out = argv[argv.indexOf('--out') + 1];
      fsSyncWrite(out);
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const exec = async (...args) => {
    let out = '';
    let err = '';
    const code = await run(args, { stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, steps });
    return { code, out, err };
  };
  const started = await exec('phase1', '--run-dir', runDir, '--start');
  assert.equal(started.code, 0, started.out + started.err);
  assert.equal(calls.filter((c) => c.name.endsWith('dispatch.mjs') && c.argv.includes('--detach')).length, 2);
  const wrong = await exec('phase1', '--run-dir', runDir, '--wait', '--skill', 'pair-review');
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /run\.json was made for cross-review, but this is pair-review's review-run/);
  const sw = await exec('switch-seat', '--run-dir', runDir, '--seat', 'B', '--model', 'gpt-6.2-sol', '--reason', 'test');
  assert.equal(sw.code, 1);
  assert.match(sw.out, /--skill cross-review or --skill pair-review/);
});

import { mkdirSync, writeFileSync } from 'node:fs';

function fsSyncWrite(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'brief\n');
}
