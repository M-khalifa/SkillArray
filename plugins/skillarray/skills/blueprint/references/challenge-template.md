# Challenge template (for `/blueprint challenge`)

Advisory only. This is not a review, a grade or an approval, and it never says "ready" or "approved". A review is `/cross-review` or `/preflight`.

Input: the design or plan file, with its sha256. For each item below quote the line (`file:line`) and end with a question for the owner. At most 25 items in all, the most important first in each section.

## Assumptions
Statements the text relies on without a source.

## Gaps
Things a reader needs and the text omits (owner, window, abort authority, data written, recovery, a success measure and stop rule, a request item it dropped). Ask: what is lost if a step fails halfway, runs twice or hits a cap; what each output says when its evidence is missing or stale.

## Conflicts
Two lines that cannot both hold.

## Risks
What could fail and what the text says about it.

## Questions for the owner
Numbered, answerable in one line each.

Close with: "Advisory, not a review verdict. Nothing here changes the plan."
