import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scanLogs, finalizeDigest, renderMarkdown } from '../digest.mjs';
import { withDir, sys } from './_helpers.mjs';

function lines() {
  const out = [sys(10, 0, 'h1', 'app: FATAL isolated crash')];
  for (let i = 0; i < 6; i++) for (const h of ['h1', 'h2', 'h3']) out.push(sys(10, 1 + i, h, 'app: WARN cache refresh slow'));
  out.push(sys(10, 10, 'h2', 'app: ERROR single failure'));
  return `${out.join('\n')}\n`;
}

test('views.widest_impact orders by hosts hit then count; rank order is unchanged', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'a.log');
    await fs.writeFile(f, lines());
    const d = finalizeDigest(await scanLogs([f], { year: 2025 }));
    assert.equal(d.signatures[0].level, 'FATAL');
    const widest = d.views.widest_impact;
    const first = d.signatures.find((s) => s.id === widest[0]);
    assert.equal(first.level, 'WARN');
    assert.equal(first.hosts_hit, 3);
    assert.equal(d.views.new_since_baseline, undefined);
    assert.match(renderMarkdown(d), /^\*\*Widest impact:\*\* /m);
  });
});

test('views.new_since_baseline appears only with --baseline and lists new signatures', async () => {
  await withDir(async (dir) => {
    const f = path.join(dir, 'a.log');
    const g = path.join(dir, 'b.log');
    const base = path.join(dir, 'base.json');
    await fs.writeFile(f, `${sys(10, 0, 'h1', 'app: WARN old thing')}\n`);
    await fs.writeFile(base, JSON.stringify(finalizeDigest(await scanLogs([f], { year: 2025 }))));
    await fs.writeFile(g, `${sys(10, 0, 'h1', 'app: WARN old thing')}\n${lines()}`);
    const d = finalizeDigest(await scanLogs([g], { year: 2025, baseline: base }));
    const ids = d.views.new_since_baseline;
    assert.ok(ids.length >= 2);
    assert.ok(ids.every((id) => d.signatures.find((s) => s.id === id).vs_baseline.status === 'new'));
    assert.equal(d.signatures.find((s) => s.id === ids[0]).hosts_hit, 3);
    assert.match(renderMarkdown(d), /^\*\*New since baseline:\*\* /m);
  });
});
