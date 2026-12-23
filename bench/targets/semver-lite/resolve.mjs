import { compareVersions, isStable, parseVersion } from "./version.mjs";
import { parseRange, satisfies } from "./range.mjs";

function parseOrNull(text) {
  try {
    return parseVersion(text);
  } catch {
    return null;
  }
}

export function maxSatisfying(versions, range) {
  const sets = parseRange(range);
  let best = null;
  let bestParsed = null;
  for (const text of versions) {
    const parsed = parseOrNull(text);
    if (parsed === null || !satisfies(parsed, sets)) {
      continue;
    }
    if (best === null || compareVersions(parsed, bestParsed) > 0) {
      best = text;
      bestParsed = parsed;
    }
  }
  return best;
}

export function minSatisfying(versions, range) {
  const sets = parseRange(range);
  let best = null;
  let bestParsed = null;
  for (const text of versions) {
    const parsed = parseOrNull(text);
    if (parsed === null || !satisfies(parsed, sets)) {
      continue;
    }
    if (best === null || compareVersions(parsed, bestParsed) < 0) {
      best = text;
      bestParsed = parsed;
    }
  }
  return best;
}

export function latestStable(versions) {
  let best = null;
  let bestParsed = null;
  for (const text of versions) {
    const parsed = parseOrNull(text);
    if (parsed === null || !isStable(parsed)) {
      continue;
    }
    if (best === null || compareVersions(parsed, bestParsed) > 0) {
      best = text;
      bestParsed = parsed;
    }
  }
  return best;
}

export function sortVersions(versions) {
  const valid = versions
    .map((text) => ({ text, parsed: parseOrNull(text) }))
    .filter((item) => item.parsed !== null);
  valid.sort((a, b) => compareVersions(a.parsed, b.parsed));
  return valid.map((item) => item.text);
}

export function resolveAll(requests, available) {
  return requests.map(({ name, range }) => {
    const versions = Object.hasOwn(available, name) ? available[name] : undefined;
    if (versions === undefined) {
      return { name, range, version: null, reason: "unknown package" };
    }
    let version;
    try {
      version = maxSatisfying(versions, range);
    } catch (error) {
      if (error instanceof TypeError) {
        return { name, range, version: null, reason: "invalid range" };
      }
      throw error;
    }
    if (version === null) {
      return { name, range, version: null, reason: "no matching version" };
    }
    return { name, range, version, reason: null };
  });
}

export function unresolved(results) {
  return results.filter((r) => r.version === null).map((r) => r.name);
}
