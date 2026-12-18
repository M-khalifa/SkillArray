# Design template (for `/blueprint design`)

Write one line per statement so a plan can cite `design.md:12-14`. Mark every unknown as `OPEN:` and list it in `questions.md`; never invent a fact. Label each fact about the system: observed (with the file, command or test), docs, or inferred.

## Original request
The owner's words, or the file that holds them.

## Goal
One paragraph: what changes and why.

## Non-goals
What this does not do.

## Current state
Facts about the system today, each with where you read it (file, command, owner statement).

## Proposed change
Numbered obligations, one per line (`1.`, `2.`, `3.`, never restarting), one sentence each. Each becomes a requirement `R1`, `R2`, ... in the plan.

## Consumers
Who else reads, links or runs each changed thing (other plugins, generated copies, scripts that quote it), and what happens to them.

## Options considered
Each option, its cost, and why it was chosen or dropped, including no change. The owner picks; you do not.

## Risks and rollback
Known risks, how a step is undone, who decides to abort. For each material safeguard: how the checks could pass while it still breaks. `OPEN:` when not stated.

## Open questions
`- [ ] <question>` for each `OPEN:` above; `- [ ] BLOCKING: <question>` when the plan cannot start without the answer.

## Approval
Left blank. Only the owner fills it in.
