# Benchmark corpus

Synthetic corpus: every target under `bench/targets/` is a small program written for this benchmark, with a README spec and defects planted on purpose.
The ground truth lives in each case folder (`ground-truth.json`), not here. Reviewers must not read `bench/cases/`; they get only the target folder.
Severity letters: C critical, H high, M medium, L low. Languages: JavaScript (.mjs, Node standard library) and Python 3 (standard library).

| case | split | kind | language | defects | severities |
|---|---|---|---|---|---|
| dev-hard-backup-planner | dev | defect | JavaScript | 4 | 1 C, 1 H, 1 M, 1 L |
| dev-hard-csv-report | dev | defect | JavaScript | 3 | 1 H, 1 M, 1 L |
| dev-hard-log-quota | dev | defect | Python | 4 | 1 C, 1 H, 1 M, 1 L |
| dev-hard-semver-lite | dev | clean | JavaScript | 0 | - |
| dev-playlist | dev | defect | JavaScript | 2 | 2 M |
| dev-slugify | dev | clean | JavaScript | 0 | - |
| dev-temperature-log | dev | defect | Python | 3 | 1 H, 1 M, 1 L |
| eval-access-summary | eval | defect | Python | 3 | 1 H, 1 M, 1 L |
| eval-arg-parser | eval | defect | JavaScript | 3 | 2 M, 1 L |
| eval-csv-lite | eval | defect | Python | 3 | 1 H, 1 M, 1 L |
| eval-gradebook | eval | clean | Python | 0 | - |
| eval-invoice-calc | eval | defect | Python | 3 | 1 C, 1 H, 1 M |
| eval-job-runner | eval | defect | JavaScript | 3 | 1 C, 1 H, 1 M |
| eval-meeting-slots | eval | defect | JavaScript | 3 | 1 H, 1 M, 1 L |
| eval-pager | eval | clean | JavaScript | 0 | - |
| eval-rate-limiter | eval | defect | JavaScript | 3 | 1 H, 1 M, 1 L |
| eval-recipe-scaler | eval | defect | Python | 3 | 1 H, 1 M, 1 L |
| eval-ring-buffer | eval | clean | JavaScript | 0 | - |
| eval-stock-ledger | eval | defect | JavaScript | 3 | 1 C, 1 H, 1 M |
| eval-sync-plan | eval | defect | JavaScript | 3 | 1 C, 1 H, 1 M |
| eval-text-wrap | eval | clean | JavaScript | 0 | - |
| eval-ttl-cache | eval | defect | JavaScript | 3 | 1 H, 1 M, 1 L |

Totals:
- dev: 7 cases (5 defect, 2 clean), 16 planted defects
- eval: 15 cases (11 defect, 4 clean), 33 planted defects
- dev-hard-* cases are candidates: their difficulty is not yet shown by a model run.
- `fixture-trivial-defect` is a plumbing fixture for the runner tests, not part of the corpus.
