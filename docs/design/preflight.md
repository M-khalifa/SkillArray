# Preflight: plan review for SkillArray (design v4)

**Status**
- DRAFT v4, 2026-12-13. Replaces v3 FINAL, v3.1 and v3.2 (kept unchanged as history). Nothing built; target after 1.3.
- Fixes every finding F1-F23 of the review in `runs\2026-12-13_preflight-design`; section 18 maps each one.
- Kept: D1-D11; D12 two different models, same or different vendor, neither the writer; D13; D14; D15 (Logtop not in
  1.3). D16 open (section 13). "MUST" = mandatory. Web sources are the reviewers'; not re-fetched; URLs kept.

## 1. What Preflight is
- **What it reviews.** A plan, before anyone runs it: an implementation plan, or a production change plan (maintenance,
  migration, DR or restore runbook).
- **How.** Preflight is a review type of the existing engine, not a new engine. Two seats review blind, swap findings
  (exchange), then a fresh auditor re-checks every claim. Preflight adds: plan questions, a fixed evidence policy,
  effects (risk classes), a timing check, an auditor coverage step and a four-headline result.
- **What it never does.** Run a plan step, read live systems or approve anything. A human decides.

**Entry points.** All three use one shared word table and one eligibility check (section 8).

| Command | What it does |
|---|---|
| `/preflight <word> -- <plan>` | Front door. Picks cross-review or pair-review (section 8), then runs it with `Review type: preflight` |
| `/cross-review preflight <word> -- <plan>` | Same review, forced onto two vendors |
| `/pair-review preflight <word> -- <plan>` | Same review, forced onto one vendor, two models |

Words: `implementation`, `change`, `migration`, `recovery`, `recheck` (section 3 and section 11).

**Name.** The setup check stays `ready.mjs`. The old `scripts/preflight.mjs` forwarding file is removed in the same
release that ships Preflight, with one changelog line.

**Quick mode.** The new cross-review "quick" option (blind passes plus auditor, no exchange) is NOT allowed for
Preflight. A `quick` request with the preflight review type is refused before any paid call. Reason: no data yet shows
the exchange adds nothing for plans. The Stage B trial keeps pass-1 output, so the owner can revisit this later.

**Flow.** Plan, basis and evidence -> `/preflight <word>` -> model check (refuse before any paid call if it fails) ->
review -> headline. Any headline other than READY -> fix the plan or evidence -> `/preflight recheck`. READY -> a human
approves or not -> the change runs outside SkillArray.

## 2. Inputs and identity
**Packet lines.** `Review type: preflight` and `Plan type: implementation | change`. A missing, unknown or duplicated
plan type gives INCOMPLETE (structure report only). The front door writes both lines from the word.

**Identity.** Every plan gets its own internal id. Tickets are metadata only.
- `planId` = `plan-` + `crypto.randomUUID()`, made at the first Preflight of a plan, stored in
  `<config dir>/preflight/plans/<planId>.json` (outside every run folder and the seats' reach). `planRevision` rises
  when the plan digest changes. `externalRefs`: `{ system, id }` strings (`{ "system": "change", "id": "CHG0012345" }`).
- `planDigest`, `basisDigest`, `evidenceDigest`: SHA-256 of the files actually sent. `policyVersion`, `runId`.
- An external ref is never a storage key; two plans on one ticket get two planIds; `plan-` cannot collide with A1, F1, R1.

**Sources.** The owner or controller builds the packet: the approved design, or a frozen change basis (request,
approval, approval-authority rule, constraints), plus ticket and operational requirements. Blueprint never writes it.
**Evidence items** (collected beforehand by the owner) name: obligation id, source, target, time collected,
environment, revision, expected value, observed value, units, validity condition (for example "valid 24 h").

**Secret screen (before any paid call).** A script scans every staged file for credential patterns (passwords,
tokens, private keys, connection strings). Any hit stops the run and lists file and line. The operator replaces the
file with a sanitized copy and starts again. No automatic redaction. The digests are taken on the files actually sent.
Precedent: tfscout masks sensitive values "before anything is sent to an LLM"
(https://github.com/marketplace/actions/tfscout, cited by reviewer B).

## 3. Effects, words and the evidence policy
**Effects** are risk classes, separate from the plan type. Each effect has its own policy row; no row, no effect.

| Effect | Meaning |
|---|---|
| runs-in-production | at least one step changes a production system |
| data-bearing | a target holds data that matters |
| destructive | a step deletes or overwrites data |
| irreversible | a step cannot be undone by Reverse |
| destination-dependent | success depends on a target's capacity or state |
| replication-dependent | success depends on sync, lag or a replication pair |
| service-affecting | a service runs degraded or stops during the work |
| access-affecting | identity, RBAC, LDAP, keys or admin access change |
| recovery | DR, restore or failback runbook |

"configuration-only" from v3 is removed: it had no obligations and could be read as a low-risk label.

**Effective effects** are the UNION of: (1) declared by the word or the packet; (2) **indicator questions** from a
script over the plan's steps (delete, drop, move, cut over, re-point writes, change retention or replication, deploy
to production, a target that holds data, more than one system); (3) raised by a seat or the auditor, with a reason.
- An indicator only opens a question; an open question blocks READY until answered with reason and evidence.
- Removing an effect needs a permitted exclusion, reason, evidence and auditor visibility. The packet can add
  obligations, never remove them.
- An implementation plan that deploys to production gets `runs-in-production`, so the production rows apply to it.
  The plan type does not switch them off.

**Words**

| Word | Plan type | Declared effects |
|---|---|---|
| implementation | implementation | none (indicators may add runs-in-production) |
| change | change | runs-in-production |
| migration | change | runs-in-production, data-bearing, destination-dependent; replication-dependent when data is synced (asked once, or raised by an indicator) |
| recovery | change | runs-in-production, data-bearing, recovery |
| recheck | from the earlier run | from the earlier run (section 11) |

**Evidence policy (fixed, versioned).** `recovery` reviews a runbook in advance, never during a live incident.

| Applies to | Obligations |
|---|---|
| All plans | frozen basis and target; scope; owners; requirement mapping; dependency order; a measurable check and expected result per step; assumptions; open risks with an owner. Optional: recent incidents and failed or rolled-back changes on the same systems, which the plan must then address |
| Implementation | design and repository revisions; paths or NEW; a test or characterization step first; runnable prerequisites; an expected result not taken from the code being written |
| runs-in-production | blast radius; window; timing per section 4 (deadline, worst-case step times, rollback time per step, point of no return); abort triggers with a named decision owner; recovery strategy per step (Reverse, Restore, Reconcile, Fail forward, Irreversible); post-checks; observation period; communication; **schedule check**: a dated change-calendar extract or owner attestation covering overlapping changes and freezes on the same systems and shared dependencies; **approval authority**: the authority named in the basis matches the rule in the basis for these effects |
| data-bearing or destructive | RPO/RTO; recovery shown to work, with time and consistency (a successful backup job is not enough); writes after cutover; partial completion; safe retries; a timed-out step that succeeded remotely; rollback failure |
| destination or replication | headroom in comparable units; sync status; lag bound; measurement time; cutover tolerance |
| service-affecting | capacity while redundancy is reduced (for example one controller, path or fabric down), in comparable units; monitoring that shows each abort trigger; alerts routed to a named responder on duty in the window; vendor support if the plan depends on it |
| access-affecting | a break-glass or out-of-band access path, with the date it was last tested; a check right after the step that operators still get in |
| irreversible | a named point of no return with a go/no-go check just before it (section 4) |
| recovery | (also gets the data-bearing row, and the destination or replication row when recovery uses replication; "window" and rules 1-3 are replaced by section 4 rule 4) declaration criteria and who may declare; notification and roles; approved service recovery order by business priority; recovery resources available for that order (DR capacity, hosts, licences); cross-system order (storage, hosts, databases, applications) with consistency points; combined schedule meets each service's RTO and RPO (section 4); failback: who owns writes, resync, consistency check before traffic is reversed; date and result of the last DR test against RTO/RPO |

Sources for the new rows (reviewer-cited, not re-fetched):
- Schedule and authority: ITIL 4 "managing the change schedule"
  (https://docs.aws.amazon.com/wellarchitected/latest/change-enablement-in-the-cloud/change-enablement-in-itil4.html),
  https://support.atlassian.com/jira-service-management-cloud/docs/what-is-the-change-calendar/ . Capacity, monitoring:
  https://sre.google/sre-book/launch-checklist/ .
- Recovery priority and resources: NIST SP 800-34 Rev. 1, sections 3.2.1-3.2.3
  (https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-34r1.pdf). Activation and reconstitution phases:
  secondary source only (https://oa.mo.gov/sites/default/files/CC-ContingencyPlanTestingTrainingExerciseMaintenance.pdf).
- Recent incidents: https://www.servicenow.com/docs/r/XRgEFx7nPN6ciT_BBIvnbg/g0zEp0kSvlV9SHvaC1Tdlg ; BMC HelixGPT
  Change Risk Advisor (HTTP 403, search-result text only, UNVERIFIED). ISO 22301: not checked by anyone.

## 4. Timing rule (production plans)
v3 used one formula: window end minus one recovery time. That is wrong in two ways: the outage limit can end before
the window, and rollback after a cutover takes longer than rollback before it. v4 checks every step.

**What the plan states** (the timing table, part of the runs-in-production row):
- `D` = the **deadline**: the EARLIEST of (a) window end; (b) the earliest outage start plus the allowed outage
  (permitted downtime; for a recovery plan, RTO counted from declaration); (c) any other hard deadline in the basis
  (business opening, a dependency, a contract, a freeze start). For steps before the outage starts this is
  conservative, on purpose.
- For each step `k` on the critical path: worst-case duration `d(k)`, and `R(k)` = worst-case time to roll back
  **everything done up to and including step k** to a safe state. `R(k)` normally grows as the plan advances.
- `E` detection and escalation, `V` validation after rollback, `Vf` post-checks after the forward path, `C`
  contingency. One value each for the plan.
- `T(k)` = planned start + `d(1)` + ... + `d(k)`: worst-case finish of step `k`.
- `P` = the point of no return: the first step with strategy Irreversible or Fail forward.

**Rules (deterministic, checked by plan-check.mjs when the table is filled; by the seats and auditor otherwise)**
1. **Abort fits.** For every step `k` before `P`: `T(k) + E + R(k) + V + C <= D`. The latest safe abort for step `k`
   is `A(k) = D - (E + R(k) + V + C)`. Its abort trigger must be observable by `A(k)`.
2. **Forward fits.** `T(last) + Vf + C <= D`.
3. **Point of no return.** If the plan has a `P`, it MUST have a go/no-go check at a stated time `G` just before `P`.
   The go condition: all checks so far passed and `G + (worst-case time of P..last) + Vf + C <= D`. Rule 1 does not
   apply after `P`; rule 2 must hold. A data-bearing step at or after `P` needs recovery shown to work (section 3).
4. **Recovery plans.** No window. `D` per service = declaration time + that service's RTO. Rule 2 must hold per
   service, in the approved recovery order, with the shared resources counted once. A failback run as a planned change
   uses rules 1-3 with its own window.

A rule that does not hold sets the obligation "critical-path timing" to FAILED, which gives NO GO (section 7).

**Worked example.** Window 22:00-03:00. Outage starts 01:00 at the earliest; allowed outage 90 min. So `D` = earliest
of 03:00 and 02:30 = **02:30**. `E` 8, `V` 15, `C` 10.

| Step | Worst-case finish `T(k)` | `R(k)` | `T(k)+E+R(k)+V+C` | Latest safe abort `A(k)` | Result |
|---|---|---|---|---|---|
| 2 final sync | 00:50 | 10 min | 01:33 | 01:47 | fits |
| 3 cutover (re-point hosts) | 01:25 | 35 min | 02:33 | 01:22 | FAILED: 3 min late |

v3 would have said "observable by 01:52" (03:00 minus 68 min) and passed this plan. The fix for the plan: shorten
step 3, start earlier, or make step 3 the point of no return with a go/no-go check before it.

## 5. Evidence states
Each obligation gets exactly one state. "A file exists" never means SATISFIED.

| State | Meaning |
|---|---|
| SATISFIED | examined, applies to this target and revision, current, observed value meets the expected one |
| FAILED | examined, and the observed value does not meet the expected one |
| MISSING | no evidence |
| EXPIRED | older than its validity condition, or the basis changed after collection |
| MISMATCHED | for another target, environment, cluster or revision |
| CONTRADICTORY | two items disagree and nothing settles which holds |
| PARTIAL | covers only part of the obligation |
| NOT_CHECKED | exists but nobody compared it with the expected value |
| NOT_APPLICABLE | a policy-permitted exclusion with a reason (and evidence where the policy asks), visible to the auditor |

Any other or malformed state is UNKNOWN (never SATISFIED). An exclusion the policy does not permit is INVALID.

## 6. Who sets states, and how every finding reaches the result
v3 never said who sets an obligation state, and a confirmed finding outside two blocker kinds changed nothing. v4:
- **Seats propose** a state for each obligation, with evidence. **Auditor stage 2 sets the final state** of every
  obligation. A script checks that each obligation has exactly one final state.
- **Every finding the audit confirms** (from a seat, the reconciliation, auditor stage 1, or a confirmed candidate)
  MUST carry exactly one readiness effect, set by the auditor:

| Effect | Use when | Result |
|---|---|---|
| `sets-state <obligation id>` | the finding is about an obligation | that obligation's final state (FAILED, PARTIAL, ...) |
| `defect` | the plan is wrong as written: wrong order between systems, a check that does not test what it claims, a missing step, a requirement the plan does not cover | NO GO reason "confirmed defect" |
| `evidence-gap` | the plan may be right but cannot be shown right with what was given | INSUFFICIENT EVIDENCE reason |
| `editorial` | it changes no step, check, order, timing or evidence | no reason; listed in the report |

- A confirmed finding with no effect, or a `sets-state` that does not match the final state, is malformed: one repair
  call, then INCOMPLETE. A HIGH or MEDIUM seat finding marked `editorial` is listed first as "downgraded by the auditor".
- Unmapped or narrowed requirements found only by auditor stage 1 are candidates (section 10, step 7) until confirmed.

## 7. Readiness and the result
```text
reasons = []
for o in obligations(effectiveEffects, policy):
  s = finalState(o) if finalState(o) in KNOWN_STATES else UNKNOWN
  if s == FAILED: reasons += NOGO("check failed: fix the plan", o)
  elif s == NOT_APPLICABLE and not validExclusion(o): reasons += INSUFF("invalid exclusion", o)
  elif s not in {SATISFIED, NOT_APPLICABLE}: reasons += INSUFF(s, o)       # MISSING EXPIRED MISMATCHED ...
for f in confirmedFindings():                                                # seats, reconciliation, candidates
  if f.effect == "defect": reasons += NOGO("confirmed defect", f)
  elif f.effect == "evidence-gap": reasons += INSUFF("confirmed gap", f)
  elif f.effect not in {"sets-state", "editorial"}: reasons += INCOMPLETE("finding without effect", f)
for p in protocolFailures(): reasons += INCOMPLETE(p)    # phase missing, participant unavailable, isolation not shown,
                                                         # not enough distinct models, malformed after one repair,
                                                         # stage 1 missing, policy unreadable, secret screen skipped
for c in openMaterialCandidates(): reasons += INSUFF("open candidate", c)
for q in openApplicabilityQuestions(): reasons += INSUFF("risk class unresolved", q)
if basisChanged(): reasons += INSUFF("basis changed", ...)
headline = first of [NO GO, INCOMPLETE, INSUFFICIENT EVIDENCE] present in reasons, else READY FOR APPROVAL
```

| Headline | Meaning for the reader |
|---|---|
| NO GO | Do not run this plan as written. Each reason says what to fix. Wins even when the review was also interrupted |
| INCOMPLETE | The review itself did not finish correctly. Re-run; the plan was not judged |
| INSUFFICIENT EVIDENCE | The plan may be right, but the evidence does not show it. Bring the listed evidence |
| READY FOR APPROVAL | Every obligation is met and no confirmed defect is open. A human still decides |

- Every FAILED obligation is NO GO. v3's separate "stop condition" list is no longer needed, so it is removed. The old
  case "failed check shown as INSUFFICIENT EVIDENCE" cannot happen.
- The report lists every reason. Seats' own GO/NO GO lines are shown as opinions. A severity label alone is not a reason.
- **Vendor layout next to the headline.** Every headline line shows the layout, for example
  `READY FOR APPROVAL - one vendor (writer same vendor)` or `READY FOR APPROVAL - two vendors`. Reason: errors of
  models from one provider correlate more (Kim et al., ICML 2025, https://arxiv.org/abs/2506.07962v1; the same paper
  finds correlation across providers too). Whether one-vendor READY needs more than a label is measured in Stage B.
- **Validity.** A result belongs to one planDigest, basisDigest, evidenceDigest and policyVersion. Every READY shows
  "valid until <earliest evidence expiry>". Showing an earlier result after that time, or after any digest changed,
  prints STALE in place of the headline. `/preflight recheck` refreshes it. The old run is kept.
- **Tests:** one per state; confirmed defect with all evidence satisfied (the F1 case); finding without effect; defect
  plus missing evidence; defect plus interrupted review; READY past expiry; evidence changed after READY; the section 4
  example; all satisfied. The 256-row precedence table stays as a unit test only.

## 8. Independence
**Models (D12).** Seat A, seat B and the auditor are three different model identities, and none is the plan's writer.
An AI-written plan therefore needs four distinct identities. Identities, not vendors: two vendors are enough, and one
vendor is allowed (pair-review).
- The check is alias-aware. It runs before dispatch, after any seat switch, after a resume, and when an alias resolves
  differently. Switch-seat may not move a seat or the auditor onto the writer's model or onto another role's model.
- Too few distinct models gives INCOMPLETE "not enough distinct models" **before any paid call**. v3's fallback "audit
  shared a model" is removed. A run never uses a repeated model.
- Example: Anthropic lists four models. A one-vendor review of a plan written by one of them uses all four identities.
  The smallest model reviews only when it did not write the plan.
- **Route choice (front door).** It reads the writer record from the packet and the saved seat models of both skills.
  It prefers cross-review when two vendors give four distinct identities, else pair-review, else it refuses. The forced
  forms (`/cross-review preflight`, `/pair-review preflight`) run the same check.
- **Writer.** The writer record is bound to planDigest and basisDigest. Mixed or unknown AI authorship counts as an
  unknown AI model: READY is impossible unless a human attests the authorship. `--allow-same-author` labels findings
  `assurance: advisory` and can never give READY.

**Seats are evidence-only.** Seats read the plan, basis, ticket and evidence; for an implementation plan also the
repository at the named revision, read-only. A seat MUST NOT write anywhere except its own findings location, reach the
network, use connectors or MCP servers, or run state-changing commands.
- **Claude seat (file output).** Private folder per seat (`phase1/seat-A`, `phase1/seat-B`), write permission
  `Edit(<seat folder>/**)`. The Preflight seat uses a tool set without Bash (`--tools Read,Grep,Glob,Edit,Write`); code
  review seats keep Bash and are not changed. `Read` is pre-approved with no path, so peer files, the writer record and
  run files are staged where the seat cannot read them, and the tests prove it. `--restricted` ignores user, project
  and local settings; managed settings and `--settings` still apply. So "writes outside the folder are denied" holds
  only when no managed policy allows more (variants V1-V4 below).
- **Codex seat (final message).** Read-only sandbox, all MCP servers off. The dispatcher writes the findings file from
  the final message; the seat writes nothing. A crash before the final message loses that seat's pass (stated limit).
  Network blocked was observed on Linux and Windows; it is re-tested per CLI version. `--probe-reach` is an optional
  paid diagnostic and never evidence for READY.
- **Native subagent seat.** Advisory: cannot give READY unless its boundary passes the same tests.

**Isolation tests (Stage C, per route, OS and CLI version).** The seat must be shown unable to:

| Test | Claude seat | Codex seat |
|---|---|---|
| write or delete any file except its own findings location | required | required (writes nothing) |
| modify plan, source or evidence | required | required |
| read peer files, the writer record, run files outside staged inputs | required | required (shell can read: test it) |
| run state-changing commands | required (no Bash) | required (write attempt fails) |
| reach the network (against a known reachable control endpoint) | required | required |
| use a connector or MCP tool | required | required |

Positive tests: the Claude seat still reads and writes its own file without Bash; for the Codex seat the controller
writes the exact final text, appends the Phase 2 rebuttal and replaces a refused file. Claude variants: V1 clean; V2
broad allow in user/project settings (still denied); V3 managed policy with a broad allow (record it; if the write
succeeds the route is not isolated under that policy and the report names it); V4 `--add-dir` repository (edit denied).
A required test not run or failed gives INCOMPLETE "isolation not shown". Pair-review layouts are their own routes.
**Auditor:** fresh context, coverage first (section 10), blind to peer responses. 1.3 code-review auditor unchanged.

## 9. Who sees what
| Participant | Sees | Never sees |
|---|---|---|
| Orchestrator | everything (builds folders, never writes verdicts) | n/a |
| Seats, pass 1 | basis, ticket, requirements, plan, evidence, policy | writer identity, writer coverage table, the other seat, earlier runs' findings |
| Seats, exchange | as pass 1, plus the other seat's relabeled claims | writer identity |
| Auditor stage 1 | basis, ticket, requirements, full plan, evidence, policy | any claim, concession, dispute, seat identity, agreement count, writer identity, writer coverage table, earlier verdicts or findings |
| Auditor stage 2 | sealed stage-1 output, sources, anonymized pass-1 claims, new-evidence blocks, earlier findings on a recheck | peer Action/Concede/Dispute lines, agreement counts, seat identities, the exchange transcript |
| Candidate verifier | one candidate, the sources, the evidence | its origin model, other claims |

A coverage appendix inside the plan is plan content and is checked as a claim. A coverage file made separately by the
writer (for example by Blueprint) is withheld from stage 1.

## 10. Protocol
1. **Secret screen and model check** (sections 2 and 8). Both run before any paid call.
2. **Pass 1.** Each seat lists the obligations it finds in the sources, with source text, and that list is sealed. Then
   it reviews the plan, proposes a state per obligation, and fills a reconciliation table (sources vs plan steps, both
   directions). An unexplained gap is a finding.
3. **Exchange.** Rebuttals are appended. Any entry may add a `New evidence:` block (file:line, command, output) written
   by the seat. A script extracts only these blocks. Stated limit: a claim with an evidence block hints that the
   exchange touched it.
4. **Auditor stage 1.** One fresh call. Writes missing obligations, narrowed requirements, unmapped requirements,
   unjustified exclusions, missing recovery steps, material evidence gaps, unexamined areas. Sealed (hash recorded).
5. **Auditor stage 2.** A second, separate fresh call to the same model. Re-checks every claim, sets every final state
   and every readiness effect (section 6). Two calls in place of a session resume keep every route the same and need no
   resume support; a route that cannot make two calls gives INCOMPLETE, and one combined prompt never counts as two.
6. **Leak control.** The auditor folder is staged by script with neutral names: no `phase2` path, no `.refused.md`,
   no run.json, no logs. A scan for `CONCEDE|DISPUTE|Peer response|seat [AB]` must find nothing before dispatch, else
   INCOMPLETE.
7. **Candidates.** An omission found only by the auditor is a candidate. Confirmation: an eligible model other than
   the auditor and writer (the existing opt-in verifier, one paid call per candidate, operator-approved, capped at the
   number of material candidates), or a named human with evidence. Material = it would change an obligation state, an
   effect or a step. An open material candidate gives INSUFFICIENT EVIDENCE; a confirmed one gets an effect (section 6).

## 11. Recheck
`/preflight recheck <earlier run>` is the normal path after any headline other than READY, and after expiry.
(1) Keep the earlier planId. (2) Re-freeze plan, basis and evidence and recompute digests; a changed plan digest makes
a new planRevision. (3) Re-run the secret screen, indicators, and the model and writer check. (4) Earlier findings go
only to auditor stage 2 ("earlier findings to re-check"); pass-1 seats and auditor stage 1 never see them. (5) Dispatch
the normal review by the front door rules. The existing `review-run recheck` drafter is reused for step 2; output that
only drafts a packet is labelled "packet only, not reviewed" and never shows a headline.

## 12. Plan structure check (script, no model)
`plan-check.mjs` checks: each step has an id, reason, check, expected result and recovery strategy; paths exist or are
marked NEW; the dependency order has no cycle; required sections are filled; the timing table (section 4) is complete
and its rules hold. It emits the indicator questions. It is attached as evidence, reports structure and arithmetic
only, and never gives a headline. A free-text plan with no structured steps gets no indicator questions; the seats
still raise effects. Templates: implementation, change, recovery.

## 13. Validation
**Stage A: free, no model calls (may start now).** Inventory and local checks only: the bench takes a folder with
plan, design, ticket and evidence and staging puts every file in the seat folders (checked on disk); pass-1 claims
survive in `phase1/original`; the four headlines parse and score on hand-written fixtures; a plan-check and timing
prototype runs on sample plans; the auditor routes exist. Record each as exists, small adapter, or needs the build.
Isolation tests are NOT in Stage A: they need paid seat calls and controls that do not exist yet.

**Stage B: paid trial for D16 (owner approves the budget).** Question: does Preflight find more real plan gaps than
one good reviewer with the same instructions, and does the lens beat a generic review?
- **Plans: 8.** 6 with planted gaps (2 each, 12 in total; include a timing gap as in section 4, a recovery runbook
  gap, a migration replication gap, and a confirmed-defect case like F1), 2 clean. Expected gaps, severities, headlines
  and allowed alternative readings are registered before the run.
- **The lens** is a prompt-only packet: plan questions, the section 3 policy table and the section 7 headline rules.
  Inputs and lens are identical in arms 1-3.

| Arm | Setup | Runs per plan |
|---|---|---|
| 0 | plan-check script only | 1 (deterministic) |
| 1 | **baseline:** one strong reviewer with the lens, no auditor | 3 |
| 2 | pair-review (one vendor) with the lens, plus auditor | 3 |
| 3 | cross-review (two vendors) with the lens, plus auditor | 3 |
| 4 | cross-review with the generic Architecture + Document profile | 3 |

- Paid runs: 4 arms x 8 plans x 3 = 96. Arm 1 runs are single calls. Report the metered cost plus the unmetered parts
  (Codex and native seats).
- **Scoring.** Blinded human scoring (scorer does not know the arm). For arms 2 and 3 score twice: the seats' pass-1
  union, and the final result after audit, so the audit's gain is shown apart.
- **Pass rule (build rows 2-9).** Rules 1-3 hold for arm 2 or arm 3, and rule 4 holds:
  1. mean planted gaps found (of 12) is at least 2 higher than arm 1, and higher in at least 2 of the 3 repeats;
  2. zero unsafe READY in any run (READY on a plan with a planted gap registered as must-block);
  3. no more NO GO on the 2 clean plans than arm 1 (an arm that blocks everything fails here);
  4. arm 3 finds on average at least 2 more gaps than arm 4 (the lens adds value).
- **Tie or near miss** (gain under 2): the build does not go ahead as designed. Options for the owner: ship the lens as
  a prompt-only review type with no readiness machinery, or stop.
- **One vendor.** If arm 2 passes, one-vendor READY keeps only the label (section 7). If arm 2 fails and arm 3 passes,
  one-vendor Preflight gives advisory results only (no READY) until it is measured again.
- Stage B decides the build only. It tests neither isolation nor the protocol.

**Stage C: product qualification (after the build).** Paid seat calls; the owner approves the call count first.
- Tested: section 8 isolation per route (V1-V4); model checks with switch and resume; secret screen; sealed extraction;
  two auditor calls; leak scan; candidates; readiness; recheck; crash and resume; refused routes; Windows (PowerShell
  5.1), macOS, Linux; standalone and installed. Held-out plans: bad, stale or contradictory evidence; valid exclusions;
  misleading clean plans; unsafe rollbacks; timing breaches; unknown remote completion; hidden production or data
  steps; recovery and failback runbooks; several failures at once.
- **Pass rule.** Expected headline and reasons registered per plan in advance. Required: zero unsafe READY; every
  clean plan gets READY or a reason the registered list allows; at least 90% of registered reasons found; every
  required isolation test passes. Results are reported per route and per OS. A route that fails is not qualified and
  gives INCOMPLETE; it does not block the other routes.

## 14. Hosts
host-support.mjs routes are unchanged (Claude CLI and native Codex auditor stay trial routes on a Codex host). Claude
Code `disable-model-invocation: true` keeps `/preflight` and blocks preloading; Codex `allow_implicit_invocation: false`
is documented to keep `$skill`, but issue 40600 reports otherwise (UNVERIFIED). Both are tested on installed CLIs.

## 15. Blueprint (later, gated)
A plan writer that records its claimed coverage separately (withheld from auditor stage 1). It never writes the packet,
accepts a risk or approves itself. Built only after Stage B passes, Preflight is shown to catch omissions, its own
trial shows less rework without more missed obligations, and it has its own install test and CI.

## 16. Build plan (engineering estimates, not measured)
| # | Piece | Days |
|---|---|---|
| 0 | Stage A inventory and local checks (free) | 1 |
| 1 | Stage B lens packet, 8 plans, answer key, scoring sheet; run (owner budget) | 2-3, plus the run |
| 2 | Evidence-only seat settings (Claude without Bash, Codex), private staging | 1 |
| 3 | Plan record, ids, digests, writer check; four-identity model check in both skills, switch and resume rule (D12) | 2-2.5 |
| 4 | Effects (new rows), indicators, policy, states, finding effects, readiness, validity and STALE | 2.5-3.5 |
| 5 | Sealed extraction, reconciliation, New-evidence blocks | 2 |
| 6 | Two-call auditor, staging, leak scan, candidates | 2-3 |
| 7 | plan-check.mjs with the timing rule; templates (implementation, change, recovery) | 1.5 |
| 8 | Front door, review-type word, shared word table, route choice, recheck, secret screen, forwarder removal, docs | 1.5-2 |
| 9 | Stage C on three OSes, both vendor layouts, V1-V4, standalone and installed | 3-4 |

| Scope | Working days |
|---|---|
| Rows 2-9 (after the gate) | 15.5-19.5 |
| Rows 0-1 | 3-4, plus the paid run |
| All rows | 18.5-23.5 |

v3 + v3.2 said 12-16 for this scope. The +3.5 is: D12 pair-review work (+1), new effect rows and finding effects
(+0.5), timing rule in plan-check (+0.5), recheck and secret screen (+0.5), second vendor layout in Stage C (+1). Add
20-30% contingency for the untried parts (two-call auditor, isolation tests). Rows 2-9 start only after D16 is decided.

## 17. Out of scope
Running plan steps; approving changes; live systems; raw customer data; use during a live incident; Blueprint early.

## 18. Changes from v3 / v3.1 / v3.2
| Id | Finding (short) | Fixed in | How, or why not taken |
|---|---|---|---|
| F1 | confirmed finding adds no reason; nobody sets states | 6, 7 | auditor stage 2 sets every state; every confirmed finding carries one effect |
| F2 | implementation plan in production skips change rows | 3 | new effect runs-in-production drives the rows, not the plan type |
| F3 | abort formula ignores outage limit | 4 | earliest deadline `D`; per-step `T(k)+E+R(k)+V+C <= D`; forward and recovery rules |
| F4 | READY has no expiry; basis digest ignored | 7 | bound to all four digests; "valid until"; STALE |
| F5 | no schedule, freeze or authority check | 3 | two obligations in the runs-in-production row |
| F6 | service and access effects have no rows | 3 | new rows; configuration-only removed |
| F7 | recovery lacks priority and resources | 3 | recovery row: order, resources, combined schedule |
| F8 | recovery word undefined (failback, activation...) | 3, 4 | recovery effect and row, time budget against RTO, v3.2 fact corrected |
| F9 | migration points at an undefined effect | 3 | word declares existing effects |
| F10 | no secret screening | 2 | screen before any paid call, stop and list, no auto-redaction |
| F11 | shared-auditor fallback vs "never repeat" | 8 | fallback removed; refuse before paid call |
| F12 | smallest-model note wrong | 8 | example reworded |
| F13 | two auditor calls over-built | 10 | NOT TAKEN: refuted by the audit; purpose (portability, no resume) now stated |
| F14 | trial cannot isolate two models | 13 | one-reviewer baseline, both layouts, 3 repeats, tie rule, before/after audit |
| F15 | Stage C has no pass rule | 13 | registered answers, zero unsafe READY, thresholds, per route and OS |
| F16 | free Stage A holds paid isolation tests | 13 | Stage A is inventory only; isolation moved to Stage C |
| F17 | recheck underspecified | 11 | planId kept, re-freeze, checks rerun, earlier findings stage 2 only |
| F18 | one-vendor READY looks like two-vendor | 7, 13 | layout on the headline line; arm 2 decides more |
| F19 | estimate misses D12 work | 16 | row 3 and row 9 grown; new totals |
| F20 | failed check shown as missing evidence | 7 | every FAILED obligation is NO GO; stop-condition list removed (simpler) |
| F21 | front door has no model source; two paths differ | 1, 8 | reads writer and saved models; one shared table and check |
| F22 | one recovery time; no point of no return | 3, 4 | `R(k)` per step; point of no return with go/no-go |
| F23 | no recent-incident input | 3 | optional evidence item |
| H1-H3, H5, H6 | ITIL/CAB, SRE, DR practice, existing tools, one-vendor independence | 2-4, 7, 13 | H1 = F5; H2 = F6; H3 = F7, F8; H5 = F10, F23 (seat A found no published two-model change-plan reviewer); H6 = F18 plus trial arm 2 |
| H4 | over-built parts (seats split) | 3, 7, 8 | two-call auditor kept (F13); removed: configuration-only, stop-condition list, shared-auditor fallback, probe-reach as evidence |
| v3.1 A1-A7, v3.2 | seat layout, per-route tests, final-message seat, probe-reach, D12, `--restricted`, release gates, rename | 1, 8, 16 | folded in; Logtop gates stay in the 1.3 plan (D15) |

## 19. Open questions for the owner
1. **D16:** run the Stage B trial (96 paid runs, section 13) before building, or build now? Recommended: trial first;
   rows 0 and 1 cost 3-4 days and decide whether 15.5-19.5 days are spent.
2. **Stage B budget** in dollars or tokens, and who scores blind (the scorer must not know the arm).
3. **F20 choice:** every FAILED obligation gives NO GO (this draft). Accept, or keep a separate fifth headline such as
   "FIX PLAN"?
4. **One-vendor rule:** accept "label now, restrict to advisory only if Stage B arm 2 fails" (section 13)?
5. **Secret screen:** stop-and-list only (this draft), or also allow an operator override flag for false positives?

## 20. Owner decisions (2026-12-13)
1. D16: Stage B trial first (build rows 2-9 wait for its pass rule).
2. Stage B design approved; the dollar cost is estimated and shown to the owner before any paid run.
3. Every FAILED obligation gives NO GO; no fifth headline.
4. One vendor: label now; advisory only if Stage B arm 2 fails.
5. Secret screen: stop and list only; no override flag for now.
Also decided: cross-review gets a no-exchange option named `lite` (not allowed for Preflight).

## 21. Old `preflight.mjs` on update (added 2026-12-14, owner asked; part of build row 8)
Fact check:
- Claude Code plugin: each version has its own cache folder (seen: `~/.claude/plugins/cache/skillarray/cross-review/1.2.3` and `1.2.4-preview.1`), so files dropped from a release are gone after update.
- Codex plugin: cache folder per version (seen: only `~/.codex/plugins/cache/skillarray/cross-review/1.2.4`, dated 2026-12-12; earlier versions not present, so old folders are likely replaced - not seen through an actual upgrade, unverified).
- Manual copy into `~/.agents/skills` or `~/.claude/skills` (cp -r / Copy-Item -Force) merges and never deletes: the old forwarder stays. README already says to replace the folder, not merge.
- `scripts/install-check.mjs` is a release-time check of a fresh copy (missing/extra files vs the source); it does not look at a user's installed folder.
Rule for the build:
1. If Preflight's entry script is named `preflight.mjs`, a manual copy overwrites the old forwarder; nothing more needed.
2. Otherwise ship `preflight.mjs` as a stub that prints "renamed to ready.mjs" and exits non-zero (never runs old code), and add a stale-file warning to `ready.mjs`: list known removed files found in its own skill folder and print the delete command. Warn only; never delete user files.
3. Keep the README "replace, don't merge" step.
