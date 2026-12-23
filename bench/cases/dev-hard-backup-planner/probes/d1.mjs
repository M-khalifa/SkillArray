import { loadConfig } from "../../../targets/backup-planner/config.mjs";
const cfg = loadConfig({ jobs: [{ name: "a", every: "1h" }] });
const got = cfg.jobs[0].retention.maxAgeMs;
console.log(`maxAgeMs=${got}`);
console.log(got === 0 ? "PASS (defect present: no age limit is 0, spec says null)" : "FAIL (defect absent)");
