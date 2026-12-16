// Coverage reconciles: every physical line is in exactly one coverage class, records split by level and by time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOfFiles } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIRS = [path.join(HERE, '..', 'fixtures'), path.join(HERE, 'fixtures', 'round4'), path.join(HERE, 'fixtures', 'round5')];

function checkIdentities(d) {
  for (const l of d.logs) {
    const c = l.coverage;
    const sum = c.blank_lines + c.record_start_lines + c.continuation_lines + c.structured_lines + c.other_timed_lines + c.secret_value_lines + c.unparsed_lines;
    assert.equal(sum, l.lines, `${l.id}: ${JSON.stringify(c)} vs ${l.lines} lines`);
    assert.equal(l.parsed_lines + l.unparsed_lines + c.blank_lines, l.lines, l.id);
    assert.ok(l.records <= c.record_start_lines + c.structured_lines, l.id);
    assert.ok(l.no_timestamp_records <= l.records, l.id);
    assert.ok(l.error_token_lines <= l.unparsed_lines + c.other_timed_lines, l.id);
  }
  const byLevel = Object.values(d.totals.occurrences_by_level).reduce((a, b) => a + b, 0);
  assert.equal(byLevel, d.totals.records);
  assert.equal(d.logs.reduce((n, l) => n + l.records, 0), d.totals.records);
  const kept = d.signatures.reduce((n, s) => n + s.count, 0);
  assert.equal(kept + d.truncation.dropped_occurrences, d.totals.records);
  for (const s of d.signatures) assert.ok(s.no_timestamp_count <= s.count);
}

test('coverage identities hold on every shipped fixture and on a mixed log', async () => {
  const files = {};
  for (const dir of FIXTURE_DIRS) {
    const names = await fs.readdir(dir).catch(() => []);
    for (const name of names) if (name.endsWith('.log')) files[name] = await fs.readFile(path.join(dir, name));
  }
  assert.ok(Object.keys(files).length >= 10, Object.keys(files).join(' '));
  files['mixed.log'] = [
    '2026-03-01T10:00:00Z INFO start', '', 'garbage line', 'ERROR untimed failure', '2026-03-01T10:00:01Z ERROR login failed password=',
    'hunter2', '{"level":"error","msg":"json failed","time":"2026-03-01T10:00:02Z"}', 'level=error msg=bad',
    '2026-03-01T10:00:03Z ERROR boom', 'Traceback (most recent call last):', '  File "/a/x.py", line 1, in f', 'ValueError: bad',
    'connection reset, ERROR code 104', '2026-02-30T10:00:00Z ERROR impossible date', '',
  ].join('\n');
  for (const [name, text] of Object.entries(files)) {
    const d = await digestOfFiles({ [name]: text }, { year: 2025 });
    checkIdentities(d);
  }
  checkIdentities(await digestOfFiles(files, { year: 2025 }));
});

test('coverage identities hold when the signature cap drops records', async () => {
  const lines = [];
  const kinds = ['disk', 'queue', 'cache', 'index', 'socket', 'buffer', 'thread', 'lock', 'pool', 'stream'];
  for (let i = 0; i < 30; i++) lines.push(`2026-03-01T10:00:${String(i).padStart(2, '0')}Z ERROR ${kinds[i % kinds.length]} failed`);
  const d = await digestOfFiles({ 'c.log': `${lines.join('\n')}\n` }, { maxSignatures: 3 });
  assert.ok(d.truncation.dropped_occurrences > 0);
  checkIdentities(d);
});

test('mostly-placeholder templates are counted and warned about', async () => {
  const lines = [];
  for (let i = 0; i < 12; i++) lines.push(`2026-03-01T10:00:${String(i).padStart(2, '0')}Z ERROR xq${i}z ${i}`);
  const d = await digestOfFiles({ 'p.log': `${lines.join('\n')}\n` });
  assert.equal(d.privacy.suppressed.no_word_templates, 12);
  assert.ok(d.warnings.some((w) => w.type === 'templates-without-words' && w.records === 12 && w.of_records === 12));
});
