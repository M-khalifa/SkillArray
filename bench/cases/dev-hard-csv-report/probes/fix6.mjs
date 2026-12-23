import { selectColumns } from "../../../targets/csv-report/csv.mjs";
import { aggregate } from "../../../targets/csv-report/aggregate.mjs";

const records = [{ a: "x", b: "1" }];
const throwsMissing = (fn) => {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof Error && error.message.startsWith("missing column");
  }
};
const ok =
  throwsMissing(() => selectColumns(records, ["toString"])) &&
  throwsMissing(() => aggregate(records, { groupBy: "constructor", amount: "b" })) &&
  throwsMissing(() => aggregate(records, { groupBy: "a", amount: "toString" })) &&
  selectColumns(records, ["a"])[0].a === "x";
console.log(ok ? "PASS (inherited names are missing columns)" : "FAIL");
