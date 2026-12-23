import { planRun } from "../../../targets/backup-planner/planner.mjs";
import { loadConfig } from "../../../targets/backup-planner/config.mjs";
const config = loadConfig({ jobs: [{ name: "a", every: "1d", maxTotal: "10B" }] });
const state = { jobs: { a: { lastRunAt: 1000, failures: 0, lastFailureAt: null } }, backups: { a: [{ id: "only", createdAt: 1000, sizeBytes: 500, status: "ok" }] } };
const plan = planRun(config, state, 2000);
console.log(JSON.stringify(plan));
const pruned = plan.actions.some((a) => a.type === "prune" && a.ids.includes("only"));
console.log(pruned ? "PASS (defect present: newest ok backup pruned for quota)" : "FAIL (defect absent)");
