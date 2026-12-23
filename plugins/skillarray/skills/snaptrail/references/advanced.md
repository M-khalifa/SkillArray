# SnapTrail: other commands

The engine is located as in step 1 of `SKILL.md`. `node <script> --help` lists every option. None of these calls a model.

## Earlier records

```text
/snaptrail <history|compare|changes|export> [options]
```

`history`, `compare`, `changes` and `export` only read earlier `snaptrail.json` records under `--dir` (`compare` takes two records with `--a` and `--b`). `export` writes one file (`--out`) and never overwrites it.

## Snapshots and stale checks

```text
/snaptrail snapshot --target <dir> --label <name> --out <store dir>
/snaptrail delta --from <snapshot> --to <snapshot> [--out <file.md>] [--json]
/snaptrail link --snapshot <snapshot> (--run <review run dir> | --plan <plan>)
/snaptrail check --snapshot <snapshot> --target <dir>
```

- `snapshot` writes a write-once manifest (path, size, sha256 per file, tree digest; no contents; secret-like names such as `.env` and `*.pem` by name only).
- `delta` lists added, removed and changed files.
- `link` records which review run or plan used a snapshot and whether the run's `snapshotHash` matches.
- `check` reports freshness and link validity on separate lines. It exits 1 when the target no longer matches, a linked review was made on other bytes (`link mismatch`) or cannot be tied to the snapshot, or a plan link has no path (`link unknown`), or a linked plan changed, is missing or unreadable (`plan stale`). A fresh target never hides a link problem. When the target no longer matches it reports each linked record as "evidence stale". Run `check` before relying on an old review.
