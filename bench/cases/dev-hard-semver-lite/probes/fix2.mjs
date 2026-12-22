import { parseVersion } from "../../../targets/semver-lite/version.mjs";

let threw = false;
try {
  parseVersion("1.0.0-9007199254740993");
} catch (error) {
  threw = error instanceof TypeError;
}
const ok = parseVersion("1.0.0-9007199254740991").prerelease[0] === 9007199254740991;
console.log(threw && ok ? "PASS (unsafe numeric prerelease identifier throws)" : "FAIL");
