import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDir } from './_helpers.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

async function denyRead(file) {
  if (process.platform === 'win32') {
    const who = `${process.env.USERDOMAIN ?? ''}\\${os.userInfo().username}`.replace(/^\\/, '');
    spawnSync('icacls', [file, '/deny', `${who}:(R)`]);
  } else {
    await fs.chmod(file, 0o000);
  }
  try {
    await fs.readFile(file);
    return false;
  } catch {
    return true;
  }
}

test('an unreadable log exits 1 with a clear message, not 3', async (t) => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'locked.log');
    await fs.writeFile(f, '2025-03-10 10:00:00 ERROR x\n');
    if (!(await denyRead(f))) {
      t.skip('cannot make a file unreadable here (running as an administrator?)');
      return;
    }
    const r = spawnSync(process.execPath, [DIGEST, '--log', f, '--out', path.join(dir, 'o.json')]);
    if (process.platform === 'win32') spawnSync('icacls', [f, '/remove:d', os.userInfo().username]);
    assert.equal(r.status, 1, r.stderr.toString());
    assert.match(r.stderr.toString(), /cannot read the --log file \(--log number 1, E[A-Z]+\)/);
  });
});
