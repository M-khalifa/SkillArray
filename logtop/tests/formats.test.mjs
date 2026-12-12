import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { digestOfText, digestOfFiles } from './_helpers.mjs';

const one = (d) => {
  assert.equal(d.signatures.length, 1, JSON.stringify(d.signatures.map((s) => s.message)));
  return d.signatures[0];
};

test('JSON lines: level, message, host, time and stack frames', async () => {
  const text = [
    '{"time":"2025-03-10T10:00:00Z","level":"error","msg":"payment failed for order 77","host":"web1","stack":"Error: boom\\n    at pay (/srv/app/pay.js:10:5)"}',
    '{"time":"2025-03-10T10:00:01Z","level":"info","msg":"ok","host":"web1"}',
    '{"time":"2025-03-10T10:05:00Z","level":"error","msg":"payment failed for order 91","host":"web2","stack":"Error: boom\\n    at pay (/srv/app/pay.js:10:5)"}',
  ].join('\n');
  const s = one(await digestOfText(`${text}\n`));
  assert.equal(s.level, 'ERROR');
  assert.equal(s.count, 2);
  assert.match(s.message, /^payment failed for order <n>/);
  assert.equal(s.first_seen, '2025-03-10T10:00:00.000Z');
  assert.equal(s.hosts_hit, 2);
  assert.deepEqual(s.frames.map((f) => [f.file, f.line]), [['/srv/app/pay.js', 10]]);
});

test('JSON lines: numeric levels and epoch timestamps', async () => {
  const text = [
    '{"level":60,"time":1741600000000,"msg":"fatal thing","hostname":"h1"}',
    '{"level":50,"time":1741600001,"msg":"error thing"}',
    '{"level":40,"time":1741600002000,"msg":"warn thing"}',
    '{"level":30,"time":1741600003000,"msg":"info thing"}',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.deepEqual(d.signatures.map((s) => s.level), ['FATAL', 'ERROR', 'WARN']);
  assert.equal(d.signatures[0].first_seen, '2025-03-10T09:46:40.000Z');
  assert.equal(d.signatures[1].first_seen, '2025-03-10T09:46:41.000Z');
});

test('JSON lines longer than 2000 characters still parse', async () => {
  const msg = 'x'.repeat(5000);
  const s = one(await digestOfText(`{"time":"2025-03-10T10:00:00Z","level":"error","msg":"big failure","detail":"${msg}"}\n`));
  assert.equal(s.message, 'big failure');
});

test('key=value lines', async () => {
  const text = 'time=2025-03-10T10:00:00Z level=error msg="db down for 12 s" host=web2 service=orders\ntime=2025-03-10T10:00:05Z level=info msg=fine host=web2\n';
  const s = one(await digestOfText(text));
  assert.equal(s.level, 'ERROR');
  assert.equal(s.message, 'db down for <n> s');
  assert.equal(s.hosts_hit, 1);
  assert.equal(s.first_seen, '2025-03-10T10:00:00.000Z');
});

test('Apache/Nginx access log: only 5xx are errors, query string dropped', async () => {
  const text = [
    '192.0.2.1 - - [10/Mar/2025:10:00:00 +0000] "GET /api/orders?id=77 HTTP/1.1" 500 123 "-" "curl/8"',
    '192.0.2.2 - - [10/Mar/2025:10:00:01 +0000] "GET /api/orders?id=78 HTTP/1.1" 500 123',
    '192.0.2.3 - - [10/Mar/2025:10:00:02 +0000] "GET /api/orders HTTP/1.1" 200 5',
    '192.0.2.3 - - [10/Mar/2025:10:00:03 +0000] "GET /missing HTTP/1.1" 404 5',
  ].join('\n');
  const s = one(await digestOfText(`${text}\n`));
  assert.equal(s.level, 'ERROR');
  assert.equal(s.count, 2);
  assert.equal(s.message, 'HTTP <n> GET /api/orders');
  assert.equal(s.first_seen, '2025-03-10T10:00:00.000Z');
});

test('Nginx and Apache error logs', async () => {
  const text = [
    '2025/03/10 10:00:00 [error] 29#29: *1 upstream timed out (110: Connection timed out)',
    '[Mon Mar 10 10:01:00.123456 2025] [core:error] [pid 1:tid 2] AH00126: Invalid URI in request',
    '[Mon Mar 10 10:01:30.000000 2025] [mpm_event:notice] [pid 1] AH00489: configured',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.equal(d.signatures.length, 2);
  assert.deepEqual(d.signatures.map((s) => s.level), ['ERROR', 'ERROR']);
  assert.deepEqual(d.signatures.map((s) => s.first_seen).sort(), ['2025-03-10T10:00:00.000Z', '2025-03-10T10:01:00.123Z']);
});

test('RFC 5424 syslog: severity from PRI, host from the header', async () => {
  const text = [
    '<11>1 2025-03-10T10:00:00.003Z web1.example.com app 1234 ID47 - disk failure on sda',
    '<14>1 2025-03-10T10:00:01Z web1.example.com app 1234 ID48 - all fine',
    '<12>1 2025-03-10T10:00:02+02:00 web2.example.com app 99 - [meta k="v"] slow response',
  ].join('\n');
  const d = await digestOfText(`${text}\n`);
  assert.deepEqual(d.signatures.map((s) => s.level).sort(), ['ERROR', 'WARN']);
  const err = d.signatures.find((s) => s.level === 'ERROR');
  assert.equal(err.first_seen, '2025-03-10T10:00:00.003Z');
  assert.equal(err.hosts_hit, 1);
  assert.equal(d.signatures.find((s) => s.level === 'WARN').first_seen, '2025-03-10T08:00:02.000Z');
});

test('.gz files are read like plain ones (by content, not by name)', async () => {
  const plain = '2025-03-10 10:00:00 ERROR gz thing 1\n2025-03-10 10:00:01 ERROR gz thing 2\n';
  const gz = zlib.gzipSync(Buffer.from(plain));
  const a = await digestOfFiles({ 'a.log.gz': gz });
  const b = await digestOfFiles({ 'renamed.log': gz });
  assert.equal(one(a).count, 2);
  assert.equal(one(b).count, 2);
  assert.equal(a.logs[0].lines, 2);
});

test('a truncated .gz keeps what was read and warns', async () => {
  const big = Array.from({ length: 4000 }, (_, i) => `2025-03-10 10:00:00 ERROR cut thing ${i}`).join('\n');
  const gz = zlib.gzipSync(Buffer.from(big));
  const d = await digestOfFiles({ 'cut.log.gz': gz.subarray(0, Math.floor(gz.length * 0.6)) });
  assert.ok(d.warnings.some((w) => w.type === 'read-error'), JSON.stringify(d.warnings));
});

test('UTF-8 BOM and UTF-16 with BOM', async () => {
  const text = '2025-03-10 10:00:00 ERROR bom thing\n';
  const u8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
  const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  assert.equal(one(await digestOfFiles({ 'a.log': u8 })).first_seen, '2025-03-10T10:00:00.000Z');
  assert.equal(one(await digestOfFiles({ 'b.log': u16 })).first_seen, '2025-03-10T10:00:00.000Z');
});

test('parsed share: counts lines with a time, structure or a record continuation', async () => {
  const lines = [];
  for (let i = 0; i < 18; i++) lines.push(`2025-03-10 10:00:${String(i).padStart(2, '0')} INFO ok ${i}`);
  lines.push('garbage line one', 'garbage line two');
  const d = await digestOfText(`${lines.join('\n')}\n`);
  const l = d.logs[0];
  assert.equal(l.parsed_lines, 18);
  assert.equal(l.unparsed_lines, 2);
  assert.equal(l.parsed_share, 0.9);
  assert.equal(l.parsed_share_ok, false);
  assert.deepEqual(l.unparsed_samples, ['garbage line one', 'garbage line two']);
  assert.ok(d.warnings.some((w) => w.type === 'low-parsed-share'));
});

test('parsed share: stack frames and blank lines do not count against the log', async () => {
  const text = '2025-03-10 10:00:00 ERROR boom\nTraceback (most recent call last):\n  File "/a/b.py", line 3, in f\nValueError: bad\n\n2025-03-10 10:00:05 INFO ok\n';
  const l = (await digestOfText(text)).logs[0];
  assert.equal(l.unparsed_lines, 0);
  assert.equal(l.parsed_share, 1);
  assert.equal(l.parsed_share_ok, true);
});

test('plain lines with level=3 or a JSON object without log fields are not swallowed by the structured readers', async () => {
  const text = '2025-03-10 10:00:00 ERROR failed level=3 x=1 y=2\n{"a":1,"b":2}\n';
  const d = await digestOfText(text);
  const s = one(d);
  assert.equal(s.level, 'ERROR');
  assert.equal(d.logs[0].unparsed_lines, 1);
});
