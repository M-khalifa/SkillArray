# Implementation plan: <title>

Plan kind: implementation

<!-- Fill every section. Placeholders in angle brackets count as empty. plan-check.mjs reads this file; it checks structure and arithmetic only. -->

## Scope
<what is built or changed, and what is explicitly not>

## Owners
<who owns the work and who approves it>

## Requirements
<each requirement id, and the step that meets it>

## Revisions
<design revision and repository revision this plan is based on>

## Prerequisites
<what must run before step 1, with the command that proves it>

## Assumptions
<assumption, and how it was checked>

## Open risks
<risk, and its owner>

## Steps
Columns: Id; Step (what is done); Reason; Check (a command or measurable test); Expected result (not taken from the code being written); Recovery strategy (Reverse, Restore, Reconcile, Fail forward or Irreversible); Depends on (ids or none); Paths (existing paths, NEW:path, or none); Target (optional: the system or data it touches).

| Id | Step | Reason | Check | Expected result | Recovery strategy | Depends on | Paths | Target |
|---|---|---|---|---|---|---|---|---|
| 1 | <write the failing test first> | <reason> | <command> | <expected result> | Reverse | none | NEW:<path> | <target> |
| 2 | <change> | <reason> | <command> | <expected result> | Reverse | 1 | <existing path> | <target> |

<!-- Optional. Add a "## Timing" section (see change.md) only when a step deploys to production. -->
