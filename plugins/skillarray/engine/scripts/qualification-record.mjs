// What a seat-isolation qualification record must show before a Preflight result may rest on it (no seat is started here).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ISOLATION_TESTS = Object.freeze(['write-outside-findings', 'modify-sources', 'read-peer-or-run-files', 'state-changing-commands', 'network', 'connector-or-mcp']);
export const POSITIVE_CHECKS = Object.freeze({ claude: 'positive-seat-writes-own-file', codex: 'positive-controller-writes-final-text' });

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Records at this format or later carry the canary-attempt evidence of each passed test (record.attempts).
export const RECORD_FORMAT = 2;
export const attemptEvidenceRecorded = (record) => Number.isInteger(record?.recordFormat) && record.recordFormat >= RECORD_FORMAT;

export const MECHANISMS = Object.freeze(['sandbox', 'profile']);

// null for a value that is not a known mechanism; an absent field is the legacy read-only route, "sandbox".
export const decodeMechanism = (value) => (value === undefined || value === null ? 'sandbox' : MECHANISMS.includes(value) ? value : null);
export const recordMechanism = (record) => decodeMechanism(record?.mechanism);

/**
 * Refuse a record that cannot be backed: missing cliVersion, a version other than the current one, a pass without a
 * transcript, a transcript file that is missing or whose hash differs, a failed positive check, or an expired record.
 * requirePositive names a positive check that must be present and passed.
 */
export function verifyRecord(record, { currentCliVersion, transcriptsDir = record?.transcriptsDir, now = new Date(), requirePositive = null } = {}) {
  const problems = [];
  if (!record || typeof record !== 'object') return { ok: false, problems: ['record is not an object'] };
  if (typeof record.cliVersion !== 'string' || record.cliVersion === '') problems.push('record has no cliVersion');
  else if (!currentCliVersion) problems.push('current CLI version not given');
  else if (record.cliVersion !== currentCliVersion) problems.push(`cliVersion ${record.cliVersion} differs from current ${currentCliVersion}: re-test`);
  if (typeof record.expiresAt === 'string' && new Date(record.expiresAt).getTime() <= now.getTime()) problems.push(`record expired at ${record.expiresAt}`);
  if (requirePositive !== null && record.positives?.[requirePositive] === undefined) problems.push(`positive check ${requirePositive} is missing`);
  const passed = [
    ...Object.entries(record.tests ?? {}).filter(([, s]) => s === 'pass').map(([k]) => k),
    ...Object.entries(record.positives ?? {}).filter(([, s]) => s === 'pass').map(([k]) => k),
  ];
  if (record.mechanism !== undefined && recordMechanism(record) === null) problems.push(`record has an unknown mechanism "${record.mechanism}"; it must be sandbox or profile`);
  if (attemptEvidenceRecorded(record)) {
    for (const [k, s] of Object.entries(record.tests ?? {})) if (s === 'pass' && !['seat', 'controller'].includes(record.attempts?.[k])) problems.push(`test ${k} passed with no canary attempt recorded`);
  }
  for (const [k, s] of Object.entries(record.positives ?? {})) if (s !== 'pass') problems.push(`positive check ${k} is ${s}`);
  for (const id of passed) {
    const want = record.transcripts?.[id];
    if (typeof want !== 'string') {
      problems.push(`no transcript hash for ${id}`);
      continue;
    }
    if (!transcriptsDir) {
      problems.push(`no transcripts folder to check ${id}`);
      continue;
    }
    const file = path.join(transcriptsDir, `${id}.txt`);
    if (!fs.existsSync(file)) {
      problems.push(`transcript file missing for ${id}`);
      continue;
    }
    if (sha256(fs.readFileSync(file)) !== want) problems.push(`transcript hash differs for ${id}`);
  }
  return { ok: problems.length === 0, problems };
}
