import { renderReport } from "../../../targets/csv-report/report.mjs";
const result = { skipped: 0, groups: [
  { key: "B", count: 1, totalCents: 100, avgCents: 100 },
  { key: "a", count: 1, totalCents: 100, avgCents: 100 },
] };
const lines = renderReport(result);
console.log(lines.join("\n"));
console.log(lines[1].startsWith("a") ? "PASS (defect present: 'a' listed before 'B', spec says code unit order)" : "FAIL (defect absent)");
