import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWriteStream, promises as fs } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { templateOf, scanLogs, finalizeDigest, DigestError } from '../digest.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));
const LEAD = '2025-03-10 09:00:00,000 ERROR ';

async function withTmp(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('80k-character lines are templated in under a second', async () => {
  const shapes = {
    word: 'a'.repeat(80000),
    dots: 'a.'.repeat(40000),
    dashes: `${'a-'.repeat(40000)}@`,
    dotsAt: `${'a.'.repeat(30000)}@b`,
    emails: 'a@b.'.repeat(20000),
  };
  await withTmp(async (dir) => {
    for (const [name, body] of Object.entries(shapes)) {
      const t0 = Date.now();
      templateOf(body);
      const file = path.join(dir, `${name}.log`);
      await fs.writeFile(file, `${LEAD}${body}\n`);
      const d = finalizeDigest(await scanLogs([file], { year: 2025 }));
      const ms = Date.now() - t0;
      assert.equal(d.totals.records, 1, name);
      assert.ok(ms < 1000, `${name} took ${ms} ms`);
    }
  });
});

test('a long line is cut while streaming and counted; a 100 MB file without newline fits a 40 MB heap', async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, 'nonl.log');
    const ws = createWriteStream(file);
    ws.write(LEAD);
    const mb = 'x'.repeat(1 << 20);
    for (let i = 0; i < 100; i++) if (!ws.write(mb)) await once(ws, 'drain');
    ws.end();
    await once(ws, 'finish');
    const out = path.join(dir, 'd.json');
    const r = spawnSync(process.execPath, ['--max-old-space-size=40', DIGEST, '--log', file, '--year', '2025', '--out', out]);
    assert.equal(r.status, 0, r.stderr.toString().slice(0, 300));
    const d = JSON.parse(await fs.readFile(out, 'utf8'));
    assert.equal(d.totals.records, 1);
    assert.equal(d.signatures[0].message, '<*>');
    assert.deepEqual(d.warnings.map((w) => [w.type, w.count]), [['line-truncated', 1]]);
    assert.equal(d.logs[0].truncated_lines, 1);
  });
});

test('UTF-16 LE and BE files with a BOM are decoded; UTF-8 BOM still works', async () => {
  const text = `${LEAD}disk failed\r\n${LEAD}disk failed\r\n`;
  const be = Buffer.from(text, 'utf16le');
  be.swap16();
  const variants = {
    le: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
    be: Buffer.concat([Buffer.from([0xfe, 0xff]), be]),
    u8: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]),
  };
  await withTmp(async (dir) => {
    for (const [name, buf] of Object.entries(variants)) {
      const file = path.join(dir, `${name}.log`);
      await fs.writeFile(file, buf);
      const d = finalizeDigest(await scanLogs([file], { year: 2025 }));
      assert.equal(d.signatures.length, 1, name);
      assert.equal(d.signatures[0].count, 2, name);
      assert.equal(d.signatures[0].message, 'disk failed', name);
    }
  });
});

test('an empty directory passed as --log is a clear error', async () => {
  await withTmp(async (dir) => {
    await assert.rejects(scanLogs([dir]), (e) => e instanceof DigestError && /hold no files/.test(e.message));
    const r = spawnSync(process.execPath, [DIGEST, '--log', dir, '--out', path.join(dir, 'o.json')]);
    assert.equal(r.status, 1);
    assert.match(r.stderr.toString(), /hold no files/);
  });
});
