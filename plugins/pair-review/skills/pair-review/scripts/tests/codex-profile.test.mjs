// Contract tests for ../codex-profile.mjs (plan step 1b, built in step 2): the per-run, per-seat Codex permission profile.
// Expected interface (named by the plan; the option names below are the test writer's reading and are listed in step1-result.md):
//   runKey(runDir), profileName(runDir, role), canonicalRunDir(runDir)
//   writeProfile({ runDir, role, probes, preflight, platform, env, homeDir }) -> { name, file }
//   removeProfile({ runDir, role }), removeProfiles({ runDir })
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.REVIEW_ICACLS = 'off';
const WIN = process.platform === 'win32';
const FIXTURES = fileURLToPath(new URL('./fixtures/codex-profile/', import.meta.url));

async function load() {
  try {
    return await import('../codex-profile.mjs');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') assert.fail('scripts/codex-profile.mjs does not exist yet (plan step 2 creates it)');
    throw err;
  }
}

async function world(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex profile ')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const run = path.join(base, 'reviews', 'run1');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(run, { recursive: true });
  return { base, home, run, env: {}, codexHome: path.join(home, '.codex') };
}

const golden = async (file, vars) => {
  let text = (await fs.readFile(path.join(FIXTURES, file), 'utf8')).replace(/\r\n/g, '\n');
  for (const [k, v] of Object.entries(vars)) text = text.split(`@${k}@`).join(v);
  return text;
};

const sha12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

test('profile name is skillarray-<first 12 hex of the sha256 of the canonical run-folder path>-<role>', async (t) => {
  const { profileName, runKey, canonicalRunDir } = await load();
  const w = await world(t);
  const canonical = canonicalRunDir(w.run);
  assert.equal(runKey(w.run), sha12(canonical));
  assert.match(runKey(w.run), /^[0-9a-f]{12}$/);
  assert.equal(profileName(w.run, 'A'), `skillarray-${sha12(canonical)}-A`);
  assert.equal(profileName(w.run, 'B'), `skillarray-${sha12(canonical)}-B`);
});

test('two run folders with the same base name under different parents get different profile names', async (t) => {
  const { profileName } = await load();
  const w = await world(t);
  const other = path.join(w.base, 'elsewhere', 'run1');
  await fs.mkdir(other, { recursive: true });
  assert.notEqual(profileName(w.run, 'A'), profileName(other, 'A'));
});

test('the same run folder spelled with another case, a trailing separator or a junction gets the same name', { skip: !WIN && 'case folding and junctions are Windows-only here' }, async (t) => {
  const { profileName } = await load();
  const w = await world(t);
  const name = profileName(w.run, 'A');
  assert.equal(profileName(w.run.toUpperCase(), 'A'), name, 'upper case');
  assert.equal(profileName(`${w.run}${path.sep}`, 'A'), name, 'trailing separator');
  assert.equal(profileName(w.run.replace(/\\/g, '/'), 'A'), name, 'forward slashes');
  const link = path.join(w.base, 'link-to-run');
  symlinkSync(w.run, link, 'junction');
  assert.equal(profileName(link, 'A'), name, 'junction');
});

test('writeProfile writes <codex home>/<name>.config.toml equal to the hand-written golden file (default seat)', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileName } = await load();
  const w = await world(t);
  const { name, file } = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  assert.equal(name, profileName(w.run, 'A'));
  assert.equal(file, path.join(w.codexHome, `${name}.config.toml`));
  const want = await golden('golden-default.toml', { NAME: name, RUN: w.run, PEER: 'B', SESSIONS: path.join(w.codexHome, 'sessions'), AUTH: path.join(w.codexHome, 'auth.json'), HOME: w.home });
  assert.equal((await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n'), want);
});

test('the qualification control profile (writableWorkspace) adds :workspace_roots write and nothing else; the peer is the other role', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const { name, file } = await writeProfile({ runDir: w.run, role: 'B', writableWorkspace: true, platform: 'win32', env: {}, homeDir: w.home });
  const want = await golden('golden-probes.toml', { NAME: name, RUN: w.run, PEER: 'A', SESSIONS: path.join(w.codexHome, 'sessions'), AUTH: path.join(w.codexHome, 'auth.json'), HOME: w.home });
  assert.equal((await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n'), want);
});

test('a Preflight seat also denies the peer folder under <run>-stage', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const { name, file } = await writeProfile({ runDir: w.run, role: 'A', preflight: true, platform: 'win32', env: {}, homeDir: w.home });
  const want = await golden('golden-preflight.toml', { NAME: name, RUN: w.run, PEER: 'B', SESSIONS: path.join(w.codexHome, 'sessions'), AUTH: path.join(w.codexHome, 'auth.json'), HOME: w.home });
  assert.equal((await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n'), want);
});

test('the codex home comes from CODEX_HOME when set, and the sessions folder and auth file denies follow it', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const custom = path.join(w.base, 'custom-codex');
  const { file } = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: { CODEX_HOME: custom }, homeDir: w.home });
  assert.equal(path.dirname(file), custom);
  const text = await fs.readFile(file, 'utf8');
  assert.ok(text.includes(`'${path.join(custom, 'sessions')}' = "deny"`), 'sessions folder of the custom home');
  assert.ok(text.includes(`'${path.join(custom, 'auth.json')}' = "deny"`), 'auth file of the custom home');
  assert.ok(!text.includes(path.join(w.home, '.codex')), 'the default codex home is not named');
});

test('every deny is an exact path: the own <run>-worktrees folder and the run folder\'s siblings are not covered by any deny', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const { file } = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  const denies = [...(await fs.readFile(file, 'utf8')).matchAll(/^'(.+)' = "deny"$/gm)].map((m) => m[1].toLowerCase());
  const covered = (p) => denies.some((d) => p.toLowerCase() === d || p.toLowerCase().startsWith(`${d}${path.sep}`));
  assert.ok(!covered(path.join(`${w.run}-worktrees`, 'A')), 'own snapshot folder must stay readable');
  assert.ok(!covered(`${w.run}-worktrees`), 'the <run>-worktrees parent is not denied as a prefix of the run folder');
  assert.ok(!covered(`${w.run}-evidence`), 'a sibling that merely continues the run folder name');
  assert.ok(covered(path.join(`${w.run}-worktrees`, 'B')), 'the peer folder is denied');
  assert.ok(covered(path.join(w.run, 'phase1', 'x.md')), 'a file below the run folder is denied');
});

test('the first line is a comment holding the run-folder path', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const { file } = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  const first = (await fs.readFile(file, 'utf8')).split(/\r?\n/)[0];
  assert.ok(first.startsWith('#') && first.includes(w.run), first);
});

test('profile-record.json in the run folder records the codex home used, so removal finds the file when CODEX_HOME differs at cleanup', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await world(t);
  const custom = path.join(w.base, 'custom-codex');
  const a = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: { CODEX_HOME: custom }, homeDir: w.home });
  const b = await writeProfile({ runDir: w.run, role: 'B', platform: 'win32', env: { CODEX_HOME: custom }, homeDir: w.home });
  const record = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  assert.equal(record.codexHome, custom);
  // Cleanup runs in a process whose CODEX_HOME is something else (or unset).
  await removeProfiles({ runDir: w.run, env: { CODEX_HOME: path.join(w.base, 'another-home') }, homeDir: w.home });
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' });
  await assert.rejects(fs.access(b.file), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' }, 'the record goes with the files');
});

test('removeProfile removes one seat\'s file and leaves the other seat\'s file and the record; removing twice is safe', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfile } = await load();
  const w = await world(t);
  const a = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  const b = await writeProfile({ runDir: w.run, role: 'B', platform: 'win32', env: {}, homeDir: w.home });
  await removeProfile({ runDir: w.run, role: 'A' });
  await removeProfile({ runDir: w.run, role: 'A' });
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' });
  await fs.access(b.file);
  await fs.access(path.join(w.run, 'profile-record.json'));
});

test('writeProfiles: a failed write for the second seat removes the first seat\'s profile and the record, and rethrows', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, profileName } = await load();
  const w = await world(t);
  const bName = `${profileName(w.run, 'B')}.config.toml`;
  const writeFile = (file, ...rest) => (path.basename(file) === bName ? Promise.reject(new Error('disk full')) : fs.writeFile(file, ...rest));
  await assert.rejects(writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], platform: 'win32', env: {}, homeDir: w.home, writeFile }), /disk full/);
  await assert.rejects(fs.access(path.join(w.codexHome, `${profileName(w.run, 'A')}.config.toml`)), { code: 'ENOENT' }, 'the first profile is gone');
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' }, 'the record is gone');
});

test('the record is written before the profile file: a kill between the two leaves a record cleanup follows, and removal tolerates the missing file', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfile, removeProfiles, profileFileExists, profileName } = await load();
  const w = await world(t);
  const killed = () => Promise.reject(new Error('killed between the record and the profile file'));
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home, writeFile: killed }), /killed/);
  const record = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  assert.equal(record.profiles.A, profileName(w.run, 'A'), 'the record already names the profile');
  assert.equal(record.codexHome, w.codexHome);
  await assert.rejects(fs.access(path.join(w.codexHome, `${profileName(w.run, 'A')}.config.toml`)), { code: 'ENOENT' }, 'the profile file was never written');
  assert.equal(await profileFileExists({ runDir: w.run, role: 'A', env: {}, homeDir: w.home }), false);
  await removeProfile({ runDir: w.run, role: 'A', env: {}, homeDir: w.home });
  await removeProfiles({ runDir: w.run, env: {}, homeDir: w.home });
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' }, 'cleanup removed the record');
  const done = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  assert.equal(await profileFileExists({ runDir: w.run, role: 'A', env: {}, homeDir: w.home }), true);
  assert.equal(done.name, profileName(w.run, 'A'));
});

test('writeProfiles writes both seats\' profiles and one record naming both', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles } = await load();
  const w = await world(t);
  const written = await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], platform: 'win32', env: {}, homeDir: w.home });
  assert.equal(written.length, 2);
  for (const { file } of written) await fs.access(file);
  const record = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  assert.deepEqual(Object.keys(record.profiles).sort(), ['A', 'B']);
});

test('a run folder path holding a quote is written as an escaped TOML basic string', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const quoted = path.join(w.base, "it's");
  await fs.mkdir(quoted);
  const { file } = await writeProfile({ runDir: quoted, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  const expected = `"${quoted.split('\\').join('\\\\')}" = "deny"`;
  assert.ok((await fs.readFile(file, 'utf8')).split('\n').includes(expected), expected);
});

test('the generator refuses a non-Windows platform with a message naming Windows, and writes nothing', async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  for (const platform of ['linux', 'darwin']) {
    await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform, env: {}, homeDir: w.home }), /Windows/);
  }
  await assert.rejects(fs.access(path.join(w.codexHome)), { code: 'ENOENT' }, 'no codex home folder created');
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' });
});

// Ownership: a profile file is created exclusively and only a file this call created is ever removed.
test('a failed first write does not remove the second seat\'s file that was already there; its bytes are unchanged', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, profileName } = await load();
  const w = await world(t);
  await fs.mkdir(w.codexHome, { recursive: true });
  const bFile = path.join(w.codexHome, `${profileName(w.run, 'B')}.config.toml`);
  await fs.writeFile(bFile, '# someone else\n');
  const aName = `${profileName(w.run, 'A')}.config.toml`;
  const writeFile = (file, ...rest) => (path.basename(file) === aName ? Promise.reject(new Error('disk full')) : fs.writeFile(file, ...rest));
  await assert.rejects(writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], platform: 'win32', env: {}, homeDir: w.home, writeFile }), /disk full/);
  assert.equal(await fs.readFile(bFile, 'utf8'), '# someone else\n');
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' }, 'no record was left naming a file this run does not own');
});

test('an existing profile file that no record names is refused and left untouched; the record is not written', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileName } = await load();
  const w = await world(t);
  await fs.mkdir(w.codexHome, { recursive: true });
  const file = path.join(w.codexHome, `${profileName(w.run, 'A')}.config.toml`);
  await fs.writeFile(file, '# not ours\n');
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home }), /already exists/);
  assert.equal(await fs.readFile(file, 'utf8'), '# not ours\n');
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' });
});

test('a recorded profile file whose content changed is refused and left untouched; an unchanged one is reused', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const first = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  const same = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  assert.equal(same.file, first.file);
  assert.equal(same.created, false, 'a reused file was not created by this call');
  assert.equal(first.created, true);
  await fs.appendFile(first.file, '# edited\n');
  const edited = await fs.readFile(first.file, 'utf8');
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home }), /changed|already exists/);
  assert.equal(await fs.readFile(first.file, 'utf8'), edited);
});

test('writeProfiles rollback removes only the files it created: a reused first seat survives a failed second seat, a created one does not', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, writeProfiles, profileName } = await load();
  const w = await world(t);
  const a = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  const recordBefore = await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8');
  const bFile = path.join(w.codexHome, `${profileName(w.run, 'B')}.config.toml`);
  await fs.writeFile(bFile, '# unowned B\n');
  await assert.rejects(writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], platform: 'win32', env: {}, homeDir: w.home }), /already exists/);
  await fs.access(a.file);
  assert.equal(await fs.readFile(bFile, 'utf8'), '# unowned B\n');
  assert.equal(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'), recordBefore, 'the record is what it was before the call');
  await fs.rm(bFile);
  await fs.rm(a.file);
  await fs.rm(path.join(w.run, 'profile-record.json'));
  await fs.writeFile(bFile, '# unowned B again\n');
  await assert.rejects(writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], platform: 'win32', env: {}, homeDir: w.home }), /already exists/);
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' }, 'the file this call created is removed');
  assert.equal(await fs.readFile(bFile, 'utf8'), '# unowned B again\n');
});

test('removeProfiles and removeProfile never delete a profile file the run\'s record does not name', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { removeProfiles, removeProfile, profileName } = await load();
  const w = await world(t);
  await fs.mkdir(w.codexHome, { recursive: true });
  const file = path.join(w.codexHome, `${profileName(w.run, 'B')}.config.toml`);
  await fs.writeFile(file, '# unowned\n');
  await removeProfiles({ runDir: w.run, env: {}, homeDir: w.home });
  await removeProfile({ runDir: w.run, role: 'B', env: {}, homeDir: w.home });
  assert.equal(await fs.readFile(file, 'utf8'), '# unowned\n');
});

test('a file that appears between the existence check and the write is not overwritten: creation is exclusive', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  let racer = null;
  const writeFile = async (file, text, opts) => {
    racer = file;
    await fs.writeFile(file, '# racer\n');
    return fs.writeFile(file, text, opts);
  };
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home, writeFile }), /appeared while/);
  assert.equal(await fs.readFile(racer, 'utf8'), '# racer\n');
});

test('an existing profile file with exactly the content that would be written is still refused when no record names it', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const first = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home });
  await fs.rm(path.join(w.run, 'profile-record.json'));
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: w.home }), /does not name it/);
  await fs.access(first.file);
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' });
});

const W = { platform: 'win32', env: {} };

test('a path holding a control character TOML forbids in a literal string is refused: DEL, NUL, a tab-adjacent control and a line break; a tab is allowed', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  for (const ch of ['\u007f', '\u0000', '\u0001', '\u001f', '\u0008', '\u000b']) {
    await assert.rejects(writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: `${w.home}${ch}x` }), /control character|quote/, JSON.stringify(ch));
  }
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' });
  const ok = await writeProfile({ runDir: w.run, role: 'A', ...W, env: { CODEX_HOME: w.codexHome }, homeDir: `${w.home}\tx` });
  assert.equal(ok.created, true, 'a tab is allowed in a literal string');
});

test('a run folder that is itself a junction is refused before any file is written, naming the path', { skip: !WIN && 'junctions are Windows-only here' }, async (t) => {
  const { writeProfile, writeProfiles } = await load();
  const w = await world(t);
  const elsewhere = path.join(w.base, 'other-parent', 'real-run');
  await fs.mkdir(elsewhere, { recursive: true });
  const link = path.join(w.base, 'reviews', 'linked-run');
  symlinkSync(elsewhere, link, 'junction');
  await assert.rejects(writeProfile({ runDir: link, role: 'A', ...W, homeDir: w.home }), (err) => /junction or symlink/.test(err.message) && err.message.includes(link));
  await assert.rejects(writeProfiles({ runDir: link, seats: [{ role: 'A' }], ...W, homeDir: w.home }), /junction or symlink/);
  await assert.rejects(fs.access(w.codexHome), { code: 'ENOENT' }, 'no codex home created');
  await assert.rejects(fs.access(path.join(elsewhere, 'profile-record.json')), { code: 'ENOENT' });
});

test('a home-directory deny reached through a link is written under both spellings', { skip: !WIN && 'junctions are Windows-only here' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const real = path.join(w.base, 'real-claude');
  await fs.mkdir(real, { recursive: true });
  symlinkSync(real, path.join(w.home, '.claude'), 'junction');
  const { file } = await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home });
  const text = await fs.readFile(file, 'utf8');
  assert.ok(text.includes(`'${path.join(w.home, '.claude')}' = "deny"`), 'the link spelling');
  assert.ok(text.includes(`'${real}' = "deny"`), 'the real spelling');
});

test('the record holds the absolute home and file per role; a write under another home is refused naming both homes', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileName } = await load();
  const w = await world(t);
  const home1 = path.join(w.base, 'codex1');
  const home2 = path.join(w.base, 'codex2');
  const a = await writeProfile({ runDir: w.run, role: 'A', ...W, env: { CODEX_HOME: home1 }, homeDir: w.home });
  const record = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  const { denyAcl, ...entry } = record.entries.A;
  assert.deepEqual(entry, { name: profileName(w.run, 'A'), codexHome: home1, file: a.file });
  assert.ok(Array.isArray(denyAcl) && denyAcl.length > 0);
  await assert.rejects(writeProfile({ runDir: w.run, role: 'B', ...W, env: { CODEX_HOME: home2 }, homeDir: w.home }), (err) => err.message.includes(home1) && err.message.includes(home2));
  assert.equal(JSON.stringify(JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'))), JSON.stringify(record), 'the record is untouched');
  await assert.rejects(fs.access(path.join(home2, `${profileName(w.run, 'B')}.config.toml`)), { code: 'ENOENT' });
});

test('profileHomeProblem names both homes when the home now in effect differs from the recorded one, and is silent otherwise', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileHomeProblem } = await load();
  const w = await world(t);
  assert.equal(await profileHomeProblem({ runDir: w.run, env: {}, homeDir: w.home, platform: 'win32' }), null, 'no record');
  const home1 = path.join(w.base, 'codex1');
  await writeProfile({ runDir: w.run, role: 'A', ...W, env: { CODEX_HOME: home1 }, homeDir: w.home });
  assert.equal(await profileHomeProblem({ runDir: w.run, role: 'A', env: { CODEX_HOME: home1.toUpperCase() }, homeDir: w.home, platform: 'win32' }), null, 'same home, another case');
  const problem = await profileHomeProblem({ runDir: w.run, role: 'A', env: {}, homeDir: w.home, platform: 'win32' });
  assert.ok(problem.includes(home1) && problem.includes(w.codexHome), problem);
  assert.equal(await profileHomeProblem({ runDir: w.run, role: 'B', env: {}, homeDir: w.home, platform: 'win32' }), null, 'a role the record does not name');
});

test('CLAUDE_CONFIG_DIR is denied beside ~/.claude, in every spelling the deny list takes', async (t) => {
  const { denyPaths, claudeConfigDirFor } = await load();
  const w = await world(t);
  const cfg = path.join(w.base, 'cfg', 'claude');
  const base = { runDir: w.run, role: 'A', codexHome: w.codexHome, homeDir: w.home, platform: process.platform };
  assert.ok(!denyPaths(base).includes(cfg));
  assert.ok(denyPaths({ ...base, claudeConfigDir: cfg }).includes(cfg), 'the configured Claude folder is denied');
  assert.ok(denyPaths({ ...base, claudeConfigDir: cfg }).includes(path.join(w.home, '.claude')), '~/.claude stays denied');
  assert.equal(claudeConfigDirFor({ env: {} }), null);
  assert.equal(claudeConfigDirFor({ env: { CLAUDE_CONFIG_DIR: cfg } }), cfg);
  assert.throws(() => claudeConfigDirFor({ env: { CLAUDE_CONFIG_DIR: 'rel/claude' } }), /CLAUDE_CONFIG_DIR.*relative.*absolute/);
});

test('CLAUDE_CONFIG_DIR: written into the profile and the record; a resume under another value stops naming both', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileHomeProblem, profileProblem } = await load();
  const w = await world(t);
  const cfg = path.join(w.base, 'cfg', 'claude');
  const other = path.join(w.base, 'cfg', 'other');
  const a = await writeProfile({ runDir: w.run, role: 'A', ...W, env: { CLAUDE_CONFIG_DIR: cfg }, homeDir: w.home });
  assert.ok((await fs.readFile(a.file, 'utf8')).includes(`'${cfg}' = "deny"`), 'denied in the profile');
  assert.equal(JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8')).entries.A.claudeConfigDir, cfg);
  const env = { CLAUDE_CONFIG_DIR: cfg };
  assert.equal(await profileHomeProblem({ runDir: w.run, role: 'A', env, homeDir: w.home, platform: 'win32' }), null, 'same value');
  assert.equal(await profileProblem({ runDir: w.run, role: 'A', homeDir: w.home }), null, 'the profile text is checked against the recorded value');
  for (const changed of [{ CLAUDE_CONFIG_DIR: other }, {}]) {
    const problem = await profileHomeProblem({ runDir: w.run, role: 'A', env: changed, homeDir: w.home, platform: 'win32' });
    assert.match(problem, /CLAUDE_CONFIG_DIR/);
    assert.ok(problem.includes(cfg), problem);
  }
  await assert.rejects(writeProfile({ runDir: w.run, role: 'B', ...W, env: { CLAUDE_CONFIG_DIR: other }, homeDir: w.home }), (err) => /CLAUDE_CONFIG_DIR/.test(err.message) && err.message.includes(cfg) && err.message.includes(other));
});

test('the two-Codex refusal offers a Claude auditor (and says it adds anthropic to the recipients)', async () => {
  const { seatLayoutProblem } = await load();
  const cx = { runtime: 'codex', transport: 'cli' };
  for (const preflight of [false, true]) {
    const problem = seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx }, preflight });
    assert.match(problem.next, /--auditor opus.*--auditor <claude model>.*adds anthropic to the recipients/s);
    assert.doesNotMatch(problem.next, /does not avoid it/);
    assert.match(problem.next, /Claude seat/);
  }
});

test('removeProfiles removes by the recorded per-role path: a moved run folder and another CODEX_HOME still find the files', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles } = await load();
  const w = await world(t);
  const custom = path.join(w.base, 'custom-codex');
  const [a, b] = await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, env: { CODEX_HOME: custom }, homeDir: w.home });
  const moved = path.join(w.base, 'reviews', 'moved-run');
  await fs.rename(w.run, moved);
  await removeProfiles({ runDir: moved });
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' });
  await assert.rejects(fs.access(b.file), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(moved, 'profile-record.json')), { code: 'ENOENT' });
});

test('removeProfiles keeps the record and says so when a named file cannot be removed; a rerun removes it', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles } = await load();
  const w = await world(t);
  const [a, b] = await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, homeDir: w.home });
  await fs.rm(b.file);
  await fs.mkdir(path.join(b.file, 'inner'), { recursive: true });
  await assert.rejects(removeProfiles({ runDir: w.run }), (err) => err.message.includes(b.file) && /still names/.test(err.message));
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' }, 'the removable file is gone');
  const record = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  assert.deepEqual(Object.keys(record.profiles), ['B'], 'only the file still on disk stays named');
  await fs.rm(b.file, { recursive: true });
  await removeProfiles({ runDir: w.run });
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' });
});

test('a record from before per-role homes (one codexHome, profile names only) is still read for removal, existence and the problem check', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles, profileFileExists, profileProblem, profileName } = await load();
  const w = await world(t);
  const a = await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home });
  const recordFile = path.join(w.run, 'profile-record.json');
  const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  await fs.writeFile(recordFile, JSON.stringify({ codexHome: record.codexHome, runDir: record.runDir, profiles: { A: profileName(w.run, 'A') } }));
  assert.equal(await profileFileExists({ runDir: w.run, role: 'A', env: {}, homeDir: w.home }), true);
  assert.equal(await profileProblem({ runDir: w.run, role: 'A', homeDir: w.home }), null);
  await removeProfiles({ runDir: w.run });
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' });
});

test('two overlapping profile writers of one run: the second is stopped by the run lock and the first writer\'s record entry survives', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileName } = await load();
  const w = await world(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let inside;
  const entered = new Promise((resolve) => { inside = resolve; });
  const slow = async (file, ...rest) => {
    inside();
    await gate;
    return fs.writeFile(file, ...rest);
  };
  const first = writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, writeFile: slow });
  await entered;
  await assert.rejects(writeProfile({ runDir: w.run, role: 'B', ...W, homeDir: w.home }), /another command is preparing or removing/);
  release();
  await first;
  const record = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  assert.equal(record.profiles.A, profileName(w.run, 'A'));
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.lock')), { code: 'ENOENT' }, 'the lock is released');
});

test('a failed exclusive create restores the record entry in writeProfile itself, so no record names the competing file', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, profileName, removeProfiles } = await load();
  const w = await world(t);
  const bName = `${profileName(w.run, 'B')}.config.toml`;
  const racer = async (file, text, opts) => {
    await fs.writeFile(file, '# racer\n');
    return fs.writeFile(file, text, opts);
  };
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, writeFile: racer }), /appeared while/);
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' }, 'a first-write race leaves no record');
  await fs.rm(path.join(w.codexHome, `${profileName(w.run, 'A')}.config.toml`));
  const a = await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home });
  const before = await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8');
  await fs.writeFile(path.join(w.codexHome, bName), '# competing\n');
  await assert.rejects(writeProfile({ runDir: w.run, role: 'B', ...W, homeDir: w.home }), /already exists/);
  await fs.rm(path.join(w.codexHome, bName), { force: true });
  const racerB = racer;
  await assert.rejects(writeProfile({ runDir: w.run, role: 'B', ...W, homeDir: w.home, writeFile: racerB }), /appeared while/);
  assert.equal(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'), before, 'the record is what it was before the call');
  await removeProfiles({ runDir: w.run });
  assert.equal(await fs.readFile(path.join(w.codexHome, bName), 'utf8'), '# racer\n', 'cleanup does not delete the competing file');
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' });
});

test('denyConflicts names a target, working folder or packet path that equals or lies inside a deny, and leaves clean paths alone', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { denyConflicts } = await load();
  const w = await world(t);
  const args = { runDir: w.run, role: 'A', env: {}, homeDir: w.home, platform: 'win32' };
  const hits = denyConflicts({ ...args, paths: [
    { what: 'the target', path: path.join(w.home, '.claude', 'skills', 'x') },
    { what: 'a packet path', path: path.join(w.run, 'phase1', 'a.md') },
    { what: 'a packet path', path: path.join(w.codexHome, 'sessions') },
    { what: 'a packet path', path: path.join(w.home, '.ssh') },
    { what: 'a packet path', path: path.join(w.home, 'project') },
    { what: 'a packet path', path: path.join(`${w.run}-worktrees`, 'A') },
    { what: 'a packet path', path: path.join(`${w.run}-worktrees`, 'B', 'f.js') },
  ] });
  assert.equal(hits.length, 5, hits.join('\n'));
  assert.ok(hits[0].includes('the target') && hits[0].includes(path.join(w.home, '.claude')), hits[0]);
  assert.ok(denyConflicts({ ...args, paths: [{ what: 'x', path: path.join(w.home, '.CLAUDE', 'a') }] }).length === 1, 'case-insensitive on Windows');
});

test('seatLayoutProblem: two Codex CLI seats on Windows are refused (the auditor follows seat A); everything else passes', async () => {
  const { seatLayoutProblem } = await load();
  const cx = { runtime: 'codex', transport: 'cli' };
  const cl = { runtime: 'claude', transport: 'cli' };
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx }, preflight: true }).kind, 'two-codex');
  assert.equal(seatLayoutProblem({ platform: 'linux', seats: { A: cx, B: cx }, preflight: true }), null);
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cl }, preflight: true }), null);
  const plain = seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx }, preflight: false });
  assert.equal(plain.kind, 'two-codex');
  assert.match(plain.message, /two Codex CLI seats.*Codex CLI auditor.*Windows.*CodexSandboxUsers deny ACEs lock the auditor out/is);
  assert.match(plain.next, /Claude seat.*non-Windows host/is);
  assert.equal(seatLayoutProblem({ platform: 'linux', seats: { A: cx, B: cx } }), null);
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cl, B: cx } }), null);
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx }, allowLayout: true }), null, 'the layout test seam does');
  const native = { ...cx, transport: 'native' };
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx, auditor: native } }), null, 'a native auditor has no profile or ACL, so two Codex CLI seats are fine');
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx, auditor: cx } }).kind, 'two-codex');
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: cx, B: cx, auditor: cl } }), null);
  assert.equal(seatLayoutProblem({ platform: 'linux', seats: { A: cx, B: cx, auditor: cx } }), null);
  assert.equal(seatLayoutProblem({ platform: 'win32', seats: { A: { ...cx, transport: 'native' }, B: cx }, preflight: true }), null);
});

test('F1: a relative CODEX_HOME is refused with a message naming an absolute path; an absolute one is used as given', async (t) => {
  const { codexHomeFor, writeProfile, ProfileError } = await load();
  const w = await world(t);
  assert.throws(() => codexHomeFor({ env: { CODEX_HOME: '.codex-work' }, homeDir: w.home }), (err) => err instanceof ProfileError && /absolute path/.test(err.message) && err.message.includes('.codex-work'));
  assert.equal(codexHomeFor({ env: { CODEX_HOME: w.codexHome }, homeDir: w.home }), w.codexHome);
  assert.equal(codexHomeFor({ env: {}, homeDir: w.home }), w.codexHome);
  if (WIN) {
    await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: { CODEX_HOME: 'rel-home' }, homeDir: w.home }), (err) => err instanceof ProfileError && /absolute path/.test(err.message));
    assert.deepEqual(await fs.readdir(w.run), [], 'nothing written');
  }
});

test('F3: a per-role file that is not <home>/<name>.config.toml is never deleted and cleanup keeps the record naming it', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles, profileProblem } = await load();
  const w = await world(t);
  const [a, b] = await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, homeDir: w.home });
  const recordFile = path.join(w.run, 'profile-record.json');
  const stray = path.join(w.codexHome, 'skillarray-000000000000-A.config.toml');
  await fs.writeFile(stray, '# not ours to remove\n');
  const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  record.entries.A.file = stray;
  await fs.writeFile(recordFile, JSON.stringify(record));
  assert.match(await profileProblem({ runDir: w.run, role: 'A', homeDir: w.home }), /file/);
  await assert.rejects(removeProfiles({ runDir: w.run }), (err) => /still names/.test(err.message));
  assert.equal(await fs.readFile(stray, 'utf8'), '# not ours to remove\n', 'the stray file is untouched');
  await assert.rejects(fs.access(b.file), { code: 'ENOENT' }, 'the good seat is removed');
  await fs.access(a.file);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(recordFile, 'utf8')).profiles), ['A'], 'the record keeps the damaged entry');
});

test('F3: an entry that names a profile but has no home keeps the record on cleanup instead of counting as removed', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await world(t);
  const a = await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home });
  const recordFile = path.join(w.run, 'profile-record.json');
  const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  delete record.codexHome;
  delete record.entries;
  await fs.writeFile(recordFile, JSON.stringify(record));
  await assert.rejects(removeProfiles({ runDir: w.run }), (err) => /still names/.test(err.message));
  await fs.access(recordFile);
  await fs.access(a.file);
});

test('xr3 F2: cleanup of a copied run folder keeps the original\'s profile files and the copy\'s record, and reports them', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles } = await load();
  const w = await world(t);
  const [a, b] = await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, homeDir: w.home });
  const copy = path.join(w.base, 'reviews', 'copy-run');
  await fs.cp(w.run, copy, { recursive: true });
  await assert.rejects(removeProfiles({ runDir: copy }), (err) => /still names/.test(err.message) && err.message.includes(a.file));
  await fs.access(a.file);
  await fs.access(b.file);
  await fs.access(path.join(copy, 'profile-record.json'));
  await removeProfiles({ runDir: w.run });
  await assert.rejects(fs.access(a.file), { code: 'ENOENT' }, 'the original still cleans up its own files');
});

test('xr3 F2: an unreadable record keeps the record and every profile file, and cleanup says so', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles, removeProfile } = await load();
  const w = await world(t);
  const [a] = await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, homeDir: w.home });
  const recordFile = path.join(w.run, 'profile-record.json');
  await fs.writeFile(recordFile, '\uFEFF{ not json');
  await assert.rejects(removeProfiles({ runDir: w.run }), (err) => /unreadable|not valid JSON/.test(err.message));
  await assert.rejects(removeProfile({ runDir: w.run, role: 'A' }), (err) => /unreadable|not valid JSON/.test(err.message));
  await fs.access(recordFile);
  await fs.access(a.file);
});

test('F11: two denies that resolve to the same path are written once; distinct link and real spellings stay', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { denyPaths, writeProfile } = await load();
  const w = await world(t);
  const sessionsRun = path.join(w.codexHome, 'sessions');
  await fs.mkdir(sessionsRun, { recursive: true });
  const env = { CODEX_HOME: w.codexHome.toUpperCase() };
  const denies = denyPaths({ runDir: sessionsRun, role: 'A', codexHome: env.CODEX_HOME, homeDir: w.home, platform: 'win32' });
  const keys = denies.map((d) => d.toLowerCase());
  assert.equal(new Set(keys).size, keys.length, denies.join('\n'));
  const { file } = await writeProfile({ runDir: sessionsRun, role: 'A', platform: 'win32', env: { CODEX_HOME: w.codexHome }, homeDir: w.home });
  const lines = (await fs.readFile(file, 'utf8')).split('\n').filter((l) => l.endsWith('= "deny"')).map((l) => l.toLowerCase());
  assert.equal(new Set(lines).size, lines.length, lines.join('\n'));
});

// A fake icacls: `icacls <path>` lists the deny ACE for the paths in `denied`; calls are recorded and never reach the system.
function fakeIcacls({ denied = [], unreadable = [], fail = {} } = {}) {
  const calls = [];
  const has = (list, p) => list.some((d) => d.toLowerCase() === p.toLowerCase());
  const runner = (args) => {
    calls.push(args);
    const [p, flag] = args;
    if (flag === '/save') return fail.save ? { code: 5, stdout: '', stderr: fail.save } : { code: 0, stdout: '', stderr: '' };
    if (flag === '/remove:d') return fail.remove ? { code: 5, stdout: '', stderr: fail.remove } : { code: 0, stdout: '', stderr: '' };
    if (has(unreadable, p)) return { code: 1, stdout: '', stderr: 'denied' };
    const ace = has(denied, p) ? `\n                  ${os.hostname()}\\CodexSandboxUsers:(DENY)(R)` : '';
    return { code: 0, stdout: `${p} NT AUTHORITY\\SYSTEM:(I)(F)${ace}\n\nSuccessfully processed 1 files; Failed processing 0 files\n`, stderr: '' };
  };
  return { runner, calls, mutations: () => calls.filter((c) => c[1] === '/save' || c[1] === '/remove:d') };
}

async function aclWorld(t, options) {
  const w = await world(t);
  const claude = path.join(w.home, '.claude');
  const ssh = path.join(w.home, '.ssh');
  await fs.mkdir(claude, { recursive: true });
  await fs.mkdir(ssh, { recursive: true });
  const fake = fakeIcacls({ denied: [claude], ...options });
  return { ...w, claude, ssh, fake };
}

test('F1: the record notes per deny path whether the deny ACE existed before; cleanup saves the ACL then removes only the ACEs this run added', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles } = await load();
  const w = await aclWorld(t);
  await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, homeDir: w.home, icacls: w.fake.runner });
  const state = Object.fromEntries(JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8')).entries.A.denyAcl.map((d) => [d.path.toLowerCase(), d.preExisting]));
  assert.equal(state[w.claude.toLowerCase()], true);
  assert.equal(state[w.ssh.toLowerCase()], false);
  assert.equal(state[w.run.toLowerCase()], false);
  assert.equal(state[`${w.run}-audit-input`.toLowerCase()], false, 'a path that does not exist yet');
  const { lines } = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: w.fake.runner });
  const mutated = w.fake.mutations();
  const saves = mutated.filter((c) => c[1] === '/save');
  const removes = mutated.filter((c) => c[1] === '/remove:d');
  assert.deepEqual(removes.map((c) => c[0].toLowerCase()), [w.run.toLowerCase()], 'only the run folder: the shared home folders are never touched');
  for (const c of removes) assert.deepEqual([c[1], c[2], c.length], ['/remove:d', 'CodexSandboxUsers', 3]);
  assert.equal(saves.length, 1);
  for (const c of saves) assert.ok(path.dirname(c[2]).toLowerCase() === w.run.toLowerCase() && /^acl-backup-[0-9TZ-]+-\d+\.acl$/.test(path.basename(c[2])) && c.length === 3, c.join(' '));
  const saveIndex = w.fake.calls.findIndex((c) => c[1] === '/save' && c[0].toLowerCase() === w.run.toLowerCase());
  const removeIndex = w.fake.calls.findIndex((c) => c[1] === '/remove:d' && c[0].toLowerCase() === w.run.toLowerCase());
  assert.ok(saveIndex >= 0 && saveIndex < removeIndex, 'the ACL is saved before the ACE is removed');
  assert.ok(lines.some((l) => l.includes(w.claude) && l.includes('kept (shared folder; remove by hand if no Codex run is active)')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes(w.ssh) && l.includes('kept (shared folder')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes(w.run) && l.includes(': removed')), lines.join('\n'));
  await assert.rejects(fs.access(path.join(w.run, 'profile-record.json')), { code: 'ENOENT' });
});

test('F1: a path whose prior state could not be read is kept, and an old record without the field removes nothing', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await aclWorld(t, {});
  const unknown = fakeIcacls({ unreadable: [w.run] });
  await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: unknown.runner });
  const first = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: unknown.runner });
  assert.ok(!unknown.mutations().some((c) => c[0].toLowerCase() === w.run.toLowerCase()), 'unknown is never touched');
  assert.ok(first.lines.some((l) => l.includes(w.run) && l.includes('kept (unknown')), first.lines.join('\n'));
  const old = await aclWorld(t, {});
  await writeProfile({ runDir: old.run, role: 'A', ...W, homeDir: old.home, icacls: old.fake.runner });
  const recordFile = path.join(old.run, 'profile-record.json');
  const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  delete record.entries.A.denyAcl;
  await fs.writeFile(recordFile, JSON.stringify(record));
  const fresh = fakeIcacls();
  const second = await removeProfiles({ runDir: old.run, platform: 'win32', icacls: fresh.runner });
  assert.deepEqual([fresh.calls.length, second.lines.length], [0, 0]);
});

test('F1: a failing icacls is reported on the line and flagged as failed after cleanup finished; a failed save leaves the ACE alone', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await aclWorld(t);
  await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: w.fake.runner });
  const badRemove = fakeIcacls({ fail: { remove: 'Access is denied.' } });
  const r = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: badRemove.runner });
  assert.ok(r.lines.some((l) => l.includes(w.run) && l.includes('failed (Access is denied.)')), r.lines.join('\n'));
  assert.equal(r.failed, true);
  const kept = JSON.parse(await fs.readFile(path.join(w.run, 'profile-record.json'), 'utf8'));
  assert.deepEqual(kept.entries.A.denyAcl.map((d) => d.path.toLowerCase()), [w.run.toLowerCase()], 'the record stays, naming only the failed path');
  const w2 = await aclWorld(t);
  await writeProfile({ runDir: w2.run, role: 'A', ...W, homeDir: w2.home, icacls: w2.fake.runner });
  const badSave = fakeIcacls({ fail: { save: 'disk full' } });
  const s = await removeProfiles({ runDir: w2.run, platform: 'win32', icacls: badSave.runner });
  assert.equal(badSave.calls.filter((c) => c[1] === '/remove:d').length, 0);
  assert.ok(s.lines.some((l) => l.includes(w2.run) && l.includes('disk full')), s.lines.join('\n'));
  assert.equal(s.failed, true);
  const w3 = await aclWorld(t);
  await writeProfile({ runDir: w3.run, role: 'A', ...W, homeDir: w3.home, icacls: w3.fake.runner });
  const thrower = () => { throw new Error('spawn failed'); };
  const x = await removeProfiles({ runDir: w3.run, platform: 'win32', icacls: thrower });
  assert.ok(x.lines.some((l) => l.includes('failed (could not save the ACL first: spawn failed)')), x.lines.join('\n'));
  const w4 = await aclWorld(t);
  await writeProfile({ runDir: w4.run, role: 'A', ...W, homeDir: w4.home, icacls: w4.fake.runner });
  assert.equal((await removeProfiles({ runDir: w4.run, platform: 'win32', icacls: w4.fake.runner })).failed, false);
});

test('a failed deny-ACL removal keeps the record with only the failed paths; a second cleanup retries just those and then removes the record', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfiles, removeProfiles } = await load();
  const w = await aclWorld(t);
  await writeProfiles({ runDir: w.run, seats: [{ role: 'A' }, { role: 'B' }], ...W, homeDir: w.home, icacls: w.fake.runner });
  const sibling = `${w.run}-audit-input`;
  await fs.mkdir(sibling, { recursive: true });
  const bad = fakeIcacls({ fail: { remove: 'Access is denied.' } });
  const failRunOnly = (args) => (args[0].toLowerCase() === w.run.toLowerCase() ? bad.runner(args) : w.fake.runner(args));
  const first = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: failRunOnly });
  assert.equal(first.failed, true);
  const recordFile = path.join(w.run, 'profile-record.json');
  const kept = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  for (const role of ['A', 'B']) assert.deepEqual(kept.entries[role].denyAcl.map((d) => d.path.toLowerCase()), [w.run.toLowerCase()], role);
  assert.deepEqual(Object.keys(kept.profiles).sort(), ['A', 'B']);
  const retry = fakeIcacls();
  const second = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: retry.runner });
  assert.equal(second.failed, false);
  assert.deepEqual([...new Set(retry.mutations().map((c) => c[0].toLowerCase()))], [w.run.toLowerCase()], 'only the failed path is retried');
  await assert.rejects(fs.access(recordFile), { code: 'ENOENT' }, 'the record goes once nothing is left to retry');
});

test('cleanup keeps a recorded deny path that reaches outside the run folder through a junction, and never sends it to icacls', { skip: !WIN && 'junctions are Windows-only here' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await aclWorld(t);
  await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: w.fake.runner });
  const outside = path.join(w.base, 'outside');
  await fs.mkdir(outside, { recursive: true });
  const link = path.join(w.run, 'seat-link');
  try {
    symlinkSync(outside, link, 'junction');
  } catch (err) {
    t.skip(`junction not created: ${err.code ?? err.message}`);
    return;
  }
  await setDenyAcl(w, [link, w.run]);
  const fake = fakeIcacls();
  const { lines } = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: fake.runner });
  assert.ok(!fake.calls.some((c) => path.resolve(c[0]).toLowerCase() === link.toLowerCase()), 'the junction never reaches icacls');
  assert.ok(lines.some((l) => l.includes(link) && l.includes('kept (shared folder; remove by hand if no Codex run is active)')), lines.join('\n'));
  assert.deepEqual(fake.calls.filter((c) => c[1] === '/remove:d').map((c) => c[0].toLowerCase()), [w.run.toLowerCase()]);
});

// Rewrites the record's denyAcl for seat A to exactly the given paths, all with preExisting false.
async function setDenyAcl(w, paths) {
  const file = path.join(w.run, 'profile-record.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  record.entries.A.denyAcl = paths.map((p) => ({ path: p, preExisting: false }));
  await fs.writeFile(file, JSON.stringify(record));
}

test('cleanup never touches a recorded path outside the run family and says it kept the shared folder', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await aclWorld(t);
  await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: w.fake.runner });
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const outside = path.join(w.base, 'elsewhere');
  const noDash = `${w.run}x`;
  const dotted = `${w.run}\\..\\..\\home`;
  const inRun = path.join(w.run, 'seat-A');
  const sibling = `${w.run}-seat-copy`;
  const nested = path.join(`${w.run}-worktrees`, 'B');
  const upper = `${w.run}-AUDIT-input`.replace(path.basename(w.run), path.basename(w.run).toUpperCase());
  const all = [system32, outside, noDash, dotted, w.run, inRun, sibling, nested, upper, w.ssh];
  for (const p of [outside, noDash, inRun, sibling, nested, upper]) await fs.mkdir(p, { recursive: true });
  await setDenyAcl(w, all);
  const fake = fakeIcacls();
  const { lines, failed } = await removeProfiles({ runDir: w.run, platform: 'win32', icacls: fake.runner });
  const touched = new Set(fake.calls.map((c) => path.resolve(c[0]).toLowerCase()));
  for (const p of [system32, outside, noDash, dotted, w.ssh]) {
    assert.ok(!touched.has(path.resolve(p).toLowerCase()), `${p} must not reach icacls`);
    assert.ok(lines.some((l) => l.includes(p) && l.includes('kept (shared folder; remove by hand if no Codex run is active)')), `${p}\n${lines.join('\n')}`);
  }
  const removed = fake.calls.filter((c) => c[1] === '/remove:d').map((c) => c[0].toLowerCase()).sort();
  assert.deepEqual(removed, [w.run, inRun, sibling, nested, upper].map((p) => p.toLowerCase()).sort());
  assert.equal(failed, false);
});

test('a second cleanup keeps the first ACL backup', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile, removeProfiles } = await load();
  const w = await aclWorld(t);
  const backups = async () => (await fs.readdir(w.run)).filter((n) => n.startsWith('acl-backup-')).sort();
  const savingRunner = (args) => {
    if (args[1] === '/save') return fs.writeFile(args[2], `saved ${args[0]}`).then(() => ({ code: 0, stdout: '', stderr: '' }));
    return w.fake.runner(args);
  };
  await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: w.fake.runner });
  await removeProfiles({ runDir: w.run, platform: 'win32', icacls: savingRunner });
  const first = await backups();
  assert.equal(first.length, 1);
  const firstText = await fs.readFile(path.join(w.run, first[0]), 'utf8');
  await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: w.fake.runner });
  await removeProfiles({ runDir: w.run, platform: 'win32', icacls: savingRunner });
  const second = await backups();
  assert.equal(second.length, 2, second.join(', '));
  assert.equal(await fs.readFile(path.join(w.run, first[0]), 'utf8'), firstText);
});

test('F1: nothing is run off Windows', async (t) => {
  const { removeProfiles } = await load();
  const w = await world(t);
  const fake = fakeIcacls();
  const r = await removeProfiles({ runDir: w.run, platform: 'linux', icacls: fake.runner });
  assert.deepEqual([fake.calls.length, r.lines.length], [0, 0]);
});

test('F3: a junction in a parent folder of the run folder is refused; legitimate spellings of the real folder pass', { skip: !WIN && 'junctions are Windows-only here' }, async (t) => {
  const { assertPlainRunDir } = await load();
  const w = await world(t);
  const link = path.join(w.base, 'link-to-reviews');
  symlinkSync(path.join(w.base, 'reviews'), link, 'junction');
  await assert.rejects(assertPlainRunDir(path.join(link, 'run1')), /junction or symlink/);
  await assertPlainRunDir(w.run);
  await assertPlainRunDir(`${w.run}${path.sep}`);
  await assertPlainRunDir(w.run.toUpperCase());
  await assertPlainRunDir(w.run.replace(/\\/g, '/'));
  await assertPlainRunDir(path.join(w.base, 'reviews', 'not-yet-made'));
  // cmd does not read Node's \" escaping, so the command line goes through as written.
  const shortOf = (p) => spawnSync('cmd', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).stdout.trim();
  const short = shortOf(w.run);
  if (short.toLowerCase() === w.run.toLowerCase()) { t.diagnostic('no 8.3 names on this volume: short spellings not checked'); return; }
  await assert.doesNotReject(fs.access(short), short);
  await assertPlainRunDir(short);
  await assertPlainRunDir(path.join(shortOf(path.join(w.base, 'reviews')), 'run1'));
  await assert.rejects(assertPlainRunDir(path.join(shortOf(link), 'run1')), /junction or symlink/, 'a parent junction by its short name');
  const runLink = path.join(w.base, 'reviews', 'linked long run');
  symlinkSync(w.run, runLink, 'junction');
  await assert.rejects(assertPlainRunDir(shortOf(runLink)), /junction or symlink/, 'a leaf junction by its short name');
  // The sibling folders are named from the spelling given, the denies from the long one: the run folder's own name must be long.
  const longRun = path.join(w.base, 'reviews', 'a long run folder name');
  await fs.mkdir(longRun);
  const shortLeaf = path.join(w.base, 'reviews', path.basename(shortOf(longRun)));
  await assert.doesNotReject(fs.access(shortLeaf), shortLeaf);
  await assert.rejects(assertPlainRunDir(shortLeaf), /junction or symlink/, 'a short name for the run folder itself');
});

test('F4: a lock whose process is gone is removed with a stderr line and the write goes on; a live or recent unreadable lock still blocks', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const lockOf = (w) => path.join(w.run, 'profile-record.lock');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const deadPid = Number(dead.stdout);
  const w = await world(t);
  await fs.writeFile(lockOf(w), `${JSON.stringify({ pid: deadPid, at: new Date().toISOString() })}\n`);
  const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000);
  await fs.utimes(lockOf(w), twoMinAgo, twoMinAgo);
  const written = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    await writeProfile({ runDir: w.run, role: 'A', ...W, homeDir: w.home, icacls: fakeIcacls().runner });
  } finally {
    process.stderr.write = realWrite;
  }
  assert.equal(written.filter((l) => /removed the stale lock/.test(l) && l.includes(String(deadPid))).length, 1, written.join(''));
  await assert.rejects(fs.access(lockOf(w)), { code: 'ENOENT' }, 'the lock is released after the write');
  const young = await world(t);
  await fs.writeFile(lockOf(young), `${JSON.stringify({ pid: deadPid, at: new Date().toISOString() })}\n`);
  await assert.rejects(writeProfile({ runDir: young.run, role: 'A', ...W, homeDir: young.home, icacls: fakeIcacls().runner }), /profile-record\.lock exists/);
  assert.ok(await fs.access(lockOf(young)).then(() => true, () => false), 'a dead-pid lock younger than 60 s is not broken');
  const live = await world(t);
  await fs.writeFile(lockOf(live), `${JSON.stringify({ pid: process.pid })}\n`);
  await assert.rejects(writeProfile({ runDir: live.run, role: 'A', ...W, homeDir: live.home, icacls: fakeIcacls().runner }), /profile-record\.lock exists/);
  const recent = await world(t);
  await fs.writeFile(lockOf(recent), 'not json');
  await assert.rejects(writeProfile({ runDir: recent.run, role: 'A', ...W, homeDir: recent.home, icacls: fakeIcacls().runner }), /profile-record\.lock exists/);
  const old = await world(t);
  await fs.writeFile(lockOf(old), 'not json');
  const past = new Date(Date.now() - 11 * 60 * 1000);
  await fs.utimes(lockOf(old), past, past);
  await writeProfile({ runDir: old.run, role: 'A', ...W, homeDir: old.home, icacls: fakeIcacls().runner });
  await assert.rejects(fs.access(lockOf(old)), { code: 'ENOENT' });
});

test('profile path keys round-trip with an apostrophe, backslashes, a space and non-ASCII', { skip: !WIN && 'Windows-only generator' }, async (t) => {
  const { writeProfile } = await load();
  const w = await world(t);
  const home = path.join(w.base, "O'Brien \u00e9 \u65e5");
  await fs.mkdir(home);
  const { file } = await writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: {}, homeDir: home });
  const keys = (await fs.readFile(file, 'utf8')).split('\n').filter((l) => l.endsWith('= "deny"')).map((l) => l.slice(0, -' = "deny"'.length))
    .map((k) => (k.startsWith('"') ? JSON.parse(k) : k.slice(1, -1)));
  assert.ok(keys.includes(path.join(home, '.ssh')), keys.join('\n'));
  assert.ok(keys.includes(path.join(home, '.claude')));
});

test('legacySandboxProblem names the file and line of a top-level sandbox_mode, in the Codex home and in the target', async (t) => {
  const { legacySandboxProblem } = await load();
  const w = await world(t);
  const home = path.join(w.base, 'codex home');
  const repo = path.join(w.base, 'repo');
  const sub = path.join(repo, 'sub');
  await fs.mkdir(home);
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  await fs.mkdir(path.join(repo, '.codex'));
  await fs.mkdir(sub);
  const check = () => legacySandboxProblem({ env: { CODEX_HOME: home }, cwd: sub });
  const config = path.join(home, 'config.toml');
  assert.equal(await check(), null, 'no config file');
  await fs.writeFile(config, '# sandbox_mode = "x"\nnote = """\n[not a table]\n"""\nlist = [\n  ["a"],\n]\n[profiles.p]\nsandbox_mode = "read-only"\n');
  assert.equal(await check(), null, 'only a key under a table, or a comment');
  await fs.writeFile(config, '\uFEFFnote = """\n[not a table]\n"""\nlist = [\n  ["a"],\n]\n  "sandbox_mode" = "workspace-write"\n');
  assert.ok((await check()).startsWith(`${config} line 7 sets sandbox_mode`), await check());
  await fs.rm(config);
  const project = path.join(repo, '.codex', 'config.toml');
  await fs.writeFile(project, "sandbox_mode = 'read-only'\r\n");
  assert.ok((await check()).startsWith(`${project} line 1 sets sandbox_mode`), 'the repository root config above the working folder');
  await fs.rm(project);
  await fs.mkdir(config);
  assert.match(await check(), /cannot be read/);
});

test('a CODEX_HOME, CLAUDE_CONFIG_DIR or home folder without a drive is refused on Windows', { skip: !WIN && 'drive letters are Windows-only' }, async (t) => {
  const { writeProfile, codexHomeFor, claudeConfigDirFor } = await load();
  const w = await world(t);
  assert.throws(() => codexHomeFor({ env: { CODEX_HOME: '\\codex-home' }, homeDir: w.home }), /drive/);
  assert.throws(() => codexHomeFor({ env: {}, homeDir: '/users/x' }), /drive/);
  assert.throws(() => claudeConfigDirFor({ env: { CLAUDE_CONFIG_DIR: '/claude' } }), /drive/);
  await assert.rejects(writeProfile({ runDir: w.run, role: 'A', platform: 'win32', env: { CODEX_HOME: w.codexHome }, homeDir: '\\users\\x' }), /drive/);
});

test('a profile lock whose pid now belongs to another process is taken over', async (t) => {
  const { removeProfiles } = await load();
  const w = await world(t);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => other.kill());
  const lock = path.join(w.run, 'profile-record.lock');
  const hourAgo = new Date(Date.now() - 3600000);
  await fs.writeFile(lock, JSON.stringify({ pid: other.pid, startedAt: hourAgo.toISOString(), at: hourAgo.toISOString() }));
  await fs.utimes(lock, hourAgo, hourAgo);
  await removeProfiles({ runDir: w.run, platform: 'linux' });
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
});
