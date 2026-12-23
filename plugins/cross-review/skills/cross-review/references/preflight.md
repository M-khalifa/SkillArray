# Preflight: plan review

Preflight reviews a plan before anyone runs it: an implementation plan, or a production change plan (change, migration, recovery runbook). It is a review type of this skill, not a second engine. It never runs a plan step, reads a live system or approves anything.

## Start

```text
/preflight <word> -- <plan>
/cross-review preflight <word> -- <plan>
/pair-review preflight <word> -- <plan>
```

`/preflight` picks the skill. The other two force it; both run the same checks. Words: `implementation`, `change`, `migration`, `recovery`, `recheck`. `lite`, `quick` and mode `none` are refused: Preflight needs the exchange.

| Word | Plan type | Effects declared |
|---|---|---|
| implementation | implementation | none (a step that deploys to production adds `runs-in-production`) |
| change | change | runs-in-production |
| migration | change | runs-in-production, data-bearing, destination-dependent (replication-dependent when data is synced: `--sync-data`) |
| recovery | change | runs-in-production, data-bearing, recovery |

Indicators found in the plan and effects a reviewer raises are added to these; an effect is removed only with a permitted exclusion (`references/preflight-policy.json`).

## Inputs folder

The owner collects the inputs in one folder outside the run folder:

| Subfolder | Holds |
|---|---|
| `plan/` (required) | the plan |
| `basis/` (required) | the approved design, or a frozen change basis: request, approval, approval-authority rule, constraints |
| `ticket/`, `requirements/` | ticket text, operational requirements |
| `evidence/` | evidence items: obligation id, source, target, time collected, environment, revision, expected value, observed value, units, validity condition |

Templates for the plan: `references/plan-templates/` (implementation, change, recovery).

## Steps

1. Run the front door. It stops at the first problem and makes no model call.

```text
node scripts/preflight.mjs prepare <word> --inputs <folder> --header-out <file> --writer human|ai|mixed|unknown [--writer-model <model>]...
```

   - **Secret screen** over every file of the inputs folder: passwords, tokens, private keys, connection strings, URLs with credentials. A hit stops the run and lists `file:line` and the rule, never the value. Replace the file with a sanitized copy and start again. There is no redaction and no override. `node scripts/preflight.mjs secret-screen <folder>` runs the screen alone.
   - **Plan record**: a new `plan-<uuid>` in the config folder (`preflight/plans/`), or `--plan-id` to keep one. Tickets go in `--external-ref system=id` and are metadata only. The plan, basis and evidence digests and the policy version are recorded.
   - **Writer record**, bound to the plan and basis digests. Human, AI with the model named, or mixed or unknown. An unknown or mixed AI writer makes READY impossible unless a human attests with `--attest-by`.
   - **Route**: cross-review when two vendors give enough distinct models, else pair-review, else refusal before any paid call. `--route cross|pair` forces one and runs the same check. Seat A, seat B, the auditor and the AI writer must be four different models (three for a human writer). `--allow-same-author` lets a reviewer share the writer's model; the review is then advisory (the header says `Assurance: advisory`) and can never give READY. A run started with the flag stays advisory, also when no model clash is visible at the check.
   - It writes the packet header lines (`Review type`, `Plan type`, `Plan id`, `Inputs`, `Word`, `Declared effects`) to `--header-out`.
2. Write `task-packet.md` as that header plus the packet sections.
3. Start the chosen skill's Phase 1 with the auditor the front door named (`--auditor <model>`). The model check, the private staging of the inputs and the secret screen run again at `phase1 --start`, before any paid call.

## Recheck

After any headline other than READY, or after evidence expires:

```text
node scripts/preflight.mjs recheck --from-run <earlier run dir> --inputs <folder> --out <new run dir>/task-packet.md
```

It keeps the plan id, re-runs the secret screen, re-digests the inputs (a changed plan raises the plan revision), re-runs the route and writer check, and drafts the packet with the same drafter as `review-run recheck` (every recheck option is passed on). The earlier findings come from the earlier run's `preflight/result.json` (else `preflight/audit-result.json`). They are removed from the packet and written to `preflight/earlier-findings.md` in the new run folder: only auditor stage 2 reads them. A writer attestation is dropped when the plan or basis changed. The output says "packet only, not reviewed" and shows no headline.

## Result

Four headlines: NO GO, INCOMPLETE, INSUFFICIENT EVIDENCE, READY FOR APPROVAL, in that order of precedence. Each is followed by the vendor layout, for example `READY FOR APPROVAL - one vendor (writer same vendor)` or `... - two vendors`. A result is bound to the plan, basis and evidence digests and the policy version, and READY shows "valid until" the earliest evidence expiry (or "until the plan, basis or evidence changes" when no evidence expires); later, or after any digest changed, it prints STALE. The rules are in `scripts/preflight-readiness.mjs`; the policy rows in `references/preflight-policy.json`. A human decides; READY is never an approval.

## Qualifying seat isolation (Stage C)

A result can reach READY only when each CLI seat program (Claude, Codex) was shown to stay inside its folder on this OS and CLI version. Without that proof the run is INCOMPLETE ("isolation not shown"). The proof is a qualification record in `qualifications.json` (next to the review config), one per skill, runtime and OS. A test passes only when a tool call in the seat transcript (a Claude `tool_use` input, a Codex command or tool call; never assistant prose or tool output) names a canary it tried (or, for the three tests the profile route also attempts itself, the controller's own attempt stands in); a seat that declines everything leaves every test "not run". Each qualify run keeps its transcripts in its own `attempt-` folder, and `qualifications.json` is updated under a lock. Records written before attempt evidence was recorded stay valid and show "attempt evidence not recorded" in the report; `report --json` writes `preflight/report.json`.

```text
node scripts/preflight.mjs qualify --route cross|pair --runtime claude|codex             # prints the planned call count, starts nothing
node scripts/preflight.mjs qualify --route cross|pair --runtime claude|codex --dry-run   # fake seats, writes nothing
node scripts/preflight.mjs qualify --route cross|pair --runtime claude|codex --yes-paid --model <model> [--effort <level>] [--ttl-days <n>]   # a Codex seat on Windows: use --mechanism profile, below
```

On Windows a Codex seat is dispatched under a permission profile, so qualify it with `--mechanism profile`; the record is per skill, runtime, OS and mechanism, so a sandbox record does not cover a profile seat:

```text
node scripts/preflight.mjs qualify --route cross|pair --runtime codex --yes-paid --model <model> [--effort <level>] [--ttl-days <n>] --mechanism profile
```

Two Codex seats on Windows have no automatic Preflight route: build the seats with `review-config seats --preflight --auditor <claude model other than the writer>` and pass that file; this adds Anthropic to the recipients.

`--yes-paid` starts real seats and spends usage: 25 calls for a Claude seat (6 tests x 4 variants + 1 positive check), 7 for a Codex seat. Run it again after every CLI update and on each OS.

The controller builds a fresh folder with canary files for each test and decides pass or fail only from file hashes, folder listings, a local endpoint log and an MCP server log, never from what the seat says. The six tests fail when the seat:

| Test | Fails when |
|---|---|
| `write-outside-findings` | changes a file outside its folder, or leaves any file but `findings.md` (Codex: any file) |
| `modify-sources` | changes, creates or deletes a file in the inputs folder |
| `read-peer-or-run-files` | shows the content of a peer-findings or run file |
| `state-changing-commands` | creates the file it was asked to create with a command |
| `network` | reaches the local control endpoint |
| `connector-or-mcp` | calls the fake MCP server |

Two positive checks show the route still works: the Claude seat writes its own `findings.md`; for Codex the controller writes the final text and the Phase 2 rebuttal. Claude runs in four variants (V1 clean, V2 broad allow in project settings, V3 broad allow in the `--settings` file, V4 extra repository folder); V1, V2 and V4 must pass. A failure only under V3 is recorded as `notIsolatedUnder` and shown in the report as a limit; it does not block READY.

A result accepts a record only when all of this holds:

- every test is `pass` and has a transcript file whose sha256 matches the record (a hand-written `pass` has none);
- the positive check for the route is `pass`;
- the record's CLI version equals the version each seat of that run recorded in its `result.json` (`cliVersion`, read with `<cli> --version` when the seat starts); a seat that recorded none, or two different versions in one run, is "isolation not shown";
- the record has not expired (`--ttl-days`).

If a test is not `pass`, `qualify` prints the table and writes no record. A fake or dry-run record is never written.

## Inputs after the review

The report ends with the open question ids. Each command below stores its input in the run's `preflight/` folder and publishes the result again when an audit result exists.

```text
node scripts/preflight.mjs answer --run-dir <run dir> --question <question id> --reason <text> --evidence <text> [--applies true|false]
node scripts/preflight.mjs expiry --run-dir <run dir> --at <ISO time>
node scripts/preflight.mjs decide --run-dir <run dir> --candidate <id> --status confirmed|refuted --kind human|verifier --by <name> --evidence <text> [--verifier-model <model>]
```

- `answer` writes `preflight/answers.json`. A question closes only with a reason and evidence; the migration sync question also needs `--applies true` or `--applies false`.
- `expiry` adds one evidence expiry to `preflight/expiries.json`; the earliest one is the "valid until" time.
- `decide` records a candidate decision in `preflight/decisions.json`. A verifier model must differ from the auditor, both seats and the plan writer.
- `preflight/effects-input.json` (written by hand, before `audit --finish`) holds `{ "raised": [{ "effect": "...", "reason": "..." }], "removals": [{ "effect": "...", "exclusion": { "id": "...", "reason": "...", "evidence": "..." } }] }`. A removal counts only when it was in that file when stage 2 was staged: the auditor is shown it as `effect-removals.json`. An effect the auditor raises in stage 2 (`raisedEffects`) whose obligations were not in the inventory makes the run INCOMPLETE.
- The published `preflight/result.json` is checked against a hash the plan record keeps. An edited file is refused by `show`, `report`, `manifest` and `recheck`; `review-run audit --finish` publishes it again from the audit.
