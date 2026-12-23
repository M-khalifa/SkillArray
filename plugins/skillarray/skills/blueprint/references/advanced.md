# Blueprint: report and approval-note commands

The engine is located as in Setup of `SKILL.md`; `scripts/` is in `skillDir`. Run each as `node scripts/blueprint.mjs <command> ...`. None of these calls a model. `diagram`, `compare` and `freeze` read a plan, so run `plan` first (they refuse a design file).

- `diagram --plan <plan> --out <file.md>`: Mermaid flowchart of steps, dependencies and the requirements each serves.
- `compare --plan <older> --plan <newer> [--out <report.md>] [--json]`: requirements and steps added, removed or changed; a changed step shows each changed column, old and new. Refuses a file with no Requirements or Steps table.
- `freeze --plan <plan> --approver "<name>" --approval-note <file> [--writer-model <id>]`: appends a local approval note for this exact plan digest to `<plan>.approvals.jsonl`. The note is self-declared (the tool cannot prove who ran it): a record, not an approval. Only the owner runs it, in their own terminal. It refuses a missing approver, the writer model as approver, and a non-terminal run unless the owner passes `--i-am-the-approver`. `freeze --plan <plan> --check` says fresh or stale (exit 1): any plan change makes the note stale. Never run it for the owner.
