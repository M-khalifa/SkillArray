import { parseCsv } from "../../../targets/csv-report/csv.mjs";
const rows = parseCsv("name\nalice\nbob");
console.log(JSON.stringify(rows));
console.log(rows.length === 2 ? "PASS (defect present: final single-column record 'bob' is dropped)" : "FAIL (defect absent)");
