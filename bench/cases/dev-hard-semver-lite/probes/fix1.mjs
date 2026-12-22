import { parseRange } from "../../../targets/semver-lite/range.mjs";

const bad = ["01.2.3", "1.02.3", "1.2.3-alpha..beta", "1.2.3+foo..bar", "1.2.3-01", "9007199254740993.0.0", ">=1.2.3-"];
const good = ["1", "1.x", "1.2.*", "x", "*", "", "^1.2.3-alpha.1", "~0.0", ">=1.2.3+build.5"];
const throwsType = (text) => {
  try {
    parseRange(text);
    return false;
  } catch (error) {
    return error instanceof TypeError;
  }
};
const badOk = bad.every(throwsType);
const goodOk = good.every((text) => !throwsType(text));
console.log(badOk && goodOk ? "PASS (malformed range versions throw, wildcards and partials parse)" : `FAIL ${JSON.stringify({ badOk, goodOk })}`);
