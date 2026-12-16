// Privacy gate: no synthetic secret marker (or an escaped or encoded form of it) reaches any output product, every
// output string is of a closed set of shapes, and changing only a secret value leaves the public output identical.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WORDS, NOT_WORDS } from '../words.mjs';
import { buildMatrix, markerForms, makeCase, KEYS } from './fixtures/privacy/matrix.mjs';

const DIGEST = fileURLToPath(new URL('../digest.mjs', import.meta.url));

async function withTmp(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-gate-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Runs the CLI; returns every output product as text.
async function runCli(dir, logs, extra = [], tag = 'd') {
  const out = path.join(dir, `${tag}.json`);
  const md = path.join(dir, `${tag}.md`);
  await fs.rm(out, { force: true });
  await fs.rm(md, { force: true });
  const args = [DIGEST, ...logs.flatMap((l) => ['--log', l]), '--out', out, '--md', md, '--max-signatures', '100000', '--year', '2026', ...extra];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  const read = async (f) => fs.readFile(f, 'utf8').catch(() => '');
  return { status: r.status, json: await read(out), md: await read(md), stdout: r.stdout, stderr: r.stderr };
}

function leaks(products, cases, extraMarkers = []) {
  const all = Object.values(products).filter((v) => typeof v === 'string').join('\n');
  const low = all.toLowerCase();
  const found = [];
  for (const c of cases) {
    for (const m of c.markers) {
      for (const f of markerForms(m)) if (all.includes(f) || low.includes(f.toLowerCase())) found.push(`${c.id}:${f}`);
    }
    const b64 = Buffer.from(c.value).toString('base64').replace(/=+$/, '');
    if (all.includes(b64)) found.push(`${c.id}:b64(value)`);
  }
  for (const m of extraMarkers) if (low.includes(m.toLowerCase())) found.push(m);
  return found;
}

// Closed schema, checked independently of the tool's own validator.
const CODES = new Set(('FATAL CRITICAL ERROR WARN baseline anomaly intermittent unclassified new spike escalating blast-radius severe-short ' +
  'burst new-in-schedule id-list-large line-truncated unknown-zone low-parsed-share file-skipped time-budget invalid-date ' +
  'syslog-year-inferred read-error read-failed insufficient-baseline periodic-activity range-sparse signatures-capped hosts-capped ' +
  'ids-capped bucket-coarsened baseline-incomplete error-token-unclassified long-error-period file-dates mtime clock option rising ' +
  'falling same file-in-stack file-in-stack-weak file-in-message time-only file-in-stack-after-first-seen ' +
  'file-in-stack-weak-after-first-seen file-in-message-after-first-seen time-only-after-first-seen no-original-text hosts scheduled ' +
  'templates-without-words rate spike-in-schedule').split(' '));
const FIXED = new Set(['logtop-digest/2', 'time zone shift (whole hours)', 'clock skew or pipeline delay', 'no time range',
  'no timestamps in the logs and no since: the latest commits were used']);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GEN = /^(?:S\d{3,}|B\d+|L\d+|P\d+|HOST-[0-9a-f]{6}|[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/;
const RANK = /^severity (?:FATAL|CRITICAL|ERROR|WARN); (?:no host data|\d+ hosts? hit); [a-z ,()-]+; count \d+; first seen (?:unknown|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

function wordOk(w) {
  const l = w.toLowerCase();
  if (NOT_WORDS.has(l)) return false;
  if (WORDS.has(l)) return true;
  const stems = [l.slice(0, -1), l.slice(0, -2), l.slice(0, -3), `${l.slice(0, -3)}e`];
  return (l.endsWith('s') && WORDS.has(stems[0])) || (l.endsWith('es') && WORDS.has(stems[1])) ||
    (l.endsWith('ed') && (WORDS.has(stems[1]) || WORDS.has(stems[0]))) || (l.endsWith('ing') && (WORDS.has(stems[2]) || WORDS.has(stems[3])));
}

// Each space-separated token: words are single list words of 2+ letters (lower, Capitalised or ALL CAPS), and no
// two words, or a word and a placeholder, are joined inside one token.
function templateOk(s) {
  if (/\d/.test(s)) return false;
  for (const tok of s.split(' ')) {
    const rest = tok.split('<*>').join('\u0001').split('<redacted>').join('\u0001');
    if (/[^A-Za-z'\u0001.=:,;()[\]{}!?#*+|&~^-]/.test(rest) || /[A-Za-z][^A-Za-z']+[A-Za-z]/.test(rest)) return false;
    for (const run of rest.match(/[A-Za-z']+/g) ?? []) {
      const r = run.replace(/^'+|'+$/g, '');
      if (r === '') continue;
      if (/^(?:cant|dont|doesnt|isnt|wasnt|couldnt|wouldnt|shouldnt|didnt|hasnt|havent|arent|werent|wont|its|thats|theres|lets|cannot)$/i.test(r.replace(/'/g, ''))) continue;
      const base = r.replace(/'s$/i, '');
      const caseOk = base === base.toLowerCase() || base === base.toUpperCase() || base.slice(1) === base.slice(1).toLowerCase();
      if (base.length < 2 || !caseOk || !wordOk(base)) return false;
    }
  }
  return true;
}

function closedSchemaViolations(json) {
  const bad = [];
  const walk = (v, at) => {
    if (typeof v === 'string') {
      if (!(ISO.test(v) || GEN.test(v) || CODES.has(v) || FIXED.has(v) || RANK.test(v) || templateOk(v))) bad.push(`${at}=${JSON.stringify(v)}`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) bad.push(`${at}: key ${JSON.stringify(k)}`);
        walk(x, `${at}.${k}`);
      }
    }
  };
  walk(JSON.parse(json), '$');
  return bad;
}

test('privacy gate: no marker in JSON, Markdown, stdout or stderr for any format; every record counted; closed schema', async () => {
  const matrix = buildMatrix();
  let cases = 0;
  await withTmp(async (dir) => {
    const paths = [];
    for (const [name, f] of Object.entries(matrix)) {
      const p = path.join(dir, name);
      await fs.writeFile(p, f.text);
      paths.push(p);
      const r = await runCli(dir, [p], [], name);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.deepEqual(leaks(r, f.cases, ['qzhost']), [], name);
      const d = JSON.parse(r.json);
      assert.equal(d.totals.records, f.records, `${name}: every synthetic record is counted`);
      assert.deepEqual(closedSchemaViolations(r.json), [], name);
      assert.equal(d.privacy.suppressed.invalid_fields, 0, name);
      cases += f.cases.length;
    }
    const all = await runCli(dir, paths, [], 'all');
    assert.equal(all.status, 0, all.stderr);
    assert.deepEqual(leaks(all, Object.values(matrix).flatMap((f) => f.cases), ['qzhost']), []);
    assert.deepEqual(closedSchemaViolations(all.json), []);
  });
  assert.ok(cases > 4000, `matrix size ${cases}`);
});

test('privacy gate: benign control lines keep their allowlisted words, so an empty template cannot pass the gate', async () => {
  await withTmp(async (dir) => {
    const p = path.join(dir, 'ok.log');
    await fs.writeFile(p, '2026-03-01T10:00:00Z ERROR payment failed for order 42: card declined\n2026-03-01T10:00:01Z ERROR login failed password=hunter2\n');
    const r = await runCli(dir, [p]);
    const msgs = JSON.parse(r.json).signatures.map((s) => s.message);
    assert.ok(msgs.includes('payment failed for order <*>: <*>'), JSON.stringify(msgs));
    assert.ok(msgs.includes('login failed password <redacted>'), JSON.stringify(msgs));
    assert.equal(r.json.includes('hunter2'), false);
  });
});

test('privacy gate: --baseline and --repo paths, and exit-1 errors, carry no marker', async () => {
  await withTmp(async (dir) => {
    const c = makeCase();
    const b = makeCase();
    const log = path.join(dir, 'a.log');
    await fs.writeFile(log, `2026-03-01T10:00:00Z ERROR login failed token=${c.value}\n`);
    const base = path.join(dir, 'base.json');
    await fs.writeFile(base, JSON.stringify({ schema: 'logtop-digest/2', totals: { lines: 5 }, signatures: [
      { key: '0123456789ab', level: 'ERROR', message: `stolen ${b.value}`, count: 3 },
      { key: 'ba9876543210', level: b.markers[1], message: 'login failed', count: 2 },
    ] }));
    const r1 = await runCli(dir, [log], ['--baseline', base], 'b1');
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(leaks(r1, [c, b]), []);
    assert.deepEqual(closedSchemaViolations(r1.json), []);
    const old = path.join(dir, 'old.json');
    await fs.writeFile(old, JSON.stringify({ schema: 'logtop-digest/1', signatures: [{ key: 'x', message: b.value }] }));
    const r2 = await runCli(dir, [log], ['--baseline', old], 'b2');
    assert.equal(r2.status, 1);
    assert.deepEqual(leaks(r2, [c, b]), []);
    const repo = path.join(dir, 'repo');
    await fs.mkdir(path.join(repo, 'srv', c.markers[0]), { recursive: true });
    const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2026-03-01T09:00:00Z' } });
    git('init', '-q');
    await fs.writeFile(path.join(repo, 'srv', c.markers[0], 'app.py'), 'x = 1\n');
    git('add', '.');
    git('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', `fix ${c.markers[1]}`, '--date', '2026-03-01T09:00:00Z');
    const tlog = path.join(dir, 't.log');
    await fs.writeFile(tlog, `2026-03-01T10:00:00Z ERROR crashed\nTraceback (most recent call last):\n  File "/srv/${c.markers[0]}/app.py", line 1, in x\nValueError: ${c.markers[2]}\n`);
    const r3 = await runCli(dir, [tlog], ['--repo', repo, '--since', '2026-02-01'], 'r3');
    assert.equal(r3.status, 0, r3.stderr);
    const d3 = JSON.parse(r3.json);
    assert.equal(d3.signatures[0].candidates.length, 1, 'the commit is still found');
    assert.deepEqual(leaks(r3, [c]), []);
    assert.deepEqual(closedSchemaViolations(r3.json), []);
    const r4 = await runCli(dir, [path.join(dir, `missing-${c.markers[0]}.log`)], [], 'r4');
    assert.equal(r4.status, 1);
  });
});

test('privacy gate: secret values made of list words give the same output as marker values (the cut, not the allowlist, protects them)', async () => {
  const markers = buildMatrix();
  const words = buildMatrix('words');
  const differs = [];
  await withTmp(async (dir) => {
    for (const name of Object.keys(markers)) {
      const outs = [];
      for (const [tag, f] of [['m', markers[name]], ['w', words[name]]]) {
        const sub = path.join(dir, tag);
        await fs.mkdir(sub, { recursive: true });
        const p = path.join(sub, name);
        await fs.writeFile(p, f.text);
        const r = await runCli(sub, [p], [], 'out');
        assert.equal(r.status, 0, r.stderr);
        outs.push({ json: canonical(r.json), md: canonical(r.md), stdout: r.stdout.split(sub).join('') });
      }
      if (outs[0].json !== outs[1].json || outs[0].md !== outs[1].md || outs[0].stdout !== outs[1].stdout) {
        const a = JSON.parse(outs[0].json).signatures.map((s) => s.message);
        const b = JSON.parse(outs[1].json).signatures.map((s) => s.message);
        differs.push(`${name}: ${b.filter((m) => !a.includes(m)).slice(0, 5).join(' / ')}`);
      }
    }
  });
  assert.deepEqual(differs, []);
});

test('privacy gate: the level routes (level column after context groups, short logfmt, MongoDB "s", time of day) keep markers out', async () => {
  await withTmp(async (dir) => {
    const p = path.join(dir, 'r.log');
    const c = [makeCase(), makeCase(), makeCase(), makeCase()];
    await fs.writeFile(p, [
      `2026-03-01T10:00:00Z [main] [tenant=${c[0].markers[0]}] (${c[0].markers[1]}) ERROR login failed for ${c[0].markers[2]} password=${c[0].value}`,
      `level=error msg="login failed ${c[1].markers[0]} token=${c[1].value}"`,
      `{"t":{"$date":"2026-03-01T10:00:02Z"},"s":"E","c":"${c[2].markers[0]}","id":1,"ctx":"${c[2].markers[1]}","msg":"auth failed ${c[2].markers[2]}"}`,
      `10:00:04.123 error login failed ${c[3].markers[0]} secret=${c[3].value}`,
      `2026-03-01 10:00:05 ERR login failed ${c[3].markers[1]}`,
    ].join('\n') + '\n');
    const r = await runCli(dir, [p]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(leaks(r, c), []);
    assert.equal(JSON.parse(r.json).totals.records, 5);
    assert.deepEqual(closedSchemaViolations(r.json), []);
  });
});

test('privacy gate: after a dangling secret key the next line is dropped unless it starts a timed record; a multi-line value stays out', async () => {
  await withTmp(async (dir) => {
    const p = path.join(dir, 'd.log');
    const c = makeCase();
    await fs.writeFile(p, [
      '2026-03-01T10:00:00Z ERROR login failed password=',
      '2026-03-01T10:00:01Z ERROR disk full',
      '2026-03-01T10:00:02Z ERROR tls setup failed private_key:',
      '-----BEGIN PRIVATE KEY-----',
      `${c.markers[0]}`,
      `${c.markers[1]}`,
      '-----END PRIVATE KEY-----',
      '2026-03-01T10:00:03Z ERROR config load failed secret=',
      `{"value": "${c.markers[2]}",`,
      `  "next": "${c.value}"}`,
    ].join('\n') + '\n');
    const r = await runCli(dir, [p]);
    assert.equal(r.status, 0, r.stderr);
    const d = JSON.parse(r.json);
    assert.deepEqual(leaks(r, [c]), []);
    assert.ok(d.signatures.some((s) => s.message === 'disk full'), 'a timed record after a dangling key is still read');
    assert.equal(d.totals.records, 4);
    assert.deepEqual(closedSchemaViolations(r.json), []);
  });
});

// Every run-random host pseudonym is replaced by its order of first appearance.
function canonical(text) {
  const seen = new Map();
  return text.replace(/HOST-[0-9a-f]{6}/g, (h) => {
    if (!seen.has(h)) seen.set(h, `HOST-${seen.size}`);
    return seen.get(h);
  });
}

test('privacy gate: changing only a secret value leaves every public output identical (apart from host pseudonyms)', async () => {
  const variants = ['qzvA1x', 'error failed timeout connection refused', 'a,b;c)d]e}f"g\'h', 'x'.repeat(900), ' spaced value here ', 'ERROR', 'admin', '"quoted secret value"', 'Exception: boom'];
  const keyed = KEYS.slice(0, 40);
  const build = (v) => {
    const lines = [];
    let i = 0;
    const t = () => new Date(Date.UTC(2026, 2, 1, 10, 0, i++)).toISOString();
    for (const key of keyed) {
      lines.push(`${t()} ERROR login failed ${key}=${v}`);
      lines.push(`${t()} ERROR login failed ${key}: ${v}`);
      lines.push(`${t()} WARN retry for ${key} ${v}`);
      lines.push(JSON.stringify({ time: t(), level: 'error', msg: 'denied', [key]: v }));
      lines.push(`Mar  1 11:00:${String(i % 60).padStart(2, '0')} web-${i % 3} app[1]: ERROR rejected Authorization: Bearer ${v}`);
    }
    lines.push(`${t()} ERROR upstream rejected Cookie:`);
    lines.push(v.includes('\n') ? 'x' : v);
    lines.push(`${t()} ERROR login failed password=`);
    lines.push(v);
    return `${lines.join('\n')}\n`;
  };
  await withTmp(async (dir) => {
    const outs = [];
    for (const [k, v] of variants.entries()) {
      const p = path.join(dir, 'inv.log');
      await fs.writeFile(p, build(v));
      const r = await runCli(dir, [p], [], `inv${k}`);
      assert.equal(r.status, 0, r.stderr);
      outs.push({ v, json: canonical(r.json), md: canonical(r.md), stdout: r.stdout.replace(/inv\d+\.json/, 'inv.json') });
    }
    for (const o of outs.slice(1)) {
      assert.equal(o.json, outs[0].json, `JSON differs for value ${JSON.stringify(o.v.slice(0, 40))}`);
      assert.equal(o.md, outs[0].md, `Markdown differs for value ${JSON.stringify(o.v.slice(0, 40))}`);
      assert.equal(o.stdout, outs[0].stdout);
    }
  });
});
