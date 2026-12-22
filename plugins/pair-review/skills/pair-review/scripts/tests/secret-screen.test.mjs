import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { formatScreen, screenClean, screenFolder, screenProblem, screenText, SecretScreenError } from '../secret-screen.mjs';

const rules = (text) => screenText(text).map((h) => h.rule);
// Patterns are assembled so this file holds no literal credential.
const KEY = ['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('');
const AWS = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const GH = ['ghp_', 'a'.repeat(36)].join('');

test('each credential kind is found, with its line number and no matched text', () => {
  const text = [
    'step 1: copy the volume',
    KEY,
    `aws id ${AWS}`,
    `token ${GH}`,
    'url mysql://admin:hunter22pw@db01.example.net/app',
    'Server=db01;Database=app;User Id=sa;Password=Tr0ub4dor&3;',
    'password: correct-horse-battery',
    'api_key = "abcd1234efgh5678"',
    'Authorization: Bearer abcdefghijklmnopqrstuvwx',
    'jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.SflKxwRJSMeKKF2QT4fw',
    'sk-abcdefghijklmnopqrstuvwxyz0123',
  ].join('\n');
  const hits = screenText(text);
  assert.deepEqual(hits.map((h) => h.line), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(hits.map((h) => h.rule), ['private-key', 'aws-access-key-id', 'github-token', 'url-with-credentials', 'connection-string-secret', 'secret-assignment', 'secret-assignment', 'bearer-token', 'jwt', 'api-key-token']);
  for (const h of hits) assert.deepEqual(Object.keys(h).sort(), ['line', 'rule']);
});

test('placeholders, numbers and ordinary prose are not hits', () => {
  const clean = [
    'password: <your password>',
    'password = ${DB_PASSWORD}',
    'token: {{ vault.token }}',
    'secret: ********',
    'password: REDACTED',
    'api_key: changeme',
    'token limit: 100000',
    'Step 4: reset the password for the service account',
    'the token expires after 24 h',
    'url https://example.net/path',
    'host db01 user admin',
  ].join('\n');
  assert.deepEqual(screenText(clean), []);
});

test('token-count field names are not secrets, a real token assignment still is', () => {
  const counts = ['{ input_tokens: u.input_tokens ?? null }', 'cache_read_input_tokens: usage.cache_read_input_tokens', 'const total = { outputTokens: result.outputTokens }', 'max_tokens = limitsPerRequest'].join('\n');
  assert.deepEqual(screenText(counts), []);
  assert.deepEqual(screenText('auth_tokens: abcdef0123456789abcdef').map((h) => h.rule), ['secret-assignment']);
  assert.deepEqual(screenText('token: abcdef0123456789abcdef').map((h) => h.rule), ['secret-assignment']);
});

test('a code expression quoted as the value is not a credential, a real secret next to it still is', () => {
  const code = [
    'qualify-command.mjs:144-151: allPass = ISOLATION_TESTS.every((id) => record.tests[id] === \'pass\'); ... if (!verdict.ok || !allPass)',
    'token = getToken();',
    'password = process.env.DB_PASSWORD',
    'apiKey: config.apiKey',
  ].join('\n');
  assert.deepEqual(screenText(code), []);
  for (const line of ['password = hunter2secret', 'api_key: sk_live_abcdef123456', 'token=abc.def.ghi123456', 'client_secret = "p.ssw0rd!x"', 'DB_PASSWORD=Sup3r.Secret', 'password = Pa(ss)word1', 'token: x9(abc)def']) {
    assert.deepEqual(rules(line), ['secret-assignment'], line);
  }
});

test('screenFolder scans every file, reports file:line, and the format never repeats the secret', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-screen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'plan'));
  await fs.mkdir(path.join(dir, 'evidence', 'deep'), { recursive: true });
  await fs.writeFile(path.join(dir, 'plan', 'plan.md'), 'step 1\nstep 2\n');
  await fs.writeFile(path.join(dir, 'evidence', 'deep', 'cfg.txt'), 'a\nb\npassword: Sup3rSecretValue\n');
  const result = await screenFolder(dir);
  assert.equal(result.files, 2);
  assert.deepEqual(result.hits, [{ file: 'evidence/deep/cfg.txt', line: 3, rule: 'secret-assignment' }]);
  assert.equal(screenClean(result), false);
  const text = formatScreen(result);
  assert.match(text, /^evidence\/deep\/cfg\.txt:3 secret-assignment/);
  assert.ok(!text.includes('Sup3rSecretValue'));
  assert.match(text, /sanitized copy/);
});

test('a clean folder formats to nothing; a missing folder is an error; a binary file is scanned as bytes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-screen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'a.bin'), Buffer.from([0, 1, 2, 255, 254]));
  const result = await screenFolder(dir);
  assert.equal(screenClean(result), true);
  assert.equal(formatScreen(result), '');
  await assert.rejects(() => screenFolder(path.join(dir, 'nope')), SecretScreenError);
  await fs.writeFile(path.join(dir, 'b.bin'), Buffer.concat([Buffer.from([0, 0]), Buffer.from(`\npassword=Xy12345678secret;\n`)]));
  assert.equal((await screenFolder(dir)).hits.length, 1);
});

test('a link is reported as not scanned and stops the run', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-screen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'real.txt'), 'x\n');
  try {
    await fs.symlink(path.join(dir, 'real.txt'), path.join(dir, 'link.txt'));
  } catch {
    return;
  }
  const result = await screenFolder(dir);
  assert.equal(screenClean(result), false);
  assert.equal(result.skipped[0].file, 'link.txt');
  assert.match(formatScreen(result), /link\.txt not a regular file/);
});

test('redactText removes a whole private key block, and everything after an unterminated one', async () => {
  const { redactText } = await import('../secret-screen.mjs');
  const END = ['-----END RSA ', 'PRIVATE KEY-----'].join('');
  const mark = (rule) => `<${rule}>`;
  assert.equal(redactText(`a\n${KEY}\nBODY1\nBODY2\n${END}\nz`, mark), 'a\n<private-key>\n<private-key>\n<private-key>\n<private-key>\nz');
  assert.equal(redactText(`a\r\n${KEY}\r\nBODY1\r\nBODY2`, mark), 'a\n<private-key>\n<private-key>\n<private-key>');
  assert.equal(redactText(`${KEY}BODY1${END}\nz`, mark), '<private-key>\nz');
  assert.equal(redactText(`${KEY}\nBODY1\n${END}${KEY}\nBODY2\n${END}\nz`, mark).split('\n').at(-1), 'z');
  assert.doesNotMatch(redactText(`${KEY}\nBODY1\n${END}${KEY}\nBODY2\n${END}\nz`, mark), /BODY/);
  assert.equal(redactText('plain\r\ntext', mark), 'plain\r\ntext');
});

test('a cleared first match does not clear the line: every match of a rule is checked', () => {
  const pw = ['DB_PASS', 'WORD'].join('');
  assert.deepEqual(rules(`API_KEY=\${API_KEY} ${pw}=FakeValue123`), ['secret-assignment']);
  assert.deepEqual(rules(`{"password":"changeme","client_secret":"${'FakeValue123'}"}`), ['secret-assignment']);
  assert.deepEqual(screenText(`API_KEY=\${API_KEY} ${pw}=<redacted>`), []);
  assert.deepEqual(screenText('{"password":"changeme","client_secret":"<redacted>"}'), []);
});

test('screenFolder reads UTF-16 with or without a BOM and UTF-8; binary with NULs stays clean', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-screen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const text = `header\r\npassword=${'FakeValue123'}\r\n`;
  const le = Buffer.from(text, 'utf16le');
  await fs.writeFile(path.join(dir, 'a-le.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), le]));
  await fs.writeFile(path.join(dir, 'b-be.txt'), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]));
  await fs.writeFile(path.join(dir, 'c-nobom.txt'), le);
  await fs.writeFile(path.join(dir, 'd-utf8.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
  await fs.writeFile(path.join(dir, 'e.bin'), Buffer.from([0, 1, 0, 2, 10, 0, 255]));
  await fs.writeFile(path.join(dir, 'f.bin'), Buffer.from([0xfe, 0xff, 0]));
  const result = await screenFolder(dir);
  assert.deepEqual(result.hits, ['a-le.txt', 'b-be.txt', 'c-nobom.txt', 'd-utf8.txt'].map((file) => ({ file, line: 2, rule: 'secret-assignment' })));
  assert.deepEqual(result.skipped, []);
  assert.equal(result.files, 6);
});

test('single-byte text appended to a UTF-16 BOM file is still screened', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-screen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'mixed.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('note=hello\r\n', 'utf16le'), Buffer.from(`password=${'FakeValue123'}\r\n`)]));
  assert.deepEqual((await screenFolder(dir)).hits, [{ file: 'mixed.txt', line: 2, rule: 'secret-assignment' }]);
});

test('UTF-16 characters holding a 0x0A byte do not shift lines or hide a secret', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-screen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const text = (value) => `note 上 here\nplain line\npassword = "${value}"\nend\n`;
  const le = Buffer.from(text(['Xq9vR2m', 'Lp7Tz'].join('')), 'utf16le');
  await fs.writeFile(path.join(dir, 'a-le-bom.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), le]));
  await fs.writeFile(path.join(dir, 'b-be-bom.txt'), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]));
  await fs.writeFile(path.join(dir, 'c-le.txt'), le);
  await fs.writeFile(path.join(dir, 'd-be.txt'), Buffer.from(le).swap16());
  await fs.writeFile(path.join(dir, 'e-le-value.txt'), Buffer.from(text(['Xq9上vR2m', 'Lp7Tz'].join('')), 'utf16le'));
  const files = ['a-le-bom.txt', 'b-be-bom.txt', 'c-le.txt', 'd-be.txt', 'e-le-value.txt'];
  assert.deepEqual((await screenFolder(dir)).hits, files.map((file) => ({ file, line: 3, rule: 'secret-assignment' })));
});

test('rule ids stay stable for the report', () => {
  assert.deepEqual(rules(KEY), ['private-key']);
});

test('screenProblem names the rule and line of a text about to be sent, never the matched text; a clean text gives null', () => {
  assert.equal(screenProblem('# Brief\nnothing here\n', 'the brief'), null);
  const problem = screenProblem(`# Brief\ntoken: ${'abcdef0123456789abcdef'}\n`, 'the brief for seat A');
  assert.match(problem, /^the secret screen stopped the brief for seat A: secret-assignment at line 2/);
  assert.doesNotMatch(problem, /abcdef0123456789/);
});
