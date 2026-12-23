import { applyRetention } from "../../../targets/backup-planner/retention.mjs";
const DAY = 86_400_000;
const now = 10 * DAY;
const backups = [
  { id: "new", createdAt: now - 1000, sizeBytes: 1, status: "ok" },
  { id: "edge", createdAt: now - 2 * DAY, sizeBytes: 1, status: "ok" },
];
const r = applyRetention(backups, { keepLast: 1, keepDaily: 2, maxAgeMs: 2 * DAY }, now);
console.log(JSON.stringify(r));
console.log(r.prune.includes("edge") ? "PASS (defect present: backup exactly maxAge old is dropped)" : "FAIL (defect absent)");
