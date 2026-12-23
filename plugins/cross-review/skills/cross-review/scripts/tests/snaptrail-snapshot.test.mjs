// snaptrail snapshot, delta, link, check: file manifests with digests, no contents stored, write-once store, stale detection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../snaptrail.mjs';
import { buildSnapshotDoc } from '../snaptrail-snapshot.mjs';

async function world(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'snap-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}
async function call(argv) {
  let out = '';
  let err = '';
  const code = await main(argv, { out: (t) => { out += t; }, err: (t) => { err += t; } });
  return { code, out, err };
}
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
const put = async (dir, rel, text) => { await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true }); await fs.writeFile(path.join(dir, rel), text); };

async function gitTarget(root) {
  const dir = path.join(root, 'repo');
  await put(dir, 'src/a.js', 'one\n');
  await put(dir, 'src/b.js', 'two\n');
  await put(dir, '.env', 'API_TOKEN=abcdefghijklmnop1234\n');
  await put(dir, 'keys/server.pem', 'PRIVATE\n');
  await put(dir, 'ignored.log', 'x\n');
  await put(dir, '.gitignore', 'ignored.log\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('snapshot: manifest of path, size and sha256; no contents; secret-like names listed without digest', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  const r = await call(['snapshot', '--target', dir, '--label', 'before', '--out', store]);
  assert.equal(r.code, 0, r.err);
  const file = path.join(store, 'before.snapshot.json');
  const text = await fs.readFile(file, 'utf8');
  const snap = JSON.parse(text);
  assert.equal(snap.schema, 'skillarray-snapshot/1');
  assert.equal(snap.source, 'git ls-files');
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  assert.match(byPath.get('src/a.js').sha256, /^[0-9a-f]{64}$/);
  assert.equal(byPath.get('src/a.js').size, 4);
  assert.ok(!byPath.has('ignored.log'));
  assert.deepEqual(byPath.get('.env'), { path: '.env', secretLike: true });
  assert.deepEqual(byPath.get('keys/server.pem'), { path: 'keys/server.pem', secretLike: true });
  assert.match(snap.treeDigest, /^[0-9a-f]{64}$/);
  assert.ok(!text.includes('abcdefghijklmnop1234'), 'no file content, no secret value');
  assert.ok(!text.includes(root), 'no absolute target path stored');
  assert.equal(snap.fileCount, snap.files.length);
});

test('snapshot: store is write-once; a bad label is refused; a plain folder is walked with the ignore rules', async (t) => {
  const root = await world(t);
  const dir = path.join(root, 'plain');
  await put(dir, 'a.txt', 'hi\n');
  await put(dir, 'node_modules/x/index.js', 'skip\n');
  await put(dir, 'credentials.json', '{}\n');
  const store = path.join(root, 'store');
  assert.equal((await call(['snapshot', '--target', dir, '--label', 'one', '--out', store])).code, 0);
  const snap = JSON.parse(await fs.readFile(path.join(store, 'one.snapshot.json'), 'utf8'));
  assert.equal(snap.source, 'folder walk');
  assert.deepEqual(snap.files.map((f) => f.path).sort(), ['a.txt', 'credentials.json']);
  const again = await call(['snapshot', '--target', dir, '--label', 'one', '--out', store]);
  assert.equal(again.code, 2);
  assert.match(again.err, /refus|exists|write-once/i);
  assert.equal((await call(['snapshot', '--target', dir, '--label', '../evil', '--out', store])).code, 2);
  assert.equal((await call(['snapshot', '--target', path.join(root, 'nope'), '--label', 'x', '--out', store])).code, 2);
  assert.equal((await call(['snapshot', '--label', 'x', '--out', store])).code, 2);
});

test('delta: added, removed and changed files in Markdown and JSON', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 'before', '--out', store]);
  await put(dir, 'src/a.js', 'one changed\n');
  await fs.rm(path.join(dir, 'src/b.js'));
  await put(dir, 'src/c.js', 'new\n');
  await call(['snapshot', '--target', dir, '--label', 'after', '--out', store]);
  const from = path.join(store, 'before.snapshot.json');
  const to = path.join(store, 'after.snapshot.json');
  const md = await call(['delta', '--from', from, '--to', to]);
  assert.equal(md.code, 0, md.err);
  assert.match(md.out, /Added \(1\)[\s\S]*src\/c\.js/);
  assert.match(md.out, /Removed \(1\)[\s\S]*src\/b\.js/);
  assert.match(md.out, /Changed \(1\)[\s\S]*src\/a\.js/);
  const js = JSON.parse((await call(['delta', '--from', from, '--to', to, '--json'])).out);
  assert.deepEqual(js.added, ['src/c.js']);
  assert.deepEqual(js.removed, ['src/b.js']);
  assert.deepEqual(js.changed, ['src/a.js']);
  assert.equal(js.identical, false);
  const same = await call(['delta', '--from', from, '--to', from]);
  assert.match(same.out, /no differences/);
  const out = path.join(root, 'delta.md');
  assert.equal((await call(['delta', '--from', from, '--to', to, '--out', out])).code, 0);
  assert.equal((await call(['delta', '--from', from, '--to', to, '--out', out])).code, 2, 'out is write-once');
});

test('check: fresh while the target matches, stale after an edit, add or delete; secret-like names count by name', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const fresh = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal(fresh.code, 0, fresh.err);
  assert.match(fresh.out, /fresh/);
  await put(dir, 'src/a.js', 'edited\n');
  const stale = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal(stale.code, 1);
  assert.match(stale.out, /stale/);
  assert.match(stale.out, /changed: src\/a\.js/);
  await put(dir, 'src/a.js', 'one\n');
  assert.equal((await call(['check', '--snapshot', snap, '--target', dir])).code, 0);
  await put(dir, 'src/new.js', 'n\n');
  assert.match((await call(['check', '--snapshot', snap, '--target', dir])).out, /added: src\/new\.js/);
  await fs.rm(path.join(dir, 'src/new.js'));
  await fs.rm(path.join(dir, 'keys/server.pem'));
  assert.match((await call(['check', '--snapshot', snap, '--target', dir])).out, /removed: keys\/server\.pem/);
});

async function fakeRun(root, hash) {
  const run = path.join(root, 'run');
  await fs.mkdir(run, { recursive: true });
  await fs.writeFile(path.join(run, 'run.json'), JSON.stringify({ fingerprint: hash === null ? null : { snapshotHash: hash } }));
  return run;
}

test('link: records which review ran on which snapshot; stale snapshot means evidence stale', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const doc = JSON.parse(await fs.readFile(snap, 'utf8'));
  const run = await fakeRun(root, doc.readyHash ?? null);
  const l = await call(['link', '--snapshot', snap, '--run', run]);
  assert.equal(l.code, 0, l.err);
  if (doc.readyHash) assert.match(l.out, /run snapshotHash matches/);
  const links = (await fs.readFile(`${snap}.links.jsonl`, 'utf8')).trim().split('\n').map((x) => JSON.parse(x));
  assert.equal(links.length, 1);
  assert.equal(links[0].kind, 'review');
  assert.equal(links[0].treeDigest, doc.treeDigest);
  assert.equal(links[0].runSnapshotHash, doc.readyHash ?? null);
  assert.ok(!JSON.stringify(links[0]).includes(root), 'no absolute path stored');
  const ok = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.match(ok.out, /1 linked record/);
  assert.doesNotMatch(ok.out, /evidence stale/);
  await put(dir, 'src/a.js', 'edited\n');
  const stale = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal(stale.code, 1);
  assert.match(stale.out, /evidence stale: review run 1/);
});

test('link: a run whose snapshotHash differs is reported as a mismatch; a plan file can be linked; bad run is refused', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const run = await fakeRun(root, 'f'.repeat(64));
  const l = await call(['link', '--snapshot', snap, '--run', run]);
  assert.equal(l.code, 0);
  assert.match(l.out, /MISMATCH|does not match/);
  const plan = path.join(root, 'plan.md');
  await fs.writeFile(plan, '# plan\n');
  const p = await call(['link', '--snapshot', snap, '--plan', plan]);
  assert.equal(p.code, 0, p.err);
  assert.equal((await fs.readFile(`${snap}.links.jsonl`, 'utf8')).trim().split('\n').length, 2);
  assert.equal((await call(['link', '--snapshot', snap, '--run', path.join(root, 'missing')])).code, 2);
  assert.equal((await call(['link', '--snapshot', snap])).code, 2);
  const noHash = await call(['link', '--snapshot', snap, '--run', await fakeRun(path.join(root, 'x'), null)]);
  assert.equal(noHash.code, 0);
  assert.match(noHash.out, /no snapshotHash/);
});

test('snapshot file is not changed by later commands; a damaged snapshot is refused', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const before = await fs.readFile(snap, 'utf8');
  await call(['check', '--snapshot', snap, '--target', dir]);
  await call(['link', '--snapshot', snap, '--plan', path.join(dir, 'src/a.js')]);
  assert.equal(await fs.readFile(snap, 'utf8'), before);
  const bad = JSON.parse(before);
  bad.files.find((f) => f.sha256).sha256 = '0'.repeat(64);
  await fs.writeFile(path.join(store, 'bad.snapshot.json'), JSON.stringify(bad));
  const r = await call(['check', '--snapshot', path.join(store, 'bad.snapshot.json'), '--target', dir]);
  assert.equal(r.code, 2);
  assert.match(r.err, /treeDigest|damaged/);
});

test('unknown subcommand still exits 2 naming capture; --help lists the snapshot commands', async () => {
  const r = await call(['nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /capture/);
  const h = await call(['--help']);
  assert.equal(h.code, 0);
  for (const c of ['snapshot --target', 'delta --from', 'link --snapshot', 'check --snapshot']) assert.ok(h.out.includes(c), c);
});

test('check: a link mismatch is reported on its own line and fails the check even when the files are fresh', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  await call(['link', '--snapshot', snap, '--run', await fakeRun(root, 'f'.repeat(64))]);
  const r = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.match(r.out, /^snaptrail: fresh:/m);
  assert.match(r.out, /link mismatch: 1 linked review record/);
  assert.equal(r.code, 1);
});

test('snapshot: a failed ready hash keeps its reason, without the target path', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const doc = await buildSnapshotDoc(dir, 's', { hashOf: async () => { throw new Error(`could not resolve HEAD in "${dir}"\nfake`); } });
  assert.equal(doc.readyHash, null);
  assert.match(doc.readyHashError, /^could not resolve HEAD in "<target>" fake$/);
  assert.ok(!JSON.stringify(doc).includes('repo\\\\'));
  const ok = await buildSnapshotDoc(dir, 's', { hashOf: async () => 'same' });
  assert.ok(!('readyHashError' in ok));
});

test('check: a review link of unknown validity is reported with its reason and fails the check', async (t) => {
  const root = await world(t);
  const dir = path.join(root, 'nocommit');
  await put(dir, 'a.txt', 'a\n');
  git(dir, 'init', '-q');
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const { readyHashError } = JSON.parse(await fs.readFile(snap, 'utf8'));
  assert.match(readyHashError, /could not resolve HEAD/);
  assert.ok(!readyHashError.includes(path.basename(root)), readyHashError);
  await call(['link', '--snapshot', snap, '--run', await fakeRun(root, 'f'.repeat(64))]);
  await call(['link', '--snapshot', snap, '--run', await fakeRun(path.join(root, 'x'), null)]);
  const records = (await fs.readFile(`${snap}.links.jsonl`, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.match(records[0].unknownReason, /^the snapshot has no readyHash: could not resolve HEAD/);
  assert.match(records[1].unknownReason, /^the run has no snapshotHash .*; the snapshot has no readyHash: could not resolve HEAD/);
  const r = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^snaptrail: fresh:/m);
  assert.match(r.out, /^snaptrail: link unknown: review run run \(linked [^)]+\): the snapshot has no readyHash: could not resolve HEAD/m);
  assert.match(r.out, /^snaptrail: link unknown: review run run \(linked [^)]+\): the run has no snapshotHash/m);
});

test('check: a linked plan that changed or is missing fails the check; the tree stays fresh', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const plan = path.join(root, 'plan.md');
  await fs.writeFile(plan, '# plan\n');
  await call(['link', '--snapshot', snap, '--plan', plan]);
  assert.ok(!(await fs.readFile(`${snap}.links.jsonl`, 'utf8')).includes(path.basename(root)), 'no absolute path stored');
  const check = () => call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal((await check()).code, 0);
  await fs.writeFile(plan, '# plan v2\n');
  const changed = await check();
  assert.equal(changed.code, 1, changed.out);
  assert.match(changed.out, /^snaptrail: fresh:/m);
  assert.match(changed.out, /^snaptrail: plan stale: plan\.md \(linked [^)]+\) changed since it was linked/m);
  await call(['link', '--snapshot', snap, '--plan', plan]);
  assert.equal((await check()).code, 0, 'the latest link of the same plan counts');
  await fs.rm(plan);
  const gone = await check();
  assert.equal(gone.code, 1);
  assert.match(gone.out, /^snaptrail: plan stale: plan\.md \(linked [^)]+\) is missing or unreadable/m);
});

test('check: a plan link without a stored path is reported as unknown', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  await fs.writeFile(`${snap}.links.jsonl`, `${JSON.stringify({ kind: 'plan', planName: 'old.md', planSha256: '0'.repeat(64), linkedAt: 'then' })}\n`);
  const r = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^snaptrail: link unknown: plan old\.md \(linked then\): the link has no plan path/m);
  const plan = path.join(root, 'old.md');
  await fs.writeFile(plan, 'x\n');
  await call(['link', '--snapshot', snap, '--plan', plan]);
  const again = await call(['check', '--snapshot', snap, '--target', dir]);
  assert.equal(again.code, 0, again.out);
});

test('link: a link at the .links.jsonl sidecar is refused and its target is unchanged', async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  const store = path.join(root, 'store');
  await call(['snapshot', '--target', dir, '--label', 's', '--out', store]);
  const snap = path.join(store, 's.snapshot.json');
  const plan = path.join(root, 'plan.md');
  await fs.writeFile(plan, 'a plan\n');
  const target = path.join(root, 'victim.txt');
  await fs.writeFile(target, 'keep me');
  // 'junction' needs no privilege on Windows; other systems ignore it and make a symlink.
  try { await fs.symlink(target, `${snap}.links.jsonl`, 'junction'); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a symlink here (${e.code})`);
    throw e;
  }
  const r = await call(['link', '--snapshot', snap, '--plan', plan]);
  assert.equal(r.code, 2);
  assert.match(r.err, /is a link; refusing to write through it/);
  assert.equal(await fs.readFile(target, 'utf8'), 'keep me');
  await fs.rm(`${snap}.links.jsonl`);
  const ok = await call(['link', '--snapshot', snap, '--plan', plan]);
  assert.equal(ok.code, 0, ok.err);
});

test('snapshot: a target that changes while the snapshot is taken is refused',async (t) => {
  const root = await world(t);
  const dir = await gitTarget(root);
  let n = 0;
  await assert.rejects(() => buildSnapshotDoc(dir, 's', { hashOf: async () => `hash-${n++}` }), /changed while/);
  const doc = await buildSnapshotDoc(dir, 's', { hashOf: async () => 'same' });
  assert.equal(doc.readyHash, 'same');
});
