# Cleaning up code comments and docstrings

Cut model-written comments down to what a developer would have typed. Change comments and docstrings only. Never touch logic, identifiers or log strings.

## Scope

By default, work only on comments on lines the current change adds or modifies.

- For tracked working files use `git diff -U0 HEAD --` so staged and unstaged changes share one set of line numbers. For a named base use `git diff -U0 <base>...HEAD --` against HEAD. Verify line positions before editing a dirty file. If HEAD is unavailable, confirm scope first.
- Untracked new files count as fully added: `git ls-files --others --exclude-standard`.
- Skip test files: paths under `tests/` or `test/`, and `test_*.py`, `*_test.py`, `*.test.*`, `*.spec.*`, `conftest.py`.
- Go wider only when the user asks ("whole file", "include tests", or a named test file).
- If the user pastes code, clean exactly what was pasted.
- If there is no diff and no code given, say so and ask what to target. Do not scan files.
- At the end, report how many comments you skipped as out of scope, as a count.

## Limits

These are defaults. If the user's CLAUDE.md or project instructions set different comment-length rules, follow those instead (the check below still uses the defaults).

Measure; do not estimate.

| Thing | Limit |
|---|---|
| Inline comment | 1 line. 2 only if the second says something the first cannot. |
| 3+ line comment | Only for a constraint that affects behavior and is not visible in the code. Rare. |
| Docstring | 1 line. 3 at most, and only for a public contract. |
| Facts per comment | 1 |
| Module docstring | 10 lines |

## Delete before you rewrite

Delete the comment if it restates the next line, repeats the signature, explains why correct code is correct, or says what the function obviously does. A deleted comment counts as a success.

## Protect meaning

Always keep tool directives (`# type: ignore`, `# noqa`), doctests, encoding lines and license headers. Always keep exact field names, error strings, units and numbers; a constraint a maintainer might miss; and an outside constraint (vendor API shape, protocol rule, hardware limit). Cutting a real warning is worse than leaving a long comment. A vendor or version fact in the old comment ("field name differs between Unity 4.x and 5.x") is an outside constraint: keep it in short form even if the implementation differs. Flag the discrepancy for verification.

## No history, ticket IDs or package versions

Comments describe the code now. Remove `used to`, `previously`, `formerly`, `the old code`, `this was changed`, `before this fix`, ticket IDs and package versions. If a past bug matters, state the constraint it taught, not the story.

When you edit an existing comment, replace it. Never add your reason under the old one.

```python
# BEFORE
# Fix for BUG-4821: get_target_wwns_from_port_group lives on system,
# not provisioning, per PyU4V 10.2.0.2 source (verified against installed SDK).

# AFTER
# get_target_wwns_from_port_group is on system, not provisioning
```

## Check accuracy

A docstring that describes the code wrongly is worse than none. Read the code. If the comment and the code disagree, tell the user: the comment may describe the intended behavior, so the code may be the bug. Fix the wording only when the intended behavior is clear. Report traps you notice, such as `.get(key, default)` not falling back on a present `None`. Do not change the code.

## Process

1. List the files in scope.
2. For each file, read its diff and rewrite only the comment lines the change adds or modifies.
3. Read the file once, fix every in-scope comment, and write it once.
4. Run the check below on each edited Python file only. If unavailable, report the check as incomplete. Review flags against the limits and protected content above. Fix in-scope violations, rerun and explain any remaining flags. Never delete required information to clear a flag.
5. Use the appropriate project checks for each language.

## The check

HISTORY flags phrases for review. "Used to" can express purpose rather than history. BLOCK flags include permitted long constraints. Check ticket IDs, package versions and the line limits manually as well.

Save the block as `check.sh` in a temporary folder and run `bash check.sh path/to/file.py`. Exit 0 means PASS, 1 means review the flagged lines, 2 means the check could not run. It reads whole files: fix flags on in-scope lines, and report flags on other lines without fixing them.

```bash
python -I - "$@" <<'PY'
import ast, io, re, sys, tokenize

if len(sys.argv) < 2:
    sys.exit(2)
history = re.compile(r'\b(used to|previously|formerly|the old code|before this fix|this was changed)\b', re.I)
status = 0

def flag(line, kind):
    global status
    status = max(status, 1)
    print(f"{path}:{line} {kind}")

for path in sys.argv[1:]:
    try:
        with tokenize.open(path) as f:
            src = f.read()
        tree = ast.parse(src, filename=path)
        last = -2
        for t in tokenize.generate_tokens(io.StringIO(src).readline):
            if t.type != tokenize.COMMENT:
                continue
            line, col = t.start
            if history.search(t.string):
                flag(line, "HISTORY")
            if not t.line[:col].strip() and t.string.strip("#-= "):
                if line != last + 1:
                    start = line
                if line == start + 2:
                    flag(start, "BLOCK")
                last = line
        for node in ast.walk(tree):
            if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                doc = ast.get_docstring(node, clean=False)
                if doc is None:
                    continue
                line = node.body[0].lineno
                if history.search(doc):
                    flag(line, "HISTORY")
                if sum(bool(s.strip()) for s in doc.splitlines()) > (10 if node is tree else 3):
                    flag(line, "DOCSTRING")
    except (OSError, SyntaxError, UnicodeError, tokenize.TokenError, ValueError) as e:
        print(f"{path}: {type(e).__name__}", file=sys.stderr)
        status = 2
print(("PASS", "REVIEW", "INCOMPLETE")[status])
sys.exit(status)
PY
```
