import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDigest, renderMarkdown, summaryLine } from '../digest.mjs';
import { withDir, iso } from './_helpers.mjs';
import { buildZip } from './_zip.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

const lines = (...l) => `${l.join('\n')}\n`;

async function cli(dir, logs, extra = []) {
  const out = path.join(dir, 'o.json');
  const md = path.join(dir, 'o.md');
  const r = spawnSync(process.execPath, [DIGEST, ...logs.flatMap((l) => ['--log', l]), '--out', out, '--md', md, '--year', '2025', ...extra], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { json: await fs.readFile(out, 'utf8'), md: await fs.readFile(md, 'utf8'), stdout: r.stdout, stderr: r.stderr };
}

const headings = (md) => md.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.replace(/^## (S\d+).*/, '$1'));
const tableRows = (md) => md.split('\n').filter((l) => /^\| S\d+ /.test(l)).map((l) => l.split('|')[1].trim());

async function zipFixture(dir) {
  const a = lines(iso(5, 7, 'CRITICAL duplicated record in table 7', 1), ...Array.from({ length: 5 }, (_, i) => iso(5, 7, `CRITICAL duplicated record in table ${i}`, 1)));
  const b = lines(iso(6, 0, 'ERROR connection refused by upstream', 5), 'WARN no time here at all');
  const c = lines(iso(7, 0, 'INFO all fine'));
  const zip = buildZip([
    { name: 'secretname-a.log', data: a }, { name: 'secretname-b.log', data: b }, { name: 'secretname-c.log', data: c }, { name: 'notes.txt', data: 'x' },
  ]);
  const p = path.join(dir, 'secretbundle.zip');
  await fs.writeFile(p, zip);
  return p;
}

test('logs table: the parsed share column is called Parsed, not Read', async () => {
  await withDir(async (dir) => {
    const p = await zipFixture(dir);
    const { md } = await cli(dir, [p]);
    assert.ok(md.includes('| Log | From | Lines | Parsed | Error records |'), md);
    assert.ok(!md.includes('| Lines | Read |'), md);
  });
});

test('multi-log zip: headline, worst line, table order, one section per part, limits hold every warning code, no file names', async () => {
  await withDir(async (dir) => {
    const p = await zipFixture(dir);
    const r = await cli(dir, [p]);
    const d = JSON.parse(r.json);
    const md = r.md;
    assert.equal(md.split('\n')[0], `# Logtop: ${d.totals.signatures} error patterns, ${d.totals.records} records, ${d.logs.length} logs`);
    const worst = d.signatures[0];
    assert.match(md, new RegExp(`^\\*\\*Worst:\\*\\* ${worst.level} \`duplicated record in table <\\*>\`: 6 times`, 'm'));
    assert.deepEqual(tableRows(md), d.signatures.map((s) => s.id));
    assert.deepEqual(headings(md).filter((h) => /^S\d+$/.test(h)), d.signatures.map((s) => s.id));
    for (const h of ['Logs read', 'Limits of this report']) assert.equal(md.split('\n').filter((l) => l === `## ${h}`).length, 1, h);
    const limits = md.slice(md.indexOf('## Limits of this report'));
    assert.ok(d.warnings.length > 0);
    for (const w of d.warnings) assert.ok(limits.includes(`\`${w.type}\``), `${w.type} missing from Limits`);
    assert.match(limits, /Privacy: no log lines or values/);
    assert.match(md, /no time on the line/);
    const all = `${md}\n${r.stdout}\n${r.stderr}`;
    for (const name of ['secretname', 'secretbundle', 'notes.txt', dir]) assert.equal(all.includes(name), false, name);
    assert.match(r.stdout, /^Logtop: 3 patterns, 8 records; worst CRITICAL 'duplicated record in table <\*>' x6 in L1\./);
    assert.equal(r.stdout.split('\n').filter(Boolean).length, 1);
  });
});

test('JSON bytes are the ones buildDigest gives, and rendering does not change the digest', async () => {
  await withDir(async (dir) => {
    const p = await zipFixture(dir);
    const r = await cli(dir, [p]);
    const d = await buildDigest([p], { year: 2025 });
    assert.equal(r.json, `${JSON.stringify(d, null, 2)}\n`);
    const before = JSON.stringify(d);
    renderMarkdown(d);
    summaryLine(d, true);
    assert.equal(JSON.stringify(d), before);
  });
});

test('a single record shows its one time, singular words and no range', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'one.log');
    await fs.writeFile(f, lines(iso(10, 0, 'ERROR charge failed', 5)));
    const r = await cli(dir, [f]);
    const md = r.md;
    assert.equal(md.split('\n')[0], '# Logtop: 1 error pattern, 1 record, 1 log');
    assert.match(md, /^\*\*Worst:\*\* ERROR `charge failed`: 1 time \(2025-03-10 10:00:05 UTC\), log L1\.$/m);
    assert.match(md, /^- 1 record at 2025-03-10 10:00:05\.000 UTC, log L1\.$/m);
    assert.ok(!/ to |within/.test(md.split('## Logs read')[0].split('\n').filter((l) => l.startsWith('|')).join('\n')), md);
    assert.match(r.stdout, /^Logtop: 1 pattern, 1 record; worst ERROR 'charge failed' x1 in L1\./);
  });
});

test('a pattern with no time says so in the table, the worst line and the detail', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'untimed.log');
    await fs.writeFile(f, 'ERROR disk is full\n');
    const { md } = await cli(dir, [f]);
    assert.match(md, /^\*\*Worst:\*\* ERROR `disk is full`: 1 time, no time on the line, log L1\.$/m);
    assert.match(md, /^\| S001 \| ERROR \| 1 \| no time on the line \| L1 \| `disk is full` \|$/m);
    assert.ok(!/undefined|NaN|null/.test(md), md);
  });
});

test('thousands separators, durations in human units, plural counts', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'big.log');
    const rows = [];
    for (let i = 0; i < 1500; i++) rows.push(iso(10, Math.floor(i / 60) % 60, 'ERROR queue is full', i % 60));
    rows.push(iso(12, 0, 'WARN slow disk'));
    await fs.writeFile(f, lines(...rows));
    const { md } = await cli(dir, [f]);
    assert.match(md, /1,500/);
    assert.match(md, /queue is full`: 1,500 times/);
    assert.match(md, /\(\d+(\.\d)? (s|min|h)\b/);
  });
});

test('baseline: per-pattern change and the gone list, in plain words', async () => {
  await withDir(async (dir) => {
    const a = path.join(dir, 'a.log');
    const b = path.join(dir, 'b.log');
    await fs.writeFile(a, lines(iso(1, 0, 'ERROR old disk failure'), iso(1, 5, 'ERROR cache miss flood'), iso(2, 0, 'INFO end')));
    await fs.writeFile(b, lines(iso(1, 0, 'ERROR cache miss flood'), iso(1, 5, 'ERROR new disk failure'), iso(2, 0, 'INFO end')));
    const base = path.join(dir, 'base.json');
    await fs.writeFile(base, JSON.stringify(await buildDigest([a], { year: 2025 })));
    const d = await buildDigest([b], { year: 2025, baseline: base });
    const md = renderMarkdown(d);
    assert.match(md, /^- Changes since baseline: new, not in the baseline run$/m);
    assert.match(md, /^- Changes since baseline: unchanged \(was 1, now 1\)$/m);
    assert.match(md, /^\*\*New since baseline:\*\* S\d+/m);
    assert.match(md, /^## Baseline: 1 new, 0 rising, 0 falling, 1 gone$/m);
    assert.match(md, /^- Gone: ERROR `old disk failure` \(was 1\)$/m);
  });
});

test('repo: possible commits with the time-match caveat; no file names or subjects', async () => {
  await withDir(async (dir) => {
    const repo = path.join(dir, 'repo');
    await fs.mkdir(repo, { recursive: true });
    const git = (...args) => {
      const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: '2025-03-10T09:30:00Z', GIT_COMMITTER_DATE: '2025-03-10T09:30:00Z' } });
      assert.equal(r.status, 0, r.stderr);
    };
    git('init', '-q', '-b', 'main');
    await fs.writeFile(path.join(repo, 'secretfile.py'), 'x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'secret subject words');
    const f = path.join(dir, 'a.log');
    await fs.writeFile(f, lines(iso(10, 0, 'ERROR charge failed')));
    const d = await buildDigest([f], { year: 2025, repo });
    const md = renderMarkdown(d);
    assert.match(md, /^- Possible commits \(a short list for a reviewer, not a verdict\): [0-9a-f]{10} \(2025-03-10 09:30 UTC, time match only\)$/m);
    assert.match(md, /^\*\*Git window:\*\*/m);
    assert.ok(!md.includes('secretfile') && !md.includes('secret subject'));
  });
});

test('signatures beyond --max-signatures are counted in Limits and the list stays capped', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'many.log');
    const kinds = ['disk', 'cache', 'queue', 'socket', 'route', 'token'];
    await fs.writeFile(f, lines(...kinds.map((k, i) => iso(10, i, `ERROR ${k} service failed`))));
    const r = await cli(dir, [f], ['--max-signatures', '3']);
    const d = JSON.parse(r.json);
    assert.equal(d.signatures.length, 3);
    assert.equal(tableRows(r.md).length, 3);
    const limits = r.md.slice(r.md.indexOf('## Limits of this report'));
    assert.match(limits, /3\+? more patterns not shown/);
    assert.ok(limits.includes('`signatures-capped`'));
  });
});

test('a template with a pipe is escaped in table cells', () => {
  const sig = { id: 'S001', key: 'k', rank: 1, rank_reason: 'x', level: 'ERROR', class: 'intermittent', reasons: [], hosts_hit: 0, affected_ids: null, hosts: [], message: 'a | b failed `x`', count: 2, first_seen: '2025-03-10T10:00:00.000Z', last_seen: '2025-03-10T10:00:00.500Z', no_timestamp_count: 0, after_non_error: false, with_stack: 0, logs: ['L1'] };
  const d = {
    logs: [{ id: 'L1', archive: null, lines: 3, records: 2, parsed_share: 1 }], totals: { signatures: 1, records: 2 },
    truncation: { dropped_signatures: 0, dropped_occurrences: 0, max_signatures: 10 },
    warnings: [], bursts: [], hosts: { known: 0, quiet: [] }, clock_offsets: [], signatures: [sig],
  };
  const md = renderMarkdown(d);
  const row = md.split('\n').find((l) => l.startsWith('| S001'));
  assert.equal(row.replace(/\\\|/g, '').split('|').length, 8, row);
  assert.ok(row.includes('\\|'), row);
  assert.match(md, /all within 500 ms/);
});

test('no error records: a short report, no worst line, no empty table', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'clean.log');
    await fs.writeFile(f, lines(iso(10, 0, 'INFO all good')));
    const r = await cli(dir, [f]);
    assert.equal(r.md.split('\n')[0], '# Logtop: no error patterns, 0 records, 1 log');
    assert.ok(!r.md.includes('**Worst:**'));
    assert.match(r.stdout, /^Logtop: no error patterns in 0 records\./);
  });
});
