import { compareVersions, diffVersions } from "../../../targets/semver-lite/version.mjs";
import { maxSatisfying } from "../../../targets/semver-lite/resolve.mjs";
const eq = compareVersions("1.0.0+a", "1.0.0+b") === 0;
const none = diffVersions("1.0.0+a", "1.0.0+b") === "none";
const first = maxSatisfying(["1.0.0+b", "1.0.0+a"], "^1.0.0") === "1.0.0+b";
console.log({ eq, none, first });
console.log(eq && none && first ? "PASS (build metadata ignored everywhere, as the README says)" : "FAIL");
