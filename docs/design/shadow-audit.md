# Shadow audit: measuring the exchange on real code reviews

The fork command and the import exist. No paid shadow audit has been run.

## Question

Does the Phase 2 exchange change cross-review results enough to pay for it? It costs about 12-15% of a run's new
tokens (stored runs).

Base rates, by set:

- 48 stored runs were imported by the Lab: 47 full runs and 1 lite run.
- The 47 full runs hold 949 Phase 1 claims. The exchange disputed 22 (2.3%). The audit rejected 5, all after a dispute.
- A separate earlier dry run read 44 stored runs and found 7 with current-format (1.3.0) first passes; 5 of those 7
  targets had changed since. How this set of 44 relates to the 48 is not recorded.

Nothing stored shows what an auditor decides with no exchange, and older runs cannot be re-audited, so only new runs
count.

## Step 0: a free bound

Label the 22 disputed claims by hand (valid, false, unclear). Removed false alarms are at most the false ones among
the 5 rejected; lost valid findings are at most the valid ones among those 5. It bounds one direction only and is no
reason to skip the pairs.

## Method

For each new full adversarial code review on 1.3.0 or later (the full arm), fork it and run one more audit with no
exchange (the lite arm). `bench/evolution.mjs import` pairs the two runs by their Phase 1 files.

### Fork recipe

`node bench/shadow-fork.mjs --from <full run> --out <new run folder>` builds the fork. It starts nothing.

- Only runs with mode `adversarial`, no falsification pass, no accepted drift, no redaction round and an unchanged
  target qualify. A run whose Phase 1 files name its own run folder is refused: the fork's auditor would see where the
  full results are.
- Copied: only what the audit and the manifest read (`run.json`, the task packet and rules, the launch records and
  `phase1/`), with `phase1/original/*` restored as the seat files. So `native-agents.json`, `phase2/`, `phase3/`,
  `manifest.json` and the full run's reports stay behind.
- `phase3-private/seat-to-audit-label.json` is kept, so both arms use the same seat-to-letter coin flip.
- `run.json`: mode `none`, its paths moved to the new folder, so the auditor gets a new empty input folder.
- `auth.json` and `attempts.jsonl` are kept unchanged, so the source run's launches stay counted. The shadow audit is
  one more launch. The fork never raises a call limit; it says so when the limit is already used, and the gate then
  refuses the shadow audit. A native auditor needs `--finish --redispatch`, or its prompt attaches to the full run's
  launch and leaves no record of its own.
- `shadow-source.json` records the source run, the Phase 1 digest and the label-file hash.

Then run the printed commands: `audit --prepare`, `shadow-fork.mjs --check` (the two auditor inputs may differ only by
the exchange text), `audit --finish` with the same auditor model and effort (the one paid call), `manifest`, then
`import`.

## Decision rule

Pre-registered: fixed before the first shadow audit, applied once, not changed after results are seen.

- **Unit:** one review (a pair). Repeated reviews of the same target are one cluster and count once; a cluster has an
  event when any of its pairs has one.
- **Informative pairs only:** at least one Phase 1 claim. Empty pairs are counted apart.
- **Events**, labelled blind to arm (the labeller sees the claim, not which arm kept it):
  - Harm-1: lite drops a valid item the full run kept.
  - Harm-2: lite keeps a false item the full run removed.
  - Gain-1, Gain-2: the mirror images (lite keeps a valid item the full run dropped; lite drops a false item the full
    run kept).
  - Downgrade: a HIGH or CRITICAL finding that is settled in the full run (agreed or refuted) and unresolved in lite.
- **Comparison:** keep or reject only. Lite cannot settle by concession (review-protocol.md) and the skill is not
  changed for this test, so Downgrades are reported as their own count and do not enter the rule.
- **Noise floor:** before the pairs, a second full-run audit on 10 pairs gives the audit-to-audit disagreement rate.
  `shadow-fork.mjs --repeat` builds it (same mode, same auditor input); compare it with its source by hand.
- **One look at 60 informative code-review clusters** (repeat reviews of a target add none):
  - Adopt lite for code reviews when the exact one-sided 95% upper bound on the per-pair Harm rate is at most 5% and
    no Harm event involves a HIGH or CRITICAL item. At 60 clusters this needs zero Harm events (bound about 4.9%; one
    event gives about 7.7%).
  - Keep the exchange on any HIGH or CRITICAL Harm event, or when the Harm rate exceeds the noise floor plus 5%.
  - Otherwise inconclusive. Equivalence is never reported.

Audit-to-audit noise alone can produce a Harm event and block adoption; that errs toward keeping the exchange.

## Cost

One auditor run per pair, about 15-24% of a review's new tokens in stored runs: 10 for the noise floor and 60 for the
pairs. Both need the owner's approval. At the stored pace 60 code-review pairs take two to three months, longer if
reviews repeat a target.

## Limits

- The second audit runs later than the first. The auditor never sees the full run's results.
- A native auditor needs a host agent per shadow audit; a CLI auditor does not.
