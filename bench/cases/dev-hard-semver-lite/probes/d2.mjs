import { satisfies } from "../../../targets/semver-lite/range.mjs";
const cases = [
  ["0.0.3", "^0.0.3", true], ["0.0.4", "^0.0.3", false], ["0.2.9", "^0.2.3", true], ["0.3.0", "^0.2.3", false],
  ["0.0.9", "^0.0", true], ["0.1.0", "^0.0", false], ["0.9.0", "^0", true], ["1.0.0", "^0", false],
  ["1.9.9", "^1.2.3", true], ["2.0.0", "^1.2.3", false], ["2.0.0-beta", "^1.2.3", false], ["1.2.2", "~1.2.3", false],
  ["1.2.9", "~1.2", true], ["1.3.0", "~1.2", false], ["1.9.0", "~1", true], ["1.4.0", "1.x", true], ["1.2.7", "1.2.x", true],
  ["1.3.0", ">1.2", true], ["1.2.9", ">1.2", false], ["1.1.9", "<1.2", true], ["1.2.0", "<1.2", false], ["1.2.9", "<=1.2", true],
  ["1.3.0", "<=1.2", false], ["3.0.0", ">=1.0.0 <2.0.0 || >=3.0.0", true], ["2.5.0", ">=1.0.0 <2.0.0 || >=3.0.0", false],
];
const bad = cases.filter(([v, r, want]) => satisfies(v, r) !== want);
console.log(`${cases.length - bad.length}/${cases.length} range cases match the README`, bad.map((c) => c.join(" ")));
console.log(bad.length === 0 ? "PASS (range desugaring matches the README, including the ^0.x and -0 cases)" : "FAIL");
