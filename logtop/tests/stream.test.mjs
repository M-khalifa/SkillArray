import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWriteStream, promises as fs } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { scanLogs, finalizeDigest } from '../digest.mjs';

const N = 200000;
const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

async function writeBig(file) {
  const ws = createWriteStream(file);
  let buf = [];
  for (let i = 0; i < N; i++) {
    const sec = String(i % 60).padStart(2, '0');
    if (i % 1000 === 0) {
      buf.push(`2025-03-10 10:00:${sec},000 ERROR job ${i} failed on 192.0.2.${i % 250}`);
      buf.push('Traceback (most recent call last):');
      buf.push('  File "/srv/jobs/run.py", line 9, in run');
      buf.push('ValueError: bad input');
    } else if (i % 7 === 0) {
      buf.push(`2025-03-10 10:00:${sec},000 WARN retry ${i} on host-${i}.example.com`);
    } else {
      buf.push(`2025-03-10 10:00:${sec},000 INFO processed item ${i}`);
    }
    if (buf.length >= 5000) {
      if (!ws.write(`${buf.join('\n')}\n`)) await once(ws, 'drain');
      buf = [];
    }
  }
  ws.end(`${buf.join('\n')}\n`);
  await once(ws, 'finish');
}

test('200k-line file streams: counts exact, memory stays small', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  try {
    const file = path.join(dir, 'big.log');
    await writeBig(file);
    const size = (await fs.stat(file)).size;
    assert.ok(size > 10 * 1024 * 1024, `fixture should exceed 10 MB, got ${size}`);
    const raw = await scanLogs([file], { year: 2025 });
    const d = finalizeDigest(raw);
    const errs = d.signatures.find((s) => s.level === 'ERROR');
    const warns = d.signatures.find((s) => s.level === 'WARN');
    assert.equal(errs.count, N / 1000);
    assert.equal(errs.with_stack, N / 1000);
    const warnCount = Array.from({ length: N }, (_, i) => i).filter((i) => i % 1000 !== 0 && i % 7 === 0).length;
    assert.equal(warns.count, warnCount);
    assert.equal(d.logs[0].lines, N + 3 * (N / 1000));
    assert.equal(d.signatures.length, 2);

    // A heap far smaller than the file: loading it whole would run out of memory.
    const out = path.join(dir, 'd.json');
    const child = spawnSync(process.execPath, ['--max-old-space-size=20', DIGEST, '--log', file, '--year', '2025', '--out', out]);
    assert.equal(child.status, 0, child.stderr.toString().slice(0, 400));
    const parsed = JSON.parse(await fs.readFile(out, 'utf8'));
    assert.equal(parsed.totals.lines, N + 3 * (N / 1000));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
