import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOfFiles, withDir, iso } from './_helpers.mjs';
import { scanLogs, finalizeDigest, renderMarkdown } from '../digest.mjs';
import { buildZip } from './_zip.mjs';
import { readZipDirectory, openZipEntry } from '../zip.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

const logText = (msg, n = 3) => Array.from({ length: n }, (_, i) => iso(10, i, `ERROR ${msg}`)).join('\n') + '\n';
const warn = (d, type) => d.warnings.filter((w) => w.type === type);

test('stored and deflate entries are both read, each as its own log with an archive id', async () => {
  const zip = buildZip([
    { name: 'a.log', data: logText('disk failed'), method: 8 },
    { name: 'b.log', data: logText('network down', 4), method: 0 },
  ]);
  const d = await digestOfFiles({ 'bundle.dat': zip });
  assert.deepEqual(d.logs.map((l) => [l.id, l.lines, l.archive]), [['L1', 3, 'Z1'], ['L2', 4, 'Z1']]);
  assert.equal(d.totals.records, 7);
  assert.equal(d.signatures.length, 2);
  assert.equal(d.schema, 'logtop-digest/2');
});

test('non-log entries and folders are skipped; other files are counted as not_log', async () => {
  const zip = buildZip([
    { name: 'logs/', data: '' },
    { name: 'a.log', data: logText('disk failed') },
    { name: 'x.jsn', data: '{}' },
    { name: 'y.json', data: '{}' },
    { name: 'z.txt', data: 'hello' },
    { name: 'w.csv', data: 'a,b' },
  ]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.deepEqual(warn(d, 'zip-entries-skipped'), [{ type: 'zip-entries-skipped', archive: 'Z1', not_log: 4, encrypted: 0, unsupported_method: 0, zip64: 0, damaged: 0 }]);
});

test('log names match at any folder depth, in any letter case, as .log, .log.<digits> and .log.gz', async () => {
  const zip = buildZip([
    { name: 'A/B/C/App.LOG', data: logText('one') },
    { name: 'x\\y.log.1', data: logText('two') },
    { name: 'z.log.12', data: logText('three') },
    { name: 'k.logx', data: logText('no') },
    { name: 'log', data: logText('no') },
    { name: 'a.log.old', data: logText('no') },
  ]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 3);
  assert.equal(warn(d, 'zip-entries-skipped')[0].not_log, 3);
});

test('an inner .log.gz is unpacked, stored or deflated', async () => {
  const gz = zlib.gzipSync(logText('inner gz failure', 5));
  const zip = buildZip([
    { name: 'a.log.gz', data: gz, method: 0 },
    { name: 'b.log.gz', data: gz, method: 8 },
  ]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.deepEqual(d.logs.map((l) => l.lines), [5, 5]);
  assert.equal(warn(d, 'read-error').length, 0);
});

test('archives expand in place in --log order; ids continue across archives and plain logs', async () => {
  const z1 = buildZip([1, 2, 3].map((n) => ({ name: `f${n}.log`, data: logText(`first archive ${n}`) })));
  const z2 = buildZip([{ name: 'g.log', data: logText('second archive') }]);
  const d = await digestOfFiles({ 'a.zip': z1, 'b.log': logText('plain log'), 'c.zip': z2 });
  assert.deepEqual(d.logs.map((l) => [l.id, l.archive ?? null]), [['L1', 'Z1'], ['L2', 'Z1'], ['L3', 'Z1'], ['L4', null], ['L5', 'Z2']]);
});

test('entry names never reach the JSON, Markdown, stdout or stderr', async () => {
  await withDir(async (dir) => {
    const name = 'secret-host-name-xyz.log';
    const zip = buildZip([
      { name: `deep/${name}`, data: logText('disk failed') },
      { name: 'secret-host-name-xyz.txt', data: 'x' },
      { name: 'secret-host-name-xyz2.log', data: 'x', flags: 1 },
      { name: 'secret-host-name-xyz3.log', data: 'x', method: 12 },
      { name: 'secret-host-name-xyz4.log', data: 'x', crc: 1 },
    ]);
    const f = path.join(dir, 'bundle.dat');
    await fs.writeFile(f, zip);
    const json = path.join(dir, 'o.json');
    const md = path.join(dir, 'o.md');
    const r = spawnSync(process.execPath, [DIGEST, '--log', f, '--out', json, '--md', md]);
    assert.equal(r.status, 0, r.stderr.toString());
    const all = [r.stdout.toString(), r.stderr.toString(), await fs.readFile(json, 'utf8'), await fs.readFile(md, 'utf8')].join('\n');
    assert.ok(!/secret-host-name|xyz/i.test(all), 'an entry name leaked');
    assert.ok(!all.includes('bundle'), 'the archive file name leaked');
  });
});

test('an encrypted entry (flag bit 0) is skipped and counted', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('ok') }, { name: 'b.log', data: 'zzz', flags: 1 }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'zip-entries-skipped')[0].encrypted, 1);
});

test('an unsupported compression method is skipped and counted', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('ok') }, { name: 'b.log', data: 'zzz', method: 12 }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'zip-entries-skipped')[0].unsupported_method, 1);
});

test('a ZIP64 entry is skipped and counted', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('ok') }, { name: 'b.log', data: 'zzz', csize: 0xffffffff }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'zip-entries-skipped')[0].zip64, 1);
});

test('an entry over a 1000:1 ratio or a stored entry with unequal sizes is damaged, not read', async () => {
  const zip = buildZip([
    { name: 'a.log', data: logText('ok') },
    { name: 'stored.log', data: 'zzz', method: 0, usize: 99 },
    { name: 'ratio.log', data: 'zzz', usize: 2000000, csize: 1000 },
  ]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'zip-entries-skipped')[0].damaged, 2);
});

test('an entry that unpacks beyond its declared size stops with a read-error and keeps what was read', async () => {
  const data = logText('grows', 200);
  const zip = buildZip([{ name: 'a.log', data, usize: 100, csize: undefined }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.deepEqual(warn(d, 'read-error').map((w) => w.code), ['ERR_ZIP_SIZE']);
  assert.ok(d.logs[0].lines > 0 && d.logs[0].lines < 200);
});

test('a CRC mismatch keeps the lines and adds a read-error warning', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('crc failure', 6), crc: 12345 }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs[0].lines, 6);
  assert.deepEqual(warn(d, 'read-error').map((w) => [w.log, w.code]), [['L1', 'ERR_ZIP_CRC']]);
});

test('a truncated deflate entry keeps what was read and adds a read-error warning', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('x', 50), csize: 10 }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'read-error').length, 1);
});

test('an archive with no log still succeeds when another log exists; it alone gives an empty digest and the warning', async () => {
  const none = buildZip([{ name: 'a.json', data: '{}' }]);
  const d = await digestOfFiles({ 'a.zip': none, 'b.log': logText('plain') });
  assert.deepEqual(d.logs.map((l) => [l.id, l.archive ?? null]), [['L1', null]]);
  assert.equal(warn(d, 'zip-entries-skipped')[0].not_log, 1);
  const alone = await digestOfFiles({ 'a.zip': none });
  assert.equal(alone.logs.length, 0);
  assert.equal(warn(alone, 'zip-entries-skipped').length, 1);
});

test('a file with the zip magic but no central directory exits 1 naming the option and position', async () => {
  await withDir(async (dir) => {
    const ok = path.join(dir, 'ok.log');
    const bad = path.join(dir, 'secretbad.zip');
    await fs.writeFile(ok, logText('plain'));
    await fs.writeFile(bad, Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(200, 7)]));
    const r = spawnSync(process.execPath, [DIGEST, '--log', ok, '--log', bad, '--out', path.join(dir, 'o.json')]);
    assert.equal(r.status, 1);
    assert.equal(r.stderr.toString().trim(), 'digest.mjs: the --log file is not a readable zip archive (--log number 2)');
    const broken = buildZip([{ name: 'a.log', data: logText('x') }]);
    broken.writeUInt32LE(0x12345678, broken.length - 22 + 16);
    await fs.writeFile(bad, broken);
    const r2 = spawnSync(process.execPath, [DIGEST, '--log', bad, '--out', path.join(dir, 'o.json')]);
    assert.equal(r2.status, 1);
    assert.match(r2.stderr.toString(), /not a readable zip archive \(--log number 1\)/);
  });
});

test('a corrupt entry header counts as damaged and the other entries are still read', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('first') }, { name: 'b.log', data: logText('second') }]);
  const bad = Buffer.from(zip);
  bad[bad.indexOf(Buffer.from([0x50, 0x4b, 3, 4]), 4) + 2] = 0;
  const d = await digestOfFiles({ 'z.zip': bad });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'zip-entries-skipped')[0].damaged, 1);
});

test('the time budget stops a deflate entry and skips later entries as for plain files', async () => {
  const text = logText('slow', 40000);
  const zip = buildZip([{ name: 'a.log', data: text }, { name: 'b.log', data: logText('later') }]);
  await withDir(async (dir) => {
    const f = path.join(dir, 'z.zip');
    await fs.writeFile(f, zip);
    const d = finalizeDigest(await scanLogs([f], { year: 2025, timeBudgetMs: 0 }));
    assert.equal(warn(d, 'time-budget').length, 1);
    assert.equal(warn(d, 'time-budget')[0].unread_bytes, null);
    assert.deepEqual(warn(d, 'file-skipped').map((w) => [w.log, w.reason]), [['L2', 'time-budget']]);
  });
});

test('a very long line in an entry is cut and counted like in a plain file', async () => {
  const zip = buildZip([{ name: 'a.log', data: `${iso(10, 0, `ERROR ${'x'.repeat(5000)}`)}\n` }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(warn(d, 'line-truncated')[0].count, 1);
});

test('a fault stops the entry at once: an entry far over its declared size is not inflated to the end', async () => {
  const zip = buildZip([{ name: 'a.log', data: Buffer.alloc(64 * 1024 ** 2, 10), usize: 100 }]);
  await withDir(async (dir) => {
    const f = path.join(dir, 'z.zip');
    await fs.writeFile(f, zip);
    const { entries } = await readZipDirectory(f);
    const ctx = {};
    await assert.rejects(async () => { for await (const c of openZipEntry(f, entries[0], ctx)); }, { code: 'ERR_ZIP_SIZE' });
    assert.ok(ctx.zipBytesSeen < 4 * 1024 ** 2, `inflated ${ctx.zipBytesSeen} bytes`);
    const d = finalizeDigest(await scanLogs([f], { year: 2025, timeBudgetMs: 60000 }));
    assert.deepEqual(warn(d, 'read-error').map((w) => w.code), ['ERR_ZIP_SIZE']);
  });
});

test('an end record inside the zip comment is not used', async () => {
  const fake = Buffer.concat([Buffer.from([0x50, 0x4b, 5, 6]), Buffer.alloc(18), Buffer.from('tail')]);
  const zip = buildZip([{ name: 'a.log', data: logText('real') }], { comment: fake });
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
});

test('central-directory entries that share one local header count once; the repeats are damaged', async () => {
  const zip = buildZip([
    { name: 'a.log', data: logText('one'), offset: 0 },
    { name: 'b.log', data: logText('one'), offset: 0 },
    { name: 'c.log', data: logText('one'), offset: 0 },
  ]);
  const d = await digestOfFiles({ 'z.zip': zip });
  assert.equal(d.logs.length, 1);
  assert.equal(warn(d, 'zip-entries-skipped')[0].damaged, 2);
});

test('Markdown renders the skipped entries as one short sentence with counts and no names', async () => {
  const zip = buildZip([{ name: 'a.log', data: logText('ok') }, { name: 'n.txt', data: 'x' }, { name: 'e.log', data: 'x', flags: 1 }]);
  const d = await digestOfFiles({ 'z.zip': zip });
  const md = renderMarkdown(d);
  assert.match(md, /Z1: skipped 2 entries \(1 not a log, 1 encrypted\)/);
});
