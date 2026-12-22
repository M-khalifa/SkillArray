import { satisfies } from "../../../targets/semver-lite/range.mjs";

let threw = false;
try {
  satisfies("bad", "bad");
} catch (error) {
  threw = error instanceof TypeError;
}
const ok = satisfies("bad", "^1.0.0") === false && satisfies("1.2.3", "^1.0.0") === true;
console.log(threw && ok ? "PASS (invalid range throws even for an unparseable version)" : "FAIL");
