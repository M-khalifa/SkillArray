# Implementation plan: <title>

Plan kind: implementation

<!-- Fill every section. Placeholders in angle brackets count as empty. plan-check.mjs reads this file; it checks structure and arithmetic only. -->

## Scope
<what is built or changed, and what is explicitly not>

## Owners
<who owns the work and who approves it>

## Requirements
<!-- One row per requirement: Id R1, R2, ...; Source is design-file:line or :start-end. The Serves column of Steps names the ids each step meets (blueprint-trace.mjs checks it). -->
| Id | Requirement | Source |
|---|---|---|
| <R1> | <requirement> | <design file:lines> |

## Revisions
<design revision and repository revision this plan is based on>

## Prerequisites
<what must run before step 1, with the command that proves it>

## Assumptions
<assumption, and how it was checked>

## Open risks
<risk, and its owner>

## Steps
Columns: Id; Step (what is done); Reason; Check (a command or measurable test); Expected result (not taken from the code being written); Recovery strategy (Reverse, Restore, Reconcile, Fail forward or Irreversible); Depends on (ids or none); Paths (existing paths, NEW:path, or none); Target (optional: the system or data it touches); Serves (the requirement ids the step meets).

| Id | Step | Reason | Check | Expected result | Recovery strategy | Depends on | Paths | Target | Serves |
|---|---|---|---|---|---|---|---|---|---|
| 1 | <write the failing test first> | <reason> | <command> | <expected result> | Reverse | none | NEW:<path> | <target> | <R-ids> |
| 2 | <change> | <reason> | <command> | <expected result> | Reverse | 1 | <existing path> | <target> | <R-ids> |

<!-- Optional. Add a "## Timing" section (see change.md) only when a step deploys to production. -->
