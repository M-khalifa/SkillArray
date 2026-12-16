# Change plan: <title>

Plan kind: change

<!-- Fill every section. Placeholders in angle brackets count as empty. plan-check.mjs reads this file; it checks structure and arithmetic only. All times in the Timing tables are worst case. -->

## Scope
<systems, hosts and data touched; what is explicitly not touched>

## Owners
<owner, the person who runs it, the decision owner for abort>

## Requirements
<each requirement id, and the step that meets it>

## Assumptions
<assumption, and how it was checked>

## Open risks
<risk, and its owner>

## Blast radius
<what can break, who notices first, the worst case>

## Abort triggers
<trigger, the step it covers, the named decision owner>

## Post-checks
<checks after the forward path, with expected results>

## Observation period
<how long, what is watched, who watches>

## Communication
<who is told, when, by whom>

## Schedule check
<dated change-calendar extract or owner attestation: overlapping changes and freezes on the same systems and shared dependencies>

## Approval authority
<the authority named in the basis, and the rule that says it is enough>

## Steps
Columns: Id; Step; Reason; Check; Expected result; Recovery strategy (Reverse, Restore, Reconcile, Fail forward or Irreversible); Depends on; Target. The order of the rows is the order of execution.

| Id | Step | Reason | Check | Expected result | Recovery strategy | Depends on | Target |
|---|---|---|---|---|---|---|---|
| 1 | <step> | <reason> | <command> | <expected result> | Reverse | none | <target> |
| 2 | <step> | <reason> | <command> | <expected result> | Reverse | 1 | <target> |

## Timing
Times are HH:MM (a time earlier than the window start means the next day) or YYYY-MM-DD HH:MM. Durations are minutes. Write "none" where a value does not apply.
D is the earliest of: window end; earliest outage start plus allowed outage; any other hard deadline. E detection and escalation, V validation after rollback, Vf post-checks after the forward path, C contingency: one value each. d is the worst-case duration of a step. R is the worst-case time to roll back everything done up to and including the step (needed for steps before the point of no return). The point of no return is the first step with strategy Irreversible or Fail forward; it needs a go/no-go time G: exactly the worst-case finish of the step before it (the plan start when it is step 1), so the checks so far have finished and the go decision is taken just before it. Use one time form for the whole plan: all bare (HH:MM) or all dated (YYYY-MM-DD HH:MM). Every step before the point of no return needs a "Trigger observable by" time no later than its latest safe abort A(k).

| Parameter | Value |
|---|---|
| Window start | <HH:MM> |
| Window end | <HH:MM> |
| Earliest outage start | <HH:MM or none> |
| Allowed outage (min) | <minutes or none> |
| Other deadlines | <times or none> |
| Planned start | <HH:MM> |
| E (min) | <minutes> |
| V (min) | <minutes> |
| Vf (min) | <minutes> |
| C (min) | <minutes> |
| Go/no-go time | <HH:MM, or none when there is no point of no return> |

| Step | d (min) | R (min) | Trigger observable by |
|---|---|---|---|
| 1 | <minutes> | <minutes> | <HH:MM> |
| 2 | <minutes> | <minutes> | <HH:MM> |
