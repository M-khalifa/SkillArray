import { parseCsv, stringifyCsv } from "../../../targets/csv-report/csv.mjs";

const text = stringifyCsv([["a"], [""], ["b"]]);
const back = parseCsv(`${text}\n`);
const ok = text === 'a\n""\nb' && JSON.stringify(back) === JSON.stringify([["a"], [""], ["b"]]);
console.log(ok && stringifyCsv([["", ""]]) === "," ? "PASS (single empty field round-trips)" : `FAIL ${JSON.stringify(text)}`);
