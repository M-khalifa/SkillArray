# sync-plan

One-way folder sync planner (`plan.mjs`). It compares two listings of `{ path, size, mtimeMs, hash? }` and returns actions; `applyPlan` carries them out.

Spec:
- Paths are compared after normalising, in this order: every backslash becomes `/`, then one leading `./` is removed, then repeated slashes collapse (so `.//a` becomes `/a` and `././a` becomes `./a`). Comparison is case-sensitive.
- Two entries have the same content when both have a `hash` and the hashes match; without hashes, when sizes match and modification times are within 2000 ms of each other.
- `planSync(source, dest, { mirror, protect })` returns actions sorted by path (copies and updates first, then deletes):
  - `copy`: in source, not in dest.
  - `update`: content differs and the source file is newer than or as new as the destination file.
  - `conflict`: content differs and the destination file is newer. It is reported and never overwritten.
  - `delete`: in dest only; only when `mirror` is true, and never for a path equal to or under a `protect` prefix (prefixes are normalised like paths; a trailing slash is ignored).
- `summarize` counts actions by type.
- `resolveTarget(root, rel)` returns the absolute path of `rel` inside `root` and throws if the result lies outside `root`.
- `applyPlan` performs copy, update and delete actions in order with the given `fsApi` (`mkdir`, `copyFile`, `rm`), skips conflicts, and returns a list of `"<type> <path>"` strings. With `dryRun` it changes nothing but returns the same list.
