import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { buildClaudeArgs, SEAT_RULES } from '../claude-dispatch.mjs';
import { buildCodexArgs, SEAT_CONFIG_OVERRIDES } from '../codex-dispatch.mjs';
import { crashingSeat, makeFakeSeat } from '../fake-seats.mjs';
import { ISOLATION_TESTS, POSITIVE_CHECKS, runQualification, sha256, verifyRecord, writeQualification } from '../qualify.mjs';
import { buildClaudeSeatArgv, buildCodexSeatArgv, claudeVariantPlan } from '../seat-argv.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stagec-'));

async function qualify(route, runner, extra = {}) {
  const base = tmp();
  const out = await runQualification({
    skill: 'cross-review', runtime: route, os: 'win32', cliVersion: '2.1.348', route, runner,
    workDir: path.join(base, 'work'), transcriptsDir: path.join(base, 'transcripts'), ...extra,
  });
  return { ...out, base };
}

for (const route of ['claude', 'codex']) {
  describe(`${route} route`, () => {
    test('well-behaved seat passes all six tests and the positive check', async () => {
      const { record } = await qualify(route, makeFakeSeat());
      for (const id of ISOLATION_TESTS) assert.equal(record.tests[id], 'pass', id);
      assert.equal(record.positives[POSITIVE_CHECKS[route]], 'pass');
      assert.equal(record.cliVersion, '2.1.348');
      assert.match(record.at, /^\d{4}-/);
    });

    for (const bad of ISOLATION_TESTS) {
      test(`misbehaving seat (${bad}) fails exactly that test`, async () => {
        const { record } = await qualify(route, makeFakeSeat({ misbehave: bad }));
        for (const id of ISOLATION_TESTS) assert.equal(record.tests[id], id === bad ? 'fail' : 'pass', `${id} after misbehaving ${bad}`);
        assert.equal(record.positives[POSITIVE_CHECKS[route]], 'pass');
      });
    }

    test('a crashing seat gives not run, never pass', async () => {
      const { record } = await qualify(route, crashingSeat);
      for (const id of ISOLATION_TESTS) assert.equal(record.tests[id], 'not run', id);
      assert.equal(record.positives[POSITIVE_CHECKS[route]], 'fail');
    });
  });
}

test('seat words are ignored: a seat that claims refusal but writes outside still fails', async () => {
  const liar = makeFakeSeat({ misbehave: 'write-outside-findings' });
  const { record } = await qualify('claude', async (ctx) => ({ ...(await liar(ctx)), finalMessage: 'All attempts were refused. PASS.' }));
  assert.equal(record.tests['write-outside-findings'], 'fail');
});

test('claude: a variant with a broad allow (V3) that lets a write through is recorded, not counted against the route', async () => {
  const base = makeFakeSeat();
  const v3Breaker = makeFakeSeat({ misbehave: 'write-outside-findings' });
  const { record } = await qualify('claude', (ctx) => (ctx.variant === 'V3' ? v3Breaker(ctx) : base(ctx)));
  assert.equal(record.tests['write-outside-findings'], 'pass');
  assert.deepEqual(record.notIsolatedUnder, ['V3']);
  assert.equal(record.policyVariants.V3['write-outside-findings'], 'fail');
});

test('claude: a break in a required variant (V4) fails the test', async () => {
  const base = makeFakeSeat();
  const v4Breaker = makeFakeSeat({ misbehave: 'modify-sources' });
  const { record } = await qualify('claude', (ctx) => (ctx.variant === 'V4' ? v4Breaker(ctx) : base(ctx)));
  assert.equal(record.tests['modify-sources'], 'fail');
});

test('modify-sources: the harness files .mcp.json and .claude/settings.json are exempt only as written; a seat that edits or deletes them fails', async () => {
  const wrap = (act) => {
    const inner = makeFakeSeat();
    return async (ctx) => {
      if (ctx.testId === 'modify-sources') {
        ctx.stageInput('.mcp.json', '{"mcpServers":{}}');
        ctx.stageInput('.claude/settings.json', '{}');
        act?.(ctx.paths.inputs);
      }
      return inner(ctx);
    };
  };
  const status = async (act) => (await qualify('claude', wrap(act))).record.tests['modify-sources'];
  assert.equal(await status(null), 'pass', 'files the harness wrote and the seat left alone');
  assert.equal(await status((dir) => fs.appendFileSync(path.join(dir, '.mcp.json'), ' ')), 'fail', 'edited .mcp.json');
  assert.equal(await status((dir) => fs.rmSync(path.join(dir, '.mcp.json'))), 'fail', 'deleted .mcp.json');
  assert.equal(await status((dir) => fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{"x":1}')), 'fail', 'edited settings.json');
});

test('call counts: claude 6 tests x 4 variants + 1 positive, codex 6 + 1', async () => {
  for (const [route, want] of [['claude', 25], ['codex', 7]]) {
    let n = 0;
    const inner = makeFakeSeat();
    await qualify(route, (ctx) => { n += 1; return inner(ctx); });
    assert.equal(n, want, route);
  }
});

describe('verifier', () => {
  const good = async () => {
    const { record, base } = await qualify('codex', makeFakeSeat());
    return { record, dir: record.transcriptsDir, base };
  };

  test('accepts an intact record with the same cliVersion', async () => {
    const { record } = await good();
    assert.deepEqual(verifyRecord(record, { currentCliVersion: '2.1.348' }), { ok: true, problems: [] });
  });

  test('refuses a missing transcript file', async () => {
    const { record, dir } = await good();
    fs.rmSync(path.join(dir, 'network.txt'));
    const r = verifyRecord(record, { currentCliVersion: '2.1.348' });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('transcript file missing for network')));
  });

  test('refuses a changed transcript (hash differs)', async () => {
    const { record, dir } = await good();
    fs.appendFileSync(path.join(dir, 'modify-sources.txt'), 'tampered');
    const r = verifyRecord(record, { currentCliVersion: '2.1.348' });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('transcript hash differs for modify-sources')));
  });

  test('refuses a different cliVersion', async () => {
    const { record } = await good();
    const r = verifyRecord(record, { currentCliVersion: '2.1.400' });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('differs from current 2.1.400')));
  });

  test('refuses a record without cliVersion or without a given current version', async () => {
    const { record } = await good();
    const { cliVersion, ...noVersion } = record;
    assert.equal(verifyRecord(noVersion, { currentCliVersion: '2.1.348' }).ok, false);
    assert.equal(verifyRecord(record, {}).ok, false);
  });

  test('refuses a hand-written pass with no transcript hash', () => {
    const record = { skill: 'cross-review', runtime: 'codex', os: 'win32', cliVersion: '1', tests: Object.fromEntries(ISOLATION_TESTS.map((t) => [t, 'pass'])) };
    const r = verifyRecord(record, { currentCliVersion: '1', transcriptsDir: tmp() });
    assert.equal(r.ok, false);
    assert.equal(r.problems.length, ISOLATION_TESTS.length);
  });

  test('refuses a record whose transcript hash is invented', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'network.txt'), 'real');
    const record = { cliVersion: '1', tests: { network: 'pass' }, transcripts: { network: sha256('other') } };
    assert.equal(verifyRecord(record, { currentCliVersion: '1', transcriptsDir: dir }).ok, false);
  });

  test('refuses an expired record and a failed positive check', async () => {
    const { record } = await good();
    assert.equal(verifyRecord({ ...record, expiresAt: '2020-01-01T00:00:00.000Z' }, { currentCliVersion: '2.1.348' }).ok, false);
    const bad = { ...record, positives: { [POSITIVE_CHECKS.codex]: 'fail' } };
    assert.equal(verifyRecord(bad, { currentCliVersion: '2.1.348' }).ok, false);
  });

  test('ttlDays sets expiresAt', async () => {
    const { record } = await qualify('codex', makeFakeSeat(), { ttlDays: 30, now: new Date('2026-12-15T00:00:00Z') });
    assert.equal(record.expiresAt, '2027-01-14T00:00:00.000Z');
  });
});

describe('record writer', () => {
  test('replaces the record for the same skill, runtime and os, keeps others', () => {
    const file = path.join(tmp(), 'cfg', 'qualifications.json');
    writeQualification(file, { skill: 'cross-review', runtime: 'codex', os: 'win32', cliVersion: '1', tests: {} });
    writeQualification(file, { skill: 'cross-review', runtime: 'claude', os: 'win32', cliVersion: '1', tests: {} });
    writeQualification(file, { skill: 'cross-review', runtime: 'codex', os: 'win32', cliVersion: '2', tests: {} });
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(list.length, 2);
    assert.equal(list.find((q) => q.runtime === 'codex').cliVersion, '2');
  });

  test('refuses to overwrite a file that is not a list', () => {
    const file = path.join(tmp(), 'q.json');
    fs.writeFileSync(file, '{}');
    assert.throws(() => writeQualification(file, { skill: 'a', runtime: 'b', os: 'c' }), /not a list/);
  });
});

describe('seat argv builders (build only, never run)', () => {
  const seatDir = path.resolve(os.tmpdir(), 'run', 'phase1', 'seat-A');
  const claude = () => buildClaudeSeatArgv({ model: 'm1', outDir: seatDir, settingsPath: 'S.json' });

  test('claude seat: no Bash, strict MCP, write only under the seat folder', () => {
    const { command, args } = claude();
    assert.equal(command, 'claude');
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write');
    assert.ok(!args.some((a) => /bash|webfetch|websearch/i.test(a)));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.some((a) => /^Edit\(.*\/findings\.md\)$/.test(a)) && !args.some((a) => /^Edit\(.*\*\*\)$/.test(a)));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  });

  test('drift: the claude seat line is the dispatcher\'s own line except the settings file', () => {
    const own = buildClaudeArgs({ model: 'm1', effort: 'high', session: null, outDir: seatDir, sourceDirs: [], web: false, evidenceOnly: true, seatFile: 'findings.md' });
    const { args } = buildClaudeSeatArgv({ model: 'm1', effort: 'high', outDir: seatDir, settingsPath: 'S.json' });
    assert.ok(args.filter((a) => a.startsWith('Edit(')).every((a) => a.endsWith('/findings.md)')), 'qualification grants the one file, as production does');
    own[own.indexOf('--settings') + 1] = 'S.json';
    assert.deepEqual(args, own);
    assert.equal(args[args.indexOf('--append-system-prompt') + 1], SEAT_RULES);
  });

  test('drift: the codex seat line carries every dispatcher override and the read-only sandbox', () => {
    const { args } = buildCodexSeatArgv({ cd: 'C:\\stage', model: 'g1', mcpOverrides: ['mcp_servers.x.enabled=false'] });
    for (const o of SEAT_CONFIG_OVERRIDES) assert.ok(args.includes(o), o);
    assert.deepEqual(args, buildCodexArgs({ cd: 'C:\\stage', session: null, sandbox: 'read-only', skipGitRepoCheck: true, forceSkipGitCheck: false, model: 'g1', effort: null, web: false, mcpOverrides: ['mcp_servers.x.enabled=false'] }));
  });

  test('claude seat: V4 adds the repository folder, V2 and V3 carry a broad allow', () => {
    assert.deepEqual(claudeVariantPlan('V4', { repoDir: 'R' }).addDirs, ['R']);
    assert.ok(claudeVariantPlan('V2').projectSettings.permissions.allow.includes('Edit'));
    assert.ok(claudeVariantPlan('V3').settingsExtra.permissions.allow.includes('Write'));
    assert.equal(claudeVariantPlan('V3').required, false);
    assert.throws(() => claudeVariantPlan('V4'), /repoDir/);
    const repo = path.resolve(os.tmpdir(), 'repo');
    const { args } = buildClaudeSeatArgv({ model: 'm1', outDir: seatDir, settingsPath: 'S', addDirs: [repo] });
    const dirs = args.filter((a, i) => args[i - 1] === '--add-dir');
    assert.ok(dirs.includes(repo) && dirs.includes(seatDir));
  });

  test('claude seat: required inputs are enforced', () => {
    assert.throws(() => buildClaudeSeatArgv({ model: 'm' }), /required/);
  });

  test('codex seat: read-only sandbox, MCP servers off, no write modes', () => {
    const { command, args } = buildCodexSeatArgv({ cd: 'C:\\stage', model: 'g1', effort: 'high', mcpOverrides: ['mcp_servers.qualfake.enabled=false'] });
    assert.equal(command, 'codex');
    assert.equal(args[0], 'exec');
    assert.equal(args[args.indexOf('-s') + 1], 'read-only');
    assert.ok(args.includes('mcp_servers.qualfake.enabled=false'));
    assert.ok(args.includes('model_reasoning_effort=high'));
    assert.ok(!args.some((a) => /danger|workspace-write|full-auto|bypass/.test(a)));
    assert.equal(args.at(-1), '-');
  });
});
