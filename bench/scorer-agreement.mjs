#!/usr/bin/env node
// Compares the automatic scorer's finding-to-defect matches with a hand-labelled file, cell by cell.
// Usage: node bench/scorer-agreement.mjs --results <run dir> --labels <labels.json> [--cases <dir>] [--json]
// Label file format: see bench/README.md. No model calls.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AggregateError, loadRuns } from './aggregate.mjs';

const REPO_CASES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cases');
const USAGE = 'Usage: node bench/scorer-agreement.mjs --results <run dir> --labels <labels.json> [--cases <dir>] [--json]\n';

export class AgreementError extends Error {}

export function parseArgs(argv) {
  const args = { results: null, labels: null, casesDir: REPO_CASES, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new AgreementError(`${tok} requires a value`);
      return v;
    };
    if (tok === '--results') args.results = value();
    else if (tok === '--labels') args.labels = value();
    else if (tok === '--cases') args.casesDir = value();
    else if (tok === '--json') args.json = true;
    else throw new AgreementError(`unrecognized argument: ${tok}`);
  }
  if (!args.results) throw new AgreementError('--results <run dir> is required');
  if (!args.labels) throw new AgreementError('--labels <labels.json> is required');
  return args;
}

// The labels as a validated list; accepts { "labels": [...] } or a bare array.
export function parseLabels(doc) {
  const list = Array.isArray(doc) ? doc : doc?.labels;
  if (!Array.isArray(list)) throw new AgreementError('labels file must be an array or an object with a "labels" array');
  const seen = new Set();
  return list.map((l, i) => {
    const where = `label ${i + 1}`;
    if (l === null || typeof l !== 'object') throw new AgreementError(`${where} is not an object`);
    for (const k of ['case', 'arm', 'finding']) {
      if (typeof l[k] !== 'string' || l[k].length === 0) throw new AgreementError(`${where} needs a non-empty string "${k}"`);
    }
    if (!Number.isInteger(l.trial) || l.trial < 1) throw new AgreementError(`${where} needs "trial" as a whole number from 1`);
    if (!(l.defect === null || (typeof l.defect === 'string' && l.defect.length > 0))) throw new AgreementError(`${where} needs "defect" as a defect id or null`);
    const key = JSON.stringify([l.case, l.arm, l.trial, l.finding]);
    if (seen.has(key)) throw new AgreementError(`${where} repeats ${l.case} / ${l.arm} / trial ${l.trial} / ${l.finding}`);
    seen.add(key);
    return { case: l.case, arm: l.arm, trial: l.trial, finding: l.finding, defect: l.defect };
  });
}

// Scorer answer per finding is the defect it is matched to in the headline pass (surfaced findings), else null.
export function compareAgreement(runs, labels) {
  const disagreements = [];
  let agree = 0;
  for (const l of labels) {
    const cell = `${l.case} / ${l.arm} / trial ${l.trial}`;
    const run = runs.find((r) => r.case_id === l.case && r.arm === l.arm && r.trial === l.trial);
    if (!run) throw new AgreementError(`no run for ${cell}`);
    if (!run.score) throw new AgreementError(`${cell} has no score (status ${run.status}${run.score_error ? `, ${run.score_error}` : ''})`);
    if (!run.findings.some((f) => f.id === l.finding)) throw new AgreementError(`${cell} has no finding "${l.finding}"`);
    if (l.defect !== null && !run.defects.some((d) => d.id === l.defect)) throw new AgreementError(`${cell}: "${l.defect}" is not a defect of case ${l.case}`);
    const scorer = Object.entries(run.score.defect_to_finding).find(([, f]) => f === l.finding)?.[0] ?? null;
    if (scorer === l.defect) agree += 1;
    else disagreements.push({ case: l.case, arm: l.arm, trial: l.trial, finding: l.finding, scorer, label: l.defect });
  }
  return { cells: labels.length, agree, agreement_percent: labels.length > 0 ? (agree / labels.length) * 100 : null, disagreements };
}

export function renderText(r) {
  const pct = r.agreement_percent === null ? 'n/a' : `${r.agreement_percent.toFixed(1)}%`;
  const lines = [`cells compared: ${r.cells}`, `agreement: ${r.agree} of ${r.cells} (${pct})`, `disagreements: ${r.disagreements.length}`];
  for (const d of r.disagreements) lines.push(`  ${d.case} / ${d.arm} / trial ${d.trial} / ${d.finding}: scorer said ${d.scorer ?? 'null'}, label said ${d.label ?? 'null'}`);
  return `${lines.join('\n')}\n`;
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    throw new AgreementError(`failed to read/parse "${file}": ${err.message}`);
  }
}

export async function agreement({ results, labels, casesDir = REPO_CASES }) {
  const list = parseLabels(await readJson(labels));
  return compareAgreement(await loadRuns(results, casesDir), list);
}

async function main(argv) {
  const args = parseArgs(argv);
  const result = await agreement({ results: args.results, labels: args.labels, casesDir: args.casesDir });
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : renderText(result));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`scorer-agreement.mjs: ${err.message}\n`);
    if (err instanceof AgreementError) process.stderr.write(USAGE);
    process.exitCode = err instanceof AgreementError || err instanceof AggregateError ? 1 : 2;
  });
}
