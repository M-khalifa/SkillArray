import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GateError, requestDigest, writeAuthorization, readAuthorization, checkAuthorization, beginLaunch, endLaunch, readAttempts, recordLate, ownerOf, checkOwner, adoptRun, currentOwner,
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
  assert.ok(Date.parse(first.auth.expiresAt) > Date.now());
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

test('checkAuthorization stops a missing, expired or mismatched record before dispatch', async (t) => {
  const f = await folder(t);
  await assert.rejects(checkAuthorization(f.desc), (e) => e instanceof GateError && /no authorization record/.test(e.message) && /phase1 --run-dir .* --start/.test(e.next));
  const { auth } = await writeAuthorization(f.desc, {});
  assert.equal((await checkAuthorization(f.desc)).id, auth.id);
  await assert.rejects(checkAuthorization(f.desc, { nowMs: Date.parse(auth.expiresAt) + 1 }), /expired/);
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

test('without an authorization record beginLaunch refuses and writes nothing', async (t) => {
  const f = await folder(t);
  await assert.rejects(beginLaunch(f.desc, seat(f)), /no authorization record/);
  await assert.rejects(fs.stat(path.join(f.runDir, 'attempts.jsonl')), { code: 'ENOENT' });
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

test('run ownership: a run without an owner field belongs to its own skill; another engine needs adoption', async (t) => {
  const f = await folder(t);
  const mine = currentOwner('cross-review', path.join(f.base, 'engine-1'));
  const other = currentOwner('cross-review', path.join(f.base, 'engine-2'));
  assert.notEqual(mine.engine, other.engine);
  assert.equal(await checkOwner(f.desc, mine), 'ok', 'an old run folder without the field is owned by the canonical skill');
  assert.equal(await checkOwner({ ...f.desc, skill: 'pair-review' }, mine), 'ok');
  const owned = { ...f.desc, owner: mine };
  assert.equal(await checkOwner(owned, mine), 'ok');
  assert.deepEqual(ownerOf(owned, []), mine);
  await assert.rejects(checkOwner(owned, other), (e) => e instanceof GateError && /--adopt/.test(e.message) && /nothing was dispatched/.test(e.message));
  await writeAuthorization(owned, {});
  await adoptRun(owned, other);
  assert.equal(await checkOwner(owned, other), 'ok');
  await assert.rejects(checkOwner(owned, mine), /--adopt/, 'adoption moved the run: the first engine now needs to adopt it back');
  assert.equal(JSON.parse(await fs.readFile(path.join(f.runDir, 'run.json'), 'utf8').catch(() => '{}')).owner, undefined, 'run.json is never rewritten');
});
