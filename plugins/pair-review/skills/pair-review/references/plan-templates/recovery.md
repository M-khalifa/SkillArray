# Recovery runbook: <title>

Plan kind: recovery

<!-- A runbook reviewed in advance, never during a live incident. Placeholders in angle brackets count as empty. plan-check.mjs reads this file; it checks structure and arithmetic only. There is no window: each service has its own deadline, declaration time plus its RTO. -->

## Scope
<systems and services covered; what is not>

## Owners
<owner, who runs it>

## Requirements
<!-- One row per requirement (RTO, RPO, business priority): Id R1, R2, ...; Source is design-file:line or :start-end. The Serves column of Steps names the ids each step meets (blueprint-trace.mjs checks it). -->
| Id | Requirement | Source |
|---|---|---|
| <R1> | <requirement> | <design file:lines> |

## Assumptions
<assumption, and how it was checked>

## Open risks
<risk, and its owner>

## Declaration criteria
<what counts as a disaster, and who may declare it>

## Notification and roles
<who is told, and each role>

## Recovery order
<approved order of services by business priority>

## Recovery resources
<DR capacity, hosts, licences available for that order>

## Cross-system order
<order across storage, hosts, databases, applications, with consistency points>

## Blast radius
<what the recovery itself can break>

## Abort triggers
<trigger, the step it covers, the named decision owner>

## Post-checks
<checks after the forward path, with expected results>

## Observation period
<how long, what is watched, who watches>

## Communication
<who is told, when, by whom>

## Schedule check
<dated change-calendar extract or owner attestation for freezes and overlapping changes>

## Approval authority
<the authority named in the basis, and the rule that says it is enough>

## Failback
<who owns writes, resync, the consistency check before traffic is reversed; a failback run as a planned change uses its own change plan>

## Last DR test
<date, and the result against RTO and RPO>

## Steps
Columns: Id; Step; Service (the service the step recovers); Reason; Check; Expected result; Recovery strategy; Depends on; Target; Serves (the requirement ids the step meets). The order of the rows is the approved recovery order.

| Id | Step | Service | Reason | Check | Expected result | Recovery strategy | Depends on | Target | Serves |
|---|---|---|---|---|---|---|---|---|---|
| 1 | <step> | <service> | <reason> | <command> | <expected result> | Restore | none | <target> | <R-ids> |
| 2 | <step> | <service> | <reason> | <command> | <expected result> | Restore | 1 | <target> | <R-ids> |

## Timing
Use one time form for the whole plan: all bare (HH:MM) or all dated (YYYY-MM-DD HH:MM). A planned start must not be before the declaration time. Each service needs an RTO and an RPO (a number of minutes; RPO is recorded, not computed). Durations are minutes. Each service's deadline is declaration time plus its RTO; the finish of a service is the worst-case finish of its last step plus Vf plus C. Shared resources are counted once because the steps run in the order given.

| Parameter | Value |
|---|---|
| Declaration time | <HH:MM> |
| Planned start | <HH:MM, optional: write none or leave blank to start at the declaration time> |
| Vf (min) | <minutes> |
| C (min) | <minutes> |

| Service | RTO (min) | RPO (min) |
|---|---|---|
| <service> | <minutes> | <minutes> |

| Step | d (min) |
|---|---|
| 1 | <minutes> |
| 2 | <minutes> |
