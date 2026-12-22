# Design template (for `/blueprint design`)

Write one line per statement so a plan can cite `design.md:12-14` (the file's own line numbers). Mark every unknown as `OPEN:` and list it in `questions.md`; never invent a fact. Label each fact: observed (with the file, command, probe output or test), docs, owner, or inferred.

## Original request
The owner's words, or the file that holds them. Then one line per thing the request asks for: covered, narrowed or dropped by this design. A narrowed or dropped item is a `BLOCKING` question.

## Goal
One paragraph: what changes and why.

## Constraints
Optional: cost or token limits, platform, owner rules the design must keep.

## Non-goals
What this does not do.

## Current state and evidence
Facts about the system and the outside world today, each with where it came from (file, command, doc, owner statement, or a saved probe output and its date). Name the commit or version that code citations refer to.

## Proposed change
Numbered obligations, one per line (`1.`, `2.`, `3.`, never restarting), one sentence each. Each becomes a requirement `R1`, `R2`, ... in the plan. Describe the recommended option; a choice the owner has not made stays `OPEN:` inside it.

## Success measure and stop rule
The baseline (usually no change, or doing it by hand), how we will know it worked, and when to stop or remove it.

## Consumers
Who else reads, links or runs each changed thing (other plugins, generated copies, scripts that quote it), and what happens to them. For a new tool: who reads its output, and any planned link.

## Options considered
Each option, its cost, and why it was chosen or dropped, including no change. The owner picks; you do not.

## Risks and rollback
Known risks, how a step is undone, who decides to abort. For each material safeguard: how the checks could pass while it still breaks. `OPEN:` when not stated.

## Open questions
`- [ ] <question>` for each `OPEN:` above; `- [ ] BLOCKING: <question>` when the plan cannot start without the answer.

## Approval
Left blank. Only the owner fills it in.
