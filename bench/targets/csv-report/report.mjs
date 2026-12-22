import { summarize } from "./aggregate.mjs";

export function formatCents(cents) {
  if (cents === null) {
    return "-";
  }
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}$${whole}.${fraction}`;
}

function byTotalThenKey(a, b) {
  if (a.totalCents !== b.totalCents) {
    return b.totalCents - a.totalCents;
  }
  return a.key.localeCompare(b.key);
}

function otherRow(groups) {
  const count = groups.reduce((sum, g) => sum + g.count, 0);
  const totalCents = groups.reduce((sum, g) => sum + g.totalCents, 0);
  const avgCents = count === 0 ? null : Math.floor(totalCents / count + 0.5);
  return { key: "(other)", count, totalCents, avgCents };
}

function toCells(group) {
  return [group.key, String(group.count), formatCents(group.totalCents), formatCents(group.avgCents)];
}

function pad(cells, widths) {
  return cells
    .map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i])))
    .join("  ");
}

export function renderReport(result, { top } = {}) {
  const sorted = [...result.groups].sort(byTotalThenKey);
  let shown = sorted;
  let rest = [];
  if (top !== undefined && top < sorted.length) {
    shown = sorted.slice(0, top);
    rest = sorted.slice(top);
  }
  const rows = [["group", "count", "total", "avg"], ...shown.map(toCells)];
  if (rest.length > 0) {
    rows.push(toCells(otherRow(rest)));
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const lines = rows.map((cells) => pad(cells, widths));
  lines.push(`skipped rows: ${result.skipped}`);
  return lines;
}

export function renderCsv(result) {
  const lines = ["group,count,total_cents"];
  for (const group of [...result.groups].sort(byTotalThenKey)) {
    const key = /[",\n\r]/.test(group.key) ? `"${group.key.replaceAll('"', '""')}"` : group.key;
    lines.push(`${key},${group.count},${group.totalCents}`);
  }
  return lines.join("\n");
}

export function renderMarkdown(result) {
  const lines = ["| group | count | total | avg |", "| --- | ---: | ---: | ---: |"];
  for (const group of [...result.groups].sort(byTotalThenKey)) {
    const cells = [group.key.replaceAll("|", "\\|"), String(group.count), formatCents(group.totalCents), formatCents(group.avgCents)];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("", `skipped rows: ${result.skipped}`);
  return lines.join("\n");
}

export function renderJson(result) {
  return JSON.stringify(
    {
      groups: [...result.groups].sort(byTotalThenKey).map((g) => ({
        group: g.key,
        count: g.count,
        total: formatCents(g.totalCents),
        avg: formatCents(g.avgCents),
      })),
      skipped: result.skipped,
    },
    null,
    2,
  );
}

export function renderTotals(result) {
  const { groups, rows, totalCents } = summarize(result);
  return [`groups: ${groups}`, `rows: ${rows}`, `total: ${formatCents(totalCents)}`, `skipped: ${result.skipped}`];
}

export function renderHeadline(result) {
  const { groups, rows, totalCents } = summarize(result);
  if (groups === 0) {
    return "no data";
  }
  return `${rows} rows in ${groups} groups, ${formatCents(totalCents)} in total`;
}

export function renderSkipNote(result) {
  if (result.skipped === 0) {
    return "";
  }
  return result.skipped === 1 ? "1 row was skipped" : `${result.skipped} rows were skipped`;
}
