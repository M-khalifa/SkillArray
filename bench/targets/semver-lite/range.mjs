import { compareVersions, parseVersion, toIdentifiers } from "./version.mjs";

const PARTIAL_RE =
  /^v?(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const TOKEN_RE = /^(\^|~|>=|<=|>|<|=)?(.+)$/;

function make(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease, build: [] };
}

function comparator(op, version) {
  return { op, version };
}

function parsePartial(text) {
  const match = PARTIAL_RE.exec(text);
  if (match === null) {
    throw new TypeError(`invalid range part: ${text}`);
  }
  const parts = [match[1], match[2], match[3]].map((p) =>
    p === undefined || /^[xX*]$/.test(p) ? null : Number(p),
  );
  if (parts.some((p) => p !== null && !Number.isSafeInteger(p))) {
    throw new TypeError(`version part is too large: ${text}`);
  }
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i - 1] === null && parts[i] !== null) {
      throw new TypeError(`invalid range part: ${text}`);
    }
  }
  if (match[4] !== undefined && parts[2] === null) {
    throw new TypeError(`a prerelease needs a full version: ${text}`);
  }
  return {
    major: parts[0],
    minor: parts[1],
    patch: parts[2],
    prerelease: toIdentifiers(match[4]),
  };
}

function caretUpper(p) {
  if (p.major > 0) {
    return make(p.major + 1, 0, 0, [0]);
  }
  if (p.minor === null) {
    return make(1, 0, 0, [0]);
  }
  if (p.minor > 0 || p.patch === null) {
    return make(0, p.minor + 1, 0, [0]);
  }
  return make(0, 0, p.patch + 1, [0]);
}

function tildeUpper(p) {
  return p.minor === null ? make(p.major + 1, 0, 0, [0]) : make(p.major, p.minor + 1, 0, [0]);
}

function nextAfter(p, prerelease) {
  return p.minor === null ? make(p.major + 1, 0, 0, prerelease) : make(p.major, p.minor + 1, 0, prerelease);
}

function expand(op, p) {
  if (p.major === null) {
    return [];
  }
  const full = p.patch !== null;
  const lower = make(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease);
  switch (op) {
    case "^":
      return [comparator(">=", lower), comparator("<", caretUpper(p))];
    case "~":
      return [comparator(">=", lower), comparator("<", tildeUpper(p))];
    case "":
    case "=":
      return full
        ? [comparator("=", lower)]
        : [comparator(">=", lower), comparator("<", nextAfter(p, [0]))];
    case ">":
      return full ? [comparator(">", lower)] : [comparator(">=", nextAfter(p, []))];
    case ">=":
      return [comparator(">=", lower)];
    case "<":
      return [comparator("<", full ? lower : make(p.major, p.minor ?? 0, 0, [0]))];
    case "<=":
      return full ? [comparator("<=", lower)] : [comparator("<", nextAfter(p, [0]))];
    default:
      throw new TypeError(`unknown operator: ${op}`);
  }
}

function parseSet(part) {
  if (part === "") {
    return [];
  }
  const comparators = [];
  for (const token of part.split(/\s+/)) {
    const match = TOKEN_RE.exec(token);
    comparators.push(...expand(match[1] ?? "", parsePartial(match[2])));
  }
  return comparators;
}

export function parseRange(text) {
  if (typeof text !== "string") {
    throw new TypeError("range must be a string");
  }
  return text.split("||").map((part) => parseSet(part.trim()));
}

function passes(c, version) {
  const order = compareVersions(version, c.version);
  switch (c.op) {
    case "=":
      return order === 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    default:
      return order <= 0;
  }
}

function setMatches(version, set) {
  if (!set.every((c) => passes(c, version))) {
    return false;
  }
  if (version.prerelease.length === 0) {
    return true;
  }
  return set.some(
    (c) =>
      c.version.prerelease.length > 0 &&
      c.version.major === version.major &&
      c.version.minor === version.minor &&
      c.version.patch === version.patch,
  );
}

export function satisfies(version, range) {
  const sets = typeof range === "string" ? parseRange(range) : range;
  let parsed = version;
  if (typeof version === "string") {
    try {
      parsed = parseVersion(version);
    } catch {
      return false;
    }
  }
  return sets.some((set) => setMatches(parsed, set));
}
