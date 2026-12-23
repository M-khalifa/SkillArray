import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const markdown = readFileSync(path.join(here, '..', '..', 'comments.md'), 'utf8');
const body = markdown.split("<<'PY'\n")[1]?.split('\nPY\n')[0];

function findPython() {
  for (const cmd of ['python', 'python3', 'py']) {
    const r = spawnSync(cmd, ['-X', 'utf8', '-I', '-c', 'import ast, tokenize'], { encoding: 'utf8' });
    if (!r.error && r.status === 0) return cmd;
  }
  return null;
}

const python = findPython();
const skip = python ? false : 'python is not available';
const e9 = String.fromCharCode(0xe9);
const c7 = String.fromCharCode(0xe7);

function run(source, { args = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reader-fit-'));
  try {
    const file = path.join(dir, 'case file.py');
    if (source !== null) writeFileSync(file, source, 'utf8');
    const argv = args ?? (source === null ? [] : [file]);
    const r = spawnSync(python, ['-X', 'utf8', '-I', '-', ...argv], { input: body, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cases = [
  ['non-ascii string passes', `x = "Fran${c7}ais"`, 0],
  ['multi-line SQL string is not a docstring or comment', 'x = """a\nb\nc\nd\ne"""', 0],
  ['three-line comment block is flagged BLOCK', '# a\n# b\n# c', 1, /BLOCK/],
  ['history phrase in an inline comment is flagged without echoing it', 'x = 1  # previously secretValue', 1, /HISTORY/],
  ['four-line function docstring is flagged DOCSTRING', 'def f():\n    """a\nb\nc\nd"""', 1, /DOCSTRING/],
  ['one long comment line and a four-line module docstring pass', '#' + 'a'.repeat(210) + '\n"""a\nb\nc\nd"""', 0],
  ['syntax error is INCOMPLETE', 'x=)', 2, /INCOMPLETE/],
  ['history phrase in a docstring is flagged', '"""previously useful"""', 1, /HISTORY/],
  ['empty file passes', '', 0],
  ['no file argument exits 2', null, 2],
  ['history text inside a string literal is not a comment', 'x = """\n# previously\n"""', 0],
  ['async function docstring is checked', 'async def f():\n    """a\nb\nc\nd"""', 1, /DOCSTRING/],
  [
    'mixed fixture (SQL with non-ascii, pragma, vendor note) passes',
    `QUERY = """SELECT 'caf${e9}'\nFROM devices\nWHERE status = 'ok'\nORDER BY id"""\ndef size(row):\n    """Returns zero for a missing or null size."""\n    # Unity 4.x returns sizeTotal. Unity 5.x returns sizeUsed.\n    return row.get("sizeUsed", 0)  # type: ignore[no-any-return]\n`,
    0,
  ],
];

test('comments.md carries one python check block', () => {
  assert.ok(body && body.includes('history = re.compile'), 'checker block not found in comments.md');
});

for (const [name, source, status, pattern] of cases) {
  test(`comment check: ${name}`, { skip }, () => {
    const r = run(source);
    assert.equal(r.status, status, r.out);
    assert.ok(!r.out.includes('secretValue'), 'output must not echo comment text');
    if (pattern) assert.match(r.out, pattern);
  });
}
