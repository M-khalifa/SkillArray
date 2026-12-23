const IDENTIFIER = "[0-9A-Za-z-]+";
const DOTTED = `${IDENTIFIER}(?:\\.${IDENTIFIER})*`;
const VERSION_RE = new RegExp(
  `^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${DOTTED}))?(?:\\+(${DOTTED}))?$`,
);

export function toIdentifiers(text) {
  if (text === undefined) {
    return [];
  }
  return text.split(".").map((part) => {
    if (!/^\d+$/.test(part)) {
      return part;
    }
    if (part.length > 1 && part.startsWith("0")) {
      throw new TypeError(`numeric identifier has a leading zero: ${part}`);
    }
    const value = Number(part);
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`numeric identifier is too large: ${part}`);
    }
    return value;
  });
}

export function parseVersion(text) {
  if (typeof text !== "string") {
    throw new TypeError("version must be a string");
  }
  const match = VERSION_RE.exec(text.trim());
  if (match === null) {
    throw new TypeError(`invalid version: ${text}`);
  }
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number);
  for (const part of [major, minor, patch]) {
    if (!Number.isSafeInteger(part)) {
      throw new TypeError(`version part is too large: ${text}`);
    }
  }
  return {
    major,
    minor,
    patch,
    prerelease: toIdentifiers(match[4]),
    build: match[5] === undefined ? [] : match[5].split("."),
  };
}

export function formatVersion(version) {
  let text = `${version.major}.${version.minor}.${version.patch}`;
  if (version.prerelease.length > 0) {
    text += `-${version.prerelease.join(".")}`;
  }
  if (version.build.length > 0) {
    text += `+${version.build.join(".")}`;
  }
  return text;
}

function sign(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareIdentifier(a, b) {
  const aNumeric = typeof a === "number";
  const bNumeric = typeof b === "number";
  if (aNumeric && bNumeric) {
    return sign(a, b);
  }
  if (aNumeric) {
    return -1;
  }
  if (bNumeric) {
    return 1;
  }
  return sign(a, b);
}

function comparePrerelease(a, b) {
  if (a.length === 0 || b.length === 0) {
    return sign(a.length === 0 ? 1 : 0, b.length === 0 ? 1 : 0);
  }
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const result = compareIdentifier(a[i], b[i]);
    if (result !== 0) {
      return result;
    }
  }
  return sign(a.length, b.length);
}

export function compareVersions(a, b) {
  const left = typeof a === "string" ? parseVersion(a) : a;
  const right = typeof b === "string" ? parseVersion(b) : b;
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) {
      return sign(left[key], right[key]);
    }
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

export function isStable(version) {
  const parsed = typeof version === "string" ? parseVersion(version) : version;
  return parsed.prerelease.length === 0;
}

export function diffVersions(a, b) {
  const left = typeof a === "string" ? parseVersion(a) : a;
  const right = typeof b === "string" ? parseVersion(b) : b;
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) {
      return key;
    }
  }
  return compareVersions(left, right) === 0 ? "none" : "prerelease";
}
