// blueprint.mjs later commands: discover, diagram, compare, freeze. No model call; freeze records a human approval and never grants one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '../blueprint.mjs';

const nl = '\n';
const REQ_HEAD = '| Id | Requirement | Source |\n|---|---|---|\n';
const STEP_HEAD = '| Id | Step | Reason | Check | Expected result | Recovery strategy | Depends on | Paths | Serves |\n|---|---|---|---|---|---|---|---|---|\n';

function planText({ extraStep = false, reqB = 'does b', serves2 = 'R2', dropStep2 = false } = {}) {
  const rows = ['| 1 | do a | why | cmd | ok | Reverse | none | NEW:src/a.js | R1 |'];
  if (!dropStep2) rows.push(`| 2 | do b | why | cmd | ok | Reverse | 1 | NEW:src/b.js | ${serves2} |`);
  if (extraStep) rows.push('| 3 | do c "quoted" | why | cmd | ok | Reverse | 1, 2 | NEW:src/c.js | R1 |');
  return [
    '# Implementation plan: sample', '', 'Plan kind: implementation', '',
    '## Requirements', `${REQ_HEAD}| R1 | does a | design.md:2-3 |\n| R2 | ${reqB} | design.md:5 |`, '',
    '## Steps', STEP_HEAD + rows.join(nl), '',
  ].join(nl);
}

async function world(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bpl-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function call(argv, { tty = false, env = process.env } = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, { env, stdin: { isTTY: tty }, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } } });
  return { code, out, err };
}
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });

test('discover: reports existing and missing paths and symbols from a design, no model', async (t) => {
  const root = await world(t);
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'app.js'), 'export function buildThing() {}\n');
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'x');
  const design = path.join(root, 'design.md');
  await fs.writeFile(design, 'Change `src/app.js` and `src/missing.js`. Call `buildThing()` and `ghostFunction`. New file `NEW:src/fresh.js`.\n');
  const out = path.join(root, 'ground.md');
  const r = await call(['discover', '--repo', repo, '--design', design, '--out', out]);
  assert.equal(r.code, 0, r.err);
  const md = await fs.readFile(out, 'utf8');
  assert.match(md, /src\/app\.js[^\n]*found/);
  assert.match(md, /src\/missing\.js[^\n]*MISSING/);
  assert.match(md, /buildThing[^\n]*found/);
  assert.match(md, /ghostFunction[^\n]*MISSING/);
  assert.match(md, /src\/fresh\.js[^\n]*new/);
  const json = JSON.parse(await fs.readFile(out.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(json.missing.map((m) => m.name).sort(), ['ghostFunction', 'src/missing.js']);
  assert.equal(json.modelCall, false);
  assert.equal((await call(['discover', '--repo', repo, '--design', design, '--out', out])).code, 2);
});

test('discover: a plain folder works through a walk; a missing repo is a usage error', async (t) => {
  const root = await world(t);
  const repo = path.join(root, 'plain');
  await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'a.txt'), 'hello\n');
  const design = path.join(root, 'd.md');
  await fs.writeFile(design, 'Edit `a.txt`.\n');
  const ok = await call(['discover', '--repo', repo, '--design', design, '--out', path.join(root, 'o.md')]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(await fs.readFile(path.join(root, 'o.md'), 'utf8'), /a\.txt[^\n]*found/);
  assert.equal((await call(['discover', '--repo', path.join(root, 'nope'), '--design', design, '--out', path.join(root, 'x.md')])).code, 2);
});

test('discover: a bare or partial file name in several folders is ambiguous, not missing', async (t) => {
  const root = await world(t);
  const repo = path.join(root, 'repo');
  for (const d of ['a', 'b', 'c/deep']) await fs.mkdir(path.join(repo, d), { recursive: true });
  await fs.writeFile(path.join(repo, 'a', 'ready.mjs'), 'x\n');
  await fs.writeFile(path.join(repo, 'b', 'ready.mjs'), 'x\n');
  await fs.writeFile(path.join(repo, 'c', 'deep', 'only.mjs'), 'x\n');
  const design = path.join(root, 'd.md');
  await fs.writeFile(design, 'See `ready.mjs`, `only.mjs`, `deep/only.mjs` and `nothere.mjs`.\n');
  const out = path.join(root, 'o.md');
  assert.equal((await call(['discover', '--repo', repo, '--design', design, '--out', out])).code, 0);
  const md = await fs.readFile(out, 'utf8');
  assert.match(md, /`ready\.mjs`[^\n]*ambiguous[^\n]*a\/ready\.mjs[^\n]*b\/ready\.mjs/);
  assert.match(md, /`only\.mjs`[^\n]*found[^\n]*c\/deep\/only\.mjs/);
  assert.match(md, /`deep\/only\.mjs`[^\n]*found/);
  const json = JSON.parse(await fs.readFile(out.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(json.missing.map((m) => m.name), ['nothere.mjs']);
  assert.deepEqual(json.ambiguous.map((m) => m.name), ['ready.mjs']);
  assert.deepEqual(json.ambiguous[0].matches, ['a/ready.mjs', 'b/ready.mjs']);
});

test('discover: a symbol shows its code hit first, then the doc hits; (new) and placeholders are not missing', async (t) => {
  const root = await world(t);
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.writeFile(path.join(repo, 'docs', 'a.md'), 'mentions snapHash here\n');
  await fs.writeFile(path.join(repo, 'z.mjs'), 'const snapHash = 1;\n');
  const design = path.join(root, 'd.md');
  await fs.writeFile(design, 'Use `snapHash`. Create `out/new-file.json` (new). Write `<run>/changed.json` at run time.\n');
  const out = path.join(root, 'o.md');
  assert.equal((await call(['discover', '--repo', repo, '--design', design, '--out', out])).code, 0);
  const md = await fs.readFile(out, 'utf8');
  assert.match(md, /`snapHash`[^\n]*found[^\n]*z\.mjs[^\n]*docs\/a\.md/);
  assert.match(md, /`out\/new-file\.json`[^\n]*new/);
  assert.match(md, /`<run>\/changed\.json`[^\n]*placeholder/);
  const json = JSON.parse(await fs.readFile(out.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(json.missing, []);
  assert.deepEqual(json.new, ['out/new-file.json']);
  assert.equal(json.found[0].file, 'z.mjs');
});

test('diagram: Mermaid flowchart of steps and dependencies from the plan', async (t) => {
  const root = await world(t);
  const plan = path.join(root, 'plan.md');
  await fs.writeFile(plan, planText({ extraStep: true }));
  const out = path.join(root, 'plan-diagram.md');
  const r = await call(['diagram', '--plan', plan, '--out', out]);
  assert.equal(r.code, 0, r.err);
  const md = await fs.readFile(out, 'utf8');
  assert.match(md, /```mermaid\nflowchart TD/);
  assert.match(md, /S_1 --> S_2/);
  assert.match(md, /S_1 --> S_3/);
  assert.match(md, /S_2 --> S_3/);
  assert.match(md, /R1 -\.-> S_1/);
  assert.doesNotMatch(md, /do c "quoted"/);
  const again = await call(['diagram', '--plan', plan, '--out', out]);
  assert.equal(again.code, 2, 'refuses to overwrite');
  const out2 = path.join(root, 'again.md');
  await call(['diagram', '--plan', plan, '--out', out2]);
  assert.equal(await fs.readFile(out2, 'utf8'), md, 'deterministic');
});

test('compare: added, removed and changed requirements and steps, Markdown and JSON', async (t) => {
  const root = await world(t);
  const a = path.join(root, 'a.md');
  const b = path.join(root, 'b.md');
  await fs.writeFile(a, planText());
  await fs.writeFile(b, planText({ extraStep: true, reqB: 'does b better' }));
  const r = await call(['compare', '--plan', a, '--plan', b]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Requirements changed: R2/);
  assert.match(r.out, /Steps added: 3/);
  const j = await call(['compare', '--plan', b, '--plan', a, '--json']);
  const doc = JSON.parse(j.out);
  assert.deepEqual(doc.steps.removed, ['3']);
  assert.deepEqual(doc.requirements.changed.map((x) => x.id), ['R2']);
  const c = await call(['compare', '--plan', a, '--plan', a]);
  assert.match(c.out, /no differences/);
  assert.equal((await call(['compare', '--plan', a])).code, 2);
});

test('compare: a step whose Serves changed is a changed step', async (t) => {
  const root = await world(t);
  const a = path.join(root, 'a.md');
  const b = path.join(root, 'b.md');
  await fs.writeFile(a, planText());
  await fs.writeFile(b, planText({ serves2: 'R1' }));
  const doc = JSON.parse((await call(['compare', '--plan', a, '--plan', b, '--json'])).out);
  assert.deepEqual(doc.steps.changed.map((x) => x.id), ['2']);
});

test('compare: a changed step names the changed column with old and new value', async (t) => {
  const root = await world(t);
  const a = path.join(root, 'a.md');
  const b = path.join(root, 'b.md');
  await fs.writeFile(a, planText());
  await fs.writeFile(b, planText().replace('do b | why', 'do b better | why'));
  const r = await call(['compare', '--plan', a, '--plan', b]);
  assert.match(r.out, /- step 2: Step: "do b" -> "do b better"/);
  assert.doesNotMatch(r.out, /serves R2 -> R2/);
  const doc = JSON.parse((await call(['compare', '--plan', a, '--plan', b, '--json'])).out);
  assert.deepEqual(doc.steps.changed[0].fields, [{ name: 'Step', from: 'do b', to: 'do b better' }]);
});

test('compare: a design file (no Requirements or Steps table) is refused, not "no differences"', async (t) => {
  const root = await world(t);
  const a = path.join(root, 'a.md');
  const d = path.join(root, 'design.md');
  await fs.writeFile(a, planText());
  await fs.writeFile(d, '# Design\n\n1. Do the thing.\n');
  const r = await call(['compare', '--plan', d, '--plan', d]);
  assert.equal(r.code, 2);
  assert.match(r.err, /design\.md[^\n]*no Requirements or Steps table/);
  assert.equal((await call(['compare', '--plan', a, '--plan', d])).code, 2);
});

async function freezeWorld(t) {
  const root = await world(t);
  const plan = path.join(root, 'plan.md');
  const note = path.join(root, 'note.txt');
  await fs.writeFile(plan, planText());
  await fs.writeFile(note, 'Approved after reading the plan on call.\n');
  return { root, plan, note, approvals: `${plan}.approvals.jsonl` };
}

test('freeze: refuses without approver, without a TTY, and as the writer model', async (t) => {
  const w = await freezeWorld(t);
  const base = ['freeze', '--plan', w.plan, '--approval-note', w.note];
  assert.equal((await call(base, { tty: true })).code, 2, 'no approver');
  const noTty = await call([...base, '--approver', 'Dana Owner']);
  assert.equal(noTty.code, 2);
  assert.match(noTty.err, /terminal|TTY|--i-am-the-approver/);
  const same = await call([...base, '--approver', 'claude-opus-4-5', '--writer-model', 'Claude-Opus-4-5', '--i-am-the-approver']);
  assert.equal(same.code, 2);
  assert.match(same.err, /writer/);
  await assert.rejects(fs.stat(w.approvals));
  assert.equal((await call(['freeze', '--plan', w.plan, '--approver', 'Dana Owner', '--i-am-the-approver'])).code, 2, 'note required');
});

test('freeze: records who, when and digest; a plan edit makes it stale; the file is append-only and chained', async (t) => {
  const w = await freezeWorld(t);
  const ok = await call(['freeze', '--plan', w.plan, '--approver', 'Dana Owner', '--approval-note', w.note], { tty: true });
  assert.equal(ok.code, 0, ok.err);
  const lines = (await fs.readFile(w.approvals, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].approver, 'Dana Owner');
  assert.match(lines[0].planSha256, /^[0-9a-f]{64}$/);
  assert.match(lines[0].approvedAt, /^\d{4}-\d\d-\d\dT/);
  assert.match(lines[0].noteSha256, /^[0-9a-f]{64}$/);
  assert.match(lines[0].recordSha256, /^[0-9a-f]{64}$/);
  const fresh = await call(['freeze', '--plan', w.plan, '--check']);
  assert.equal(fresh.code, 0);
  assert.match(fresh.out, /fresh/);
  await fs.appendFile(w.plan, '\nedited\n');
  const stale = await call(['freeze', '--plan', w.plan, '--check']);
  assert.equal(stale.code, 1);
  assert.match(stale.out, /stale/);
  const again = await call(['freeze', '--plan', w.plan, '--approver', 'Dana Owner', '--i-am-the-approver', '--approval-note', w.note]);
  assert.equal(again.code, 0, again.err);
  const two = (await fs.readFile(w.approvals, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(two.length, 2);
  assert.equal(two[1].previousRecordSha256, two[0].recordSha256);
  assert.equal((await call(['freeze', '--plan', w.plan, '--check'])).code, 0);
});

test('freeze: a link at the approvals sidecar is refused and its target is unchanged', async (t) => {
  const w = await freezeWorld(t);
  const target = path.join(w.root, 'victim.txt');
  await fs.writeFile(target, '');
  // 'junction' needs no privilege on Windows; other systems ignore it and make a symlink.
  try { await fs.symlink(target, w.approvals, 'junction'); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a symlink here (${e.code})`);
    throw e;
  }
  const r = await call(['freeze', '--plan', w.plan, '--approver', 'Dana Owner', '--approval-note', w.note], { tty: true });
  assert.equal(r.code, 2);
  assert.match(r.err, /is a link; refusing to write through it/);
  assert.equal(await fs.readFile(target, 'utf8'), '');
});

test('freeze: --check without any approval is stale; a tampered record is reported', async (t) => {
  const w = await freezeWorld(t);
  const none = await call(['freeze', '--plan', w.plan, '--check']);
  assert.equal(none.code, 1);
  assert.match(none.out, /no approval/);
  await call(['freeze', '--plan', w.plan, '--approver', 'Dana Owner', '--approval-note', w.note], { tty: true });
  const text = await fs.readFile(w.approvals, 'utf8');
  await fs.writeFile(w.approvals, text.replace('Dana Owner', 'Someone Else'));
  const bad = await call(['freeze', '--plan', w.plan, '--check']);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /damaged|tamper/i);
});

test('freeze: a writer model named in the plan text is also refused as approver', async (t) => {
  const w = await freezeWorld(t);
  await fs.appendFile(w.plan, '\nWriter model: gpt-5-codex\n');
  const r = await call(['freeze', '--plan', w.plan, '--approver', 'gpt-5-codex', '--approval-note', w.note, '--i-am-the-approver']);
  assert.equal(r.code, 2);
});

test('unknown flags and old "not built" commands: design and challenge are skill procedures, not scripts', async () => {
  for (const sub of ['design', 'challenge']) {
    const r = await call([sub]);
    assert.equal(r.code, 2);
    assert.match(r.err, /needs a model|SKILL\.md/);
  }
});
