const CENTS_PATTERN = /^-?\d+(\.\d{1,2})?$/;

export function parseCents(text) {
  const trimmed = String(text).trim();
  if (!CENTS_PATTERN.test(trimmed)) {
    return null;
  }
  const negative = trimmed.startsWith("-");
  const [whole, fraction = ""] = trimmed.replace("-", "").split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return negative ? -cents : cents;
}

function averageCents(totalCents, count) {
  if (count === 0) {
    return 0;
  }
  return Math.floor(totalCents / count + 0.5);
}

export function aggregate(records, { groupBy, amount }) {
  const groups = new Map();
  let skipped = 0;
  for (const record of records) {
    if (!Object.hasOwn(record, groupBy) || !Object.hasOwn(record, amount)) {
      throw new Error(`missing column: ${Object.hasOwn(record, groupBy) ? amount : groupBy}`);
    }
    const key = record[groupBy].trim() === "" ? "(none)" : record[groupBy].trim();
    if (!groups.has(key)) {
      groups.set(key, { key, count: 0, totalCents: 0, avgCents: null });
    }
    const cents = parseCents(record[amount]);
    if (cents === null) {
      skipped += 1;
      continue;
    }
    const group = groups.get(key);
    group.count += 1;
    group.totalCents += cents;
  }
  for (const group of groups.values()) {
    group.avgCents = averageCents(group.totalCents, group.count);
  }
  return { groups: [...groups.values()], skipped };
}

export function summarize(result) {
  return {
    groups: result.groups.length,
    rows: result.groups.reduce((sum, g) => sum + g.count, 0),
    totalCents: result.groups.reduce((sum, g) => sum + g.totalCents, 0),
  };
}

export function mergeResults(a, b) {
  const merged = new Map();
  for (const group of [...a.groups, ...b.groups]) {
    const existing = merged.get(group.key);
    if (!existing) {
      merged.set(group.key, { ...group });
      continue;
    }
    existing.count += group.count;
    existing.totalCents += group.totalCents;
    existing.avgCents = averageCents(existing.totalCents, existing.count);
  }
  return { groups: [...merged.values()], skipped: a.skipped + b.skipped };
}

export function filterRecords(records, column, wanted) {
  return records.filter((record) => record[column] === wanted);
}

export function shareOfTotal(result) {
  const { totalCents } = summarize(result);
  return result.groups.map((group) => ({
    key: group.key,
    share: totalCents === 0 ? 0 : Math.round((group.totalCents / totalCents) * 1000) / 10,
  }));
}

export function largestGroup(result) {
  let best = null;
  for (const group of result.groups) {
    if (best === null || group.totalCents > best.totalCents) {
      best = group;
    }
  }
  return best;
}
