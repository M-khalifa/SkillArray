import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digestOfFiles, withDir } from './_helpers.mjs';
import { renderMarkdown, summaryLine } from '../report.mjs';
import { templateOf } from '../template.mjs';
import { parseStructured } from '../formats.mjs';

const DIGEST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'digest.mjs');
const LIMIT_LINE = '{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"api_error":"usage_limit_reached","result":"Limit reached, resets soon","session_id":"abc"}\n';

test('a one-line JSON result with is_error and a 429 status is an ERROR record', async () => {
  const d = await digestOfFiles({ 'stdout.json': LIMIT_LINE });
  assert.equal(d.signatures.length, 1);
  assert.equal(d.signatures[0].level, 'ERROR');
  assert.match(d.signatures[0].message, /Limit reached, resets/);
  assert.equal(d.logs[0].parsed_share, 1);
});

test('is_error alone, and a status of 400 or more alone, each make an ERROR; success results do not', () => {
  const deps = { parseIso: () => null, detectLevel: () => null };
  assert.equal(parseStructured('{"is_error":true,"result":"boom"}', deps).level, 'ERROR');
  assert.equal(parseStructured('{"api_error_status":503,"result":"down"}', deps).level, 'ERROR');
  assert.equal(parseStructured('{"is_error":false,"api_error_status":200,"result":"fine"}', deps), null);
  assert.equal(parseStructured('{"is_error":true,"level":"warn","message":"kept"}', deps).level, 'WARN');
});

test('no patterns but unreadable error-word lines: the headline says the result is unreliable', async () => {
  const d = await digestOfFiles({ 'x.log': 'plain words here\nthis step failed badly\nanother failure line\n' });
  assert.equal(d.signatures.length, 0);
  assert.match(renderMarkdown(d).split('\n')[0], /no error patterns read, result unreliable/);
  assert.match(renderMarkdown(d), /\*\*Warning:\*\* 2 lines with an error word could not be read as records, so this result is unreliable/);
  assert.match(summaryLine(d, true), /unreliable/);
});

test('no patterns and nothing unreadable keeps the plain headline', async () => {
  const d = await digestOfFiles({ 'x.log': 'all good\nstill good\n' });
  assert.equal(renderMarkdown(d).split('\n')[0], '# Logtop: no error patterns, 0 records, 1 log');
  assert.doesNotMatch(summaryLine(d, true), /unreliable/);
});

function failLog(failures) {
  return [
    'fatal: not a git repository (or any of the parent directories)',
    'ok 1 - negative case',
    `# tests 1`,
    `# fail ${failures}`,
    '',
  ].join('\n');
}

test('text from a passing test log ranks below a real failure of the same severity', async () => {
  // count 2, so count order alone would put the passing one first
  const real = ['fatal: blind audit sent nothing', 'fatal: blind audit sent nothing', '# tests 3', '# fail 2', ''].join('\n');
  const d = await digestOfFiles({ 'a-pass.log': failLog(0), 'b-real.log': real });
  assert.equal(d.signatures[0].passing_tests_only, undefined);
  assert.equal(d.signatures[1].passing_tests_only, true);
  assert.match(d.signatures[1].rank_reason, /from passing test logs only \(ranked lower\)/);
  assert.ok(d.warnings.some((w) => w.type === 'passing-tests-demoted' && w.signatures === 1));
  assert.match(renderMarkdown(d), /ranked below other patterns of the same severity/);
});

test('mixed CI and deployment input: a passing summary never ranks ERROR or FATAL below WARN', async () => {
  const combined = [
    '2025-03-10 10:00:00 ERROR database connection refused during deploy',
    '2025-03-10 10:00:01 FATAL service failed to start',
    '# tests 3',
    '# fail 0',
    '',
  ].join('\n');
  const d = await digestOfFiles({ 'ci-deploy.log': combined, 'app.log': '2025-03-10 10:00:02 WARN cache is slow\n' });
  assert.deepEqual(d.signatures.map((s) => s.level), ['FATAL', 'ERROR', 'WARN']);
});

test('a pattern also seen in a failing log is not demoted, and a log with no summary is not passing', async () => {
  const d = await digestOfFiles({ 'a.log': failLog(0), 'b.log': failLog(3), 'c.log': 'no summary here\n' });
  assert.equal(d.signatures.find((s) => s.level === 'FATAL').passing_tests_only, undefined);
  const e = await digestOfFiles({ 'c.log': 'fatal: not a git repository\n' });
  assert.equal(e.signatures[0].passing_tests_only, undefined);
});

test('a path segment that looks like a secret word keeps the words after the path', () => {
  const t = templateOf('failed to load skill C:\\Users\\jdoe\\.codex\\sessions\\PR-Create\\SKILL.md: missing YAML frontmatter');
  assert.equal(t.text, 'failed to load <*> missing YAML <*>');
  assert.equal(t.cut, false);
  assert.equal(templateOf('read /var/run/token value hello').text, 'read <*> value <*>');
});

test('a secret word used as a key is still cut, also inside a URL-like token', () => {
  assert.equal(templateOf('open /a/b?session=abc more words').cut, true);
  assert.equal(templateOf('token=abc more words').cut, true);
  assert.equal(templateOf('Authorization:Bearer/abc123 more words').cut, true);
  assert.equal(templateOf('using token abc more words').cut, true);
});

test('--log takes a folder (subfolders too) and --log-list a list file', async () => {
  await withDir(async (dir) => {
    await fs.mkdir(path.join(dir, 'logs', 'sub'), { recursive: true });
    await fs.writeFile(path.join(dir, 'logs', 'one.json'), LIMIT_LINE);
    await fs.writeFile(path.join(dir, 'logs', 'sub', 'two.log'), 'ERROR disk full\n');
    await fs.writeFile(path.join(dir, 'other.log'), 'ERROR other thing broke\n');
    await fs.writeFile(path.join(dir, 'list.txt'), `# comment\n\n${path.join(dir, 'logs')}\n${path.join(dir, 'other.log')}\n`);
    const out = path.join(dir, 'd.json');
    execFileSync(process.execPath, [DIGEST, '--log-list', path.join(dir, 'list.txt'), '--out', out]);
    const d = JSON.parse(await fs.readFile(out, 'utf8'));
    assert.equal(d.logs.length, 3);
    assert.equal(d.signatures.length, 3);
    const out2 = path.join(dir, 'd2.json');
    execFileSync(process.execPath, [DIGEST, '--log', path.join(dir, 'logs'), '--out', out2]);
    assert.equal(JSON.parse(await fs.readFile(out2, 'utf8')).logs.length, 2);
    await fs.mkdir(path.join(dir, 'empty'));
    assert.throws(() => execFileSync(process.execPath, [DIGEST, '--log', path.join(dir, 'empty'), '--out', out2], { stdio: 'pipe' }), /hold no files/);
    assert.throws(() => execFileSync(process.execPath, [DIGEST, '--log-list', path.join(dir, 'nope.txt'), '--out', out2], { stdio: 'pipe' }), /--log-list file/);
  });
});

test('a --log-list file saved with a UTF-8 BOM reads its first path', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'a.log'), 'ERROR disk full\n');
    await fs.writeFile(path.join(dir, 'list.txt'), `${String.fromCharCode(0xfeff)}${path.join(dir, 'a.log')}\r\n`);
    const out = path.join(dir, 'd.json');
    execFileSync(process.execPath, [DIGEST, '--log-list', path.join(dir, 'list.txt'), '--out', out], { stdio: 'pipe' });
    assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).logs.length, 1);
  });
});
