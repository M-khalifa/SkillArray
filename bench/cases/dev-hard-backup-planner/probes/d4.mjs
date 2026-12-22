import { isDue, nextDueAt } from "../../../targets/backup-planner/planner.mjs";
import { loadConfig } from "../../../targets/backup-planner/config.mjs";
const job = loadConfig({ jobs: [{ name: "a", every: "1d", retryDelay: "1m" }] }).jobs[0];
const js = { lastRunAt: 0, failures: 1, lastFailureAt: 1_000_000 };
const dueAtSpec = isDue(job, js, 1_000_000 + 60_000);
console.log(`due one retryDelay after first failure: ${dueAtSpec}; nextDueAt=${nextDueAt(job, js) - 1_000_000}ms after failure`);
console.log(dueAtSpec === false ? "PASS (defect present: first retry waits 2x retryDelay)" : "FAIL (defect absent)");
