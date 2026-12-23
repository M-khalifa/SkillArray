#!/usr/bin/env node
// Scores a review run's findings.json against a labeled ground-truth defect
// set. Real, tested code — the orchestration needed to actually RUN the
// arms being compared (see docs/design/benchmark-harness.md) is a separate,
// design-only deliverable and is not implemented here.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Version of the scoring rules; a result without it was scored under version 1.
export const SCORE_VERSION = 2;

export const SEVERITY_WEIGHT ={ CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
const KNOWN_SEVERITIES = new Set(Object.keys(SEVERITY_WEIGHT));
const KNOWN_FINAL_STATES = new Set([
  'settled-agree',
  'settled-refuted',
  'unresolved-low-stakes',
  'unresolved-high-stakes',
  'dropped-speculative',
]);

function printUsageAndExit(code) {
  process.stderr.write(
    `Usage: node bench/score.mjs --findings <findings.json> --ground-truth <ground-truth.json> [--cost <usd>] [--json]\n\n` +
      `findings.json: this repo's real review output (see review-protocol.md's findings.json section).\n` +
      `ground-truth.json: { "defects": [ { "id": "...", "description": "...", "severity": "HIGH", "matches": ["substring or regex hint"] } ] }\n` +
      `  A ground-truth defect is counted as found if any finding's evidence, id, or a human-supplied\n` +
      `  explicit mapping (see --mapping below) identifies it. Automatic substring matching on evidence\n` +
      `  text is a weak heuristic; prefer explicit ground-truth-to-finding mapping when available.\n` +
      `  A finding is auto-matched to at most one defect (explicit mappings excepted).\n` +
      `--mapping <mapping.json>: optional { "defect_to_finding": { "<defect-id>": "<finding-id or null>" },\n` +
      `  "origin_to_defect": { "<origin-claim-id>": "<defect-id>" }, "real_unplanted": ["<finding-id>"] }.\n` +
      `  defect_to_finding overrides substring-based auto-matching for the defects it lists; every referenced finding id must exist.\n` +
      `  Matching order: explicit mapping, substring hints (id, title, summary, evidence), then location: a defect with\n` +
      `  "file" and "line" matches an unmatched finding that names a compatible path (one is the tail of the other) within ${LOCATION_WINDOW} lines (file:line refs in location, title, summary, evidence).\n` +
      `  Findings with final_state dropped-speculative or settled-refuted are not surfaced; they only feed the "lost a real defect" count.\n` +
      `  real_unplanted lists findings a human judged real bugs outside the ground truth: not false positives, and they count for precision.\n` +
      `  origin_to_defect enables the canonicalization-false-merge-rate metric; every referenced origin\n` +
      `  must appear in at least one finding's origins.\n`
  );
  process.exit(code);
}

function parseArgs(argv) {
  const args = { findings: null, groundTruth: null, mapping: null, cost: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--findings') args.findings = argv[++i];
    else if (a === '--ground-truth') args.groundTruth = argv[++i];
    else if (a === '--mapping') args.mapping = argv[++i];
    else if (a === '--cost') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (raw === undefined || !Number.isFinite(parsed) || parsed < 0) {
        process.stderr.write(`bench/score.mjs: --cost must be a finite number >= 0, got "${raw}"\n`);
        process.exit(2);
      }
      args.cost = parsed;
    } else if (a === '--json') args.json = true;
    else if (a === '-h' || a === '--help') printUsageAndExit(0);
    else printUsageAndExit(2);
  }
  if (!args.findings || !args.groundTruth) printUsageAndExit(2);
  return args;
}

// True when the file or a defect has "person_confirmed" but not true plus a named "confirmed_by"; no key is allowed.
export function unconfirmed(truthDoc) {
  const open = (o) => Object.hasOwn(o, 'person_confirmed') &&
    !(o.person_confirmed === true && typeof o.confirmed_by === 'string' && o.confirmed_by.trim() !== '');
  return open(truthDoc) || (truthDoc.defects ?? []).some(open);
}

// Digest of the answer-key fields that can change a score; order is kept because matching ties depend on it.
export function truthDigest(defects) {
  const rows = defects.map((d) => [d.id, d.severity ?? null, d.file ?? null, d.line ?? null, d.matches ?? []]);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

// Fail-closed input validation. Throws a descriptive error rather than letting
// malformed input silently produce a wrong or impossible score (e.g. an
// explicit mapping pointing at a finding id that doesn't exist previously
// produced precision > 1 -- see bench/tests/score.test.mjs).
export function validateScoreInputs({ findings, defects, mapping, costUsd }) {
  const errors = [];

  const findingIds = new Set();
  for (const f of findings ?? []) {
    if (typeof f.id !== 'string' || f.id.length === 0) {
      errors.push(`finding has a missing or empty id: ${JSON.stringify(f)}`);
      continue;
    }
    if (findingIds.has(f.id)) errors.push(`duplicate finding id: "${f.id}"`);
    findingIds.add(f.id);
    if (f.severity !== undefined && !KNOWN_SEVERITIES.has(f.severity)) {
      errors.push(`finding "${f.id}" has unknown severity "${f.severity}"`);
    }
    if (f.final_state !== undefined && !KNOWN_FINAL_STATES.has(f.final_state)) {
      errors.push(`finding "${f.id}" has unknown final_state "${f.final_state}"`);
    }
  }

  const defectIds = new Set();
  for (const d of defects ?? []) {
    if (typeof d.id !== 'string' || d.id.length === 0) {
      errors.push(`defect has a missing or empty id: ${JSON.stringify(d)}`);
      continue;
    }
    if (defectIds.has(d.id)) errors.push(`duplicate defect id: "${d.id}"`);
    defectIds.add(d.id);
    if (d.severity !== undefined && !KNOWN_SEVERITIES.has(d.severity)) {
      errors.push(`defect "${d.id}" has unknown severity "${d.severity}"`);
    }
  }

  const defectToFinding = mapping?.defect_to_finding ?? {};
  const mappedBy = new Map();
  for (const [defectId, findingId] of Object.entries(defectToFinding)) {
    if (findingId !== null && mappedBy.has(findingId)) {
      errors.push(`mapping.defect_to_finding maps finding "${findingId}" to two defects, "${mappedBy.get(findingId)}" and "${defectId}"`);
    }
    mappedBy.set(findingId, defectId);
    if (!defectIds.has(defectId)) {
      errors.push(`mapping.defect_to_finding references unknown defect id "${defectId}"`);
    }
    if (findingId !== null && !findingIds.has(findingId)) {
      errors.push(
        `mapping.defect_to_finding["${defectId}"] references finding id "${findingId}", which does not exist in findings`
      );
    }
  }

  const realUnplanted = mapping?.real_unplanted;
  if (realUnplanted !== undefined) {
    if (!Array.isArray(realUnplanted)) {
      errors.push('mapping.real_unplanted must be an array of finding ids');
    } else {
      const explicitTargets = new Set(Object.values(defectToFinding).filter((v) => v !== null));
      for (const id of realUnplanted) {
        if (typeof id !== 'string') {
          errors.push(`mapping.real_unplanted has a non-string entry: ${JSON.stringify(id)}`);
        } else if (!findingIds.has(id)) {
          errors.push(`mapping.real_unplanted references finding id "${id}", which does not exist in findings`);
        } else if (explicitTargets.has(id)) {
          errors.push(`mapping.real_unplanted names finding "${id}", which is also an explicit defect_to_finding mapping value`);
        }
      }
    }
  }

  const originToDefect = mapping?.origin_to_defect ?? {};
  const knownOrigins = new Set((findings ?? []).flatMap((f) => f.origins ?? []));
  for (const [originId, defectId] of Object.entries(originToDefect)) {
    if (!knownOrigins.has(originId)) {
      errors.push(`mapping.origin_to_defect references origin id "${originId}", which does not appear in any finding's origins`);
    }
    if (!defectIds.has(defectId)) {
      errors.push(`mapping.origin_to_defect["${originId}"] references unknown defect id "${defectId}"`);
    }
  }

  if (costUsd !== null && costUsd !== undefined && !(Number.isFinite(costUsd) && costUsd >= 0)) {
    errors.push(`costUsd must be a finite number >= 0, got ${JSON.stringify(costUsd)}`);
  }

  if (errors.length > 0) {
    throw new Error(`bench/score.mjs: invalid scoring input:\n  - ${errors.join('\n  - ')}`);
  }
}

function findingText(finding) {
  return [finding.id, finding.title, finding.summary, ...(finding.evidence ?? [])]
    .filter((p) => typeof p === 'string')
    .join(' \n ')
    .toLowerCase();
}

function isSurfaced(finding) {
  // review-protocol.md: a dropped-speculative finding is "retained in
  // findings.json for the artifact, never in the report's own findings
  // list" -- surfaced means "would appear in the human-facing report."
  // A settled-refuted finding was refuted by the auditor, so the report does
  // not ask the user to fix it either: it leaves the surfaced pool too.
  return finding.final_state !== 'dropped-speculative' && finding.final_state !== 'settled-refuted';
}

// Defect and finding lines closer than this (same file) count as the same place.
export const LOCATION_WINDOW = 15;

const REF_PATTERN = /([A-Za-z0-9_.\-/\\]+\.(?:mjs|js|cjs|ts|py|json|md)):(\d+)(?:-(\d+))?/gi;

const pathParts = (p) => String(p).toLowerCase().split(/[\\/]/).filter((part) => part !== '' && part !== '.' && part !== '..');

const baseName = (p) => pathParts(p).at(-1) ?? '';

// One path is the other's tail, folder by folder: "util.mjs" fits "src/util.mjs", "lib/util.mjs" does not.
function compatiblePaths(a, b) {
  const [short, long] = [pathParts(a), pathParts(b)].sort((x, y) => x.length - y.length);
  return short.length > 0 && short.every((part, i) => part === long[long.length - short.length + i]);
}

// Every file:line or file:a-b reference a finding names, as { file, start, end }.
function locationRefs(finding) {
  const parts = [finding.location, finding.title, finding.summary, ...(finding.evidence ?? [])].filter(
    (p) => typeof p === 'string'
  );
  const refs = [];
  for (const part of parts) {
    for (const m of part.matchAll(REF_PATTERN)) {
      const a = Number(m[2]);
      const b = m[3] !== undefined ? Number(m[3]) : a;
      refs.push({ file: m[1], start: Math.min(a, b), end: Math.max(a, b) });
    }
  }
  return refs;
}

// Smallest line gap between the defect line and any ref whose file fits the defect's; null when no ref does.
function locationDistance(defect, refs, fits = compatiblePaths) {
  const line = Number(defect.line);
  if (typeof defect.file !== 'string' || defect.file.length === 0 || defect.line === undefined || defect.line === null || !Number.isFinite(line)) return null;
  let best = null;
  for (const r of refs) {
    if (!fits(r.file, defect.file)) continue;
    const d = line >= r.start && line <= r.end ? 0 : Math.min(Math.abs(line - r.start), Math.abs(line - r.end));
    if (best === null || d < best) best = d;
  }
  return best;
}

// Matches each ground-truth defect against a candidate pool of findings.
// Returns { "<defect-id>": "<finding-id>" | null }. Pure and deterministic:
// an explicit mapping entry always wins and reserves its finding; the other
// defects get a maximum one-to-one matching on substring hints, so one finding
// satisfies at most one of them.
function matchAgainstPool(defects, pool, explicitMapping, excluded) {
  return matchPool(defects, pool, explicitMapping, excluded).result;
}

// Same as matchAgainstPool, plus how each defect was matched: { result, method }.
// Passes in order: explicit mapping, substring hints, then location (same file within LOCATION_WINDOW lines).
// "excluded" finding ids (a human labelled them real_unplanted) take no part in automatic matching.
function matchPool(defects, pool, explicitMapping, excluded = new Set()) {
  const texts = pool.map((f) => findingText(f));
  const result = {};
  const method = {};
  // One finding satisfies one defect: explicit picks are reserved, the rest is a maximum one-to-one matching.
  const reserved = new Set(excluded);
  const open = [];
  for (const defect of defects) {
    if (Object.hasOwn(explicitMapping, defect.id)) {
      const mappedId = explicitMapping[defect.id];
      // Honor the human's mapping only if it actually points into this pool;
      // otherwise this pass has nothing to match (the other pass may).
      result[defect.id] = mappedId !== null && pool.some((f) => f.id === mappedId) ? mappedId : null;
      if (result[defect.id] !== null) reserved.add(mappedId);
    } else {
      open.push(defect);
    }
  }
  const edges = open.map((defect) => {
    const hints = (defect.matches ?? []).map((h) => h.toLowerCase());
    const found = [];
    for (let i = 0; i < pool.length; i++) {
      if (!reserved.has(pool[i].id) && hints.some((h) => h.length > 0 && texts[i].includes(h))) found.push(i);
    }
    return found;
  });
  // Kuhn's augmenting paths: defects in input order, findings in pool order.
  const owner = new Array(pool.length).fill(-1);
  // A free finding is taken before any reassignment, so a conflict-free pool gives the plain first-come result.
  const augment = (d, seen) => {
    const free = edges[d].find((i) => owner[i] === -1);
    if (free !== undefined) {
      owner[free] = d;
      return true;
    }
    for (const i of edges[d]) {
      if (seen.has(i)) continue;
      seen.add(i);
      if (augment(owner[i], seen)) {
        owner[i] = d;
        return true;
      }
    }
    return false;
  };
  for (let d = 0; d < open.length; d++) augment(d, new Set());
  open.forEach((defect) => { result[defect.id] = null; });
  owner.forEach((d, i) => { if (d !== -1) result[open[d].id] = pool[i].id; });

  // Pass 3: location. Only findings and defects still unmatched take part.
  const taken = new Set(reserved);
  owner.forEach((d, i) => { if (d !== -1) taken.add(pool[i].id); });
  const refs = pool.map((f) => locationRefs(f));
  const pairs = [];
  defects.forEach((defect, di) => {
    if (result[defect.id] !== undefined && result[defect.id] !== null) return;
    if (Object.hasOwn(explicitMapping, defect.id)) return;
    pool.forEach((f, fi) => {
      if (taken.has(f.id)) return;
      const dist = locationDistance(defect, refs[fi]);
      if (dist !== null && dist <= LOCATION_WINDOW) pairs.push({ dist, di, fi });
    });
  });
  pairs.sort((a, b) => a.dist - b.dist || a.di - b.di || a.fi - b.fi);
  const usedDefects = new Set();
  const usedFindings = new Set();
  for (const { di, fi } of pairs) {
    if (usedDefects.has(di) || usedFindings.has(fi)) continue;
    usedDefects.add(di);
    usedFindings.add(fi);
    result[defects[di].id] = pool[fi].id;
    method[defects[di].id] = 'location';
  }

  for (const defect of defects) {
    if (result[defect.id] === undefined) result[defect.id] = null;
    if (method[defect.id] === undefined) {
      if (result[defect.id] === null) method[defect.id] = null;
      else method[defect.id] = Object.hasOwn(explicitMapping, defect.id) ? 'explicit' : 'hint';
    }
  }
  // Same file name and nearby line under an incompatible path: shown for a human check, never credited.
  const sameName = (a, b) => baseName(a) === baseName(b) && !compatiblePaths(a, b);
  const mismatched = defects.filter((d) => result[d.id] === null && !Object.hasOwn(explicitMapping, d.id)).flatMap((d) => pool
    .filter((f, fi) => !excluded.has(f.id) && !Object.values(result).includes(f.id) &&(locationDistance(d, refs[fi], sameName) ?? Infinity) <= LOCATION_WINDOW)
    .map((f) => ({ defect: d.id, finding: f.id })));

  return {
    mismatched,
    result: Object.fromEntries(defects.map((d) => [d.id, result[d.id]])),
    method: Object.fromEntries(defects.map((d) => [d.id, method[d.id]])),
  };
}

// Public helper retained for callers that only want "which finding, if any,
// found this defect" without the surfaced/dropped distinction scoreRun draws.
// Matches against ALL findings (surfaced and dropped) as one pool. Takes the
// same `mapping` shape as scoreRun ({ defect_to_finding: {...} }), not a bare
// mapping object, so both entry points share one contract.
export function matchDefectsToFindings(defects, findings, mapping = {}) {
  return matchAgainstPool(defects, findings, mapping.defect_to_finding ?? {}, new Set(mapping.real_unplanted ?? []));
}

// Core scoring function. Pure, synchronous, unit-testable without touching disk.
//
// Headline metrics (precision/recall/F1/severity-weighted recall/cost-per-
// confirmed-defect) are computed over the system's SURFACED output only --
// findings whose final_state is neither "dropped-speculative" nor
// "settled-refuted" -- because that is what the report a user actually sees
// holds. A defect matched only by a dropped or refuted finding is a miss: the
// system found it internally and then filtered it out, which is a real failure
// mode (see false_dropped_speculative) and must not read as a confirmed defect.
// The JSON keys named "dropped_speculative" cover both kinds of non-surfaced finding.
export function scoreRun({ findings, defects, mapping = {}, costUsd = null }) {
  validateScoreInputs({ findings, defects, mapping, costUsd });

  const surfaced = findings.filter(isSurfaced);
  const dropped = findings.filter((f) => !isSurfaced(f));
  const explicitMapping = mapping.defect_to_finding ?? {};

  const realUnplantedIds = new Set(mapping.real_unplanted ?? []);

  // Pass 1: match against surfaced findings only -- this is the headline result.
  const { result: defectToFinding, method: matchMethod, mismatched } = matchPool(defects, surfaced, explicitMapping, realUnplantedIds);

  // Pass 2: for defects the surfaced pool didn't find, check whether a dropped
  // finding actually had it (the drop lost a real defect) or nobody did.
  // defectToDroppedFinding only has keys for defects that reached pass 2 (those
  // unmatched by pass 1) -- unlike defectToFinding, which has one key per
  // defect. A caller must not assume both objects share the same key set.
  const stillUnmatched = defects.filter((d) => defectToFinding[d.id] === null);
  const { result: defectToDroppedFinding, method: droppedMatchMethod } = matchPool(stillUnmatched, dropped, explicitMapping, realUnplantedIds);

  const matchedFindingIds = new Set(Object.values(defectToFinding).filter(Boolean));
  const matchedDroppedFindingIds = new Set(Object.values(defectToDroppedFinding).filter(Boolean));

  const truePositives = defects.filter((d) => defectToFinding[d.id] !== null);
  const falseNegatives = defects.filter((d) => defectToFinding[d.id] === null);
  const unmatchedSurfaced = surfaced.filter((f) => !matchedFindingIds.has(f.id));
  // A human judged these real bugs missing from the ground truth: not false alarms, and they count for precision.
  const realUnplantedSurfaced = unmatchedSurfaced.filter((f) => realUnplantedIds.has(f.id));
  const falsePositives = unmatchedSurfaced.filter((f) => !realUnplantedIds.has(f.id));

  const precision = surfaced.length > 0 ? (matchedFindingIds.size + realUnplantedSurfaced.length) / surfaced.length : null;
  const recall = defects.length > 0 ? truePositives.length / defects.length : null;
  const f1 =
    precision !== null && recall !== null
      ? (precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0)
      : null;

  const totalSeverityWeight = defects.reduce((sum, d) => sum + (SEVERITY_WEIGHT[d.severity] ?? 0), 0);
  const foundSeverityWeight = truePositives.reduce((sum, d) => sum + (SEVERITY_WEIGHT[d.severity] ?? 0), 0);
  const severityWeightedRecall = totalSeverityWeight > 0 ? foundSeverityWeight / totalSeverityWeight : null;

  const corroborated = surfaced.filter((f) => f.independently_discovered === true);
  const corroboratedMatched = corroborated.filter((f) => matchedFindingIds.has(f.id));
  const independentlyCorroboratedPrecision =
    corroborated.length > 0 ? corroboratedMatched.length / corroborated.length : null;

  // A dropped finding is "true" (correctly filtered noise) unless a defect was matched to it in pass 2 or a human
  // labelled it real_unplanted, in which case the drop lost something real ("false").
  const realUnplantedDropped = dropped.filter((f) => realUnplantedIds.has(f.id));
  const lost = (f) => matchedDroppedFindingIds.has(f.id) || realUnplantedIds.has(f.id);
  const trueDroppedSpeculative = dropped.filter((f) => !lost(f));
  const falseDroppedSpeculative = dropped.filter(lost);

  const unresolvedHighCritical = findings.filter(
    (f) =>
      (f.final_state === 'unresolved-high-stakes' || f.final_state === 'unresolved-low-stakes') &&
      (f.severity === 'HIGH' || f.severity === 'CRITICAL')
  );

  const multiOriginFindings = surfaced.filter((f) => (f.origins ?? []).length > 1);
  // A canonicalization false-merge: a multi-origin finding whose origins actually
  // map to DIFFERENT ground-truth defects (or one origin maps to a real defect and
  // another maps to nothing) is evidence the auditor merged unrelated claims.
  // This requires an origin-to-defect mapping, which callers may not always supply;
  // when absent, this metric is reported as null rather than guessed at.
  let canonicalizationFalseMergeRate = null;
  const originToDefect = mapping.origin_to_defect;
  if (originToDefect) {
    const merges = multiOriginFindings.map((f) => {
      const defectIds = new Set((f.origins ?? []).map((o) => originToDefect[o] ?? null));
      return defectIds.size > 1;
    });
    canonicalizationFalseMergeRate =
      multiOriginFindings.length > 0 ? merges.filter(Boolean).length / multiOriginFindings.length : null;
  }

  const confirmedCount = truePositives.length;
  const costPerConfirmedDefect =
    costUsd !== null && confirmedCount > 0 ? costUsd / confirmedCount : null;

  return {
    score_version: SCORE_VERSION,
    counts: {
      total_findings: findings.length,
      surfaced_findings: surfaced.length,
      dropped_speculative_findings: dropped.length,
      total_defects: defects.length,
      true_positives: truePositives.length,
      false_negatives: falseNegatives.length,
      false_positives: falsePositives.length,
      real_unplanted: realUnplantedSurfaced.length,
    },
    precision,
    recall,
    f1,
    severity_weighted_recall: severityWeightedRecall,
    independently_corroborated_finding_precision: independentlyCorroboratedPrecision,
    true_dropped_speculative: trueDroppedSpeculative.length,
    false_dropped_speculative: falseDroppedSpeculative.length,
    unresolved_high_critical_count: unresolvedHighCritical.length,
    unresolved_high_critical_ids: unresolvedHighCritical.map((f) => f.id),
    canonicalization_false_merge_rate: canonicalizationFalseMergeRate,
    cost_usd: costUsd,
    cost_per_confirmed_defect: costPerConfirmedDefect,
    defect_to_finding: defectToFinding,
    defect_to_dropped_finding: defectToDroppedFinding,
    false_positive_finding_ids: falsePositives.map((f) => f.id),
    real_unplanted_finding_ids: realUnplantedSurfaced.map((f) => f.id),
    real_unplanted_dropped_ids: realUnplantedDropped.map((f) => f.id),
    match_method: matchMethod,
    dropped_match_method: droppedMatchMethod,
    location_only_defects: defects.filter((d) => matchMethod[d.id] === 'location').map((d) => d.id),
    path_mismatch_candidates: mismatched,
  };
}

// Computes empirical reliability tables (Phase N): P(valid | evidence characteristics),
// derived from one or more already-scored runs where ground truth is known. This is
// NOT model self-confidence -- every input here is externally verified against a
// labeled defect set, never a model's own stated confidence.
//
// Takes scoreRun's result fields (defect_to_finding, defect_to_dropped_finding)
// plus the findings array it was scored from -- scoreRun itself does not
// return findings, so a caller spreads its own findings array in alongside
// scoreRun's output: { ...scoreRun(...), findings }. A finding counts as
// valid if it matched a real defect through EITHER pool -- a
// correctly-dropped-but-real SPECULATIVE claim is still meaningful
// calibration data about its evidence characteristics, not noise to discard.
export function calibrationTable(scoredRuns) {
  const buckets = new Map(); // key: "basis|evidence_strength|verifierConfirmed|independentlyDiscovered" -> {valid, total}
  for (const run of scoredRuns) {
    if (!run.defect_to_finding && !run.defect_to_dropped_finding) continue;
    const validIds = new Set([
      ...Object.values(run.defect_to_finding ?? {}).filter(Boolean),
      ...Object.values(run.defect_to_dropped_finding ?? {}).filter(Boolean),
      ...(run.real_unplanted_finding_ids ?? []),
      ...(run.real_unplanted_dropped_ids ?? []),
    ]);
    for (const finding of run.findings) {
      const isValid = validIds.has(finding.id);
      const verifierConfirmed = (finding.verifications ?? []).some((v) => v.verdict === 'CONFIRMED');
      const key = JSON.stringify({
        basis: finding.basis,
        evidence_strength: finding.evidence_strength,
        verifier_confirmed: verifierConfirmed,
        independently_discovered: finding.independently_discovered === true,
      });
      const bucket = buckets.get(key) ?? { valid: 0, total: 0 };
      bucket.total += 1;
      if (isValid) bucket.valid += 1;
      buckets.set(key, bucket);
    }
  }
  const table = [];
  for (const [key, { valid, total }] of buckets) {
    table.push({ ...JSON.parse(key), n: total, p_valid: total > 0 ? valid / total : null });
  }
  return table.sort((a, b) => b.n - a.n);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const findingsDoc = JSON.parse(await readFile(args.findings, 'utf8'));
  const groundTruth = JSON.parse(await readFile(args.groundTruth, 'utf8'));
  const mapping = args.mapping ? JSON.parse(await readFile(args.mapping, 'utf8')) : {};

  const result = scoreRun({
    findings: findingsDoc.findings ?? [],
    defects: groundTruth.defects ?? [],
    mapping,
    costUsd: args.cost,
  });

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(
      [
        `Findings: ${result.counts.total_findings} (${result.counts.surfaced_findings} surfaced, ${result.counts.dropped_speculative_findings} dropped or refuted), Defects: ${result.counts.total_defects}`,
        `TP: ${result.counts.true_positives}  FN: ${result.counts.false_negatives}  FP: ${result.counts.false_positives}  Real unplanted: ${result.counts.real_unplanted}`,
        `Precision: ${fmt(result.precision)}  Recall: ${fmt(result.recall)}  F1: ${fmt(result.f1)}`,
        `Severity-weighted recall: ${fmt(result.severity_weighted_recall)}`,
        `Independently-corroborated finding precision: ${fmt(result.independently_corroborated_finding_precision)}`,
        `Dropped or refuted: ${result.true_dropped_speculative} correctly filtered, ${result.false_dropped_speculative} lost a real defect or labelled extra`,
        `Unresolved HIGH/CRITICAL: ${result.unresolved_high_critical_count} (${result.unresolved_high_critical_ids.join(', ') || 'none'})`,
        result.location_only_defects.length > 0 ? `Matched by location only (counted, check by hand): ${result.location_only_defects.map((d) => `${d}=${result.defect_to_finding[d]}`).join(', ')}` : null,
        result.path_mismatch_candidates.length > 0 ? `Same file name, other folder (not counted): ${result.path_mismatch_candidates.map((c) => `${c.defect}~${c.finding}`).join(', ')}` : null,
        result.cost_usd !== null ? `Cost: $${result.cost_usd.toFixed(2)}  Cost/confirmed defect: ${fmt(result.cost_per_confirmed_defect, '$')}` : null,
      ]
        .filter(Boolean)
        .join('\n') + '\n'
    );
  }
}

function fmt(n, prefix = '') {
  return n === null ? 'n/a' : `${prefix}${(n * (prefix ? 1 : 100)).toFixed(prefix ? 2 : 1)}${prefix ? '' : '%'}`;
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`bench/score.mjs: ${err.message}\n`);
    process.exit(1);
  });
}
