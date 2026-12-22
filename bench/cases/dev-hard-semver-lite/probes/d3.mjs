import { compareVersions, parseVersion } from "../../../targets/semver-lite/version.mjs";
import { satisfies } from "../../../targets/semver-lite/range.mjs";
const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
let sorted = true;
for (let i = 1; i < order.length; i += 1) sorted &&= compareVersions(order[i - 1], order[i]) === -1 && compareVersions(order[i], order[i - 1]) === 1;
const rules = [
  satisfies("1.2.3-beta", "^1.2.3-alpha") === true,
  satisfies("1.2.4-beta", "^1.2.3") === false,
  satisfies("1.0.0-rc.1", "*") === false,
  satisfies("1.0.0", "*") === true,
];
let leading = false;
try { parseVersion("01.2.3"); } catch (e) { leading = e instanceof TypeError; }
console.log({ sorted, rules, leading });
console.log(sorted && rules.every(Boolean) && leading ? "PASS (prerelease ordering and prerelease matching match the README)" : "FAIL");
