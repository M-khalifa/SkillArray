import { resolveAll, unresolved, sortVersions, latestStable } from "../../../targets/semver-lite/resolve.mjs";
const results = resolveAll(
  [{ name: "a", range: "^1.0.0" }, { name: "b", range: "^2.0.0" }, { name: "c", range: "1.2.3" }, { name: "d", range: ">>1" }, { name: "constructor", range: "*" }],
  { a: ["1.0.0", "v1.4.0", "1.5.0-rc.1", "nope", "2.0.0"], b: ["1.0.0"], d: ["1.0.0"] },
);
const reasons = results.map((r) => `${r.name}:${r.version}:${r.reason}`);
console.log(reasons.join(" "));
const ok = reasons.join(" ") === "a:v1.4.0:null b:null:no matching version c:null:unknown package d:null:invalid range constructor:null:unknown package"
  && unresolved(results).join() === "b,c,d,constructor"
  && sortVersions(["1.10.0", "1.2.0", "x", "1.2.0-rc.1"]).join() === "1.2.0-rc.1,1.2.0,1.10.0"
  && latestStable(["1.0.0", "2.0.0-rc.1", "1.9.0"]) === "1.9.0";
console.log(ok ? "PASS (resolver behaviour matches the README)" : "FAIL");
