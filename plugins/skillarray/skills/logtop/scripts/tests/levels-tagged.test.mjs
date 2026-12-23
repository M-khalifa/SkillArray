// Levels after a program tag: BSD syslog `sshd[22]: error:` and ISO `app[web.1]: error:` lines are records, the
// syslog <PRI> severity is used when there is no level word, a timed exception line with no level is an ERROR record,
// and a timed line with an error word but no level is counted in error_token_lines unless it has a non-error level.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOfText } from './_helpers.mjs';

const recs = async (lines) => digestOfText(`${lines.join('\n')}\n`, { year: 2026 });
const sigs = (d) => d.signatures.map((s) => [s.level, s.message, s.count]).sort((a, b) => (a[1] < b[1] ? -1 : 1));

test('lower-case level words after a syslog or pid tag start records', async () => {
  const d = await recs([
    'Mar  1 10:00:05 host1 sshd[22]: error: PAM authentication failure',
    'Mar  1 10:00:06 host1 app[33]: error: disk full on pool',
    'Mar  1 10:00:07 host1 cron: warning: cache slow',
    '2026-03-01T10:00:03Z app[web.1]: error: queue full',
    'Mar  1 10:00:08 host1 app[33]: info: tick',
    '2026-03-01T10:00:09Z app[web.1]: info: tick',
    'Mar  1 10:00:10 host1 error: lock lost',
    'Mar  1 10:00:11 host1 warning: cache slow',
    'Mar  1 10:00:12 host1 info: error count normal',
  ]);
  assert.deepEqual(sigs(d), [
    ['ERROR', '<*> authentication failure', 1],
    ['WARN', 'cache slow', 2],
    ['ERROR', 'disk full on pool', 1],
    ['ERROR', 'lock lost', 1],
    ['ERROR', 'queue full', 1],
  ]);
  assert.equal(d.logs[0].error_token_lines, 0);
});

test('syslog <PRI> severity gives the level when the message has none', async () => {
  const d = await recs([
    '<11>Mar  1 10:00:00 host1 app[1]: disk write stalled',
    '<14>Mar  1 10:00:01 host1 app[1]: disk write stalled',
    '<12>Mar  1 10:00:02 host1 app[1]: cache slow',
    '<14>Mar  1 10:00:03 host1 app[1]: error count normal',
    '<14>Mar  1 10:00:04 host1 app[1]: java.lang.IllegalStateException: logged at info',
    '<13>Mar  1 10:00:05 host1 app[1]: error: queue full',
  ]);
  assert.deepEqual(sigs(d), [['WARN', 'cache slow', 1], ['ERROR', 'disk write <*>', 1], ['ERROR', 'queue full', 1]]);
  assert.equal(d.logs[0].error_token_lines, 0);
});

test('a timed exception line without a level is an ERROR record', async () => {
  const d = await recs([
    '2026-03-01T10:00:12Z Exception in thread "main" java.lang.RuntimeException: boom',
    '\tat com.example.App.main(App.java:10)',
    '2026-03-01T10:00:13Z INFO java.lang.IllegalStateException: logged as info',
  ]);
  assert.deepEqual(sigs(d), [['ERROR', 'Exception in thread <*> <*>: <*>', 1]]);
  assert.equal(d.signatures[0].with_stack, 1);
});

test('timed lines with an error word and no level are counted and warned; explicit non-error levels are not', async () => {
  const d = await recs([
    'Mar  1 10:00:04 host1 kernel: [123.456] EXT4-fs error (device sda1): read failed',
    '2026-03-01T10:00:05Z worker reported a failure in stage two',
    '2026-03-01T10:00:07Z INFO done, errors=3 failed=1',
    'Mar  1 10:00:08 host1 app[1]: notice: error budget fine',
    '2026-03-01T10:00:09Z level=info msg="0 errors"',
  ]);
  assert.equal(d.totals.records, 0);
  assert.equal(d.logs[0].error_token_lines, 2);
  const w = d.warnings.find((x) => x.type === 'error-token-unclassified');
  assert.ok(w, JSON.stringify(d.warnings));
  assert.equal(w.count, 2);
});
