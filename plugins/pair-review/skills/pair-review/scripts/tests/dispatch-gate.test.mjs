import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GateError, gateHandLaunch, ungatedRoleRefusal, requestDigest, writeAuthorization, readAuthorization, checkAuthorization, beginLaunch, endLaunch, readAttempts, recordLate, ownerOf, checkOwner, adoptRun, currentOwner,
} from '../dispatch-gate.mjs';

async function folder(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'gate run '));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const runDir = path.join(base, 'run');
  await fs.mkdir(path.join(runDir, 'phase1', 'A'), { recursive: true });
  await fs.writeFile(path.join(runDir, 'task-packet.md'), '# packet\n');
  const actor = (role, provider) => ({ role, provider, runtime: provider === 'openai' ? 'codex' : 'claude', model: `m-${role}` });
  const desc = { runDir, skill: 'cross-review', fingerprint: { snapshotHash: 'abc' }, seatA: actor('A', 'anthropic'), seatB: actor('B', 'openai'), auditor: actor('auditor', 'anthropic'), verifiers: [], recipients: ['anthropic', 'openai'] };
  return { base, runDir, desc };
}

test('M3/M4 auth.json names the role set and carries a blind-audit seed, both written once and outside the request digest', async (t) => {
  const f = await folder(t);
  const first = await writeAuthorization(f.desc, {});
  assert.deepEqual(first.auth.roles, ['A', 'B']);
  assert.match(first.auth.blindAuditSeed, /^[0-9a-f]{32}$/);
  const again = await writeAuthorization(f.desc, {});
  assert.equal(again.auth.blindAuditSeed, first.auth.blindAuditSeed, 'the seed is committed once');
  const other = await folder(t);
  assert.notEqual((await writeAuthorization(other.desc, {})).auth.blindAuditSeed, first.auth.blindAuditSeed);
  assert.equal(first.auth.digest, await requestDigest(f.desc), 'roles and seed are not part of the digest');
});

const seat = (f, extra = {}) => ({ phase: 'phase1', role: 'A', dir: path.join(f.runDir, 'phase1', 'A'), payload: 'p1', ...extra });

test('writeAuthorization is write-once: a second call with the same request attaches, a changed request is refused', async (t) => {
  const f = await folder(t);
  const first = await writeAuthorization(f.desc, { tokenLimit: 5000, callLimit: 4 });
  assert.equal(first.created, true);
  assert.deepEqual(first.auth.recipients, ['anthropic', 'openai']);
  assert.equal(first.auth.tokenLimit, 5000);
  assert.equal(first.auth.callLimit, 4);
  assert.match(first.auth.id, /^[0-9a-f-]{36}$/);
  assert.equal(first.auth.expiresAt, undefined, 'a request record has no expiry');
  const again = await writeAuthorization(f.desc, { tokenLimit: 1, callLimit: 1 });
  assert.equal(again.created, false);
  assert.equal(again.auth.id, first.auth.id);
  assert.equal(again.auth.callLimit, 4, 'the first record is kept as written');
  await fs.writeFile(path.join(f.runDir, 'task-packet.md'), '# another packet\n');
  await assert.rejects(writeAuthorization(f.desc, {}), /request digest/);
});

test('limits that were not given are recorded as null (unlimited)', async (t) => {
  const f = await folder(t);
  const { auth } = await writeAuthorization(f.desc, {});
  assert.equal(auth.callLimit, null);
  assert.equal(auth.tokenLimit, null);
  assert.deepEqual(await readAuthorization(f.runDir), auth);
});

test('checkAuthorization stops a missing or mismatched record before dispatch; an old expiresAt field is ignored', async (t) => {
  const f = await folder(t);
  await assert.rejects(checkAuthorization(f.desc), (e) => e instanceof GateError && /no request record/.test(e.message) && /phase1 --run-dir .* --start/.test(e.next));
  const { auth } = await writeAuthorization(f.desc, {});
  assert.equal((await checkAuthorization(f.desc)).id, auth.id);
  await fs.writeFile(path.join(f.runDir, 'auth.json'), JSON.stringify({ ...auth, expiresAt: '2020-01-01T00:00:00.000Z' }));
  assert.equal((await checkAuthorization(f.desc)).id, auth.id, 'a record written with the old 168-hour expiry never expires');
  await fs.writeFile(path.join(f.runDir, 'auth.json'), JSON.stringify(auth));
  await fs.writeFile(path.join(f.runDir, 'task-packet.md'), '# edited after authorization\n');
  await assert.rejects(checkAuthorization(f.desc), /request digest/);
  await fs.writeFile(path.join(f.runDir, 'task-packet.md'), '# packet\n');
  const changedSnapshot = { ...f.desc, fingerprint: { snapshotHash: 'other' } };
  await assert.rejects(checkAuthorization(changedSnapshot), /request digest/);
  const newVendor = { ...f.desc, seatB: { ...f.desc.seatB, provider: 'google' } };
  await assert.rejects(checkAuthorization(newVendor), /request digest/);
  const newModel = { ...f.desc, seatB: { ...f.desc.seatB, model: 'a-new-model' } };
  assert.equal((await checkAuthorization(newModel)).id, auth.id, 'a model change inside the authorized vendors is not a new request');
  await fs.writeFile(path.join(f.runDir, 'auth.json'), '{not json');
  await assert.rejects(checkAuthorization(f.desc), /cannot be read/);
});

test('beginLaunch appends the attempt before the launch; the same key and payload attaches, another payload is refused', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, {});
  const a = await beginLaunch(f.desc, seat(f));
  assert.equal(a.attached, false);
  assert.match(a.key, /:phase1:A:1$/);
  const lines = (await fs.readFile(path.join(f.runDir, 'attempts.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'begin');
  assert.equal(lines[0].payload, 'p1');
  // The launcher died before it confirmed: the same operation attaches, it does not launch again.
  const again = await beginLaunch(f.desc, seat(f));
  assert.equal(again.attached, true);
  assert.equal(again.key, a.key);
  await assert.rejects(beginLaunch(f.desc, seat(f, { payload: 'p2' })), /different payload/);
  assert.equal((await readAttempts(f.runDir)).length, 1, 'neither the attach nor the refusal added an attempt');
});

test('a confirmed launch makes the next one a new generation; a failed launch frees its key; --redispatch opens a new generation over an unconfirmed one', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, {});
  const one = await beginLaunch(f.desc, seat(f));
  await endLaunch(f.desc, one.key, 'launched');
  const two = await beginLaunch(f.desc, seat(f));
  assert.match(two.key, /:phase1:A:2$/);
  await endLaunch(f.desc, two.key, 'failed');
  const retry = await beginLaunch(f.desc, seat(f));
  assert.equal(retry.attached, false);
  assert.equal(retry.key, two.key, 'a launch that never started did not use up its generation');
  const forced = await beginLaunch(f.desc, seat(f, { redispatch: true }));
  assert.equal(forced.attached, false);
  assert.match(forced.key, /:phase1:A:3$/, 'consent opens a new generation over an unconfirmed attempt');
  const other = await beginLaunch(f.desc, { phase: 'phase1', role: 'B', dir: path.join(f.runDir, 'phase1', 'B'), payload: 'x' });
  assert.match(other.key, /:phase1:B:1$/);
});

test('the call limit stops a launch before it is recorded', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, { callLimit: 2 });
  const one = await beginLaunch(f.desc, seat(f));
  await endLaunch(f.desc, one.key, 'launched');
  const two = await beginLaunch(f.desc, { ...seat(f), role: 'B', dir: path.join(f.runDir, 'phase1', 'B') });
  await endLaunch(f.desc, two.key, 'launched');
  await assert.rejects(beginLaunch(f.desc, seat(f)), (e) => e instanceof GateError && /call limit 2/.test(e.message));
  assert.equal((await readAttempts(f.runDir)).length, 4, 'two begin and two launched lines; the refused call added nothing');
});

test('an unreadable attempts.jsonl line stops the launch', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, {});
  await fs.writeFile(path.join(f.runDir, 'attempts.jsonl'), '{"event":"begin"\n');
  await assert.rejects(beginLaunch(f.desc, seat(f)), /attempts\.jsonl line 1/);
});

test('a run without a request record gets one when paid work is admitted, and the launch says so', async (t) => {
  const f = await folder(t);
  assert.equal(await readAuthorization(f.runDir), null);
  const begun = await beginLaunch(f.desc, seat(f));
  assert.equal(begun.attached, false);
  assert.ok(begun.migrated?.id, 'the caller is told a record was written');
  assert.equal((await readAuthorization(f.runDir)).id, begun.migrated.id);
  assert.equal((await beginLaunch(f.desc, seat(f))).migrated, null, 'the note is printed once');
});

test('a run made by this release whose request record was deleted is refused, not given a new record without a call limit', async (t) => {
  const f = await folder(t);
  const desc = { ...f.desc, dispatchProtocol: 2 };
  await writeAuthorization(desc, { callLimit: 1 });
  await beginLaunch(desc, seat(f));
  await assert.rejects(beginLaunch(desc, { ...seat(f), role: 'B', dir: path.join(f.runDir, 'phase1', 'B') }), /call limit 1/);
  await fs.rm(path.join(f.runDir, 'auth.json'));
  await assert.rejects(beginLaunch(desc, { ...seat(f), role: 'B', dir: path.join(f.runDir, 'phase1', 'B') }), (e) => e instanceof GateError && /request record/.test(e.message) && /deleted|missing/.test(e.message));
  assert.equal(await readAuthorization(f.runDir), null, 'no record was invented');
  assert.equal((await readAttempts(f.runDir)).filter((e) => e.event === 'begin').length, 1);
});

test('a request record that no longer matches the request still stops the launch', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, {});
  await fs.writeFile(path.join(f.runDir, 'task-packet.md'), '# edited\n');
  await assert.rejects(beginLaunch(f.desc, seat(f)), /request digest/);
  await assert.rejects(fs.stat(path.join(f.runDir, 'attempts.jsonl')), { code: 'ENOENT' });
});

test('every launcher is checked against the run vendors inside the gate; a refused launch is not logged', async (t) => {
  const f = await folder(t);
  const claudeOnly = { ...f.desc, recipients: ['anthropic'], seatB: { ...f.desc.seatB, provider: 'anthropic', runtime: 'claude' } };
  await writeAuthorization(claudeOnly, {});
  const verifier = { phase: 'verify', role: 'verifier-1', dir: path.join(f.runDir, 'phase3', 'verifier-1'), payload: 'v', kind: 'hand' };
  await assert.rejects(beginLaunch(claudeOnly, { ...verifier, provider: 'openai' }), (e) => e instanceof GateError && /provider "openai"/.test(e.message) && /nothing was dispatched/.test(e.message));
  await assert.rejects(beginLaunch(claudeOnly, { phase: 'audit', role: 'auditor', dir: f.runDir, payload: 'a', provider: 'openai' }), /provider "openai"/);
  await assert.rejects(beginLaunch({ ...claudeOnly, auditor: { ...claudeOnly.auditor, provider: 'openai' } }, { phase: 'audit', role: 'auditor', dir: f.runDir, payload: 'a' }), /provider "openai"/, 'the actor of run.json counts too');
  await assert.rejects(beginLaunch(claudeOnly, { ...verifier, role: 'verifier-9' }), /no known vendor/);
  await assert.rejects(fs.stat(path.join(f.runDir, 'attempts.jsonl')), { code: 'ENOENT' });
  assert.equal((await beginLaunch(claudeOnly, { ...verifier, provider: 'anthropic' })).attached, false);
});

test('gateHandLaunch refuses a verifier whose dispatcher vendor is not allowed and logs nothing', async (t) => {
  const f = await folder(t);
  const rd = await import('../run-descriptor.mjs');
  const actor = (role, provider, runtime) => ({ role, provider, runtime, model: 'opus', effort: null, transport: 'cli', sessionId: null, resultPath: null, worktreePath: null, outputDir: path.join(f.runDir, role) });
  const desc = { skill: 'cross-review', skillDir: f.base, targetDir: f.base, host: 'claude-code', flags: { falsification: false, mode: 'adversarial' }, fingerprint: null, dispatchProtocol: 2,
    seatA: actor('A', 'anthropic', 'claude'), seatB: { ...actor('B', 'anthropic', 'claude'), model: 'sonnet' }, auditor: actor('auditor', 'anthropic', 'claude'), verifiers: [], recipients: ['anthropic'] };
  await rd.writeRunDescriptor(f.runDir, desc);
  const live = await rd.readRunDescriptor(f.runDir);
  await writeAuthorization(live, {});
  const vdir = path.join(f.runDir, 'phase3', 'verifier-1');
  await fs.mkdir(vdir, { recursive: true });
  await fs.writeFile(path.join(vdir, 'brief.txt'), 'verify');
  await assert.rejects(gateHandLaunch({ runDir: f.runDir, brief: path.join(vdir, 'brief.txt'), model: 'gpt-6.2-sol', provider: 'openai' }), /provider "openai"/);
  assert.deepEqual(await readAttempts(f.runDir), []);
  assert.equal((await gateHandLaunch({ runDir: f.runDir, brief: path.join(vdir, 'brief.txt'), model: 'sonnet', provider: 'anthropic' })).attached, false);
  assert.match(await ungatedRoleRefusal(path.join(vdir, 'brief.txt')), /needs --run-dir/);
  assert.equal(await ungatedRoleRefusal(path.join(f.base, 'elsewhere', 'brief.txt')), null);
  assert.equal(await ungatedRoleRefusal(path.join(f.runDir, 'phase1', 'A', 'brief.txt')), null, 'only a verifier folder is a hand launch');
});

test('gateHandLaunch refuses a second launch while the recorded verifier is still starting (no worker pid yet)', async (t) => {
  const f = await folder(t);
  const rd = await import('../run-descriptor.mjs');
  const actor = (role, model) => ({ role, provider: 'anthropic', runtime: 'claude', model, effort: null, transport: 'cli', sessionId: null, resultPath: null, worktreePath: null, outputDir: path.join(f.runDir, role) });
  await rd.writeRunDescriptor(f.runDir, { skill: 'cross-review', skillDir: f.base, targetDir: f.base, host: 'claude-code', flags: { falsification: false, mode: 'adversarial' }, fingerprint: null, dispatchProtocol: 2,
    seatA: actor('A', 'opus'), seatB: actor('B', 'sonnet'), auditor: actor('auditor', 'opus'), verifiers: [], recipients: ['anthropic'] });
  await writeAuthorization(await rd.readRunDescriptor(f.runDir), {});
  const vdir = path.join(f.runDir, 'phase3', 'verifier-1');
  await fs.mkdir(vdir, { recursive: true });
  await fs.writeFile(path.join(vdir, 'brief.txt'), 'verify');
  const launch = (extra = {}) => gateHandLaunch({ runDir: f.runDir, brief: path.join(vdir, 'brief.txt'), model: 'sonnet', provider: 'anthropic', ...extra });
  await launch();
  await assert.rejects(launch(), /still starting/, 'a recorded attempt with no result.json yet');
  const result = path.join(vdir, 'result.json');
  await fs.writeFile(result, JSON.stringify({ status: 'running', workerPid: null, startedAt: new Date().toISOString() }));
  await assert.rejects(launch(), /still starting/, 'a running record with no worker pid');
  assert.equal((await launch({ redispatch: true })).attached, false, '--redispatch opens a new generation');
  await fs.writeFile(result, JSON.stringify({ status: 'error', error: 'refused to start', startedAt: new Date().toISOString() }));
  assert.equal((await launch()).attached, false, 'an attempt recorded as failed before the CLI may be launched again');
});

test('two launches racing for the last call cannot both pass the call limit', async (t) => {
  for (let round = 0; round < 8; round += 1) {
    const f = await folder(t);
    await writeAuthorization(f.desc, { callLimit: 1 });
    const launch = (role) => beginLaunch(f.desc, { phase: 'phase1', role, dir: path.join(f.runDir, 'phase1', role), payload: role });
    const results = await Promise.allSettled([launch('A'), launch('B')]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, `round ${round}: exactly one launch is admitted`);
    assert.equal((await readAttempts(f.runDir)).filter((e) => e.event === 'begin').length, 1);
  }
});

test('processes racing for the last call: the run-wide lock admits one', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, { callLimit: 1 });
  const url = new URL('../dispatch-gate.mjs', import.meta.url).href;
  const body = (role) => `import { beginLaunch } from ${JSON.stringify(url)}; const desc = ${JSON.stringify(f.desc)};
    try { await beginLaunch(desc, { phase: 'phase1', role: ${JSON.stringify(role)}, dir: ${JSON.stringify(path.join(f.runDir, 'phase1', role))}, payload: 'x' }); console.log('ADMITTED'); } catch (e) { console.log('REFUSED ' + e.message.slice(0, 40)); }`;
  const { spawn } = await import('node:child_process');
  const run = (role) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', body(role)]);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out.trim()));
  });
  const outs = await Promise.all([run('A'), run('B'), run('auditor')]);
  assert.equal(outs.filter((o) => o === 'ADMITTED').length, 1, outs.join(' | '));
  assert.equal((await readAttempts(f.runDir)).filter((e) => e.event === 'begin').length, 1);
});

async function staleLock(f, content) {
  const lock = path.join(f.runDir, 'run.lock');
  await fs.writeFile(lock, content);
  const old = new Date(Date.now() - 60000);
  await fs.utimes(lock, old, old);
  return lock;
}

test('an empty or unparsable run lock older than the grace is taken over, not waited for', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  for (const content of ['', '{"owner":']) {
    const f = await folder(t);
    await staleLock(f, content);
    const began = Date.now();
    assert.equal(await withRunLock(f.runDir, async () => 'ran', { waitMs: 5000 }), 'ran');
    assert.ok(Date.now() - began < 3000, `took ${Date.now() - began} ms`);
  }
});

test('waiters taking over the same dead holder never hold the run lock together', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  const { spawnSync } = await import('node:child_process');
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  const deadPid = Number(gone.stdout.toString());
  for (let round = 0; round < 10; round += 1) {
    const f = await folder(t);
    await staleLock(f, `${JSON.stringify({ owner: 'dead', pid: deadPid, startedAt: new Date(Date.now() - 3600000).toISOString(), startToken: '', at: new Date(Date.now() - 60000).toISOString() })}\n`);
    let inside = 0;
    let overlap = 0;
    const work = async () => {
      inside += 1;
      if (inside > 1) overlap += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      inside -= 1;
    };
    await Promise.all(Array.from({ length: 6 }, () => withRunLock(f.runDir, work, { waitMs: 10000 })));
    assert.equal(overlap, 0, `round ${round}: two holders at once`);
  }
});

test('endLaunch: only a proven never-spawned attempt frees its budget; anything else stays counted', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, { callLimit: 1 });
  const one = await beginLaunch(f.desc, seat(f));
  await endLaunch(f.desc, one.key, 'unproven');
  await assert.rejects(beginLaunch(f.desc, { ...seat(f), role: 'B', dir: path.join(f.runDir, 'phase1', 'B') }), /call limit 1/);
  const again = await beginLaunch(f.desc, seat(f));
  assert.equal(again.attached, true, 'the unproven attempt is still the same operation');
  await endLaunch(f.desc, one.key, 'failed');
  assert.equal((await beginLaunch(f.desc, { ...seat(f), role: 'B', dir: path.join(f.runDir, 'phase1', 'B') })).attached, false, 'a proven failure freed the budget');
});

test('recordLate keeps a late result beside the attempt and logs it once', async (t) => {
  const f = await folder(t);
  await writeAuthorization(f.desc, {});
  const dir = path.join(f.runDir, 'phase1', 'A');
  const record = { status: 'completed', startedAt: '2026-12-16T00:00:00.000Z', costUsd: 0.5 };
  const kept = await recordLate(f.desc, { phase: 'phase1', role: 'A', dir, record, key: 'k1' });
  assert.equal(path.basename(kept), 'result.late-1.json');
  assert.deepEqual(JSON.parse(await fs.readFile(kept, 'utf8')), record);
  const second = await recordLate(f.desc, { phase: 'phase1', role: 'A', dir, record, key: 'k1' });
  assert.equal(path.basename(second), 'result.late-2.json');
  const events = (await readAttempts(f.runDir)).filter((e) => e.event === 'late');
  assert.equal(events.length, 2);
  assert.equal(events[0].key, 'k1');
});

test('run ownership is the skill name: another engine path is a warning, another skill is refused', async (t) => {
  const f = await folder(t);
  const mine = currentOwner('cross-review', path.join(f.base, 'engine-1'));
  const other = currentOwner('cross-review', path.join(f.base, 'engine-2'));
  const pair = currentOwner('pair-review', path.join(f.base, 'engine-3'));
  assert.notEqual(mine.engine, other.engine);
  assert.deepEqual(await checkOwner(f.desc, mine), { warning: null }, 'an old run folder without the field has no owner');
  const owned = { ...f.desc, owner: mine };
  assert.deepEqual(await checkOwner(owned, mine), { warning: null });
  assert.deepEqual(ownerOf(owned, []), mine);
  const moved = await checkOwner(owned, other);
  assert.match(moved.warning, /another cross-review installation/);
  assert.match(moved.warning, /continuing/);
  await assert.rejects(checkOwner(owned, pair), (e) => e instanceof GateError && /belongs to cross-review/.test(e.message) && /run the step with cross-review's scripts.*switch-seat/.test(e.next) && !/--adopt/.test(`${e.message} ${e.next}`));
  await writeAuthorization(owned, {});
  await adoptRun(owned, other);
  assert.deepEqual(await checkOwner(owned, other), { warning: null }, 'after the warning the new engine is recorded and the warning stops');
  assert.match((await checkOwner(owned, mine)).warning, /another cross-review installation/);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.runDir, 'run.json'), 'utf8').catch(() => '{}')).owner, undefined, 'run.json is never rewritten');
});

async function deadHolderLock(f) {
  const { spawnSync } = await import('node:child_process');
  const deadPid = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString());
  return staleLock(f, `${JSON.stringify({ owner: 'dead', pid: deadPid, startedAt: new Date(Date.now() - 3600000).toISOString(), startToken: '', at: new Date(Date.now() - 60000).toISOString() })}\n`);
}

test('a fresh take-over guard held by another waiter keeps the dead holder lock in place', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  const f = await folder(t);
  const lock = await deadHolderLock(f);
  await fs.writeFile(`${lock}.takeover`, 'other-waiter\n');
  await assert.rejects(withRunLock(f.runDir, async () => 'ran', { waitMs: 600 }), /run lock .* is held/);
  assert.match(await fs.readFile(lock, 'utf8'), /"owner":"dead"/, 'the lock was not removed while another waiter held the guard');
});

test('a stale take-over guard (older than 5 s) is cleared and the dead holder lock is taken over', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  const f = await folder(t);
  const lock = await deadHolderLock(f);
  const guard = `${lock}.takeover`;
  await fs.writeFile(guard, 'gone-waiter\n');
  const old = new Date(Date.now() - 60000);
  await fs.utimes(guard, old, old);
  assert.equal(await withRunLock(f.runDir, async () => 'ran', { waitMs: 5000 }), 'ran');
  assert.equal(await fs.stat(guard).then(() => true, () => false), false);
});

test('a waiter removes only its own take-over guard, never a replacement written by another waiter', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  const f = await folder(t);
  const lock = await deadHolderLock(f);
  const guard = `${lock}.takeover`;
  const replaced = { done: false };
  await withRunLock(f.runDir, async () => 'ran', {
    waitMs: 5000,
    onGuard: async () => {
      if (replaced.done) return;
      replaced.done = true;
      await fs.writeFile(guard, 'replacement-waiter\n');
    },
  });
  assert.equal(await fs.readFile(guard, 'utf8'), 'replacement-waiter\n');
});

test('the take-over re-reads the lock and leaves one that changed since it was judged dead', async (t) => {
  const { takeOver } = await import('../dispatch-gate.mjs');
  const f = await folder(t);
  const lock = path.join(f.runDir, 'run.lock');
  await fs.writeFile(lock, '{"owner":"new-live-holder"}\n');
  await takeOver(lock, '{"owner":"old-dead-holder"}\n');
  assert.match(await fs.readFile(lock, 'utf8'), /new-live-holder/);
  await takeOver(lock, '{"owner":"new-live-holder"}\n');
  assert.equal(await fs.stat(lock).then(() => true, () => false), false, 'a lock that still matches is removed');
});

async function denyWrites(file, code, body) {
  const original = fs.writeFile;
  fs.writeFile = async (target, ...rest) => {
    if (String(target).startsWith(file)) throw Object.assign(new Error(`${code}: simulated`), { code });
    return original(target, ...rest);
  };
  try {
    return await body();
  } finally {
    fs.writeFile = original;
  }
}

test('a real permission error creating the run lock is raised with its code, not reported as a held lock after the full wait', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  for (const code of ['EPERM', 'EBUSY']) {
    const f = await folder(t);
    const began = Date.now();
    await denyWrites(path.join(f.runDir, 'run.lock'), code, () => assert.rejects(withRunLock(f.runDir, async () => 'ran', { waitMs: 20000 }), new RegExp(code)));
    assert.ok(Date.now() - began < 8000, `${code}: took ${Date.now() - began} ms`);
  }
});

test('a dead holder lock whose take-over guard cannot be created still stops at the deadline and names the error', async (t) => {
  const { withRunLock } = await import('../dispatch-gate.mjs');
  const f = await folder(t);
  const lock = await deadHolderLock(f);
  const began = Date.now();
  const outcome = await denyWrites(`${lock}.takeover`, 'EPERM', () => Promise.race([
    withRunLock(f.runDir, async () => 'ran', { waitMs: 500 }).then(() => 'ran', (err) => err),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 6000)),
  ]));
  assert.notEqual(outcome, 'hung', 'the lock loop never reached its deadline');
  assert.match(outcome.message, /EPERM/);
  assert.ok(Date.now() - began < 6000);
});

test('a run made by this release with no launch yet names phase1 --start; one with launches keeps the new-run advice', async (t) => {
  const f = await folder(t);
  const desc = { ...f.desc, dispatchProtocol: 2 };
  await assert.rejects(beginLaunch(desc, seat(f)), (e) => e instanceof GateError && /phase1 --run-dir .* --start/.test(e.next) && !/new run/.test(e.next));
  assert.equal(await readAuthorization(f.runDir), null);
});
