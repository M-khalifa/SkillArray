// The strict Phase 1 seat-file format: every shape the closing reviews found the loose readers missing is now refused
// with a stated reason, so a block can never hide behind a later "Blocked: none".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSeatFile, hasPassContent } from '../seat-file.mjs';
import { validateProblems } from '../blind-relabel.mjs';

const nl = String.fromCharCode(10);
const file = (...lines) => ['# Seat B findings', '', ...lines, ''].join(nl);
const claim = ['## B1 — one claim', 'Severity: LOW', 'Same shape elsewhere: none found', 'Evidence:', '```', 'x.js:1', '```'];

test('restructure round 1 F3: Blocked text a claim quotes in an inline code span of any width is not read; unquoted or unclosed it is refused', () => {
  const bt = String.fromCharCode(96);
  const withLine = (line) => file('## B1 — one claim', 'Severity: LOW', line, 'Same shape elsewhere: none found', '', '## Checks performed', '- AC-1: ok. MET', 'Blocked: none');
  for (const quoted of [`It wrote ${bt}Blocked: none${bt} twice.`, `It wrote ${bt}${bt} Blocked: a ${bt}x${bt} file ${bt}${bt} there.`, `It wrote ${bt.repeat(4)}Blocked: none${bt.repeat(4)} there.`, `${bt}${bt}${bt}Blocked: x${bt}${bt}${bt} and ${bt}Blocked: y${bt}`]) {
    assert.deepEqual(parseSeatFile(withLine(quoted), 'B').problems, [], quoted);
  }
  for (const bare of ['The port was blocked: by the proxy.', `It wrote ${bt}${bt}Blocked: x${bt} only.`, `${bt}a${bt} then Blocked: x`]) {
    assert.match(parseSeatFile(withLine(bare), 'B').problems.join(' '), /says "blocked:" outside the Blocked: line/, bare);
  }
});

test('control characters in seat text are dropped from the Blocked: line, the section lines and quoted problems', () => {
  const esc = String.fromCharCode(27);
  const p = parseSeatFile(file('## No findings', `- AC-1: x${esc}[2J ok`, `Blocked: rg${esc}[2J missing`), 'B');
  assert.deepEqual([p.problems, p.blocked], [[], 'rg[2J missing']);
  assert.ok(p.sectionLines.every((l) => !l.includes(esc)), 'section lines');
  const bad = parseSeatFile(file('## No findings', `Blocked: none ${esc}[2J`), 'B').problems.join(' ');
  assert.ok(bad.length > 0 && !bad.includes(esc), 'quoted problem text');
  // A Blocked line made only of control characters is not a clean "none".
  const C = String.fromCharCode;
  for (const only of [esc, `${C(7)}${C(0)}`]) {
    const q = parseSeatFile(file('## No findings', `Blocked: ${only}`), 'B');
    assert.match(q.problems.join(' '), /names nothing readable/, JSON.stringify(only));
  }
  assert.equal(parseSeatFile(file('## No findings', `Blocked: ${C(0)}none`), 'B').blocked, '');
});

test('a strict file is read: its claims, its section and its one Blocked: line, none or the named block verbatim', () => {
  const ok = parseSeatFile(file(...claim, '', '## Checks performed', '- AC-1: ok. MET', 'Blocked: none'), 'B');
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.claims.map((c) => c.id), ['B1']);
  assert.equal(ok.section, 'Checks performed');
  assert.equal(ok.blocked, '');
  assert.deepEqual(ok.sectionLines.filter(Boolean), ['- AC-1: ok. MET', 'Blocked: none']);
  assert.equal(parseSeatFile(file('## No findings', '', 'Nothing in scope looked wrong.', 'Blocked: None.'), 'B').blocked, '');
  for (const named of ['none.js: EACCES', 'nonetheless.txt: ENOENT', 'the evidence folder: Access is denied', 'nonexistent.log: ENOENT', 'no network: ECONNREFUSED', 'nothing.md: EACCES', 'nil.json: ENOENT', '-x flag: refused']) {
    const p = parseSeatFile(file('## No findings', `Blocked: ${named}`), 'B');
    assert.deepEqual([p.problems, p.blocked], [[], named], named);
  }
  // Restructure round 3 F8 and pair review F1: "none" with any note or mark after it, and every other word for nothing,
  // is refused (one rewrite), never read as a block or as none.
  for (const noted of ['none (web off by the packet)', 'none, all reads worked', 'None - nothing refused', 'none; tests ran in Tier 2', 'none. Every file was readable.', 'none: all reads worked', 'none—all good', 'none!', 'none:', 'None..']) {
    const p = parseSeatFile(file('## No findings', `Blocked: ${noted}`), 'B');
    assert.match(p.problems.join(' '), /adds text after "none"; write exactly "Blocked: none"/, noted);
  }
  for (const nothing of ['nothing', 'Nothing.', 'no', 'No', 'n/a', 'N/A', 'na', 'nil', '-', '--', '(none)', '`none`', 'no blocks', 'No block.']) {
    const p = parseSeatFile(file('## No findings', `Blocked: ${nothing}`), 'B');
    assert.match(p.problems.join(' '), /says nothing was blocked in another spelling; write exactly "Blocked: none"/, nothing);
  }
  // CRLF, trailing spaces and a rebuttal section appended later do not change the reading.
  assert.deepEqual(parseSeatFile(file(...claim, '## Checks performed', 'Blocked: none  ').split(nl).join('\r\n'), 'B').problems, []);
  assert.deepEqual(parseSeatFile(file(...claim, '## Checks performed', 'Blocked: none', '', '## Rebuttals (from A) of B claims', '### P1', 'Blocked: in a rebuttal'), 'B').problems, []);
  // Blocked text quoted in a fence anywhere, or in inline code inside a claim, is evidence, not the seat's own line.
  const quoted = parseSeatFile(file('## B1 — the `Blocked: none` reader', 'Trigger: a file with `Blocked: x`', 'Same shape elsewhere: none found', '```', 'Blocked: from a test', '```', '## Checks performed', '```', 'Blocked: copied', '```', 'Blocked: none'), 'B');
  assert.deepEqual(quoted.problems, []);
});

test('closing rounds 1-5: every block shape the loose readers missed is refused, also after a strict "Blocked: none"', () => {
  const shapes = [
    // Round 1 F1 (indented code block) and F2 (a second line clears nothing).
    '    Blocked: none',
    // Round 2 F1: emphasis, a list item, upper case, no space after the colon.
    '**Blocked**: rg missing', '- **Blocked**: rg missing', '*Blocked:* rg missing', '_Blocked:_ rg missing', '1. Blocked: rg missing', 'BLOCKED: rg missing', 'Blocked:rg missing', '- Blocked: rg missing',
    // Round 3 F2: a heading, a task box, a bullet dot, a parenthesised number, a table row.
    '### Blocked: rg missing', '- [ ] Blocked: rg missing', '• Blocked: rg missing', '(1) Blocked: rg missing', '| Blocked: rg missing |',
    // Round 4 F6: a letter or roman label, a dash marker, a definition colon, a full-width colon.
    'a. Blocked: rg missing', 'iv) Blocked: rg missing', '— Blocked: rg missing', ': Blocked: rg missing', 'Blocked： rg missing',
    // Round 5 F8: stacked list labels.
    '1. 2. Blocked: rg missing', '(1) (2) Blocked: rg missing', '1. a. Blocked: rg missing',
    // A sentence that says it.
    'Nothing was blocked: all reads worked.',
  ];
  const missed = [];
  for (const section of ['## No findings', '## Checks performed']) {
    for (const shape of shapes) {
      for (const before of [['Blocked: none'], []]) {
        const lines = section === '## No findings' ? [section, ...before, shape] : [...claim, section, ...before, shape];
        const p = parseSeatFile(file(...lines), 'B');
        if (p.problems.length === 0) missed.push(`${section} | ${JSON.stringify(shape)} | after none: ${before.length > 0}`);
      }
    }
  }
  assert.deepEqual(missed, []);
  assert.match(parseSeatFile(file('## No findings', 'Blocked: rg missing', 'Blocked: none'), 'B').problems.join(), /has 2 Blocked: lines \(line 4, line 5\); write exactly one/);
  assert.match(parseSeatFile(file('## No findings', 'Blocked: none', '**Blocked:** rg missing'), 'B').problems.join(), /line 5: "\*\*Blocked:\*\* rg missing" says "blocked:" in "## No findings" besides its one Blocked: line/);
  assert.match(parseSeatFile(file('## No findings', 'Blocked: none', '- AC-4: `Blocked: x` quoted'), 'B').problems.join(), /besides its one Blocked: line/, 'in the section inline code does not quote');
  assert.match(parseSeatFile(file('## B1 — the Blocked: reader', '## Checks performed', 'Blocked: none'), 'B').problems.join(), /line 3: .* says "blocked:" outside the Blocked: line; quote other Blocked text in inline code or a code fence/);
});

test('closing rounds 4-5: a section heading in any other shape, a cut-off file and a fenced heading are refused, never read', () => {
  for (const heading of ['### Checks performed', '## **Checks performed**', '## (1) Checks performed', '## 4. Checks performed', '# Checks performed', '## Checks performed:', '## `Checks performed`', '#### No findings', '## No findings.']) {
    const lines = /No findings/.test(heading) ? [heading, 'Blocked: none'] : [...claim, heading, 'Blocked: none'];
    const p = parseSeatFile(file(...lines), 'B');
    assert.ok(p.problems.some((x) => /is not a section heading; write exactly "## Checks performed" or "## No findings"/.test(x)), heading);
    assert.equal(p.section, null, heading);
  }
  const refused = (lines, pattern, why) => assert.match(parseSeatFile(file(...lines), 'B').problems.join(' | '), pattern, why);
  refused(claim, /no "## Checks performed" heading after the claims/, 'cut off after a claim');
  refused(['## Checks performed', 'Blocked: none'], /"## Checks performed" with no claim heading/, 'only the section heading');
  refused(['```', '## No findings', 'Blocked: none', '```'], /no claim heading and no "## No findings" heading/, 'a heading only inside a fence');
  refused(['## B1 — x', '## No findings', 'Blocked: none'], /has claims and "## No findings"/, 'both');
  refused(['## No findings', 'Blocked: none', '## Checks performed', 'Blocked: none'], /a second section heading/, 'two sections');
  refused([...claim, '## Checks performed', 'Blocked: none', '## B2 — late'], /a claim heading comes after "## Checks performed"/, 'a claim after the section');
  refused(['## A1 — the peer letter', '## Checks performed', 'Blocked: none'], /"## A1 — the peer letter" is not a seat B claim heading/, 'another seat\'s letter');
  refused(['## No findings', 'Nothing found.'], /"## No findings" has no line "Blocked: none"/, 'no Blocked: line');
});

test('hasPassContent: a claim of the seat or the No findings heading, unfenced', () => {
  assert.equal(hasPassContent(file('## B1 — x'), 'B'), true);
  assert.equal(hasPassContent(file('## No findings'), 'B'), true);
  assert.equal(hasPassContent(file('```', '## B1 — fenced', '```'), 'B'), false);
  assert.equal(hasPassContent(file('## A1 — other seat'), 'B'), false);
  assert.equal(hasPassContent('# Seat B findings\n', 'B'), false);
});

test('step 3 review: a heading that only mentions the words is kept, a spaced claim heading counts, reasons name the real fault', () => {
  const ok = parseSeatFile(file('##  B1 — two spaces', 'Severity: LOW', 'Same shape elsewhere: none found', '### Evidence: the no findings path', '## H1 notes', '- unblocked: yes', '', '## Checks performed', 'Blocked: none'), 'B');
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.claims.map((c) => c.id), ['B1']);
  const loose = parseSeatFile(file('## No findings', 'Blocked:none'), 'B');
  assert.ok(loose.problems.some((p) => /line 4: "Blocked:none" is not in the exact shape/.test(p)), loose.problems.join(' | '));
  assert.ok(!loose.problems.some((p) => /besides its one Blocked: line/.test(p)), 'no "besides" when there is no strict line');
});

test('step 5 (D3): every claim names where else its shape occurs; a claim without the line is refused with that reason', () => {
  const p = parseSeatFile(file('## B1 — one', 'Severity: LOW', '## B2 — two', 'Severity: LOW', 'Impact: x. Same shape elsewhere: y.js:3', '', '## Checks performed', 'Blocked: none'), 'B');
  assert.deepEqual(p.problems, ['claim B1 has no "Same shape elsewhere:" line (name the other places with the same shape, or write "none found" and what you searched)']);
  const fenced = parseSeatFile(file('## B1 — one', '```', 'Same shape elsewhere: quoted', '```', '## Checks performed', 'Blocked: none'), 'B');
  assert.equal(fenced.problems.length, 1, 'a fenced line does not count');
  const empty = parseSeatFile(file('## B1 — one', 'Same shape elsewhere:', '## Checks performed', 'Blocked: none'), 'B');
  assert.equal(empty.problems.length, 1, 'the line needs text after the colon');
});

test('step 4-5 review: a claim ends at a "---" break as validate reads it, so a Same shape line below it does not count; sameShape: false skips the rule', () => {
  const text = file('## B1 — one', 'Severity: LOW', '', '---', '', 'Same shape elsewhere: none found', '', '## Checks performed', 'Blocked: none');
  assert.deepEqual(parseSeatFile(text, 'B').problems, ['claim B1 has no "Same shape elsewhere:" line (name the other places with the same shape, or write "none found" and what you searched)']);
  assert.deepEqual(parseSeatFile(text, 'B', { sameShape: false }).problems, []);
});

const CHECK = fileURLToPath(new URL('../seat-file.mjs', import.meta.url));
const check = (...args) => spawnSync(process.execPath, [CHECK, ...args], { encoding: 'utf8' });

test('--check: a good file prints OK and exits 0; a bad file prints each problem on its own line and exits 1; bad usage exits 2; nothing is written', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'seat check '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'good file.md');
  const bad = path.join(dir, 'bad.md');
  await fs.writeFile(good, file(...claim, '', '## Checks performed', '- AC-1: ok. MET', 'Blocked: none'));
  await fs.writeFile(bad, file(...claim, '', '## Checks performed', '- AC-1: ok. MET'));
  const before = await fs.readdir(dir);
  const ok = check('--check', good, '--role', 'B');
  assert.deepEqual([ok.status, ok.stdout, ok.stderr], [0, `OK${nl}`, '']);
  const refused = check('--check', bad, '--role', 'B');
  assert.equal(refused.status, 1);
  assert.deepEqual(refused.stdout.trimEnd().split(nl), parseSeatFile(await fs.readFile(bad, 'utf8'), 'B').problems);
  assert.match(refused.stdout, /Blocked: none/);
  const wrongRole = check('--check', good, '--role', 'A');
  assert.equal(wrongRole.status, 1);
  for (const argv of [[], ['--check', good], ['--check', good, '--role', 'C'], ['--role', 'B', '--check', good], ['--check', path.join(dir, 'missing.md'), '--role', 'B']]) {
    const r = check(...argv);
    assert.equal(r.status, 2, argv.join(' '));
    assert.match(r.stderr, /usage: node seat-file\.mjs --check|cannot read/);
  }
  assert.deepEqual(await fs.readdir(dir), before, 'the check wrote nothing');
});

test('stripCtl drops C0, DEL and C1 characters but keeps tab and newline', async () => {
  const { stripCtl } = await import('../seat-file.mjs');
  const C = String.fromCharCode;
  assert.equal(stripCtl(`a${C(0x1b)}b${C(7)}c${C(0x9b)}d${C(0)}e${C(0x7f)}f\t\n`), 'abcdef\t\n');
});

test('a claim heading at another level or in bold or italic is refused with the exact heading form, never read as part of the previous claim', () => {
  const tail = ['', '## Checks performed', '- AC-1: ok. MET', 'Blocked: none'];
  const one = ['## B1 — first', 'Severity: LOW', 'Same shape elsewhere: none found'];
  for (const bad of ['### B2 — second', '**B2 — second**', '__B2 — second__', '## **B2 — second**', '#### B2 — second', '*B2* — second']) {
    const p = parseSeatFile(file(...one, '', bad, 'Severity: HIGH', ...tail), 'B').problems.join(' ');
    assert.match(p, /is not a claim heading; write each claim as exactly "## B<n> — <title>"/, bad);
    assert.match(p, new RegExp('line 7: '), bad);
  }
  assert.deepEqual(parseSeatFile(file(...one, ...tail), 'B').problems, []);
});

test('a real seat file with rebuttal sub-headings "### A<n>" under "## Rebuttals" stays valid', async () => {
  const real = await fs.readFile(fileURLToPath(new URL('./fixtures/seat-file/real-rebuttal-A.md', import.meta.url)), 'utf8');
  assert.match(real, /^### A1$/m);
  const p = parseSeatFile(real, 'A');
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.claims.map((c) => c.id), ['A1', 'A2', 'A3']);
});

const good = (id, severity = 'LOW') => [`## ${id} — t`, `Severity: ${severity}`, 'Basis: EXECUTED', 'Evidence strength: REPRODUCED', 'Same shape elsewhere: none found', 'Evidence:', '```', 'x.js:1', '```', ''];
const tail = ['## Checks performed', '- AC-1: ok. MET', 'Blocked: none'];
const bothGates = (...lines) => {
  const text = file(...lines);
  let validate;
  try {
    validate = validateProblems({ B: text }, null, ['B']).map((p) => p.text);
  } catch (error) {
    validate = [error.message];
  }
  return { check: parseSeatFile(text, 'B').problems, validate };
};
const refusedByBoth = (label, lines, pattern) => {
  const r = bothGates(...lines);
  assert.match(r.check.join(' | '), pattern, `check: ${label}`);
  assert.match(r.validate.join(' | '), pattern, `validate: ${label}`);
};

test('both gates refuse a claim-like heading that does not parse beside a good claim', () => {
  const fields = good('B2', 'HIGH').slice(1);
  for (const heading of ['## Finding B2', '## Claim B2:', '### Finding B2', '## [B2]', '## B2a — second', '## B-2 — second', '##\u00A0B2 — second', '##B2 — second', '### 2.', '### b2', '- **B2**', '> ## B2', '<h2>B2 — second</h2>', '## 2. B2 — second']) {
    refusedByBoth(heading, [...good('B1'), heading, ...fields, ...tail], /claim heading|attempted claim ID|not inside a claim|second "Severity:" line/);
  }
  for (const heading of ['## Finding B2', '### B2 again', '## [B2]', '## B2a']) refusedByBoth(`no fields: ${heading}`, [...good('B1'), heading, 'text', '', ...tail], /claim heading|attempted claim ID/);
  const ordinary = bothGates(...good('B1'), '### Notes on the reader', 'text', '', '## Checks performed', '### 1. Read the files', '- B1: reran the probe', 'Blocked: none');
  assert.deepEqual(ordinary, { check: [], validate: [] });
});

test('both gates refuse a second unfenced Severity, Basis or Evidence strength line in one claim', () => {
  const base = good('B1');
  for (const line of ['Severity: HIGH', 'Basis: INFERENCE', 'Evidence strength: PLAUSIBLE']) {
    const pattern = new RegExp(`second "${line.split(':')[0]}:" line`);
    refusedByBoth(`before Evidence: ${line}`, [...base.slice(0, 4), line, ...base.slice(4), ...tail], pattern);
    refusedByBoth(`after a fenced Evidence: ${line}`, [...base, line, '', ...tail], pattern);
    refusedByBoth(`after an unfenced Evidence: ${line}`, [...base.slice(0, 5), 'Evidence: read x.js:1', '**Second problem**', line, '', ...tail], pattern);
  }
  assert.deepEqual(bothGates(...base, '```', 'Severity: HIGH', '```', '', ...tail).check, []);
  const rebutted = file(...base, ...tail, '', '## Rebuttals (from A) of B claims', '### B1', 'Basis: EXECUTED', 'Evidence strength: REPRODUCED');
  assert.deepEqual(validateProblems({ B: rebutted }, null, ['B']), []);
});

test('both gates refuse a code fence opened on a list-item line', () => {
  const listed = ['## B1 — t', 'Severity: LOW', 'Basis: EXECUTED', 'Evidence strength: REPRODUCED', 'Same shape elsewhere: none found', 'Evidence:', '1. ```', '   x.js:1', '   ```', ''];
  const hidden = good('B2', 'HIGH');
  const third = ['## B3 — t', ...listed.slice(1)];
  refusedByBoth('two list fences', [...listed, ...hidden, ...third, ...tail], /opens on a list-item line/);
  for (const opener of ['- ```', '* ~~~text', '2) ```']) refusedByBoth(opener, [...good('B1'), opener, 'x', `  ${opener.slice(opener.indexOf(' ') + 1, opener.indexOf(' ') + 4)}`, '', ...tail], /opens on a list-item line/);
  const quoted = bothGates(...good('B1'), '````', '1. ```', '````', '- ```inline``` code', '', ...tail);
  assert.deepEqual(quoted, { check: [], validate: [] });
});
