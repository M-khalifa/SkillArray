// Token forecast for a review from earlier runs of the same repository and models. Tokens only: no price table ships with the skill.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { costRowsOf, compactTokens } from './build-report.mjs';
import { isInsidePath } from './path-utils.mjs';

const KEEP = 5;
const SCAN = 20;
const COUNTED = ['seat A', 'seat B', 'auditor'];

async function readJson(file) {
  const text = await fs.readFile(file, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

// Run folders under root, up to 3 levels deep, that hold run.json and manifest.json, newest manifest first.
async function runFolders(root) {
  const found = [];
  const walk = async (dir, depth) => {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.endsWith('-target-copy') || e.name.endsWith('-audit-input')) continue;
      const sub = path.join(dir, e.name);
      const stat = await fs.stat(path.join(sub, 'manifest.json')).catch(() => null);
      if (stat?.isFile() && await fs.access(path.join(sub, 'run.json')).then(() => true, () => false)) found.push({ dir: sub, mtimeMs: stat.mtimeMs });
      else if (depth < 3) await walk(sub, depth + 1);
    }
  };
  await walk(root, 1);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// A finished run's tokens: new input plus output of seats A, B and the auditor; null when a seat has no input figure.
function tokensOf(manifest) {
  const rows = costRowsOf(manifest);
  let tokens = 0;
  let lowerBound = false;
  for (const seat of COUNTED) {
    const row = rows.find((r) => r.seat === seat);
    if (!row || row.newInput === null) return null;
    tokens += row.newInput + (row.output ?? 0);
    if (row.output === null) lowerBound = true;
  }
  return { tokens, lowerBound };
}

const modelsOf = (manifest, role) => {
  const r = (manifest.reviewers ?? []).find((x) => x?.role === role);
  return [r?.model_resolved, r?.model_requested].filter((x) => typeof x === 'string');
};

// The newest 5 matching runs of the repo under root (at most 20 manifests are read); a file that cannot be read is skipped and counted.
export async function collectHistory(root, repo, wanted) {
  const history = { rows: [], otherModels: 0, unreadable: 0, noInput: 0 };
  let read = 0;
  for (const { dir } of await runFolders(root)) {
    if (history.rows.length >= KEEP || read >= SCAN) break;
    try {
      const run = await readJson(path.join(dir, 'run.json'));
      if (typeof run?.targetDir !== 'string' || !isInsidePath(path.resolve(run.targetDir), repo)) continue;
      read++;
      const manifest = await readJson(path.join(dir, 'manifest.json'));
      if (!modelsOf(manifest, 'A').includes(wanted.A) || !modelsOf(manifest, 'B').includes(wanted.B)) {
        history.otherModels++;
        continue;
      }
      const used = tokensOf(manifest);
      if (used === null) history.noInput++;
      else history.rows.push({ dir, ...used });
    } catch {
      history.unreadable++;
    }
  }
  return history;
}

export function forecastFromRows(rows) {
  if (rows.length === 0) return null;
  const sorted = rows.map((r) => r.tokens).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    tokens: sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2),
    low: sorted[0],
    high: sorted.at(-1),
    runs: sorted.length,
    lowerBound: rows.some((r) => r.lowerBound),
  };
}

export function formatForecast(f, { root, wanted, falsification = false, history }) {
  if (f === null) {
    return `forecast: none. No finished run of this repository with seat A ${wanted.A} and seat B ${wanted.B} under ${root} (${history.otherModels} run(s) with other models skipped). The report shows the real cost after the run.`;
  }
  const basis = f.runs === 1 ? '1 earlier run' : `range ${compactTokens(f.low)}-${compactTokens(f.high)}; median of ${f.runs} earlier runs`;
  const skipped = history.otherModels > 0 ? `; ${history.otherModels} with other models skipped` : '';
  return `forecast: about ${compactTokens(f.tokens)} new input + output tokens for seats A, B and the auditor (${basis} of this repository with the same models${f.runs === 1 ? ', no range' : ''}, from ${root}${skipped}). A forecast, not a measurement. No dollar figure: no price table ships with the skill.`
    + `${falsification ? ' Verifiers are not counted.' : ''}${f.lowerBound ? ' Lower bound: native agents do not record output.' : ''}`;
}
