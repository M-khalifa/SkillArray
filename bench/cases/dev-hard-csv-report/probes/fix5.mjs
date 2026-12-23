import { toRecords } from "../../../targets/csv-report/csv.mjs";

const [record] = toRecords([["__proto__", "x"], ["v", "w"]]);
console.log(record.__proto__ === "v" && Object.keys(record).length === 2 ? "PASS (__proto__ header keeps its value)" : "FAIL");
