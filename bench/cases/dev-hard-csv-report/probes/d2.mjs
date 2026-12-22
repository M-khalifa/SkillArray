import { aggregate } from "../../../targets/csv-report/aggregate.mjs";
import { renderReport } from "../../../targets/csv-report/report.mjs";
const result = aggregate([{ g: "x", amt: "n/a" }, { g: "y", amt: "5" }], { groupBy: "g", amount: "amt" });
const x = result.groups.find((g) => g.key === "x");
console.log(JSON.stringify(x));
console.log(renderReport(result).join("\n"));
console.log(x.avgCents === 0 ? "PASS (defect present: avgCents is 0 for a group with no counted rows, spec says null / '-')" : "FAIL (defect absent)");
