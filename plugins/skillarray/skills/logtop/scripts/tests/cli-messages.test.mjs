// stdout and stderr never echo a command-line value (paths, unknown arguments, --since) or git's own messages:
// every message names the option, not its value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDir } from './_helpers.mjs';
import { safeError } from '../digest.mjs';

test('an unexpected failure prints its type and frame file names only, no folders or message', () => {
  const err = new TypeError('zqmessage value');
  err.stack = [
    'TypeError: zqmessage value',
    '    at scanFile (C:\\Users\\Zq Person\\zqdir\\digest.mjs:10:5)',
    '    at file:///C:/Users/Zq%20Person/zqdir/digest.mjs:3:4',
    '    at f (/home/zq person/zqdir/app.mjs:5:6)',
    '    at async Promise.all (index 0)',
    '    at zq weird ( C:\\zqdir\\x y\\a b.mjs:1:1)',
  ].join('\n');
  const text = safeError(err);
  assert.equal(/zq/i.test(text), false, text);
  assert.match(text, /^unexpected failure \(TypeError\)\n {4}at scanFile \(digest\.mjs:10:5\)\n {4}at digest\.mjs:3:4\n {4}at f \(app\.mjs:5:6\)/);
});

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));
const run = (args, cwd) => spawnSync(process.execPath, [DIGEST, ...args], { encoding: 'utf8', cwd });

function clean(r, markers) {
  const text = `${r.stdout}\n${r.stderr}`;
  for (const m of markers) assert.equal(text.toLowerCase().includes(m.toLowerCase()), false, `${m} in ${JSON.stringify(text)}`);
  assert.equal(/fatal:|usage: git/i.test(text), false, text);
}

test('a successful run prints no output path', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'zqlogname.log');
    await fs.writeFile(log, '2026-03-01T10:00:00Z ERROR disk full\n');
    const r = run(['--log', log, '--out', path.join(dir, 'zqoutdir', 'zqoutname.json'), '--md', path.join(dir, 'zqmdname.md')]);
    assert.equal(r.status, 0, r.stderr);
    clean(r, ['zqlogname', 'zqoutdir', 'zqoutname', 'zqmdname', dir]);
    assert.match(r.stdout, /Report: the --md file/);
    const blocker = path.join(dir, 'zqblocker');
    await fs.writeFile(blocker, 'x');
    const w = run(['--log', log, '--out', path.join(blocker, 'zqsub', 'o.json')]);
    assert.equal(w.status, 1, w.stderr);
    clean(w, ['zqblocker', 'zqsub', dir]);
    assert.match(w.stderr, /^digest\.mjs: cannot write the --out file \(E[A-Z]+\)\n$/);
  });
});

test('errors about --log, --baseline, unknown arguments and option values name the option only', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'ok.log');
    await fs.writeFile(log, '2026-03-01T10:00:00Z ERROR disk full\n');
    const out = path.join(dir, 'o.json');
    const missing = run(['--log', log, '--log', path.join(dir, 'zqmissing.log'), '--out', out]);
    assert.equal(missing.status, 1);
    clean(missing, ['zqmissing', dir]);
    assert.match(missing.stderr, /cannot read the --log file \(--log number 2, ENOENT\)/);
    await fs.mkdir(path.join(dir, 'zqfolder'));
    const folder = run(['--log', path.join(dir, 'zqfolder'), '--out', out]);
    assert.equal(folder.status, 1);
    clean(folder, ['zqfolder', dir]);
    const unknown = run(['--log', log, '--out', out, '--zqunknown']);
    assert.equal(unknown.status, 2);
    clean(unknown, ['zqunknown']);
    assert.match(unknown.stderr, /unrecognized argument \(argument 5\)/);
    const badInt = run(['--log', log, '--out', out, '--year', 'zqyear']);
    clean(badInt, ['zqyear']);
    for (const content of [null, 'zqnotjson', JSON.stringify({ schema: 'x' }), JSON.stringify({ schema: 'logtop-digest/1', signatures: [] })]) {
      const base = path.join(dir, 'zqbase.json');
      if (content === null) await fs.rm(base, { force: true });
      else await fs.writeFile(base, content);
      const b = run(['--log', log, '--out', out, '--baseline', base]);
      assert.equal(b.status, 1);
      clean(b, ['zqbase', 'zqnotjson', dir]);
      assert.match(b.stderr, /--baseline/);
    }
  });
});

test('--repo and --since errors carry neither the value nor git stderr', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'ok.log');
    await fs.writeFile(log, '2026-03-01T10:00:00Z ERROR disk full\n');
    const out = path.join(dir, 'o.json');
    const notRepo = path.join(dir, 'zqnotrepo');
    await fs.mkdir(notRepo);
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: dir };
    const r1 = spawnSync(process.execPath, [DIGEST, '--log', log, '--out', out, '--repo', notRepo], { encoding: 'utf8', env });
    assert.equal(r1.status, 1);
    clean(r1, ['zqnotrepo', dir]);
    assert.match(r1.stderr, /the --repo folder is not a git repository/);
    const repo = path.join(dir, 'zqrepo');
    await fs.mkdir(repo);
    const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    git('init', '-q');
    await fs.writeFile(path.join(repo, 'a.txt'), 'x\n');
    git('add', '.');
    git('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'c1');
    for (const since of ['zqsinceref', '-zqdash', '2026-02-30zq', '2026-02-30']) {
      const r = run(['--log', log, '--out', out, '--repo', repo, '--since', since]);
      assert.equal(r.status, 1, since);
      clean(r, ['zqsinceref', 'zqdash', '2026-02-30', 'zqrepo', dir]);
      assert.match(r.stderr, /--since/);
    }
  });
});
