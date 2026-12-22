#!/usr/bin/env node
// Thin sequencer over the scripts the phase files name, in the order they name them. It reads every
// actor from <run-dir>/run.json, keeps no state of its own, and stops at the first failed step.

import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  RunDescriptorError, readRunDescriptor, rewriteRunDescriptor, seatOutputDir, canonicalPath, privateOutputPath, channelFor, publishSeatOutput,
  assertGrantsIsolated, DEFAULT_TIMEOUT_S, allowedRecipients, REAUTHORIZE,
} from './run-descriptor.mjs';
import { experimentalWarnings, inferProviderByPrefix } from './model-identity.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { actorWithDefaults, runFolderInRepo, computeSnapshotHash, snapshotMatches, driftedFiles, fingerprintFiles, isCodeProfile, isGitRepo, outsideReadWarning, packetProfile, packetReach, readReviewRules } from './ready.mjs';
import { approvedRulesFile, defaultRuntimeOf, inferProvider, readApprovedRules, validateConfig } from './review-config.mjs';
import { evaluateSupport } from './host-support.mjs';
import { parseFenceLines, refutesByInference, runStep as relabelStep, seatClaimProblems } from './blind-relabel.mjs';
import { runStep as exchangeStep } from './exchange.mjs';
import { runDirNamedIn, seatScratchName, timeLimitText, continueBrief, runStep as briefStep } from './build-brief.mjs';
import { firstBriefTime, hashFile, runStep as manifestStep } from './build-manifest.mjs';
import { OUTCOMES, compactTokens, finalSeverity, seatLines, runStep as reportStep } from './build-report.mjs';
import { collectHistory, forecastFromRows, formatForecast } from './cost-forecast.mjs';
import { notesOutcomes, runStep as recheckStep } from './build-recheck-packet.mjs';
import { parseSeatFile, hasPassContent, stripCtl } from './seat-file.mjs';
import { START_WINDOW_MS, dispatchOutcome, rateLimitedStarted, processExists, processStartMs, processStartToken, recordedChildMayRun, recordedWorkerProven, workerGone, workerIsLive, retryDeadline, stopRecordedChild, stopRecordedWorker } from './detach-utils.mjs';
import { findAgentTranscripts, findSessionTranscripts, agentState, agentLastReply, agentStats } from './native-agent.mjs';
import { findThreadRollout } from './rollout-utils.mjs';
import { comparablePath, foldsCase, isInsidePath, isMainModule, renameRetry, setFoldsCase } from './path-utils.mjs';
import { PROBES_HELD, ProfileError, assertPlainRunDir, codexHomeFor, denyConflicts, legacySandboxProblem, profileHomeProblem, profileName, profileProblem, removeProfiles, seatLayoutProblem, writeProfiles } from './codex-profile.mjs';
import { isCachePath } from './snapshot-utils.mjs';
import { preserveEarlierResult } from './spawn-utils.mjs';
import { PreflightError, auditorCallProblem, auditorDrift, checkSwitch, packetPreflight, preflightContext, preflightGate } from './preflight-gate.mjs';
import { ResultError, currentHeadline, finalizeRun, preflightStatusLine, preflightStep, runEffects, salvageStage2, stagedRemoval } from './preflight-result.mjs';
import { formatScreen, screenClean, screenFolder, screenProblem } from './secret-screen.mjs';
import { digestFolder } from './plan-record.mjs';
import { SEAT_FORMAT_RULES, checkProposedStates, extractNewEvidence, reconcile, renderNewEvidence, sealObligations, verifySeal } from './preflight-extract.mjs';
import { checkPlan } from './plan-check.mjs';
import { loadPolicy, obligationsFor } from './preflight-policy.mjs';
import { anonymize, buildAuditResult, candidatePlan, checkStage1, checkTwoCalls, expectedInventory, leakLines, leakScan, sealText, stage1Brief, stage1Items, stage2Brief, stageSources, validateStage2 } from './auditor-stage.mjs';

import { GateError, adoptRun, beginLaunch, ensureAuthorization, checkOwner, currentOwner, endLaunch, readAttempts, readAuthorization, recordLate, writeAuthorization } from './dispatch-gate.mjs';
import { writeCoverage } from './coverage-ledger.mjs';
import { blindAudit, summarizeBlind } from './blind-audit.mjs';
import { buildStats, collectRecords, renderStatsText } from './run-stats.mjs';
import { FixTasksError, writeFixTasks } from './fix-tasks.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
// The skill a bundled engine folder (named anything else) serves comes from run.json or --skill.
const REVIEW_SKILL_NAMES = ['cross-review', 'pair-review'];
const FOLDER_SKILL = REVIEW_SKILL_NAMES.includes(path.basename(path.dirname(SCRIPTS))) ? path.basename(path.dirname(SCRIPTS)) : null;
let skillName = FOLDER_SKILL;
let engineDir = SCRIPTS;
let redispatchConsent = false;
let activeRunsDir = path.join(os.tmpdir(), 'skillarray-active-runs');
let activeReport = null;
let stepsOverride = null;
// io.platform lets a test run the Windows or the other-platform path on any machine.
let platformName = process.platform;
// io.stopChild lets a test report a CLI process that cannot be stopped or checked.
let stopChildImpl = stopRecordedChild;
// io.icacls stands in for the system icacls when the run's deny ACLs are removed (tests); unset means the real one.
let icaclsImpl;
// io.allowProbes lifts the probes hold for a test of the held code paths; nothing else sets it.
let allowHeldProbes = false;
let allowHeldLayout = false;
const MAX_LINES = 10;
// One --wait call spends at most this many seconds in total across both seats (and an agent); it stays under a 10-minute tool limit with the work around it.
const DEFAULT_MAX_WAIT_S = 480;
const POLL_MS = 500;
// A path in a printed command: bare when it holds only safe characters, else quoted.
const cmdPath = (p) => (/^[A-Za-z0-9_./:\\-]+$/.test(p) ? p : /["$`]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : `"${p}"`);
const SEATS = ['A', 'B'];
const MIN_PACKET_CHARS = 20;
const HALVES = { phase1: ['--start', '--wait'], phase2: ['--start', '--wait'], audit: ['--prepare', '--finish'] };
// Commands that hand their arguments to one step: the manifest, the report and the re-review packet.
// splice and scan are the redaction round's tools: put a seat's corrected block back, and scan a file again.
// verifier-brief builds a falsification verifier's brief (deep verify).
const FORWARD = {
  manifest: (argv) => manifestStep(argv), report: (argv, { tty }) => reportStep(argv, { tty }), recheck: (argv) => recheckStep(argv),
  splice: (argv) => relabelStep(['splice', ...argv]), scan: (argv) => relabelStep(['scan', ...argv]),
  'verifier-brief': (argv) => briefStep(['--mode', 'verifier', ...argv]),
};

const USAGE = `review-run.mjs -- run one documented step of a review from <run-dir>/run.json.

Usage:
  node review-run.mjs phase1 --run-dir <dir> --start [--forecast] [--runs-root <dir>] [--max-tokens <n>] | --wait [--max-wait <seconds>] [--native-done <A|B|A,B>] [--native-agent <A|B>=<agent id, Codex thread id or rollout path>] [--accept-drift] [--limit-passed [A|B|A,B]] [--redispatch] [--local]
  node review-run.mjs phase2 --run-dir <dir> --start | --wait [--max-wait <seconds>] [--native-done <A|B|A,B>] [--native-agent <A|B>=<agent id, Codex thread id or rollout path>] [--accept-drift] [--limit-passed [A|B|A,B]] [--redispatch] [--incomplete-seat <A|B>] [--local]
  node review-run.mjs status --run-dir <dir> [--run-dir <dir>]...
  node review-run.mjs cleanup --run-dir <dir> [--yes] [--abandon]
  node review-run.mjs manifest --run-dir <dir> [--seat-transcript <role>=<agent id, .jsonl or auto@<start>/<end>>]... [--seat-usage <role>=<tokens>,<ms>[,clock|estimated]]... [--reviewer-result <role>=<result.json>]... [--extra-artifact <name>=<path>]... [--init]
  node review-run.mjs report   --run-dir <dir> [--format text|chat [--all]] [--notes <file>] [--color auto|always|never] [--out <report.md>] [--json <report.json>] [--html <report.html>] [--sarif <report.sarif>] [--change-diff <diff>]...
  node review-run.mjs recheck  --from-run <old-run-dir> --out <new-run-dir>/task-packet.md [--since-diff <diff> | --since-dirs <old> <new>... | --since-commit <commit>] [--ready <evidence ready.json>] [--since-only <path>]... [--target <dir>] [--repo-target <old>=<new>]... [--title <text>] [--skip F7,F8] [--drop-tag <tag>]... [--notes <file>] [--round N]
  node review-run.mjs splice   --file <seat file> (--match-heading "## A3" | --match-line <line> | --match-line-file <file>) (--with <reply file> | --with-result <result.json>)
  node review-run.mjs scan     --in <file> [--target-dir <dir>] [--phase1-dir <dir> --forbid-seats A|B|A,B] [--phase2-dir <dir>] [--tokens <a>,<b>] [--target-urls <file>] [--source-dir <dir>]... [--checklist <NAME>]...
  node review-run.mjs outcome  --run-dir <dir> <ID>=<fixed|wrong|intentional|not-worth-it|pre-existing|decided>[:<reason>]...
  node review-run.mjs rules-suggest --runs-root <dir> --repo <target dir> [--min-severity CRITICAL|HIGH|MEDIUM|LOW] [--json]
  node review-run.mjs stats    --runs-root <dir> [--repo <target dir>] [--json]
  node review-run.mjs fix-tasks --run-dir <dir> --out <folder> [--all]
  node review-run.mjs rules-write --repo <dir> (--line "<text>" [--line "<text>"]... [--section "<heading>"] | --approve-existing) [--dry-run]
  node review-run.mjs verifier-brief --claim <claim block file> --rebuttal <rebuttal file> --target-dir <dir> --out <brief.txt> [--source-dir <dir>]... [--time-limit-s <seconds>]
  node review-run.mjs audit  --run-dir <dir> --prepare | --finish [--max-wait <seconds>] [--native-done auditor] [--native-agent auditor=<agent id, Codex thread id or rollout path>] [--accept-missing-verifiers] [--accept-drift] [--limit-passed] [--redispatch] [--local]
  node review-run.mjs switch-seat --run-dir <dir> --seat A|B --model <id> [--provider <p> --runtime <r>] [--effort <level>] [--transport cli] --reason "<text>"

phase1 --start builds both Phase 1 briefs, starts every CLI seat detached and prints the brief of
each native seat. With --forecast it first prints a token forecast from earlier runs of this repository and models under --runs-root
(default: the folder holding the run folder); --runs-root alone also turns it on; --max-tokens <n> (which turns the forecast on) sets a forecast ceiling: it refuses to start when the forecast is above n or cannot be made (it does not limit later calls).
phase1 --start writes the request record auth.json (this command writes it, a person does not confirm it): the vendors that may see the target and, with --max-calls <n>, a call limit.
The call limit counts one attempt per CLI launch and one per native prompt file (written when phase1, phase2 or audit prints a native agent's prompt); a failed launch is only freed when it is proven that no CLI ran.
Only a launch checks the record; a run started before request records existed gets one written, with a note, at its first launch. --adopt is kept for compatibility: a run belongs to its skill, and a changed engine path only prints a warning.
--wait waits for every seat, publishes file-channel seat output, checks that a
pair-review's seats are distinct, and runs blind-relabel validate.
phase2 --start runs exchange prepare and resumes every CLI seat on its Phase 1 session.
--wait waits, then runs exchange finish. Mode none (pair-review, cross-review lite) skips Phase 2.
audit --prepare runs flip and audit-prep and stops, so verifiers can run. --finish builds the
auditor brief, dispatches a CLI auditor (a native auditor is spawned by you: rerun --finish
--native-done auditor once its agent replied written), then translate, scorecard, clear-cache and worktree cleanup.
--limit-passed (phase1 --wait, phase2 --wait, audit --finish): the user says a usage limit is over, so a rate-limited seat
or auditor is dispatched again before its reset time, or when the CLI gave no time the script can read (that case stops without it).
Seat letters limit it to those seats: name only the seats whose provider limit the user says is over.
--redispatch (phase1 --wait, phase2 --wait, audit --finish): start again a seat or auditor that timed out, failed twice, or has an unknown outcome (its CLI may have run and been charged, so a new start may be a duplicate charge); without it the step stops and says so.
--accept-drift (phase1 --wait, phase2, audit --finish): a target that changed after the Phase 1 snapshot (for example another
session's edit to files outside this review) is recorded in phase3/drift-accepted.json, which the manifest and the report
show, instead of stopping the step; without it the refusal names the changed files. phase1 --start never accepts it.
manifest writes <run-dir>/manifest.json from the run's files (hashes, run_id, every seat's recorded usage). report prints the
report built from them (--format chat for a chat window; --out, --json, --html, --sarif also write files; --sarif needs phase3/findings.json). recheck writes a draft
packet for a re-review of an earlier run (the references/phase-3-scorecard.md "Re-review" notes list every option).
splice puts a seat's corrected block back into its file during a redaction round; scan scans a file again (the
phase-2 file's "Redaction scope"). verifier-brief builds one falsification verifier's brief (phase-3 file, falsification).
status prints one line per run folder (its step, and each seat's progress during a phase) and runs nothing; use it for
several runs at once. outcome records the author's outcome per finding in phase3/report-notes.md (reason required for wrong,
intentional, not-worth-it and decided). rules-suggest reads past runs of one repository and lists their confirmed findings
(it writes nothing). stats reads the finished runs under --runs-root (those of --repo only, when given) and prints, per skill and per
seat model, the findings, the auditor's confirmed and refuted counts, the author's outcomes, precision, fix rate, tokens per confirmed and per
fixed finding, and whether the exchange ran and what it changed; counts and ids only, no finding text; it writes nothing and says when the
sample is too small to read. fix-tasks turns each Fix now finding of a finished run (with --all, Fix next too) into one Markdown task file
for a coding agent in --out, plus verify-spec.json for /skillarray:verify (on Codex, $verify) when a finding's evidence has a "Reproducer: \`<command>\`" line; it writes
only into --out (never inside the run folder or the target), never edits the target and makes no model call. rules-write adds the lines the user approved to the repository's REVIEW.md (at the git top level; default
section "Always check"; a line already there is skipped; 8192 bytes at most, counting every REVIEW.md the review reads) and
records the file's hash as approved, so the next review reads it without a commit; --approve-existing only records the hash of
a REVIEW.md that is already there; --dry-run writes nothing. cleanup lists the seats' scratch folders of a finished run with their sizes; --yes deletes them. cleanup keeps the run's Codex profiles, profile-record.json and deny ACLs until the report is published (a run abandoned before then: --abandon removes them too, and the run's recorded snapshot worktrees, behind the same preview and --yes).
--local adds a first line with the current time on this machine's clock and in UTC.
switch-seat moves one CLI seat (in Phase 1, until it is validated) to another model and keeps the other seat's
finished pass: the replaced files move to <run-dir>/replaced/<n>-<role>/ and seat-switches.json records it. Run it with the
review-run.mjs of the skill that runs the review afterwards: it is the only command that accepts a run.json made for the other skill.
A native seat's file alone never ends --wait (the agent writes findings as it goes): once its agent
replied "written", pass --native-done with its letter.
phase1, phase2 and audit print at most ${MAX_LINES} lines plus one "next:" line (the other commands print what they\nproduce). Exit 0 done, 1 failed step, 2 bad
arguments, 3 a seat is still running (rerun the same command). --max-wait defaults to ${DEFAULT_MAX_WAIT_S} s.
`;

class UsageError extends Error {}
class StepError extends Error {
  constructor(step, message) {
    super(message);
    this.step = step;
  }
}
class StillRunning extends Error {}

function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') return { help: true };
  const [command, ...rest] = argv;
  if (command === 'status') {
    const runDirs = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] !== '--run-dir' || rest[i + 1] === undefined || rest[i + 1].startsWith('--')) throw new UsageError('status takes one or more --run-dir <dir>');
      runDirs.push(rest[++i]);
    }
    if (runDirs.length === 0) throw new UsageError('status takes one or more --run-dir <dir>');
    return { command, runDirs };
  }
  if (command === 'cleanup') {
    const args = { command, runDir: null, yes: false, abandon: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--yes') args.yes = true;
      else if (rest[i] === '--abandon') args.abandon = true;
      else if (rest[i] === '--run-dir' && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) args.runDir = rest[++i];
      else throw new UsageError('cleanup takes --run-dir <dir> [--yes] [--abandon]');
    }
    if (!args.runDir) throw new UsageError('cleanup takes --run-dir <dir> [--yes] [--abandon]');
    return args;
  }
  if (command === 'outcome') {
    const args = { command, runDir: null, specs: [] };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--run-dir' && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) {
        args.runDir = rest[++i];
        continue;
      }
      const m = /^(F\d+)=([^:]*)(?::([\s\S]*))?$/.exec(rest[i]);
      if (!m) throw new UsageError(`outcome takes --run-dir <dir> and <ID>=<word>[:<reason>], got "${rest[i]}"`);
      const word = m[2].trim().toLowerCase();
      const reason = (m[3] ?? '').replace(/\s+/g, ' ').trim();
      if (!OUTCOMES.includes(word)) throw new UsageError(`${m[1]}: "${m[2]}" is not an outcome word; use one of ${OUTCOMES.join(', ')}`);
      if (reason === '' && !NO_REASON_OK.includes(word)) throw new UsageError(`${m[1]}: ${word} needs a reason (${m[1]}=${word}:<reason>)`);
      if (args.specs.some((s) => s.id === m[1])) throw new UsageError(`${m[1]} is given twice`);
      args.specs.push({ id: m[1], word, reason });
    }
    if (!args.runDir || args.specs.length === 0) throw new UsageError('outcome takes --run-dir <dir> and one or more <ID>=<word>[:<reason>]');
    return args;
  }
  if (command === 'rules-suggest') {
    const args = { command, runsRoot: null, repo: null, minSeverity: 'MEDIUM', json: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--json') args.json = true;
      else if (['--runs-root', '--repo', '--min-severity'].includes(rest[i]) && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) {
        const v = rest[i + 1];
        if (rest[i] === '--runs-root') args.runsRoot = v;
        else if (rest[i] === '--repo') args.repo = v;
        else if (Object.hasOwn(SEVERITY_RANK, v.toUpperCase())) args.minSeverity = v.toUpperCase();
        else throw new UsageError(`--min-severity takes ${Object.keys(SEVERITY_RANK).join(', ')}, got "${v}"`);
        i++;
      } else throw new UsageError('rules-suggest takes --runs-root <dir> --repo <target dir> [--min-severity MEDIUM] [--json]');
    }
    if (!args.runsRoot || !args.repo) throw new UsageError('rules-suggest takes --runs-root <dir> --repo <target dir> [--min-severity MEDIUM] [--json]');
    return args;
  }
  if (command === 'stats') {
    const usage = 'stats takes --runs-root <dir> [--repo <target dir>] [--json]';
    const args = { command, runsRoot: null, repo: null, json: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--json') args.json = true;
      else if (['--runs-root', '--repo'].includes(rest[i]) && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') && args[rest[i] === '--repo' ? 'repo' : 'runsRoot'] === null) args[rest[i] === '--repo' ? 'repo' : 'runsRoot'] = rest[++i];
      else throw new UsageError(usage);
    }
    if (!args.runsRoot) throw new UsageError(usage);
    return args;
  }
  if (command === 'fix-tasks') {
    const usage = 'fix-tasks takes --run-dir <dir> --out <folder> [--all]';
    const args = { command, runDir: null, out: null, all: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--all') args.all = true;
      else if (['--run-dir', '--out'].includes(rest[i]) && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') && args[rest[i] === '--out' ? 'out' : 'runDir'] === null) args[rest[i] === '--out' ? 'out' : 'runDir'] = rest[++i];
      else throw new UsageError(usage);
    }
    if (!args.runDir || !args.out) throw new UsageError(usage);
    return args;
  }
  if (command === 'rules-write') {
    const usage = 'rules-write takes --repo <dir> and --line "<text>" (repeatable) [--section "<heading>"] or --approve-existing, and [--dry-run]';
    const args = { command, repo: null, lines: [], section: null, approveExisting: false, dryRun: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--approve-existing') args.approveExisting = true;
      else if (rest[i] === '--dry-run') args.dryRun = true;
      else if (['--repo', '--line', '--section'].includes(rest[i]) && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) {
        const v = rest[++i];
        if (rest[i - 1] === '--repo') args.repo = v;
        else if (rest[i - 1] === '--section') args.section = v.replace(/\s+/g, ' ').trim();
        else args.lines.push(v.replace(/\s+/g, ' ').trim().replace(/^-\s+/, '').trim());
      } else throw new UsageError(usage);
    }
    if (!args.repo || args.lines.some((l) => l === '') || args.section === '') throw new UsageError(usage);
    if (args.approveExisting === (args.lines.length > 0)) throw new UsageError(`${usage}; give either --line or --approve-existing`);
    if (args.approveExisting && args.section !== null) throw new UsageError('--section goes with --line');
    return args;
  }
  if (command === 'switch-seat') {
    const usage = 'switch-seat takes --run-dir <dir> --seat A|B --model <id> [--provider <p> --runtime <r>] [--effort <level>] [--transport cli] --reason "<text>"';
    const keys = { '--run-dir': 'runDir', '--seat': 'seat', '--model': 'model', '--provider': 'provider', '--runtime': 'runtime', '--effort': 'effort', '--transport': 'transport', '--reason': 'reason' };
    const args = { command, runDir: null, seat: null, model: null, provider: null, runtime: null, effort: null, transport: null, reason: null };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--redispatch' || rest[i] === '--adopt') {
        args[rest[i].slice(2)] = true;
        continue;
      }
      if (rest[i] === '--skill') {
        if (!REVIEW_SKILL_NAMES.includes(rest[i + 1])) throw new UsageError(`--skill takes ${REVIEW_SKILL_NAMES.join(' or ')}`);
        args.skill = rest[++i];
        continue;
      }
      const v = rest[i + 1];
      if (!Object.hasOwn(keys, rest[i]) || v === undefined || (rest[i] !== '--reason' && v.startsWith('--')) || args[keys[rest[i]]] !== null) throw new UsageError(usage);
      args[keys[rest[i]]] = v;
      i++;
    }
    args.reason = args.reason?.replace(/\s+/g, ' ').trim() ?? null;
    if (!args.runDir || !args.model || !args.reason) throw new UsageError(usage);
    if (![...SEATS, 'auditor'].includes(args.seat)) throw new UsageError('--seat takes A, B or auditor');
    if (args.transport !== null && !['cli', 'native'].includes(args.transport)) throw new UsageError('--transport takes cli or native');
    return args;
  }
  if (Object.hasOwn(FORWARD, command)) return { command, forward: rest };
  if (!Object.hasOwn(HALVES, command)) throw new UsageError(`first argument must be phase1, phase2, audit, switch-seat, manifest, report, recheck, splice, scan, verifier-brief, outcome, rules-suggest, rules-write, stats, fix-tasks, status or cleanup, got "${command}"`);
  const args = { command, runDir: null, half: null, maxWait: DEFAULT_MAX_WAIT_S, nativeDone: [], nativeAgents: {}, acceptMissingVerifiers: false, acceptDrift: false, local: false, incompleteSeat: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--run-dir' || a === '--max-wait' || a === '--native-done') {
      const v = rest[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} requires a value`);
      if (a === '--run-dir') args.runDir = v;
      else if (a === '--native-done') {
        // A repeated flag adds to the list (--native-done A --native-done B), as A,B does.
        const roles = v.split(',').map((s) => s.trim()).filter(Boolean);
        args.nativeDone = [...new Set([...(args.nativeDone ?? []), ...roles])];
        if (roles.length === 0 || args.nativeDone.some((r) => ![...SEATS, 'auditor'].includes(r))) throw new UsageError(`--native-done takes seat letters (${SEATS.join(',')}) or auditor, comma separated`);
      }
      // 0 is refused: a dispatcher's --wait reads 0 as "no limit", which would block past the tool's time limit.
      else if (/^[0-9]+$/.test(v) && Number(v) > 0) args.maxWait = Number(v);
      else throw new UsageError('--max-wait must be a whole number of seconds, at least 1');
    } else if (a === '--native-agent') {
      const m = /^(A|B|auditor)=(.+)$/.exec(rest[++i] ?? '');
      if (!m) throw new UsageError('--native-agent takes ROLE=<agent id, Codex thread id or transcript path>, ROLE being A, B or auditor');
      args.nativeAgents[m[1]] = m[2];
    } else if (a === '--local') {
      args.local = true;
    } else if (a === '--accept-missing-verifiers') {
      if (command !== 'audit') throw new UsageError('--accept-missing-verifiers is only accepted by audit');
      args.acceptMissingVerifiers = true;
    } else if (a === '--incomplete-seat') {
      // phase2 --wait: a seat whose exchange cannot be resumed; the exchange finishes without it and the review is incomplete.
      const v = rest[++i];
      if (command !== 'phase2') throw new UsageError('--incomplete-seat is only accepted by phase2 --wait');
      if (!SEATS.includes(v)) throw new UsageError(`--incomplete-seat takes one seat letter (${SEATS.join(' or ')})`);
      args.incompleteSeat = v;
    } else if (a === '--limit-passed') {
      if (command !== 'audit' && command !== 'phase1' && command !== 'phase2') throw new UsageError('--limit-passed is only accepted by phase1, phase2 and audit');
      // An optional seat list (phase1/phase2) limits it to the seats whose limit the user says is over; a repeated flag adds to it.
      const seats = command !== 'audit' && /^[AB](?:,[AB])?$/.test(rest[i + 1] ?? '') ? rest[++i].split(',') : null;
      args.limitPassed = new Set([...(args.limitPassed ?? []), ...(seats ?? (command === 'audit' ? ['auditor'] : SEATS))]);
    } else if (a === '--redispatch') {
      if (command !== 'audit' && command !== 'phase1' && command !== 'phase2') throw new UsageError('--redispatch is only accepted by phase1, phase2 and audit');
      args.redispatch = true;
    } else if (a === '--forecast') {
      if (command !== 'phase1') throw new UsageError('--forecast is only accepted by phase1 --start');
      args.forecast = true;
    } else if (a === '--adopt') {
      args.adopt = true;
    } else if (a === '--skill') {
      const v = rest[++i];
      if (!REVIEW_SKILL_NAMES.includes(v)) throw new UsageError(`--skill takes ${REVIEW_SKILL_NAMES.join(' or ')}`);
      args.skill = v;
    } else if (a === '--max-calls') {
      if (command !== 'phase1') throw new UsageError('--max-calls is only accepted by phase1 --start');
      const v = rest[++i];
      if (!/^[0-9]+$/.test(v ?? '') || Number(v) < 1) throw new UsageError('--max-calls must be a whole number of launches, at least 1');
      args.maxCalls = Number(v);
    } else if (a === '--runs-root' || a === '--max-tokens') {
      if (command !== 'phase1') throw new UsageError(`${a} is only accepted by phase1 --start`);
      const v = rest[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} requires a value`);
      if (a === '--runs-root') args.runsRoot = v;
      else if (/^[0-9]+$/.test(v) && Number(v) > 0) args.maxTokens = Number(v);
      else throw new UsageError('--max-tokens must be a whole number of tokens, at least 1');
    } else if (a === '--allow-same-author') {
      if (command !== 'audit' && command !== 'phase1' && command !== 'phase2') throw new UsageError('--allow-same-author is only accepted by phase1, phase2 and audit');
      args.allowSameAuthor = true;
    } else if (a === '--accept-drift') {
      if (command !== 'audit' && command !== 'phase1' && command !== 'phase2') throw new UsageError('--accept-drift is only accepted by phase1, phase2 and audit');
      args.acceptDrift = true;
    } else if (HALVES[command].includes(a)) {
      if (args.half !== null) throw new UsageError(`${command} takes exactly one of ${HALVES[command].join(' / ')}`);
      args.half = a.slice(2);
    } else if (a === '--audit-depth' || a.startsWith('--audit-depth=')) {
      throw new UsageError('--audit-depth is gone: every audit re-checks every claim; run the same command without it');
    } else {
      throw new UsageError(`unrecognized argument for ${command}: ${a}`);
    }
  }
  if (!args.runDir) throw new UsageError('--run-dir is required');
  if (args.half === null) throw new UsageError(`${command} needs one of ${HALVES[command].join(' / ')}`);
  if ((args.forecast || args.runsRoot !== undefined || args.maxTokens !== undefined || args.maxCalls !== undefined) && args.half !== 'start') throw new UsageError('--forecast, --runs-root, --max-tokens and --max-calls are only accepted by phase1 --start');
  if (args.incompleteSeat && args.half !== 'wait') throw new UsageError('--incomplete-seat is only accepted by phase2 --wait');
  if (args.limitPassed && args.half !== 'wait' && args.half !== 'finish') throw new UsageError('--limit-passed is only accepted by phase1 --wait, phase2 --wait and audit --finish');
  if (args.redispatch && args.half !== 'wait' && args.half !== 'finish') throw new UsageError('--redispatch is only accepted by phase1 --wait, phase2 --wait and audit --finish');
  return args;
}

// The pipeline steps run in-process; a seat dispatcher is a child process, since it starts and keeps the seat's worker.
const STEPS = { 'blind-relabel.mjs': relabelStep, 'exchange.mjs': exchangeStep, 'build-brief.mjs': briefStep };

async function callStep(name, argv) {
  if (stepsOverride) return stepsOverride(name, argv);
  if (STEPS[name]) {
    const r = await STEPS[name](argv);
    return { status: r.code, stdout: r.stdout, stderr: r.stderr };
  }
  return spawnSync(process.execPath, [path.join(SCRIPTS, name), ...argv], { windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 26 });
}

// A script's output lines without stack frames ("at f (file:1:2)"), so a crash shows its error message, not its last frame.
const outputLines = (text) => String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^at .*(?::\d+:\d+\)?|\(index \d+\)|<anonymous>\)?)$/.test(l));

export function tail(text) {
  return (outputLines(text).at(-1) ?? 'no output').slice(0, 220);
}

// The lines a failing script printed before its last one (progress lines of the exchange left out, its refusals kept):
// the reasons a refusal lists, such as the blind-relabel lines that name the offending line. Each is cut at 160 characters.
export function failureDetail(text) {
  const refusal = (l) => /still names|refus|WARNING/.test(l);
  const lines = outputLines(text).slice(0, -1).map((l, i) => ({ l, i })).filter(({ l }) => !l.startsWith('exchange: ') || refusal(l));
  const first = lines.filter(({ l }) => refusal(l)).slice(-4);
  const kept = new Set([...first, ...lines.filter(({ l }) => !refusal(l)).slice(-(4 - first.length) || lines.length)].map(({ i }) => i));
  const reasons = lines.filter(({ i }) => kept.has(i)).map(({ l }) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
  return reasons.length > 0 ? ' | reasons: ' + reasons.join(' | ').slice(0, 600) : '';
}

async function runScript(step, name, argv, { allow = [0] } = {}) {
  const r = await callStep(name, argv);
  if (r.error) throw Object.assign(new StepError(step, `could not start ${name}: ${r.error.message}`), { notStarted: true });
  if (!allow.includes(r.status)) {
    const err = Object.assign(new StepError(step, `${name} exited ${r.status}: ${tail(r.stderr || r.stdout)}${failureDetail(r.stderr || r.stdout)}`), { exitStatus: r.status });
    // The whole last line, for a message that must not be cut (the reason sent back to the auditor).
    err.lastLine = outputLines(r.stderr || r.stdout).at(-1) ?? '';
    throw err;
  }
  return r;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJson(file) {
  const text = await fs.readFile(file, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

async function readResultAt(file) {
  try {
    return await readJson(file);
  } catch {
    return null;
  }
}

// A dispatcher result.json always carries a string status; any other shape is unreadable, so it holds and is never dispatched over.
async function readRecordAt(file) {
  const record = await readResultAt(file);
  return record !== null && typeof record === 'object' && !Array.isArray(record) && typeof record.status === 'string' ? record : null;
}

// A worker that finished between the read and the liveness check looks gone; it wrote its final record before it exited, so
// result.json is read once more before anything acts on a gone worker.
async function recheckGone(file, record) {
  return workerGone(record) ? (await readRecordAt(file)) ?? record : record;
}

function endedBadly(record) {
  return Boolean(record) && ((record.status !== 'running' && record.status !== 'completed') || workerGone(record));
}

// Each liveness check can take seconds on Windows, so a worker can exit between the read and this decision; its final
// record is on disk by then, so it is read once more before anything is dispatched again.
// Returns that fresh record when the actor is to be dispatched again, else null.
export async function endedBadlyNow(file, record) {
  if (!endedBadly(record)) return null;
  const fresh = (await readRecordAt(file)) ?? record;
  return endedBadly(fresh) ? fresh : null;
}

// What the limited call left behind, so the user can weigh the duplicate charge: files it wrote and the tokens it recorded.
function limitFacts(record) {
  const u = record?.usage ?? {};
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const total = n(u.input_tokens) + n(u.cached_input_tokens) + n(u.cache_write_input_tokens) + n(u.output_tokens);
  const files = Array.isArray(record?.touchedFiles) ? record.touchedFiles.length : null;
  const wrote = files === null ? 'it left no list of written files' : files === 0 ? 'it wrote no file' : `it wrote ${files} file(s)`;
  return `${wrote}; it recorded ${total > 0 ? `${total} tokens (${n(u.output_tokens)} output)` : 'no token count'}`;
}

// A usage limit ends a call cleanly; running the next --wait at once only burns a new session against the same limit.
// With no reset time this script can read, only the user knows when the limit is over: --limit-passed says so.
function rateLimitGate(label, role, record, args, next, alt = '') {
  if (record?.status !== 'rate-limited') return;
  const deadline = retryDeadline(record.retryAfter, new Date(), { after: record.finishedAt ?? record.startedAt });
  const passed = Boolean(args.limitPassed?.has(role));
  const flag = role === 'auditor' ? '--limit-passed' : `--limit-passed ${role}`;
  const started = rateLimitedStarted(record);
  if (deadline && Date.now() < deadline.getTime() && !passed) {
    throw new StillRunning(started
      ? `${label} hit a usage limit until ${record.retryAfter} (this machine's clock); its limited call had started (${limitFacts(record)}), so after that time it needs --redispatch (a new session may be charged again: possible duplicate charge); rerun this command with --redispatch after that time (or now with ${flag} --redispatch, if the user says the limit is over)`
      : `${label} hit a usage limit until ${record.retryAfter} (this machine's clock); rerun this command after that time, it dispatches a new session then (or now with ${flag}, if the user says the limit is over)`);
  }
  if (!deadline && !passed) {
    const printed = record.retryAfter ? ` (the CLI said it resets ${JSON.stringify(record.retryAfter)})` : '';
    throw Object.assign(new StepError(label, `${label} hit a usage limit with no reset time this script can read${printed}, so it is not dispatched again${started ? `; its limited call had started (${limitFacts(record)}), so --redispatch is required: a new session may be charged again` : ''}`),
      { next: `once the limit is over, rerun ${next} ${flag}${started ? ' --redispatch' : ''}${alt}; or report the review incomplete (rule 4: review-run manifest, then report)` });
  }
}

const withoutSeat = (desc, role) => `; or finish Phase 2 without this seat: review-run phase2 --run-dir ${cmdPath(desc.runDir)} --wait --incomplete-seat ${role}`;

// Earlier attempts of one actor (result.attempt-<n>.json in its dispatch folder) that failed after its last completed one,
// so a rewrite counts only its own failures; a usage limit does not count, an unreadable file does.
async function failedAttempts(dir) {
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return 0;
  }
  const attempts = names.map((n) => /^result\.attempt-(\d+)\.json$/.exec(n)).filter(Boolean).sort((x, y) => Number(x[1]) - Number(y[1]));
  let failed = 0;
  for (const [name] of attempts) {
    const record = await readResultAt(path.join(dir, name));
    if (record?.status === 'completed') failed = 0;
    else if (record?.status !== 'rate-limited') failed += 1;
  }
  return failed;
}

// The attempt's receipts: its session or thread id, and where the CLI's own log of it is (transcript or rollout, else the worker log).
async function attemptReceipts(record) {
  const id = record.sessionId ?? record.threadId ?? null;
  let log = null;
  try {
    if (record.sessionId) log = (await findSessionTranscripts(record.sessionId))[0] ?? null;
    else if (record.threadId) log = await findThreadRollout(record.threadId, path.join(codexHomeFor({ env: process.env }), 'sessions'));
  } catch {
    log = null;
  }
  log ??= record.stderrLog ?? record.workerLog ?? null;
  return { id, log, text: `${id ? `${record.sessionId ? 'session' : 'thread'} ${id}` : 'no session or thread id'}${log ? `, log ${log}` : ''}` };
}

// Completion evidence an attempt with an unknown outcome may already have left: a findings file written after it started that
// the format check accepts (accept), or a transcript or rollout whose last turn ended with a reply. A file that exists but
// fails the check is reported as possibly partial, never as complete. Returns { text, complete } or null when there is nothing.
async function completionEvidence(record, files, accept, receipts) {
  const since = Date.parse(record.startedAt ?? '');
  let partial = null;
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile() || (!Number.isNaN(since) && stat.mtimeMs < since)) continue;
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    if (text.length === 0) continue;
    if (accept(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)) return { text: `${file} holds a complete answer`, complete: true };
    partial ??= file;
  }
  if (receipts.log && (await agentState(receipts.log)) === 'done' && (await agentLastReply(receipts.log)) !== null) {
    return { text: `${receipts.log} shows its last turn ended with a reply`, complete: true };
  }
  return partial ? { text: `${partial} exists but fails the format check, so it may be partial`, complete: false } : null;
}

// The --limit-passed a rerun of a usage-limited attempt still needs (none once its reset time is known and over), with its leading space.
function limitFlagFor(label, record) {
  if (record?.status !== 'rate-limited') return '';
  const deadline = retryDeadline(record.retryAfter, new Date(), { after: record.finishedAt ?? record.startedAt });
  if (deadline && Date.now() >= deadline.getTime()) return '';
  return label.startsWith('seat ') ? ` --limit-passed ${label.slice(5)}` : ' --limit-passed';
}

// Without --redispatch an actor that timed out, failed a second time, or whose outcome is unknown (its CLI may have run and been
// charged) is not started again: each start is a new paid session. Only an attempt that never reached the CLI, or one the CLI
// refused before running, is started again by a plain rerun.
// Returns the error to throw (after the caller has stopped the old child and checked its writes), or null when the actor may start.
// evidence = [files, accept]: where a finished answer of this actor would be, and the check that file must pass.
async function redispatchGate(label, dir, record, desc, args, next, alt = '', evidence = [[], () => false]) {
  if (args.redispatch || !record || (record.status === 'rate-limited' && !rateLimitedStarted(record))) return null;
  const stop = (message, advice = 'rerun ' + next + ' --redispatch to start it again with the same limit') => Object.assign(new StepError(label, message),
    { next: `${advice}${alt}; or report the review incomplete (rule 4: review-run manifest, then report)` });
  if (dispatchOutcome(record) === 'unknown') {
    const receipts = await attemptReceipts(record);
    const found = await completionEvidence(record, evidence[0], evidence[1], receipts);
    const limit = desc.flags.timeoutS > 0 ? `${desc.flags.timeoutS} seconds` : 'its time limit';
    const what = record.status === 'timed-out' ? `${label} stopped at the run's time limit (${limit}) and was not started again; UNKNOWN OUTCOME` : `${label} ended with an UNKNOWN OUTCOME (status ${endedAs(record)}) and was not started again`;
    const message = `${what}: its CLI may have run and been charged; the attempt is kept in ${path.join(dir, 'result.json')} (${receipts.text})${found ? `; ${found.complete ? 'completion evidence exists' : 'a file exists that may be partial'}: ${found.text}` : ''}. A new start may be charged again even if the first call finished (possible duplicate charge)`;
    return stop(message, found?.complete ? `read what was found, it may be the finished answer; to start it again anyway rerun ${next}${limitFlagFor(label, record)} --redispatch (possible duplicate charge)` : `rerun ${next}${limitFlagFor(label, record)} --redispatch to start it again (possible duplicate charge)`);
  }
  if (await failedAttempts(dir) >= 1) return stop(`${label} failed twice (this attempt ended with status ${endedAs(record)}) and was not started a third time`);
  return null;
}

// What a plain rerun does after this actor's attempt failed, by the same rule as redispatchGate.
async function rerunText(dir, record, who) {
  if (record?.status === 'timed-out') return 'rerunning this command stops: timed out; --redispatch starts it';
  if (record?.status === 'rate-limited') {
    const flag = who.startsWith('seat ') ? `--limit-passed ${who.slice(5)}` : '--limit-passed';
    if (rateLimitedStarted(record)) return `rerunning this command does not start ${who} before the usage limit resets, and then stops: unknown outcome (the limited call had started and may have been charged); ${flag} --redispatch starts it once the user says the limit is over, or --redispatch alone after the reset time`;
    if (!retryDeadline(record.retryAfter, new Date(), { after: record.finishedAt ?? record.startedAt })) {
      return `rerunning this command does not start ${who}: the usage limit has no reset time this script can read; ${flag} starts it once the user says the limit is over`;
    }
    return `rerunning this command does not start ${who} before the usage limit resets${record.retryAfter ? ` (${record.retryAfter})` : ''}; ${flag} starts it once the user says the limit is over`;
  }
  if (record && record.status !== 'completed' && dispatchOutcome(record) === 'unknown') return 'rerunning this command stops: unknown outcome (its CLI may have been charged); --redispatch starts it';
  if (record && await failedAttempts(dir) >= 1) return 'rerunning this command stops: second failure; --redispatch starts it';
  return `rerunning this command dispatches ${who} again`;
}

// This process's start time, as the dispatch lock records it: a start token where the OS has one, else the start time
// (the same reading a detached worker records, so workerIsLive judges both alike).
let ownStart = null;
function ownProcessStart() {
  ownStart ??= { startedAt: new Date((process.platform === 'win32' ? processStartMs(process.pid) : null) ?? Date.now() - process.uptime() * 1000).toISOString(), startToken: processStartToken(process.pid) };
  return ownStart;
}

// One review-run at a time may dispatch an actor: the lock is an exclusive-create file in the actor's dispatch folder holding
// the owner's pid, start token and time. A lock whose owner is verified gone (or whose pid another process holds) is taken over
// under a takeover marker; an empty, malformed or unreadable lock is never taken over, it stops this one for a person to clear.
// Runs fn while holding it; a lock held by a live process stops this one (exit 3), as does a result.json that changed
// while the lock was being taken (stillSame false), since another review-run has already dispatched the actor.
async function withDispatchLock(dir, label, report, stillSame, fn) {
  const lock = path.join(dir, 'dispatch.lock');
  const owner = randomUUID();
  const busy = (held) => new StillRunning(`${label} is being dispatched by another review-run (pid ${held?.pid ?? 'unknown'}, since ${held?.at ?? 'unknown'}); rerun this command`);
  await fs.mkdir(dir, { recursive: true });
  const hold = (what, file) => Object.assign(new StepError(label, `${label}: ${what} (${file}), so it is not dispatched; another review-run may be dispatching it`),
    { next: `check that no review-run or dispatch worker is running for this run, then delete ${file} and rerun this command` });
  const takeover = `${lock}.takeover`;
  const youngFile = async (file) => (await fs.stat(file).catch(() => null))?.mtimeMs > Date.now() - 10000;
  let taken = false;
  for (let tries = 0; tries < 5 && !taken; tries++) {
    try {
      await fs.writeFile(lock, `${JSON.stringify({ owner, pid: process.pid, ...ownProcessStart(), at: new Date().toISOString() })}\n`, { flag: 'wx' });
      taken = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    let raw = null;
    try {
      raw = await fs.readFile(lock, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') continue;
    }
    let held = null;
    try {
      const parsed = JSON.parse(raw);
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0 && typeof parsed.owner === 'string') held = parsed;
    } catch {
      held = null;
    }
    // An empty or half-written lock may be a writer still at work; an old one is not proof of a crash, so it is never taken over.
    if (!held) {
      if (await youngFile(lock)) throw busy(null);
      throw hold('the dispatch lock is empty, unreadable or malformed', lock);
    }
    if (workerIsLive(held.pid, held.startedAt, { recordedToken: held.startToken })) throw busy(held);
    // The owner is verified gone. Only the holder of the takeover file removes a lock, and only the one it judged.
    try {
      await fs.writeFile(takeover, `${JSON.stringify({ pid: process.pid, ...ownProcessStart(), at: new Date().toISOString() })}\n`, { flag: 'wx' });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (await youngFile(takeover)) throw busy(held);
      throw hold('another review-run left a takeover marker', takeover);
    }
    try {
      if ((await fs.readFile(lock, 'utf8').catch(() => null)) === raw) {
        await fs.rm(lock, { force: true });
        report.lines.push(`${label}: took over a stale dispatch lock (owner pid ${held.pid} is gone)`);
      }
    } finally {
      await fs.rm(takeover, { force: true });
    }
  }
  if (!taken) throw busy(await readResultAt(lock));
  try {
    if (!(await stillSame())) throw new StillRunning(`${label} was dispatched by another review-run while this one decided; rerun this command`);
    return await fn();
  } finally {
    if ((await readResultAt(lock))?.owner === owner) await fs.rm(lock, { force: true });
  }
}

// Two reads of one result.json agree when it is the same attempt in the same state.
const sameAttempt = (a, b) => (!a && !b) || (Boolean(a) && Boolean(b) && [a.status, a.startedAt, a.finishedAt, a.workerPid].join('|') === [b.status, b.startedAt, b.finishedAt, b.workerPid].join('|'));

// --redispatch over an attempt whose outcome is unknown starts a second paid call that may repeat the first.
function noteDuplicateRisk(report, label, record, dir) {
  if (record && (record.status !== 'rate-limited' || rateLimitedStarted(record)) && dispatchOutcome(record) === 'unknown') {
    report.lines.push(`warning: ${label}: its previous attempt had an UNKNOWN OUTCOME (${endedAs(record)}), so this start may be charged again for a call that finished (possible duplicate charge); the attempt and its receipts are kept as a result.attempt-<n>.json in ${dir}`);
  }
}

async function agentTranscript(value, role) {
  const files = await findAgentTranscripts(value);
  if (files.length === 0) throw new StepError(`native agent ${role}`, `no agent with id ${value} under this host's Claude or Codex transcripts: check the id the Agent tool returned (an id guessed before it returned matches nothing), or pass the transcript .jsonl path`);
  if (files.length !== 1) throw new StepError(`native agent ${role}`, `${value} matched ${files.length} transcripts; pass the transcript .jsonl path instead`);
  return files[0];
}

// A Codex turn that was cut off has ended too; checkFinalReply then refuses its file.
const agentEnded = (state) => state === 'done' || state === 'aborted';

async function agentFinished(value, role, seconds) {
  const files = [await agentTranscript(value, role)];
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    if (agentEnded(await agentState(files[0]))) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

// The agent's last reply is model text printed to the terminal, so control characters are dropped.
async function lastReplyText(transcript) {
  const reply = await agentLastReply(transcript);
  return reply === null ? null : stripCtl(reply);
}

// A finished agent whose file has content but whose last reply is "blocked: ..." stopped part way: the file is not a full pass.
// A reply that is not "written" only warns, so an agent that worded its reply differently does not stall a healthy run.
async function checkFinalReply(step, transcript, file, report) {
  if ((await agentState(transcript)) === 'aborted') {
    throw new StepError(step, `its agent's last turn was aborted, so ${file} may be partial; resume the same agent to finish it (never respawn it or write its file by hand), then rerun this command`);
  }
  const reply = await lastReplyText(transcript);
  if (reply !== null && /^\W*blocked\s*:/i.test(reply)) {
    throw new StepError(step, `its agent replied "${reply}", so ${file} is from an unfinished pass. If that reports a tool, shell or permission failure it is a host failure, not a finding: keep the agent and the run folder, report the review incomplete, and resume the same agent when the tools work (never respawn it or write its file by hand)`);
  }
  if (reply !== null && !/\bwritten\b/i.test(reply)) report.lines.push(`warning: ${step}'s agent finished with "${reply}", not "written"; check ${file} is complete before going on`);
  // A turn that ended with no reply at all (the file may be from an earlier turn) gets the same warning.
  if (reply === null) report.lines.push(`warning: ${step}'s agent finished its last turn with no reply, not "written"; check ${file} is complete before going on`);
}

// The transcript can show a turn as ended just before that turn's final write lands; wait briefly for the file.
function fileGraceS() {
  const set = process.env.REVIEW_FILE_GRACE_S;
  return set !== undefined && Number.isFinite(Number(set)) ? Number(set) : 15;
}

async function fileAppears(file, seconds) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    if (await exists(file)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

// The message to give a native seat or auditor, written next to the run so the orchestrator pastes it instead of retyping it
// (and the blinding rule with it); the brief stays the real instruction.
const PROMPTS = {
  phase1: (brief, output) => `Read your complete instructions from ${brief} and follow them exactly. Write your findings to ${output}, adding each finding to the file as you confirm it. When finished, reply with only the word written and your finding counts. Do not read any other file in the run folder except the brief, the task packet it names, your own findings file and your own scratch folder. Do not edit any file except your own findings file and the files you create in your own scratch folder. If you cannot read the brief or write the file, reply with blocked: and the error message, then stop.`,
  phase2: (brief, output) => `Phase 2. Read your delta brief from ${brief} and follow it exactly. Write your rebuttal entries to ${output} in one write at the end. Do not read any other file in the run folder except the delta brief, your Phase 1 brief, the task packet, your rebuttal file and your own scratch folder. Do not edit any file except your rebuttal file and the files you create in your own scratch folder. Reply with only the word written and your concede / dispute counts. If you cannot read the brief or write the file, reply with blocked: and the error message, then stop.`,
  auditor: (brief, output) => `You are a fresh independent auditor. Read your complete instructions from ${brief} and follow them exactly. Write your result to ${output} in one write at the end, in the brief's JSON schema: every finding object has an "id" ("F1", "F2", ...) and every key the schema shows. Read only the files the brief names. Do not edit any other file. Reply with only the word written and one line of counts. If you cannot read the brief or write the file, reply with blocked: and the error message, then stop.`,
};

// A Preflight brief is screened for credentials as it is on disk, just before it is handed to a seat or the auditor; other reviews are untouched.
async function pfScreenBrief(desc, briefPath, label) {
  if (preflightContext(desc) === null) return;
  const problem = screenProblem(await fs.readFile(briefPath, 'utf8').catch(() => ''), label);
  if (problem !== null) throw Object.assign(new StepError('secret screen', `${problem}. No paid call was made`), { next: 'remove the credential from the packet, the review rules or the staged files, then start a new Preflight run' });
}

async function writePrompt(desc, kind, role, brief, output) {
  await pfScreenBrief(desc, brief, `the brief for ${role === 'auditor' ? 'the auditor' : `seat ${role}`} (${kind})`);
  const file = path.join(desc.runDir, kind === 'auditor' ? 'phase3' : kind, `prompt-${role}.txt`);
  // A native agent is a paid call too: issuing its prompt counts one attempt (same prompt again attaches, --redispatch counts another).
  try {
    const begun = await beginLaunch(desc, { phase: kind === 'auditor' ? 'audit' : kind, role, dir: path.dirname(brief), payload: `native:${kind}:${role}`, kind: 'native', redispatch: redispatchConsent, provider: actorOf(desc, role)?.provider ?? null });
    noteMigrated(begun.migrated);
  } catch (err) {
    if (err instanceof GateError) throw Object.assign(new StepError(`native ${role === 'auditor' ? 'auditor' : `seat ${role}`}`, err.message), err.next ? { next: err.next } : {});
    throw err;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, PROMPTS[kind](brief, output) + String.fromCharCode(10), 'utf8');
  return file;
}

function endedAs(record) {
  return record.status === 'running' ? 'running (its worker is gone)' : record.status;
}

// A CLI actor that changed the real target fails its step, whichever attempt recorded the write; an unrecorded
// inventory is reported, not assumed clean. skipAttemptCache leaves out the cache-only warnings of earlier attempts a redispatch already reported.
async function checkTouched(label, file, nativePeer = null, { skipAttemptCache = false } = {}) {
  const dir = path.dirname(file);
  const attempts = (await fs.readdir(dir).catch(() => [])).filter((f) => /^result\.attempt-\d+\.json$/.test(f)).sort();
  const list = (touched) => `${touched.slice(0, 5).join(', ')}${touched.length > 5 ? ', ...' : ''}`;
  const cacheOnly = [];
  for (const name of [path.basename(file), ...attempts]) {
    const touched = (await readResultAt(path.join(dir, name)))?.touchedFiles;
    if (Array.isArray(touched) && touched.length > 0) {
      // Cache items alone are a warning, as the drift check leaves them out too; any other path stops the step.
      if (touched.every(isCachePath)) {
        if (!skipAttemptCache || name === path.basename(file)) cacheOnly.push(`${list(touched)}; recorded in ${name}`);
        continue;
      }
      // The record compares the target before and after this CLI actor's run, so a native seat working in the same target meanwhile counts too.
      const peer = nativePeer
        ? `. ${nativePeer} is a native agent working in the same target at the same time and may have made these writes; a new run with --transport cli gives a Claude seat its own worktree, out of the real target`
        : '';
      throw new StepError(`${label} touched files`, `${label} wrote into the target (${list(touched)}; recorded in ${name}); a review must leave the target unchanged${peer}`);
    }
  }
  const cacheWarning = cacheOnly.length > 0
    ? `warning: only Python or Gradle cache items changed in the target while ${label} ran (${cacheOnly.join('; ')}); the review goes on, as the drift check leaves them out too (Python writes __pycache__ unless it runs with -B)`
    : '';
  const record = await readResultAt(file);
  const note = typeof record?.touchedFilesNote === 'string' ? record.touchedFilesNote : '';
  const own = record?.touchedFiles == null ? `touchedFiles unavailable, check the target by hand${note ? ` (${note})` : ''}` : note;
  return [cacheWarning, own].filter(Boolean).join('; ');
}

// Every verifier folder, registered in run.json or found under phase3, is held to the same no-write rule as a seat.
async function checkVerifiers(desc, report = null) {
  const dirs = new Set(desc.verifiers.map((v) => path.resolve(v.outputDir)));
  const p3 = path.join(desc.runDir, 'phase3');
  if (await exists(p3)) for (const entry of await fs.readdir(p3, { withFileTypes: true })) if (entry.isDirectory()) dirs.add(path.join(p3, entry.name));
  const notes = [];
  let checked = 0;
  for (const dir of [...dirs].sort()) {
    if (!(await exists(dir)) || !(await fs.readdir(dir)).some((f) => /^result(\.attempt-\d+)?\.json$/.test(f))) continue;
    checked += 1;
    const note = await checkTouched(`verifier ${path.basename(dir)}`, path.join(dir, 'result.json'));
    if (note) notes.push(`${path.basename(dir)}: ${note}`);
  }
  if (report && checked > 0) report.lines.push(`verifiers: checked ${checked} folder(s), ${notes.length > 0 ? notes.join('; ') : 'no target writes recorded'}`);
}

const warnedRepos = new Set();

// A repository the review also reads (ready.mjs --host --repo) is not the target: a change there is a warning, not a stop.
export async function warnExtraRepos(desc) {
  for (const repo of desc.extraRepos ?? []) {
    if (warnedRepos.has(repo.dir)) continue;
    let current = null;
    let same = false;
    try {
      current = await computeSnapshotHash(repo.dir);
      same = current === repo.snapshotHash || await computeSnapshotHash(repo.dir, null, { legacy: true }) === repo.snapshotHash;
    } catch (err) {
      process.stderr.write(`review-run: WARNING: cannot check ${repo.dir}: ${err.message}\n`);
      continue;
    }
    if (!same) {
      warnedRepos.add(repo.dir);
      process.stderr.write(`review-run: WARNING: ${repo.dir} changed since ready check (recorded ${repo.snapshotHash.slice(0, 12)}, now ${current.slice(0, 12)}); the seats read it too, so treat findings that cite it as stale\n`);
    }
  }
}

// The files that changed since ready check recorded fingerprint-files.json, or null for a run without that record.
async function driftList(desc) {
  const before = await readResultAt(path.join(desc.runDir, 'fingerprint-files.json'));
  if (!before || typeof before.files !== 'object') return null;
  return driftedFiles(before, await fingerprintFiles(desc.targetDir));
}

// With acceptDrift (audit --finish --accept-drift) a changed target is recorded in phase3/drift-accepted.json, which
// the manifest and the report show, instead of stopping the run.
async function assertFingerprint(desc, { acceptDrift = false, report = null, step = 'phase' } = {}) {
  acceptDrift = acceptDrift || report?.acceptDrift === true;
  await warnExtraRepos(desc);
  if (!desc.fingerprint?.snapshotHash) return;
  if (await snapshotMatches(desc.targetDir, desc.fingerprint.snapshotHash)) return;
  const files = await driftList(desc);
  const named = files === null ? 'the changed files are not recorded for this run' : files.length > 0 ? `changed: ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}` : 'no listed file differs (a folder or link changed)';
  if (acceptDrift) {
    const record = path.join(desc.runDir, 'phase3', 'drift-accepted.json');
    const earlier = await readResultAt(record);
    const entries = Array.isArray(earlier?.accepted) ? earlier.accepted : [];
    // The same drift seen again by a later check of this command or a rerun is recorded once.
    if (JSON.stringify(entries.at(-1)?.files) !== JSON.stringify(files ?? [])) {
      entries.push({ at: new Date().toISOString(), step, files: files ?? [] });
      await fs.mkdir(path.dirname(record), { recursive: true });
      await fs.writeFile(record, `${JSON.stringify({ accepted: entries }, null, 2)}\n`, 'utf8');
    }
    // One line per command: the check runs at several points of one audit --finish.
    if (report && !report.driftNoted) {
      report.driftNoted = true;
      report.lines.push(`warning: the target changed after Phase 1 (${named}); accepted with --accept-drift and recorded for the manifest and report; ${step === 'audit' ? 'the auditor reads the current target, so it may have read the changed files' : 'a seat still working may have read the changed files'}`);
    }
    return;
  }
  const err = new StepError('fingerprint', `the target no longer matches the fingerprint recorded for Phase 1 (${named}); the review describes the Phase 1 snapshot`);
  err.next = step === 'audit'
    ? `if those files are outside what this review covers, rerun: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish --accept-drift (the manifest and the report record the drift); otherwise restore them, or start a new run`
    : step === 'phase1' || step === 'phase2'
    ? `if those files are outside what this review covers (another session's work), rerun this command with --accept-drift (the manifest and the report record the drift); otherwise restore them, or start a new run`
    : 'restore those files and rerun this command, or start a new run (the seats must review one snapshot)';
  throw err;
}

// A finished seat file, not just a heading: Phase 1 passes the seat-file check, Phase 2 has an entry heading and an Action line.
export function seatFileComplete(text, phase, role) {
  if (phase === 'phase1') return parseSeatFile(text, role).problems.length === 0;
  return hasClaimHeading(text, phase, role) && /^Action:\s*\S/m.test(text);
}

// A header-only file is not a finished seat: Phase 1 needs one of the seat's own claim headings or the No findings heading, Phase 2 one P block.
function hasClaimHeading(text, phase, role) {
  if (phase === 'phase1') return hasPassContent(text, role);
  return parseFenceLines(text).lines.some((l) => !l.inFence && /^###?\s+P\d+\b/.test(l.text));
}

// With agentDone (a probe on the seat's transcript) a seat whose agent ended without a usable file returns 'agent-ended'
// once the file has had the grace time to appear, instead of waiting out the whole budget.
async function waitForNative(file, phase, role, maxWaitS, agentDone = null) {
  const deadline = Date.now() + maxWaitS * 1000;
  let state = 'missing';
  let endedAt = null;
  for (;;) {
    try {
      const raw = await fs.readFile(file, 'utf8');
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      state = text.length > 0 ? (hasClaimHeading(text, phase, role) ? 'ready' : 'no-claims') : 'missing';
    } catch {
      state = 'missing';
    }
    if (state === 'ready' || Date.now() >= deadline) return state;
    if (agentDone && (await agentDone())) {
      endedAt ??= Date.now();
      if (Date.now() - endedAt >= fileGraceS() * 1000) return 'agent-ended';
    } else {
      endedAt = null;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function isCli(actor) {
  return actor.transport === 'cli';
}

// flags.timeoutS is a number once read (absent in run.json reads as DEFAULT_TIMEOUT_S); 0 is no limit.
function timeoutFlags(desc) {
  return ['--timeout', String(desc.flags.timeoutS ?? DEFAULT_TIMEOUT_S)];
}

// Outside checklist labels (flags.checklists) the scanner and validator should not read as claim IDs.
function checklistFlags(desc) {
  return (desc.flags.checklists ?? []).flatMap((name) => ['--checklist', name]);
}

function sourceFlags(desc) {
  const staged = preflightContext(desc)?.seatDirs?.A;
  return [...(desc.sourceDirs ?? []), ...(staged ? [staged] : [])].flatMap((d) => ['--source-dir', d]);
}

// A Preflight seat works in its own staged folder; a code review seat in the target.
function seatCwd(desc, role) {
  return preflightContext(desc)?.seatDirs?.[role] ?? desc.targetDir;
}

// An implementation plan's repository is read-only source for a Claude seat; a Codex seat has no extra read folder.
function repoSourceFlags(desc, actor) {
  const ctx = preflightContext(desc);
  return ctx?.planType === 'implementation' && actor.runtime === 'claude' ? ['--source-dir', desc.targetDir] : [];
}

// ready check wrote review-rules.md (the repositories' REVIEW.md text) when run.json has reviewRules.
function rulesFlags(desc) {
  return desc.reviewRules ? ['--rules', path.join(desc.runDir, 'review-rules.md')] : [];
}

function effortFlags(actor) {
  return actor.effort && actor.effort !== 'default' ? ['--effort', actor.effort] : [];
}

// run.json's env setting for a CLI actor (names only), as its dispatcher's flags.
function envFlags(actor) {
  const env = actor.env ?? {};
  return [...(env.mode === 'inherit' ? ['--env-mode', 'inherit'] : []), ...(env.pass?.length > 0 ? ['--env-passthrough', env.pass.join(',')] : []), ...(env.apiKey === true ? ['--use-api-key'] : [])];
}

function dispatchDir(desc, phase, role) {
  return path.join(desc.runDir, phase, role);
}

function resultFile(desc, phase, role) {
  return path.join(dispatchDir(desc, phase, role), 'result.json');
}

function auditInputDir(desc) {
  return path.resolve(desc.auditor.outputDir);
}

function auditDispatchDir(desc) {
  return `${desc.runDir}-audit-dispatch`;
}

function mappingFile(desc) {
  return path.join(desc.runDir, 'phase3-private', 'seat-to-audit-label.json');
}

function tokens(desc) {
  return `${desc.seatA.model},${desc.seatB.model}`;
}

function dispatcherFor(actor) {
  return { claude: 'claude-dispatch.mjs', codex: 'codex-dispatch.mjs' }[actor.runtime];
}

// The session to resume: from previousResult when the caller kept one (a rewrite's own failed attempt may have no id),
// else from the Phase 1 result.json, else from run.json.
// A Claude session id and a Codex thread id are UUID-like; anything else in a run-folder file is not resumed.
function assertSessionShape(session, file) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session)) throw new StepError('resume', `${file} holds a session id that is not an id (${JSON.stringify(String(session).slice(0, 80))}); it is not resumed`);
}

// A Claude seat's snapshot worktree goes beside the run folder, not into the OS temp folder; a path too long for Windows keeps the dispatcher's short temp default.
async function runWorktree(desc, role) {
  const wanted = path.join(`${desc.runDir}-worktrees`, role);
  return wanted.length <= 100 && await isGitRepo(desc.targetDir).catch(() => false) ? wanted : null;
}

async function previousSession(desc, role, phase, resume = phase !== 'phase1', previousResult = null) {
  const actor = desc[`seat${role}`];
  // A Preflight seat works in its staged folder, which is not a git repository, so it never gets a worktree.
  const noWorktree = preflightContext(desc) !== null;
  if (!resume) return { session: null, previous: null, worktree: noWorktree ? null : (await readResultAt(resultFile(desc, 'phase1', role)))?.worktreePath ?? actor.worktreePath ?? (actor.runtime === 'claude' ? await runWorktree(desc, role) : null) };
  const current = resultFile(desc, 'phase1', role);
  for (const file of previousResult ? [previousResult, current] : [current]) {
    const record = (await readResultAt(file)) ?? {};
    const session = record.sessionId ?? record.threadId;
    if (session) assertSessionShape(session, file);
    if (session) return { session, previous: file, worktree: noWorktree ? null : record.worktreePath ?? actor.worktreePath };
  }
  if (actor.sessionId) assertSessionShape(actor.sessionId, 'run.json');
  if (!actor.sessionId) throw new StepError(`resume seat ${role}`, `no session id for seat ${role} in ${previousResult ? `${previousResult}, ` : ''}${current} or run.json; Phase 1 must have completed`);
  return { session: actor.sessionId, previous: previousResult ?? current, worktree: noWorktree ? null : actor.worktreePath };
}

const PROFILE_RECORD = 'profile-record.json';
const MAX_COPY_PATH = 100;
const copyPathOf = (desc, role) => path.join(`${desc.runDir}-worktrees`, role);
const codexCliSeat = (actor) => actor.runtime === 'codex' && isCli(actor);

// Probes is on for a Codex CLI seat only in a Code review (a packet with no Profile line is not enough) outside Preflight.
async function probesOn(desc, role) {
  const actor = desc[`seat${role}`];
  if (actor.probes !== true || !codexCliSeat(actor) || preflightContext(desc) !== null) return false;
  const profile = packetProfile(await fs.readFile(path.join(desc.runDir, 'task-packet.md'), 'utf8').catch(() => ''));
  return profile !== null && isCodeProfile(profile);
}

function refuseProbes(role, why, next) {
  return Object.assign(new StepError('probes', `probes for seat ${role}: ${why}; no seat was started`), { next });
}

// Refusals before any paid call: a probes seat needs Windows, a git target that is the repository root and a short copy path.
async function assertProbes(desc, report) {
  for (const role of SEATS) {
    const actor = desc[`seat${role}`];
    if (actor.probes !== true || !codexCliSeat(actor) || preflightContext(desc) !== null) continue;
    if (platformName !== 'win32') throw refuseProbes(role, 'needs Windows (the Codex permission profile is generated there only; on this platform a Codex seat keeps --sandbox read-only)', 'remove probes for this seat from the seats file, or run on Windows');
    if (!(await probesOn(desc, role))) {
      report.lines.push(`warning: seat ${role} has probes set, but the packet's Profile does not name Code, so probes is off for it`);
      continue;
    }
    const copy = copyPathOf(desc, role);
    if (!(await isGitRepo(desc.targetDir).catch(() => false))) throw refuseProbes(role, `needs a git target; ${desc.targetDir} is not a git repository`, 'review a git repository at its root, or remove probes for this seat');
    const top = spawnSync('git', ['-C', desc.targetDir, 'rev-parse', '--show-toplevel'], { windowsHide: true, encoding: 'utf8' });
    if (top.status !== 0 || comparablePath(top.stdout.trim()) !== comparablePath(desc.targetDir)) throw refuseProbes(role, `needs the target to be the repository root; ${desc.targetDir} is not (a copy would snapshot the whole repository)`, 'point the review at the repository root, or remove probes for this seat');
    if (copy.length > MAX_COPY_PATH) throw refuseProbes(role, `its copy path ${copy} is ${copy.length} characters, over the ${MAX_COPY_PATH} limit`, 'start the run from a shorter run folder path');
  }
}

// The held layouts (probes; two Codex CLI seats in a Preflight run on Windows), refused at start, at launch and by switch-seat through one test.
function assertSeatLayout(desc) {
  const problem = seatLayoutProblem({ platform: platformName, seats: { A: desc.seatA, B: desc.seatB, auditor: desc.auditor }, preflight: preflightContext(desc) !== null, allowProbes: allowHeldProbes, allowLayout: allowHeldLayout });
  if (problem === null) return;
  if (problem.kind === 'probes') throw refuseProbes(problem.role, PROBES_HELD, problem.next);
  throw Object.assign(new StepError('preflight', `${problem.message}; no seat was started`), { next: problem.next });
}

// Before Phase 2 starts any seat: a Codex seat whose Phase 1 ran under a profile resumes under that same profile or the run stops.
// A Phase 1 result without the profile mechanism keeps the legacy resume; a missing profile is never regenerated here.
async function assertSeatProfile(desc, role) {
  const problem = await profileProblem({ runDir: desc.runDir, role, probes: await probesOn(desc, role), preflight: preflightContext(desc) !== null });
  if (problem !== null) {
    throw Object.assign(new StepError('resume profile', `seat ${role} ran under its Codex permission profile, but its profile cannot be used to resume: ${problem}; no seat was started`), { next: 'do not resume without the profile: start the review again (a new run folder, phase1 --start), or restore the profile and its record' });
  }
}

async function assertResumeProfiles(desc) {
  // A seat is launched with the Codex home now in effect, so every recorded seat's home is compared before any seat (a Claude one too) is resumed.
  const homeProblem = await profileHomeProblem({ runDir: desc.runDir, platform: platformName });
  if (homeProblem !== null) throw Object.assign(new StepError('codex profile', `${homeProblem}; no seat was started`), { next: 'set CODEX_HOME and CLAUDE_CONFIG_DIR as they were when the run started (or unset them if they were unset), then rerun the same command' });
  for (const role of SEATS) {
    if (codexCliSeat(desc[`seat${role}`]) && (await readResultAt(resultFile(desc, 'phase1', role)))?.mechanism === 'profile') await assertSeatProfile(desc, role);
  }
}

async function profileRecord(desc) {
  return readResultAt(path.join(desc.runDir, PROFILE_RECORD));
}

const asStepError = (err) => (err instanceof ProfileError ? Object.assign(new StepError('codex profile', err.message), { next: 'fix the problem named above, then rerun the same command' }) : err);

// Both Codex seats' profiles are written before the first seat starts; a failed write leaves none.
async function writeCodexProfiles(desc, roles) {
  if (platformName !== 'win32' || roles.length === 0) return;
  try {
    await writeProfiles({ runDir: desc.runDir, platform: platformName, preflight: preflightContext(desc) !== null, seats: await Promise.all(roles.map(async (role) => ({ role, probes: await probesOn(desc, role) }))) });
  } catch (err) {
    throw asStepError(err);
  }
}

// The Codex seat's confinement argv: its profile on Windows (with the copy for a probes seat), else today's read-only sandbox for a fresh seat.
async function codexConfinement(desc, role, resume, previous = null) {
  if (platformName !== 'win32') return resume ? [] : ['--sandbox', 'read-only'];
  // The seat is launched with the Codex home now in effect, so it must be the one the run's profiles were written for.
  const homeProblem = await profileHomeProblem({ runDir: desc.runDir, role, platform: platformName });
  if (homeProblem !== null) throw Object.assign(new StepError('codex profile', `${homeProblem}; no seat was started`), { next: 'set CODEX_HOME and CLAUDE_CONFIG_DIR as they were when the run started (or unset them if they were unset), then rerun the same command' });
  const recorded = (await profileRecord(desc))?.profiles?.[role];
  // Every resume (Phase 2, a continued or rewritten Phase 1 seat) of a seat that ran under a profile, or whose record names one, needs that profile intact.
  if (resume && (recorded || (await Promise.all([previous, resultFile(desc, 'phase1', role)].filter(Boolean).map((f) => readResultAt(f)))).some((r) => r?.mechanism === 'profile'))) await assertSeatProfile(desc, role);
  // A run started before profiles existed has no record and its resume stays as it was.
  if (resume && !recorded) return [];
  // A fresh dispatch goes through the writer every time: it reuses an identical file and refuses a changed one.
  if (!resume) await writeCodexProfiles(desc, [role]);
  const probes = await probesOn(desc, role);
  return ['--permission-profile', profileName(desc.runDir, role), ...(probes ? ['--probes', '--worktree', copyPathOf(desc, role)] : [])];
}

async function startSeat(desc, role, phase, brief, { resume = phase !== 'phase1', previousResult = null } = {}) {
  const actor = desc[`seat${role}`];
  const web = desc.flags.repoOnly !== true;
  assertSeatLayout(desc);
  await pfScreenBrief(desc, brief, `the brief for seat ${role} (${phase})`);
  const found = await previousSession(desc, role, phase, resume, previousResult);
  const { session, worktree } = found;
  const previous = previousResult ?? found.previous;
  const raw = canonicalPath(desc, phase, role);
  let argv;
  if (actor.runtime === 'claude') {
    const evidenceOnly = preflightContext(desc) !== null;
    // A packet whose Profile has no Code (an Architecture or Document review) needs no shell; one with no Profile line gets none either.
    const noShell = !evidenceOnly && !(await seatHasShell(desc, role));
    argv = ['--brief', brief, '--cd', seatCwd(desc, role), '--model', actor.model, ...effortFlags(actor), ...envFlags(actor), '--out-dir', seatOutputDir(desc, phase, role),
      ...sourceFlags(desc), ...repoSourceFlags(desc, actor), ...(session ? ['--session', session] : []), ...(worktree ? ['--worktree', worktree] : []), ...(web && !evidenceOnly ? ['--web'] : []), ...(evidenceOnly ? ['--evidence-only', '--seat-file', path.basename(privateOutputPath(desc, phase, role))] : []), ...(noShell ? ['--no-shell'] : []), ...timeoutFlags(desc),
      ...(channelFor(actor, desc.host) === 'final-message' ? ['--final-message-out', raw] : []), '--detach'];
  } else if (actor.runtime === 'codex') {
    argv = ['--brief', brief, '--cd', seatCwd(desc, role), ...(session ? ['--session', session, '--previous-result', previous] : []), ...await codexConfinement(desc, role, Boolean(session), previous),
      '--model', actor.model, ...effortFlags(actor), ...envFlags(actor), ...(web && preflightContext(desc) === null ? ['--web'] : []), ...timeoutFlags(desc), '--final-message-out', raw, '--detach'];
  } else {
    throw new StepError(`start seat ${role}`, `no dispatcher is defined for runtime "${actor.runtime}"`);
  }
  return launchOnce(desc, { phase, role, dir: dispatchDir(desc, phase, role), briefFile: brief, step: `start seat ${role}`, dispatcher: dispatcherFor(actor), argv });
}

// Whether the seat's CLI has a shell, as startSeat dispatches it and the brief builder writes its first brief.
async function seatHasShell(desc, role) {
  const actor = desc[`seat${role}`];
  if (actor.runtime !== 'claude' || actor.transport !== 'cli') return true;
  const profile = packetProfile(await fs.readFile(path.join(desc.runDir, 'task-packet.md'), 'utf8').catch(() => ''));
  return preflightContext(desc) === null && profile !== null && isCodeProfile(profile);
}

const actorOf = (desc, role) => (role === 'auditor' ? desc.auditor : desc[`seat${role}`]);

// Notes a request record written now for a run that started before request records existed.
function noteMigrated(migrated, report = activeReport) {
  if (migrated) report?.lines.push(`note: this run had no request record (auth.json); ${migrated.id} was written now for ${migrated.recipients.join(', ')} (no call limit), because paid work is being admitted`);
}

// Every dispatcher launch of the run goes through here: vendor and request record checked, the attempt appended before the launch,
// the same operation (run, phase, role, generation) with the same payload attached to instead of launched twice.
async function launchOnce(desc, { phase, role, dir, briefFile, step, dispatcher, argv }) {
  const brief = await fs.readFile(briefFile).catch(() => Buffer.alloc(0));
  const payload = createHash('sha256').update(JSON.stringify({ brief: createHash('sha256').update(brief).digest('hex'), argv })).digest('hex');
  let begun;
  try {
    begun = await beginLaunch(desc, { phase, role, dir, payload, redispatch: redispatchConsent, provider: actorOf(desc, role)?.provider ?? null });
  } catch (err) {
    if (err instanceof GateError) throw Object.assign(new StepError(step, err.message), err.next ? { next: err.next } : {});
    throw err;
  }
  noteMigrated(begun.migrated);
  if (begun.attached) {
    activeReport?.lines.push(`${role}: attached to the launch recorded at ${begun.since} (${begun.key}); not launched again, rerun with --redispatch to open a new attempt`);
    const result = path.join(dir, 'result.json');
    const record = await readRecordAt(result);
    if (record ? !endedBadly(record) : await exists(result)) return 'attached';
    const again = phase.startsWith('audit') ? `review-run audit --run-dir ${cmdPath(desc.runDir)} --finish` : `review-run ${phase} --run-dir ${cmdPath(desc.runDir)} --wait`;
    const what = record ? `an earlier launch (${begun.key}) was never confirmed and its result says ${endedAs(record)}` : `an earlier launch (${begun.key}) never wrote ${result}`;
    throw Object.assign(new StepError(step, `${role}: ${what}, so its outcome is unknown (its CLI may have run and been charged) and it was not launched again`), { next: `rerun ${again} --redispatch to start it again (unknown outcome, possible duplicate charge), or report the review incomplete (rule 4: review-run manifest, then report)` });
  }
  try {
    await runScript(step, dispatcher, argv);
  } catch (err) {
    await endLaunch(desc, begun.key, await neverSpawned(dir, begun.at, err) ? 'failed' : 'unproven');
    throw err;
  }
  await endLaunch(desc, begun.key, 'launched');
  return 'launched';
}

// A failed dispatcher frees its budget only when it is proven that no child ran: the script refused before work (exit 2, or it could
// not start), or the record it left since this attempt began says its CLI was never sent or rejected the call.
async function neverSpawned(dir, beganAt, err) {
  const record = await readRecordAt(path.join(dir, 'result.json')).catch(() => null);
  if (record && Date.parse(record.startedAt ?? '') >= Date.parse(beganAt) - 1000) return ['never-sent', 'rejected'].includes(dispatchOutcome(record));
  return err.notStarted === true || err.exitStatus === 2;
}

// After a redispatch, a result.json that began before the newest attempt is an older attempt's late write: it is kept as
// result.late-<n>.json (listed, never credited or merged) and the step stops; the newest attempt writes its own record.
async function absorbLate(desc, phase, role, { file = resultFile(desc, phase, role), sidecarsOnly = false } = {}) {
  let events;
  try {
    events = await readAttempts(desc.runDir);
  } catch (err) {
    if (err instanceof GateError) return;
    throw err;
  }
  const mine = events.filter((e) => e.event === 'begin' && e.phase === phase && e.role === role);
  const newest = mine.at(-1);
  if (!newest || newest.generation < 2) return;
  // An older attempt that finishes after the newest began keeps its record in result.run-<startedAt>.json; result.json stays the newest's.
  const dir = path.dirname(file);
  const lateKey = (name) => `${phase}|${role}|${name}`;
  const logged = new Map(events.filter((e) => e.event === 'late' && e.phase === phase && e.role === role && typeof e.source === 'string').map((e) => [lateKey(e.source), path.join(dir, e.file)]));
  for (const name of (await fs.readdir(dir).catch(() => [])).filter((n) => /^result\.run-.+\.json$/.test(n)).sort()) {
    if (logged.has(lateKey(name))) continue;
    const own = await readRecordAt(path.join(dir, name)).catch(() => null);
    const ownStarted = Date.parse(own?.startedAt ?? '');
    const written = (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs;
    if (!own || own.status === 'running' || Number.isNaN(ownStarted) || ownStarted >= Date.parse(newest.at) - 1000 || !(written >= Date.parse(newest.at))) continue;
    const older = [...mine].reverse().find((e) => Date.parse(e.at) - 1000 <= ownStarted) ?? mine[0];
    logged.set(lateKey(name), await recordLate(desc, { phase, role, dir, record: own, key: older.key, source: name }));
  }
  if (sidecarsOnly) return;
  const record = await readRecordAt(file);
  const started = Date.parse(record?.startedAt ?? '');
  if (!record || Number.isNaN(started) || started >= Date.parse(newest.at) - 1000) return;
  const older = [...mine].reverse().find((e) => Date.parse(e.at) - 1000 <= started) ?? mine[0];
  // The same attempt may already be kept from its result.run sidecar: it is not kept or logged a second time.
  const ownName = `result.run-${record.startedAt.replace(/[^0-9A-Za-z]/g, '')}.json`;
  const kept = logged.get(lateKey(ownName)) ?? await recordLate(desc, { phase, role, dir: path.dirname(file), record, key: older.key, source: ownName });
  const now = new Date().toISOString();
  await writeJsonFile(file, { status: 'error', error: `the record of attempt ${newest.key} was replaced by a late result of an earlier attempt (kept as ${path.basename(kept)})`, startedAt: newest.at, finishedAt: now, touchedFiles: [], dispatch: { state: 'receipt', at: now } });
  throw Object.assign(new StepError(`seat ${role}`, `a late result of an earlier attempt of seat ${role} replaced the record of its newest attempt (${newest.key}); it is kept as ${path.basename(kept)} and is not merged or credited again`),
    { next: `rerun review-run ${phase} --run-dir ${cmdPath(desc.runDir)} --wait once the newest attempt has written its own result.json, or add --redispatch to start it again (possible duplicate charge)` });
}

// One scan of every CLI actor's folder for late results, so a result that landed after the last wait is still kept and listed.
async function sweepLate(desc, { phases = ['phase1', 'phase2'], auditor = true, sidecarsOnly = true } = {}) {
  for (const phase of phases) {
    for (const role of SEATS) if (isCli(desc[`seat${role}`])) await absorbLate(desc, phase, role, { sidecarsOnly });
  }
  if (auditor && desc.auditor && isCli(desc.auditor)) await absorbLate(desc, 'audit', 'auditor', { file: path.join(auditDispatchDir(desc), 'result.json'), sidecarsOnly });
}

async function waitCli(desc, role, phase, maxWait) {
  const r = await runScript(`wait seat ${role}`, dispatcherFor(desc[`seat${role}`]), ['--wait', resultFile(desc, phase, role), '--max-wait', String(maxWait)], { allow: [0, 3] });
  return r.status === 0;
}

async function readResult(desc, phase, role) {
  return readRecordAt(resultFile(desc, phase, role));
}

async function publishOnce(desc, phase, role) {
  const source = privateOutputPath(desc, phase, role);
  const destination = canonicalPath(desc, phase, role);
  if (await exists(destination)) {
    if (!(await exists(source)) || !(await fs.readFile(source)).equals(await fs.readFile(destination))) {
      throw new StepError(`publish seat ${role}`, `${destination} already exists and differs from the seat's own file ${source}`);
    }
    return 'kept';
  }
  try {
    return (await publishSeatOutput(desc, phase, role)).destinationSha256.slice(0, 12);
  } catch (err) {
    if (err instanceof RunDescriptorError) throw new StepError(`publish seat ${role}`, err.message);
    throw err;
  }
}

// A Phase 1 seat that failed with a session id is resumed on it with a short continuation brief; false when that could not be set up.
async function continueSeat(desc, role, record, report) {
  const actor = desc[`seat${role}`];
  const dir = dispatchDir(desc, 'phase1', role);
  // The dispatcher moves result.json aside as an attempt file; a copy keeps the failed call for the usage delta.
  const previousResult = path.join(dir, 'result.before-continue.json');
  try {
    await fs.copyFile(resultFile(desc, 'phase1', role), previousResult);
  } catch (err) {
    report.lines.push(`warning: seat ${role}: its failed result.json was not copied (${err.code ?? err.message}); it is started again from its full brief`);
    return false;
  }
  const brief = path.join(dir, 'continue-brief.txt');
  const outputPath = channelFor(actor, desc.host) === 'file' ? privateOutputPath(desc, 'phase1', role) : null;
  await fs.writeFile(brief, continueBrief({ status: endedAs(record), role, outputPath, timeLimitS: desc.flags.timeoutS > 0 ? desc.flags.timeoutS : 0, shell: await seatHasShell(desc, role) }), 'utf8');
  return startSeat(desc, role, 'phase1', brief, { resume: true, previousResult });
}

// The path a completed CLI seat should have written and did not, else null.
async function missingAnswer(desc, phase, role, record) {
  if (record?.status !== 'completed') return null;
  const canonical = canonicalPath(desc, phase, role);
  const own = channelFor(desc[`seat${role}`], desc.host) === 'file' ? privateOutputPath(desc, phase, role) : canonical;
  return (await exists(canonical)) || (await exists(own)) ? null : own;
}

// The other seats that would also need --redispatch, so it is never offered for a seat that was not named.
async function otherConsent(desc, phase, roles, role, args, again) {
  const found = [];
  for (const other of roles.slice(roles.indexOf(role) + 1).filter((r) => isCli(desc[`seat${r}`]))) {
    const file = resultFile(desc, phase, other);
    const prior = await recheckGone(file, await readResult(desc, phase, other));
    if (!prior) continue;
    const ended = await endedBadlyNow(file, prior);
    const stop = ended ? await redispatchGate(`seat ${other}`, dispatchDir(desc, phase, other), ended, desc, args, again) : null;
    if (stop) found.push(stop.message);
    else if (await missingAnswer(desc, phase, other, prior)) found.push(`seat ${other} finished but wrote no answer file`);
  }
  return found;
}

function namingOthers(err, others) {
  if (others.length === 0) return err;
  err.message = `${err.message}; also: ${others.join('; ')}`;
  err.next = `${err.next} (--redispatch starts every seat named above)`;
  return err;
}

// Stops the CLI a dead worker left; returns the error that blocks a new dispatch while it may still run, else null.
function blockedByChild(label, record, next, redispatch = false) {
  const outcome = {};
  stopChildImpl(record, { outcome });
  // A pid whose identity cannot be read may belong to another process now: --redispatch passes it, a failed kill never.
  if (outcome.unknown && !outcome.failed && !(record?.killFailed || record?.stopIncomplete)) {
    if (redispatch) {
      activeReport?.lines.push(`warning: ${label}: process ${record.childPid} could not be checked; it may be the old CLI or another process that reused its pid`);
      return null;
    }
    return Object.assign(new StepError(label, `${label}: its recorded CLI process ${record.childPid} could not be checked (it may still run, or another process reused the pid), so nothing is dispatched`),
      { next: `check process ${record.childPid}: if it is the old CLI, end it; then rerun ${next.replace(/ --redispatch$/, '')} --redispatch (possible duplicate charge); or report the review incomplete (rule 4: review-run manifest, then report)` });
  }
  if (!outcome.failed && !((record?.killFailed || record?.stopIncomplete) && recordedChildMayRun(record))) return null;
  return Object.assign(new StepError(label, `${label}: its recorded CLI process ${record.childPid} may still be running (it could not be stopped or checked), so nothing is dispatched, also with --redispatch`),
    { next: `end process ${record.childPid} and what it started, then rerun ${next}; or report the review incomplete (rule 4: review-run manifest, then report)` });
}

async function waitSeats(desc, phase, roles, maxWait, report, nativeOutput, nativeDone = [], nativeAgents = {}, args = {}) {
  const again = `review-run ${phase} --run-dir ${cmdPath(desc.runDir)} --wait`;
  const began = Date.now();
  const budget = () => Math.max(0, Math.floor(maxWait - (Date.now() - began) / 1000));
  for (const role of roles) {
    const actor = desc[`seat${role}`];
    const otherRole = ['A', 'B'].find((r) => r !== role && desc[`seat${r}`] && !isCli(desc[`seat${r}`]));
    const nativePeer = otherRole ? `seat ${otherRole}` : null;
    if (isCli(actor)) {
      await absorbLate(desc, phase, role);
      const prior = await recheckGone(resultFile(desc, phase, role), await readResult(desc, phase, role));
      if (!prior) await holdIfUnreadable(desc, role, phase);
      const alt = phase === 'phase2' ? withoutSeat(desc, role) : '';
      rateLimitGate(`seat ${role}`, role, prior, args, again, alt);
      const brief = path.join(dispatchDir(desc, phase, role), phase === 'phase1' ? 'brief.txt' : 'delta-brief.txt');
      // No result.json and no dispatcher record: an earlier --start stopped before it started this seat, and a second
      // phase2 --start cannot help (exchange prepare refuses to run twice), so the seat is started here from its brief.
      // Only an absent result.json: one that exists but cannot be read was held above.
      let neverStarted = false;
      if (!prior && !(await exists(resultFile(desc, phase, role)))) {
        const shared = briefOf(desc, role)[0];
        if (phase === 'phase2' && !(await exists(brief)) && await exists(shared)) {
          await fs.mkdir(path.dirname(brief), { recursive: true });
          await fs.copyFile(shared, brief);
        }
        neverStarted = await exists(brief);
        if (phase === 'phase1' && !neverStarted) {
          await assertDescriptorUnchanged(desc);
          throw Object.assign(new StepError(`seat ${role}`, `seat ${role} has no Phase 1 brief and no result.json (switch-seat moved its files aside, or phase1 --start did not run for it)`), { next: `review-run phase1 --run-dir ${cmdPath(desc.runDir)} --start` });
        }
      }
      // A completed seat with no answer file is started again only on --redispatch.
      const lost = Boolean(prior && args.redispatch && await missingAnswer(desc, phase, role, prior));
      const ended = lost ? prior : prior ? await endedBadlyNow(resultFile(desc, phase, role), prior) : null;
      if (ended) rateLimitGate(`seat ${role}`, role, ended, args, again, alt);
      // A format rewrite that failed is dispatched again as the rewrite, on the same session, not as a new pass.
      const rewriteBrief = path.join(dispatchDir(desc, phase, role), 'rewrite-brief.txt');
      const rewriting = phase === 'phase1' && Boolean((await readResultAt(rewritesFile(desc)))?.[role]) && (await exists(rewriteBrief));
      const answerFiles = [...(channelFor(actor, desc.host) === 'file' ? [privateOutputPath(desc, phase, role)] : []), canonicalPath(desc, phase, role)];
      const gateStop = ended ? await redispatchGate(`seat ${role}`, dispatchDir(desc, phase, role), ended, desc, args, again, alt, [answerFiles, (text) => seatFileComplete(text, phase, role)]) : null;
      if (ended || neverStarted) {
        const blocked = blockedByChild(`seat ${role}`, prior, `${again}${args.redispatch ? ' --redispatch' : ''}`, args.redispatch);
        const earlier = prior ? await checkTouched(`seat ${role}`, resultFile(desc, phase, role), nativePeer) : '';
        if (earlier) report.lines.push(`seat ${role}: earlier attempt: ${earlier}`);
        if (blocked) throw blocked;
        if (gateStop) throw namingOthers(gateStop, await otherConsent(desc, phase, roles, role, args, again));
        // Every Codex seat's profile is checked before the first one is launched, so a damaged peer profile stops the step first.
        await assertResumeProfiles(desc);
        await withDispatchLock(dispatchDir(desc, phase, role), `seat ${role}`, report, async () => sameAttempt(await readResultAt(resultFile(desc, phase, role)), ended ?? null), async () => {
          await assertFingerprint(desc, { report, step: phase });
          await assertDescriptorUnchanged(desc);
          // A file beside a worker that died still "running" may be a finished answer (a final-message seat's file is written only
          // after the dispatcher's checks pass; a file-channel seat writes its own during the run), so the step stops instead of paying again.
          // After a real failure the file is kept as an attempt file, as the auditor's leftover is.
          const leftover = canonicalPath(desc, phase, role);
          // A file-channel CLI seat writes its own copy first; the canonical file exists only after a completed wait publishes it.
          const written = channelFor(actor, desc.host) === 'file' ? privateOutputPath(desc, phase, role) : leftover;
          // Only a worker that ran (a recorded pid) and a file written after this attempt started can be its answer.
          const leftoverMs = (await fs.stat(written).catch(() => null))?.mtimeMs;
          if (ended?.status === 'running' && ended.workerPid && leftoverMs !== undefined && leftoverMs >= Date.parse(ended.startedAt ?? '')) {
            throw Object.assign(new StepError(`seat ${role}`, `seat ${role}'s worker stopped after writing ${written} but before its final record, so that file is probably a finished answer with no status record`), {
              next: `read ${written}; to dispatch seat ${role} again (a new paid run) move it aside first, then rerun: review-run ${phase} --run-dir ${cmdPath(desc.runDir)} --wait${args.redispatch ? ' --redispatch' : ''}; or report the review incomplete (rule 4)`,
            });
          }
          if (ended && await exists(leftover)) {
            const ext = path.extname(leftover);
            let n = 1;
            while (await exists(`${leftover.slice(0, -ext.length)}.attempt-${n}${ext}`)) n += 1;
            const kept = `${leftover.slice(0, -ext.length)}.attempt-${n}${ext}`;
            await fs.rename(leftover, kept);
            report.lines.push(`seat ${role}: the stopped attempt's file is kept as ${path.basename(kept)}`);
          }
          if (args.redispatch && !lost) noteDuplicateRisk(report, `seat ${role}`, ended, dispatchDir(desc, phase, role));
          let resumed = false;
          let how = null;
          if (rewriting) how = await startSeat(desc, role, phase, rewriteBrief, { resume: true, previousResult: path.join(dispatchDir(desc, phase, role), 'result.before-rewrite.json') });
          else if (phase === 'phase1' && ended && !neverStarted && (ended.sessionId ?? ended.threadId)) resumed = await continueSeat(desc, role, ended, report);
          if (!rewriting && !resumed) how = await startSeat(desc, role, phase, brief);
          if ((resumed || how) === 'attached') report.lines.push(`seat ${role}: not dispatched again; the recorded launch is attached`);
          else report.lines.push(prior
            ? `seat ${role}: previous attempt ended with status ${endedAs(ended ?? prior)}; ${resumed ? 'resumed its session' : 'dispatched again'} (the earlier result is kept as an attempt file)`
            : `seat ${role}: not started by an earlier --start (no result.json); dispatched now`);
        });
      }
      const redispatched = Boolean(prior) && Boolean(ended || neverStarted);
      let done;
      try {
        // At least 1 s: a dispatcher's --wait reads 0 as "wait without limit".
        done = await waitCli(desc, role, phase, Math.max(1, budget()));
      } catch (err) {
        // A failed attempt whose output stayed open is recorded too: a process it started may still be running.
        const failed = await readResult(desc, phase, role);
        await noteAnswerStop(desc, failed, `seat ${role}`, phase, report);
        if (err instanceof StepError) throw new StepError(err.step, `${err.message}; ${await rerunText(dispatchDir(desc, phase, role), failed, `seat ${role}`)}`);
        throw err;
      }
      if (!done) throw new StillRunning(`seat ${role} (${actor.runtime}) is still running; rerun this command`);
      const note = await checkTouched(`seat ${role}`, resultFile(desc, phase, role), nativePeer, { skipAttemptCache: redispatched });
      const missing = await missingAnswer(desc, phase, role, await readResult(desc, phase, role));
      if (missing) {
        const others = args.redispatch ? [] : await otherConsent(desc, phase, roles, role, args, again);
        throw namingOthers(Object.assign(new StepError(`seat ${role}`, `seat ${role} finished (status completed) but wrote no ${missing}; its final message is in ${resultFile(desc, phase, role)}`),
          { next: `rerun ${again} --redispatch to run seat ${role} again (a new paid run), or report the review incomplete (rule 4: review-run manifest, then report)` }), others);
      }
      report.lines.push(`seat ${role}: completed (cli ${actor.runtime})${note ? `; ${note}` : ''}`);
      await noteAnswerStop(desc, await readResult(desc, phase, role), `seat ${role}`, phase, report);
    } else {
      const file = nativeOutput(role);
      const declared = nativeDone.includes(role);
      const transcript = !declared && nativeAgents[role] ? await agentTranscript(nativeAgents[role], role) : null;
      // An agent declared finished gets only the final write's grace, not the whole wait budget.
      const state = await waitForNative(file, phase, role, declared ? Math.min(budget(), fileGraceS()) : budget(), transcript ? async () => agentEnded(await agentState(transcript)) : null);
      if (declared && (state === 'missing' || state === 'no-claims')) {
        throw new StepError(`seat ${role}`, `--native-done ${role} says its agent finished, but ${file} ${state === 'missing' ? 'does not exist' : `has no claim heading (${phase === 'phase1' ? `"## ${role}<n>" or "## No findings"` : '"### P<n>"'})`}; return the file to the seat to rewrite (do not hand-edit), or drop --native-done ${role} if it is still working`);
      }
      if (state === 'agent-ended') {
        const reply = await lastReplyText(transcript);
        throw new StepError(`seat ${role}`, `its agent finished without a usable ${file}; last reply: ${reply === null ? '(none found)' : `"${reply}"`}. If that reports a tool, shell or permission failure it is a host failure, not a finding: keep the agent and the run folder, report the review incomplete, and resume the same agent when the tools work (never respawn it or write its file by hand). Otherwise return the file to the agent`);
      }
      // With the agent's transcript known the seat was spawned; only a seat with no known agent may still need spawning.
      // An ended agent is only reported as such after the file's grace time (fileGraceS), so a short --max-wait can stop first.
      if (state === 'missing' && transcript && agentEnded(await agentState(transcript))) {
        throw new StillRunning(`seat ${role}: its agent's transcript shows it finished, but ${file} is not there yet; rerun this command with --max-wait ${fileGraceS() + 5} or more, so the final write has its ${fileGraceS()} s grace and an agent that ended without it is reported with its last reply`);
      }
      if (state === 'missing') throw new StillRunning(transcript
        ? `seat ${role}: its agent is still working and has not written ${file} yet; rerun this command, the agent id stays remembered`
        : `native seat ${role} has not written ${file}; spawn it with its brief if not done, then rerun this command`);
      if (state === 'no-claims' && transcript && !agentEnded(await agentState(transcript))) {
        throw new StillRunning(`seat ${role}: its agent is still working (its transcript has no final reply yet) and ${file} has no claims yet; rerun this command, the agent id stays remembered in native-agents.json`);
      }
      if (state === 'no-claims' && transcript) {
        throw new StepError(`seat ${role}`, `its agent finished, but ${file} has no claim heading (${phase === 'phase1' ? `"## ${role}<n>" or "## No findings"` : '"### P<n>"'}); a byte-order mark, a wrong heading level or a missing heading are the usual causes: return the file to the seat to rewrite (do not hand-edit)`);
      }
      if (state === 'no-claims') throw new StillRunning(`seat ${role}: ${file} has no claims yet, the agent may still be running; if it already replied "written", the file is malformed: return it to the seat (do not hand-edit)`);
      let how = 'agent reported done';
      if (!nativeDone.includes(role)) {
        if (nativeAgents[role]) {
          if (!(await agentFinished(nativeAgents[role], role, budget()))) {
            throw new StillRunning(`seat ${role}'s agent is still working (its transcript has no final reply yet)`);
          }
          how = 'transcript shows the agent finished';
          await checkFinalReply(`seat ${role}`, await agentTranscript(nativeAgents[role], role), file, report);
        } else {
          throw new StillRunning(`seat ${role} is native: ${file} exists but a file alone cannot show the agent finished (it writes findings as it confirms them). Once its agent replied "written", rerun this command with --native-done ${role}, or pass --native-agent ${role}=<agent id> to wait on its transcript`);
        }
      }
      report.lines.push(`seat ${role}: output found (native, ${how})`);
    }
  }
}

function requireFile(step, file, what) {
  return exists(file).then((ok) => {
    if (!ok) throw new StepError(step, `${what} ${file} does not exist`);
  });
}

// A CLI seat with a result.json was already started; --wait owns every retry.
async function alreadyStarted(desc, role, phase) {
  const file = resultFile(desc, phase, role);
  const record = await readRecordAt(file);
  if (record) return `result.json says ${record.status}`;
  await holdIfUnreadable(desc, role, phase);
  return null;
}

// A result.json that exists but cannot be read may belong to a call that ran: it is held, never dispatched over.
async function holdIfUnreadable(desc, role, phase) {
  const file = resultFile(desc, phase, role);
  if (await exists(file)) {
    throw Object.assign(new StepError(`seat ${role}`, `seat ${role}'s ${file} exists but cannot be read, so whether its CLI ran is unknown and it is not dispatched`),
      { next: `check ${file}; a worker may still be writing it (wait a minute, rerun review-run ${phase} --run-dir ${cmdPath(desc.runDir)} ${phase === 'phase2' ? '--wait' : '--start'}); if it is damaged, move it aside (a rerun then starts the seat, a new paid run), or report the review incomplete (rule 4: review-run manifest, then report)` });
  }
}

const storedBrief = (desc, role) => (isCli(desc[`seat${role}`]) ? path.join(dispatchDir(desc, 'phase1', role), 'brief.txt') : path.join(desc.runDir, 'phase1', `brief-${role}.txt`));

async function phase1BriefArgs(desc, role, brief, extra = []) {
  const actor = desc[`seat${role}`];
  const probes = await probesOn(desc, role) && platformName === 'win32' ? ['--probes', '--worktree', copyPathOf(desc, role)] : [];
  const channel = channelFor(actor, desc.host);
  const output = channel !== 'file' ? [] : ['--output-path', isCli(actor) ? privateOutputPath(desc, 'phase1', role) : canonicalPath(desc, 'phase1', role)];
  return ['--mode', 'phase1', '--packet', path.join(desc.runDir, 'task-packet.md'), '--seat', role, '--out', brief, '--channel', channel, '--run-dir', desc.runDir, '--target-dir', seatCwd(desc, role), ...output,
    ...(desc.flags.repoOnly === true ? ['--repo-only'] : []), ...rulesFlags(desc), ...timeLimitFlags(desc, actor), ...probes, ...extra];
}

// The --timeout a CLI reader runs under (0 = none), stated in its brief; a native reader's budget is the host's, so none.
function timeLimitFlags(desc, actor) {
  return isCli(actor) ? ['--time-limit-s', String(desc.flags.timeoutS > 0 ? desc.flags.timeoutS : 0)] : [];
}

// The folder one up from the default runs root (runs/<topic>/run), or null for a drive root, the home folder or the temp folder.
export function widerRunsRoot(root, { home = os.homedir(), tmp = os.tmpdir() } = {}) {
  const up = path.dirname(path.resolve(root));
  if (up === path.resolve(root) || path.dirname(up) === up) return null;
  return [home, tmp].some((d) => comparablePath(d) === comparablePath(up)) ? null : up;
}

// With --forecast, --runs-root or --max-tokens, prints the token forecast and, with --max-tokens, refuses a start above it; a repeated --start with every CLI seat running prints nothing.
async function forecastGate(desc, args, report) {
  if (args.forecast !== true && args.runsRoot === undefined && args.maxTokens === undefined) return;
  const cli = SEATS.filter((role) => isCli(desc[`seat${role}`]));
  if (cli.length > 0 && (await Promise.all(cli.map((role) => alreadyStarted(desc, role, 'phase1')))).every(Boolean)) return;
  let root = path.resolve(args.runsRoot ?? path.dirname(desc.runDir));
  const wanted = { A: desc.seatA.model, B: desc.seatB.model };
  let forecast = null;
  try {
    const repo = gitTop(desc.targetDir) ?? path.resolve(desc.targetDir);
    let history = await collectHistory(root, repo, wanted);
    const up = args.runsRoot === undefined && history.rows.length === 0 ? widerRunsRoot(root) : null;
    if (up !== null) {
      const wider = await collectHistory(up, repo, wanted);
      if (wider.rows.length > 0) ({ root, history } = { root: up, history: wider });
    }
    forecast = forecastFromRows(history.rows);
    report.lines.push(formatForecast(forecast, { root, wanted, falsification: desc.flags.falsification === true, history }));
    const basis = forecast ? `${forecast.runs === 1 ? '1 earlier run' : `median of ${forecast.runs} earlier runs`}, same repository and models` : 'none';
    const estimate = { forecast_tokens: forecast?.tokens ?? null, low: forecast?.low ?? null, high: forecast?.high ?? null, runs: forecast?.runs ?? 0, basis, cap: args.maxTokens ?? null, at: new Date().toISOString() };
    await fs.writeFile(path.join(desc.runDir, 'estimate.json'), `${JSON.stringify(estimate, null, 2)}\n`, 'utf8');
  } catch (err) {
    report.lines.push(`warning: token forecast incomplete (${oneLine(err.message, 120)})`);
  }
  if (args.maxTokens === undefined) return;
  const rerun = `run: review-run phase1 --run-dir ${cmdPath(desc.runDir)} --start`;
  if (forecast === null) {
    throw Object.assign(new StepError('--max-tokens', `refused: --max-tokens needs an earlier run to forecast from, and none was found under ${root}.`), { next: `${rerun} --runs-root <folder with earlier runs>, or run without --max-tokens` });
  }
  if (forecast.tokens > args.maxTokens) {
    throw Object.assign(new StepError('--max-tokens', `refused: forecast ${compactTokens(forecast.tokens)} tokens is above --max-tokens ${args.maxTokens} (nothing was started).`), { next: `${rerun} --max-tokens <higher>, or review a smaller target, or leave out --max-tokens` });
  }
}

// Other review runs on this machine with a paid CLI worker still alive: each run leaves a marker in a shared folder, and a run
// counts only while one of its result.json files says "running" with a live worker. A warning, never a refusal.
async function warnParallelPaidRuns(desc, report) {
  const mine = path.resolve(desc.runDir);
  const busy = [];
  for (const name of await fs.readdir(activeRunsDir).catch(() => [])) {
    const marker = path.join(activeRunsDir, name);
    const other = (await readResultAt(marker))?.runDir;
    if (typeof other !== 'string' || path.resolve(other) === mine) continue;
    if (!(await exists(other))) {
      await fs.rm(marker, { force: true });
      continue;
    }
    const files = [...['phase1', 'phase2'].flatMap((p) => SEATS.map((r) => ({ who: `seat ${r}`, file: path.join(other, p, r, 'result.json') }))), { who: 'auditor', file: path.join(`${other}-audit-dispatch`, 'result.json') }];
    for (const { who, file } of files) {
      const rec = await readResultAt(file);
      if (rec?.status === 'running' && Number.isInteger(rec.workerPid) && workerIsLive(rec.workerPid, rec.workerStartedAt, { recordedToken: rec.workerStartToken })) busy.push(`${who} of ${other}`);
    }
  }
  if (busy.length > 0) report.lines.push(`warning: another review run on this machine is dispatching paid seats (${busy.slice(0, 3).join(', ')}${busy.length > 3 ? ', ...' : ''}); parallel paid reviews draw on the same usage window and can use up a 5-hour limit; wait for it unless the seats use different accounts`);
  await fs.mkdir(activeRunsDir, { recursive: true });
  await fs.writeFile(path.join(activeRunsDir, `${createHash('sha256').update(comparablePath(mine)).digest('hex').slice(0, 16)}.json`), `${JSON.stringify({ runDir: mine, at: new Date().toISOString() })}\n`, 'utf8');
}

async function phase1Start(desc, args, report) {
  await assertGrantsIsolated(desc);
  await assertFingerprint(desc);
  await forecastGate(desc, args, report);
  await warnParallelPaidRuns(desc, report).catch((err) => report.lines.push(`warning: the check for other running reviews failed (${err.code ?? err.message})`));
  const task = path.join(desc.runDir, 'task-packet.md');
  await requireFile('phase1 briefs', task, 'the task packet');
  const packetChars = (await fs.readFile(task, 'utf8')).trim().length;
  if (packetChars < MIN_PACKET_CHARS) throw Object.assign(new StepError('phase1 briefs', `the task packet ${task} is empty or nearly empty (${packetChars} characters); no seat was started`), { next: `write the review request into ${task} (what to review, the scope, the evidence), then rerun phase1 --start` });
  assertSeatLayout(desc);
  await assertProbes(desc, report);
  if (platformName === 'win32' && SEATS.some((role) => codexCliSeat(desc[`seat${role}`]))) await assertPlainRunDir(desc.runDir).catch((err) => { throw asStepError(err); });
  // A sandbox_mode setting that overrides the profile stops the step before the other seat is paid for.
  for (const role of platformName === 'win32' ? SEATS.filter((r) => codexCliSeat(desc[`seat${r}`])) : []) {
    const problem = await legacySandboxProblem({ env: process.env, cwd: seatCwd(desc, role) });
    if (problem !== null) throw Object.assign(new StepError('codex profile', problem), { next: 'fix the problem named above, then rerun the same command' });
  }
  try {
    const { created, auth } = await writeAuthorization(desc, { tokenLimit: args.maxTokens ?? null, callLimit: args.maxCalls ?? null });
    if (created) report.lines.push(`request record ${auth.id} written (${auth.recipients.join(', ')}; call limit ${auth.callLimit ?? 'none'}, forecast ceiling ${auth.tokenLimit ?? 'none'}); the record is written by this command, not confirmed by a person; the call limit counts one attempt per CLI launch and one per native prompt file`);
  } catch (err) {
    if (err instanceof GateError) throw Object.assign(new StepError('request record', err.message), err.next ? { next: err.next } : {});
    throw err;
  }
  if (desc.flags.repoOnly !== true && /web verification is off/i.test(await fs.readFile(task, 'utf8').catch(() => ''))) {
    const warning = 'warning: the task packet says web verification is off but run.json flags.repoOnly is not true; CLI seats are started with web access on (build the seats file with "review-config seats --repo-only", or set flags.repoOnly, in a new run folder)';
    process.stderr.write(`${warning}
`);
    report.lines.push(warning);
  }
  // Free check of the paths the packet names: another review's run folder holds that run's findings, and a Linux Codex
  // read-only sandbox was seen refusing a path outside the target (Permission denied).
  const reach = await packetReach(await fs.readFile(task, 'utf8').catch(() => ''), { cdAbs: desc.targetDir, runDir: desc.runDir });
  if (reach.notFound.length > 0) report.lines.push(`warning: the packet names ${reach.notFound.length} path(s) that do not exist here (${reach.notFound.slice(0, 2).join(', ')}${reach.notFound.length > 2 ? ', ...' : ''}); no seat can read them`);
  for (const { path: p, run } of reach.otherRuns.slice(0, 2)) report.lines.push(`warning: the packet names ${p}, inside another review's run folder ${run}; the seats can read that run's findings there (fine for a re-review that means to)`);
  const codexSeat = SEATS.some((role) => desc[`seat${role}`].runtime === 'codex' && isCli(desc[`seat${role}`]));
  const tools = await readResultAt(path.join(desc.runDir, 'seat-tools.json'));
  const cannot = Object.entries(tools && typeof tools === 'object' ? tools : {}).filter(([, v]) => v?.ok === false).map(([k]) => k);
  if (codexSeat && cannot.length > 0) report.lines.push(`warning: ready check found that the Codex seat's sandbox cannot run ${cannot.join(', ')} (seat-tools.json); it reviews those parts by reading only`);
  // A reach probe of this run that read a path already answers for it: only the paths it did not read are named.
  const probe = await readResultAt(path.join(desc.runDir, 'reach-probe.json'));
  const read = new Set((probe?.ran === true && Array.isArray(probe.results) ? probe.results : []).filter((r) => r?.ok === true && typeof r.item === 'string' && r.item.startsWith('READ ')).map((r) => r.item.slice(5)));
  const unread = reach.outside.filter((p) => !read.has(p));
  const outsideWarning = codexSeat ? outsideReadWarning(unread) : null;
  if (outsideWarning) report.lines.push(`warning: ${outsideWarning.replace('--host ...', `--host ${desc.host} --cd <target> --run-dir ${cmdPath(desc.runDir)}`)} (no reach probe of this run read them)`);
  const fresh = [];
  for (const role of SEATS) if (codexCliSeat(desc[`seat${role}`]) && !(await alreadyStarted(desc, role, 'phase1'))) fresh.push(role);
  if (platformName === 'win32') {
    // A target or working folder the profile denies is refused; a packet path it denies is only warned about.
    const clashes = fresh.flatMap((role) => denyConflicts({ runDir: desc.runDir, role, preflight: preflightContext(desc) !== null, platform: platformName,
      paths: [{ what: 'the target', path: desc.targetDir }, { what: `seat ${role}'s working folder`, path: seatCwd(desc, role) }] }));
    const packetClashes = [...new Set(fresh.flatMap((role) => denyConflicts({ runDir: desc.runDir, role, preflight: preflightContext(desc) !== null, platform: platformName,
      paths: reach.found.map((p) => ({ what: 'the packet names', path: p })) })))];
    if (packetClashes.length > 0) report.lines.push(`warning: ${packetClashes.slice(0, 3).join('; ')}${packetClashes.length > 3 ? `; and ${packetClashes.length - 3} more` : ''}; the Codex seat cannot read them`);
    if (clashes.length > 0) throw Object.assign(new StepError('codex profile', `${[...new Set(clashes)].slice(0, 3).join('; ')}${clashes.length > 3 ? `; and ${clashes.length - 3} more` : ''}; no seat was started`), { next: 'review a copy of the target outside those folders, then rerun phase1 --start' });
  }
  await writeCodexProfiles(desc, fresh);
  for (const role of SEATS) {
    const actor = desc[`seat${role}`];
    const cli = isCli(actor);
    const channel = channelFor(actor, desc.host);
    const earlier = cli ? await alreadyStarted(desc, role, 'phase1') : null;
    if (earlier) {
      report.lines.push(`seat ${role}: already started (${earlier}); not started again, --wait handles a failed one`);
      continue;
    }
    const launch = async () => {
      // A seat started again, or a brief built again, makes an earlier "Phase 1 finished" record stale.
      await fs.rm(phase1DoneFile(desc), { force: true });
      const brief = storedBrief(desc, role);
      await fs.mkdir(path.dirname(brief), { recursive: true });
      if (cli && channel === 'file') await fs.mkdir(seatOutputDir(desc, 'phase1', role), { recursive: true });
      await runScript(`build seat ${role} brief`, 'build-brief.mjs', await phase1BriefArgs(desc, role, brief));
      if (preflightContext(desc) !== null) await fs.appendFile(brief, `\n${await seatBriefRules(desc)}\n`, 'utf8');
      if (cli) {
        await startSeat(desc, role, 'phase1', brief);
        report.lines.push(`seat ${role}: started (cli ${actor.runtime}, ${channel} channel); status record ${resultFile(desc, 'phase1', role)}`);
      } else {
        const prompt = await writePrompt(desc, 'phase1', role, brief, canonicalPath(desc, 'phase1', role));
        report.lines.push(`seat ${role}: native ${actor.runtime}; spawn it with brief ${brief}; it writes ${canonicalPath(desc, 'phase1', role)}; prompt to give it: ${prompt}`);
      }
    };
    if (!cli) {
      await launch();
      continue;
    }
    // Under the dispatch lock, and only if no other review-run started the seat while this one waited for it.
    await withDispatchLock(dispatchDir(desc, 'phase1', role), `seat ${role}`, report, async () => true, async () => {
      const now = await alreadyStarted(desc, role, 'phase1');
      if (now) {
        report.lines.push(`seat ${role}: already started (${now}); not started again, --wait handles a failed one`);
        return;
      }
      await launch();
    });
  }
  const native = SEATS.some((role) => !isCli(desc[`seat${role}`]));
  report.next = `${native ? 'spawn each native seat, then run' : 'run'}: review-run phase1 --run-dir ${cmdPath(desc.runDir)} --wait${native ? ' --native-agent <seat>=<agent id> (it waits on the agent itself; or --native-done <seat> once the agent replied "written")' : ''}`;
}

const NO_FINDINGS_RE = /^##\s+No findings\s*$/;
const SEAT_EXEC_FAILED_RE = /exec_command failed|failed to create unified exec process|CreateProcess \{/gi;

export function execFailureCount(stderrText) {
  // One failed command logs one line that can match several patterns, so lines are counted, not matches.
  return String(stderrText ?? '').split(/\r?\n/).filter((line) => line.match(SEAT_EXEC_FAILED_RE)).length;
}

// How much a Phase 1 seat did: its claim headings and the queries plus fetches on its "web:" line (null when it has none).
export function seatDepth(text, role) {
  const own = parseFenceLines(String(text ?? '')).lines.filter((l) => !l.inFence).map((l) => l.text);
  const web = own.map((l) => /^web:\s*(\d+)\s+quer\w*,\s*(\d+)\s+page/i.exec(l.trim())).find(Boolean);
  // The Checks performed lines (web and Blocked lines excluded) and its Blocked value, so a quiet seat's own account shows in the note.
  const at = own.findIndex((l) => /^##\s+(Checks performed|No findings)\s*$/.test(l));
  const rest = at < 0 ? [] : own.slice(at + 1);
  const next = rest.findIndex((l) => /^##\s/.test(l));
  const raw = next < 0 ? rest : rest.slice(0, next);
  const section = raw.filter((l) => l.trim() && !/^(web|Blocked):/i.test(l.trim()));
  const blocked = raw.map((l) => /^Blocked:\s*(.*)$/.exec(l.trim())).find(Boolean);
  return { claims: parseSeatFile(text, role).claims.length, web: web ? Number(web[1]) + Number(web[2]) : null, checks: at < 0 ? null : section.length, blocked: blocked ? stripCtl(blocked[1]).trim().slice(0, 80) : null };
}

// A seat far below its peer (a quarter or less of the claims, and of the web use when both report it) may have stopped early
// without hitting a sandbox error: a field run passed one 61-second, one-claim seat as clean. Only a warning, never a failure.
export function shallowSeatNote([a, b]) {
  // Claims and web use are separate signals: either gap alone (a quarter or less of the peer's) is worth a look.
  const gap = (x, y, floor) => (x === null || y === null ? null : x >= floor && y * 4 <= x ? 'B' : y >= floor && x * 4 <= y ? 'A' : null);
  const claimLow = gap(a.claims, b.claims, 4);
  const webLow = gap(a.web, b.web, 8);
  const low = claimLow ?? webLow;
  if (!low) return null;
  const [lo, hi, peer] = low === 'A' ? [a, b, 'B'] : [b, a, 'A'];
  const parts = [...(claimLow === low ? [`${lo.claims} claim(s) against seat ${peer}'s ${hi.claims}`] : []), ...(webLow === low ? [`web use ${lo.web} against ${hi.web}`] : [])];
  const own = lo.checks === null || lo.checks === undefined ? '' : `; seat ${low}'s Checks performed: ${lo.checks} line(s)${lo.blocked ? `, Blocked: ${lo.blocked}` : ''}`;
  return `seat ${low} did far less than seat ${peer} (${parts.join('; ')}${own}); check seat ${low}'s Checks performed for an early stop before trusting its share of the result`;
}

// A CLI stopped after its answer (its dispatcher's result.json says so) is noted; one whose output stayed open after the
// stop may have left a process running: that is a warning, and stop-incomplete.json carries it to the manifest and report.
async function noteAnswerStop(desc, record, who, step, report) {
  if (record?.stoppedAfterAnswer) report.lines.push(`${who}: ran on past its final answer; the answer was kept`);
  if (record?.leftoversStopped?.length > 0) report.lines.push(`${who}: its CLI left ${record.leftoversStopped.length} process(es) running; they were stopped`);
  if (typeof record?.jobRefused === 'string') report.lines.push(`warning: ${who} could not run in a job object (${record.jobRefused.slice(0, 120)}); a process it started can outlive it`);
  if (!record?.stopIncomplete) return;
  report.lines.push(record.stoppedAfterAnswer
    ? `warning: ${who}'s output stayed open after its answer: a process it started may still be running; check the process list`
    : `warning: ${who} exited without an answer, but its output stayed open: a process it started may still be running; check the process list`);
  const file = path.join(desc.runDir, 'stop-incomplete.json');
  const seen = (await readResultAt(file)) ?? {};
  await fs.writeFile(file, `${JSON.stringify({ ...seen, [`${who} (${step})`]: true }, null, 2)}\n`, 'utf8');
}

// Runs after the format check, so each file has exactly one Blocked: line. A No findings seat that names a block, or whose
// stderr shows failed commands, is incomplete; a seat with claims and a block gets the "may have reviewed blind" caveat.
async function assertSeatsRan(desc, report) {
  const blind = {};
  for (const role of SEATS) {
    const findings = await fs.readFile(canonicalPath(desc, 'phase1', role), 'utf8').catch(() => '');
    const record = isCli(desc[`seat${role}`]) ? await readResult(desc, 'phase1', role) : null;
    const stderr = isCli(desc[`seat${role}`]) ? await fs.readFile(record?.stderrLog ?? path.join(dispatchDir(desc, 'phase1', role), 'result.stderr.log'), 'utf8').catch(() => '') : '';
    const failures = execFailureCount(stderr);
    const { blocked, section } = parseSeatFile(findings, role);
    const incomplete = 'This is an incomplete seat, not a clean result: fix the cause, keep the run folder, and run the seat again in a new run; do not continue with one seat\'s verdict as a two-seat review';
    // The next: line says the same as the message: a new run, never a rerun of this --wait (it would stop the same way).
    const newRun = (message) => Object.assign(new StepError(`seat ${role}`, message), { next: `fix what blocked seat ${role}, then start a new run with the same packet (ready.mjs --host ... --run-dir <a new run folder>); keep ${desc.runDir} as it is` });
    if (section === 'No findings') {
      if (blocked) throw newRun(`wrote "No findings" but says it was blocked ("Blocked: ${blocked.slice(0, 160)}"). ${incomplete}`);
      const failed = String(stderr).match(SEAT_EXEC_FAILED_RE);
      if (failed) throw newRun(`wrote "No findings" but its stderr shows "${failed[0].trim()}" (it could not run commands). ${incomplete}`);
    }
    if (failures > 0) report.lines.push(`warning: seat ${role} logged ${failures} exec_command failure(s) in its stderr; its sandbox was unstable, so its verdict may rest on fewer checks than it states`);
    if (blocked) {
      blind[role] = [`Blocked: ${blocked.length > 192 ? `${blocked.slice(0, 189)}...` : blocked}`];
      report.lines.push(`warning: seat ${role} says it was blocked: "${blind[role][0].slice(0, 140)}"; check its Checks performed before trusting a short or clean result`);
    }
  }
  const depth = await Promise.all(SEATS.map(async (role) => seatDepth(await fs.readFile(canonicalPath(desc, 'phase1', role), 'utf8').catch(() => ''), role)));
  const note = shallowSeatNote(depth);
  if (note) report.lines.push(`warning: ${note}`);
  // The manifest copies this, and the report shows it as a caveat.
  const file = path.join(desc.runDir, 'seat-warnings-phase1.json');
  if (Object.keys(blind).length > 0) await fs.writeFile(file, `${JSON.stringify({ blind }, null, 2)}\n`, 'utf8');
  else await fs.rm(file, { force: true });
}

const rewritesFile = (desc) => path.join(desc.runDir, 'phase1', 'rewrites.json');
const refusedFile = (desc) => path.join(desc.runDir, 'phase1', 'format-refused.json');

// The strict format check: a refused seat file goes back to its seat once, for one rewrite (a CLI seat is resumed on its
// Phase 1 session, a native one gets a message file); refused again after that, the seat is incomplete and so is the review.
// A seat's live worker is asked to stop first (on SIGTERM it stops its CLI's tree and what that left, by group and by run id),
// and killed if it is still there 10 s later. Windows stops the worker's tree and its CLI's job at once.
async function stopSeatWorker(record) {
  if (process.platform !== 'win32' && recordedWorkerProven(record)) {
    try { process.kill(record.workerPid, 'SIGTERM'); } catch { /* it exited meanwhile */ }
    for (let i = 0; i < 50 && processExists(record.workerPid); i += 1) await new Promise((r) => setTimeout(r, 200));
    if (!processExists(record.workerPid)) return true;
  }
  return stopRecordedWorker(record);
}

// The section format and the claim-level defects the validate step finds (a missing or invalid field, a duplicate or
// malformed heading, an unterminated fence, a peer's claim ID in code) get the same one rewrite.
async function checkSeatFormat(desc, report) {
  const refused = [];
  const texts = {};
  for (const role of SEATS) {
    const text = await fs.readFile(canonicalPath(desc, 'phase1', role), 'utf8').catch(() => null);
    if (text !== null) texts[role] = text;
  }
  // An unreadable target or source folder stops the step with its FAILED and next: lines, not a stack trace.
  const claims = Object.keys(texts).length > 0
    ? await seatClaimProblems(texts, { targetDir: desc.targetDir, sourceDirs: desc.sourceDirs ?? [] }).catch((err) => { throw new StepError('seat format', err.message); })
    : {};
  for (const role of SEATS) {
    const problems = [...parseSeatFile(texts[role] ?? '', role).problems, ...(claims[role] ?? [])];
    if (problems.length > 0) refused.push({ role, problems });
  }
  if (refused.length === 0) return;
  const rewrites = (await readResultAt(rewritesFile(desc))) ?? {};
  const again = refused.filter(({ role }) => rewrites[role]);
  if (again.length > 0) {
    await fs.writeFile(refusedFile(desc), `${JSON.stringify(Object.fromEntries(again.map(({ role, problems }) => [role, problems])), null, 2)}\n`, 'utf8');
    const err = new StepError('seat format', `seat ${again.map((r) => r.role).join(' and ')}'s file was refused again after its one rewrite (${again[0].problems[0].slice(0, 160)}): the review is INCOMPLETE, recorded in ${refusedFile(desc)}`);
    err.next = `report the review as INCOMPLETE: run review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)} (both record the refusal); a new run starts the seats again`;
    throw err;
  }
  await assertResumeProfiles(desc);
  // Each seat's rewrite is recorded as soon as it is sent, so a failure for the other seat cannot give it a second one.
  for (const { role, problems } of refused) {
    await requestRewrite(desc, role, problems, report);
    rewrites[role] = { at: new Date().toISOString(), problems };
    await fs.writeFile(rewritesFile(desc), `${JSON.stringify(rewrites, null, 2)}\n`, 'utf8');
  }
  await fs.rm(phase1DoneFile(desc), { force: true });
  throw new StillRunning(refused.length > 1
    ? `seats ${refused.map((r) => r.role).join(' and ')} rewrite their refused findings files (one rewrite each; the reasons are in ${rewritesFile(desc)})`
    : `seat ${refused[0].role} rewrites its refused findings file (one rewrite; the reasons are in ${rewritesFile(desc)})`);
}

// The refused file is kept as <role>-findings.refused.md; the seat writes its whole file again in the strict format.
async function requestRewrite(desc, role, problems, report) {
  await assertDescriptorUnchanged(desc);
  const actor = desc[`seat${role}`];
  const canonical = canonicalPath(desc, 'phase1', role);
  const output = isCli(actor) && channelFor(actor, desc.host) === 'file' ? privateOutputPath(desc, 'phase1', role) : canonical;
  const refusedCopy = path.join(path.dirname(canonical), `${role}-findings.refused.md`);
  await fs.rename(canonical, refusedCopy);
  const nl = String.fromCharCode(10);
  const file = channelFor(actor, desc.host) === 'file';
  const where = file ? `Write it again to ${output} in one write` : 'Reply with the whole file again as your final message';
  const text = [
    'Your Phase 1 findings file was refused by the review\'s format check:',
    ...problems.map((p) => `- ${p}`),
    '',
    `${where}, in the format your Phase 1 brief gives: each claim under "## ${role}<n> ...", then exactly "## Checks performed" (or only "## No findings" when you have no claim), and in that section exactly one line "Blocked: none" or "Blocked: <what>: <the error>"; every claim has a "Same shape elsewhere:" line (the other places with the same shape, or "none found" and what you searched). Quote any other Blocked text inside a code fence. Add a missing required line; change nothing else: keep every claim, its fields, evidence and wording. This is the only rewrite.`,
    file ? 'Reply with only the word written when the file is written.' : 'Your final message is the whole file and nothing else.',
    ...(isCli(actor) ? [timeLimitText(desc.flags.timeoutS > 0 ? desc.flags.timeoutS : 0, 'Your rewritten file', { short: true, ...(file ? { once: true } : { reply: true }), shell: await seatHasShell(desc, role) })] : []),
    '',
  ].join(nl);
  if (isCli(actor)) {
    const brief = path.join(dispatchDir(desc, 'phase1', role), 'rewrite-brief.txt');
    await fs.writeFile(brief, text, 'utf8');
    // The dispatcher moves result.json aside as an attempt file; a copy keeps the earlier call for the usage delta.
    const previousResult = path.join(dispatchDir(desc, 'phase1', role), 'result.before-rewrite.json');
    const before = await readResultAt(resultFile(desc, 'phase1', role));
    try {
      await withDispatchLock(dispatchDir(desc, 'phase1', role), `seat ${role}`, report, async () => sameAttempt(await readResultAt(resultFile(desc, 'phase1', role)), before), async () => {
        await fs.copyFile(resultFile(desc, 'phase1', role), previousResult).catch((err) => {
          report.lines.push(`warning: seat ${role}: its Phase 1 result.json was not copied for the rewrite (${err.code ?? err.message}); the rewrite's own token count may be unknown`);
        });
        await startSeat(desc, role, 'phase1', brief, { resume: true, previousResult });
      });
    } catch (err) {
      // A rewrite that could not be sent leaves the run as it was, so a rerun asks for it again.
      await fs.rename(refusedCopy, canonical);
      throw err;
    }
    report.lines.push(`seat ${role}: its file was refused (${problems.length} reason(s), e.g. ${problems[0].slice(0, 90)}); resumed once to rewrite it`);
  } else {
    const prompt = path.join(desc.runDir, 'phase1', `prompt-rewrite-${role}.txt`);
    await fs.writeFile(prompt, text, 'utf8');
    report.lines.push(`seat ${role}: its file was refused (${problems.length} reason(s), e.g. ${problems[0].slice(0, 90)}); send its agent the message in ${prompt}`);
  }
}

// A wait rerun after a later step finished repeats nothing and points to the step after that one: the audit's
// findings.json, or the exchange-result.json that exchange finish writes. Only a file that parses as a JSON object counts:
// an empty or cut-off one is a step that did not finish.
// A finished step's record: a JSON object with a field that step always writes (an empty object is not finished; an older
// exchange record has its counts but no appended list).
const RECORD_FIELD = { 'findings.json': (d) => Array.isArray(d.findings), 'exchange-result.json': (d) => Array.isArray(d.appended) || typeof d.concede === 'number', 'manifest.json': (d) => typeof d.status === 'string' };
async function finishedRecord(file) {
  const data = await readResultAt(file);
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  return (RECORD_FIELD[path.basename(file)] ?? (() => true))(data);
}

async function laterStepDone(desc, phase, report) {
  if (await finishedRecord(path.join(desc.runDir, 'phase3', 'findings.json'))) {
    report.lines.push(`${phase}: already done, and the audit has finished; nothing was run`);
    // The finished result was checked against the target when it was written; a later change does not make it wrong.
    if (desc.fingerprint?.snapshotHash && !(await snapshotMatches(desc.targetDir, desc.fingerprint.snapshotHash).catch(() => false))) {
      report.lines.push('note: the target changed after the review finished; the results describe the Phase 1 snapshot');
    }
    report.next = `run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)}`;
    return true;
  }
  const exchangeFile = path.join(desc.runDir, 'phase2', 'exchange-result.json');
  if (await finishedRecord(exchangeFile)) {
    report.lines.push(`${phase}: already done (exchange finished); nothing was run`);
    report.next = `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare`;
    return true;
  }
  return false;
}

async function phase1Wait(desc, args, report) {
  if (await laterStepDone(desc, 'phase1', report)) return;
  await waitSeats(desc, 'phase1', SEATS, args.maxWait, report, (role) => canonicalPath(desc, 'phase1', role), args.nativeDone, args.nativeAgents, args);
  await sweepLate(desc, { phases: ['phase1'], auditor: false, sidecarsOnly: false });
  await assertDescriptorUnchanged(desc);
  await assertFingerprint(desc, { report, step: 'phase1' });
  for (const role of SEATS) {
    const actor = desc[`seat${role}`];
    if (isCli(actor) && channelFor(actor, desc.host) === 'file') report.lines.push(`seat ${role}: published ${path.basename(canonicalPath(desc, 'phase1', role))} (${await publishOnce(desc, 'phase1', role)})`);
    else await requireFile(`seat ${role} output`, canonicalPath(desc, 'phase1', role), `seat ${role}'s findings`);
  }
  await checkSeatFormat(desc, report);
  if (preflightContext(desc) !== null) await sealPass1(desc, report);
  await assertSeatsRan(desc, report);
  if (skillName === 'pair-review' || desc.seatA.provider === desc.seatB.provider) {
    const ids = [];
    for (const role of SEATS) {
      const actor = desc[`seat${role}`];
      ids.push(isCli(actor) ? (await readResult(desc, 'phase1', role))?.modelResolved ?? null : null);
    }
    const bothResolved = ids.every((id) => typeof id === 'string' && id.length > 0);
    if (SEATS.every((role) => isCli(desc[`seat${role}`]))) {
      const missing = SEATS.filter((role, i) => !(typeof ids[i] === 'string' && ids[i].length > 0));
      if (missing.length > 0) throw new StepError('distinct models', `seat ${missing.join(' and ')} has no init model id in its result.json; two CLI seats are compared by init model id only, so distinct models cannot be shown`);
    }
    const compared = bothResolved ? ids : [desc.seatA.model, desc.seatB.model];
    if (compared[0].toLowerCase() === compared[1].toLowerCase()) {
      throw new StepError('distinct models', `both seats ran ${compared[0]}${bothResolved ? ' (init model id)' : ' (requested id)'}; two seats of one vendor need two distinct models`);
    }
    report.lines.push(bothResolved ? 'models distinct: init ids differ' : 'models distinct: requested ids differ; effective distinctness unverified (recorded family-distinct)');
  }
  const task = path.join(desc.runDir, 'task-packet.md');
  const validated = await runScript('validate Phase 1', 'blind-relabel.mjs', ['validate', '--phase1-dir', path.join(desc.runDir, 'phase1'), '--target-dir', desc.targetDir, ...sourceFlags(desc), ...checklistFlags(desc),
    ...((await exists(task)) ? ['--packet', task] : [])]);
  const validateWarnings = String(validated.stderr ?? '').split(/\r?\n/).filter((line) => line.includes('WARNING: ')).map((line) => line.slice(line.indexOf('WARNING: ') + 9));
  const firstWarning = validateWarnings[0]?.length > 160 ? `${validateWarnings[0].slice(0, 157)}...` : validateWarnings[0];
  report.lines.push(validateWarnings.length === 0 ? 'validate Phase 1: clean'
    : `validate Phase 1: clean, ${validateWarnings.length} warning(s), e.g. ${firstWarning}`);
  report.next = desc.flags.mode === 'none'
    ? `mode none skips Phase 2: run review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare`
    : `run: review-run phase2 --run-dir ${cmdPath(desc.runDir)} --start`;
  await assertDescriptorUnchanged(desc);
  // status reads this: a validated Phase 1 otherwise looks the same as one still running.
  await fs.writeFile(phase1DoneFile(desc), `${JSON.stringify({ at: new Date().toISOString(), next: report.next }, null, 2)}\n`, 'utf8');
}

function phase1DoneFile(desc) {
  return path.join(desc.runDir, 'phase1-done.json');
}

function skipsPhase2(desc) {
  return desc.flags.mode === 'none';
}

function briefOf(desc, role) {
  const p2 = path.join(desc.runDir, 'phase2');
  return [path.join(p2, `delta-brief-${role}.txt`), path.join(p2, role, 'delta-brief.txt')];
}

// A seat's Phase 1 scratch folder left in the run folder (test files, a link, a mock run with peer-named files) would stop
// the exchange's grant check: it is moved beside the run folder, to <run-dir>-scratch-kept, and kept.
// Whether dir is the real folder expected (no link or junction at it or above it inside the run): null when it does not exist.
// expected is compared as written: resolving it again would follow the same link (a linked phase folder hides its seat folders).
async function isOwnFolder(dir, expected) {
  // Only a missing folder is skipped quietly: an access or I/O error stops the step instead of reading as "nothing here".
  const real = await fs.realpath(dir).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw new StepError('scratch folders', `cannot read ${dir}: ${err.code ?? err.message}`);
  });
  // A dangling link is still a link, not a missing folder.
  if (real === null) return (await fs.lstat(dir).catch(() => null)) === null ? null : false;
  const same = (a, b) => (foldsCase() ? a.toLowerCase() === b.toLowerCase() : a === b);
  return same(path.resolve(real), path.resolve(expected)) && (await fs.lstat(dir)).isDirectory();
}

async function moveLeftoverScratch(desc, report) {
  const kept = `${desc.runDir}-scratch-kept`;
  // Folder to the seat that owns it; the shared phase1 folder has none.
  const dirs = new Map([[path.join(desc.runDir, 'phase1'), null], ...SEATS.map((role) => [seatOutputDir(desc, 'phase1', role), role])]);
  const realRun = await fs.realpath(desc.runDir);
  // The destination too: a linked <run-dir>-scratch-kept would move the scratch folders into the link's target.
  if ((await isOwnFolder(kept, path.join(await fs.realpath(path.dirname(desc.runDir)), path.basename(kept)))) === false) {
    report.lines.push(`warning: ${kept} is a link or lies behind one; no scratch folder was moved there`);
    return;
  }
  for (const [dir, role] of dirs) {
    // A linked phase or seat folder is not searched: its target's scratch folders are not this run's to move.
    if ((await isOwnFolder(dir, path.join(realRun, path.relative(desc.runDir, dir)))) === false) {
      report.lines.push(`warning: ${dir} is a link or lies behind one; nothing under it was moved`);
      continue;
    }
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !/^scratch-[0-9a-f]{8}$/.test(entry.name)) continue;
      await fs.mkdir(kept, { recursive: true });
      let to = path.join(kept, entry.name);
      for (let n = 2; await exists(to); n += 1) to = path.join(kept, `${entry.name}-${n}`);
      await fs.rename(path.join(dir, entry.name), to);
      report.lines.push(`${role ? `seat ${role}'s` : "a seat's"} scratch folder ${entry.name} was moved out of the run folder to ${to} (normal; review-run cleanup deletes it)`);
    }
  }
}

// A probes seat's copy (registration, folder, both snapshot markers), even a half-built one no result file names.
// A folder is removed only when it is a registered worktree of the target and git itself removes it; anything else stays.
// Returns null when the copy is gone, else the reason it was left.
function registeredWorktree(desc, copy) {
  const listed = spawnSync('git', ['-C', desc.targetDir, 'worktree', 'list', '--porcelain'], { windowsHide: true, encoding: 'utf8' });
  if (listed.status !== 0) return false;
  const want = comparablePath(copy);
  return listed.stdout.split(/\r?\n/).some((line) => line.startsWith('worktree ') && comparablePath(line.slice('worktree '.length)) === want);
}

// One ownership check for every seat-copy removal: a plain folder at <run>-worktrees/<role> (neither it nor its parent a link,
// its real path that same path), a registered worktree carrying a dispatcher snapshot marker. Returns why it is not, or null.
// A path in some other run's -worktrees folder is a seat copy too, and is never this run's to remove.
async function seatCopyProblem(desc, wt, recorded = null) {
  const resolved = path.resolve(wt);
  const same = (a, b) => (foldsCase() ? a.toLowerCase() === b.toLowerCase() : a === b);
  const role = SEATS.find((r) => same(copyPathOf(desc, r), resolved));
  if (role === undefined) {
    if (path.basename(path.dirname(resolved)).endsWith('-worktrees')) return 'it is a seat copy folder, but not this run\'s';
    return recorded === null || recorded.has(comparablePath(resolved)) ? null : 'no result file in this run\'s own dispatch folders names it';
  }
  const parent = path.dirname(resolved);
  const linkAt = async (p) => (await fs.lstat(p).catch(() => null))?.isSymbolicLink() === true;
  if (await linkAt(resolved) || await linkAt(parent)) return 'the copy folder or the folder holding it is a link';
  const real = await fs.realpath(resolved).catch(() => null);
  const wanted = path.join(await fs.realpath(path.dirname(desc.runDir)).catch(() => path.dirname(path.resolve(desc.runDir))), `${path.basename(desc.runDir)}-worktrees`, role);
  if (real !== null && !same(real, wanted)) return `its real path ${real} is not ${wanted}`;
  if (real !== null && !registeredWorktree(desc, resolved)) return 'it is not a registered worktree of the target';
  if (!(await exists(`${resolved}.snapshot-complete`)) && !(await exists(`${resolved}.snapshot-building`))) return 'it has no dispatcher snapshot marker';
  return null;
}

async function removeCopy(desc, role) {
  const copy = copyPathOf(desc, role);
  if (await exists(copy)) {
    const own = await seatCopyProblem(desc, copy);
    if (own !== null) return own;
    const removed = spawnSync('git', ['-C', desc.targetDir, 'worktree', 'remove', '--force', copy], { windowsHide: true, encoding: 'utf8' });
    if (removed.status !== 0) return `git worktree remove refused: ${tail(removed.stderr)}`;
    if (await exists(copy)) return 'the folder is still there after git worktree remove';
  }
  for (const marker of ['.snapshot-building', '.snapshot-complete']) await fs.rm(`${copy}${marker}`, { force: true });
  return null;
}

// The run's Codex permission profiles (found through profile-record.json, so a killed run is cleaned by running this again) and probes copies.
async function cleanupCodexParts(desc, yes, abandon = false) {
  const lines = [];
  let aclFailed = false;
  let kept = false;
  const record = await profileRecord(desc);
  const terminal = await finishedRecord(path.join(desc.runDir, 'manifest.json')) || await finishedRecord(path.join(desc.runDir, 'phase3', 'findings.json')) || typeof (await readResultAt(path.join(pfDir(desc), 'result.json')))?.headline === 'string';
  if (record && !terminal && !abandon) {
    kept = true;
    lines.push(`kept the Codex permission profile(s) ${Object.values(record.profiles ?? {}).join(', ') || '(none named)'}, ${PROFILE_RECORD} and the deny ACLs until the report is published or --abandon is given`);
  } else if (record) {
    const names = Object.values(record.profiles ?? {}).join(', ');
    let aclLines = [];
    try {
      if (yes) {
        const removedAll = await removeProfiles({ runDir: desc.runDir, platform: platformName, icacls: icaclsImpl });
        aclLines = removedAll.lines;
        aclFailed = removedAll.failed === true;
      }
    } catch (err) {
      throw new StepError('cleanup', `cannot remove the Codex profile(s) ${names}: ${err instanceof ProfileError ? err.message : err.code ?? err.message}`);
    }
    lines.push(`${yes ? 'removed' : 'would remove'} the Codex permission profile(s) ${names || '(none named)'} in ${record.codexHome}${aclFailed ? `; ${PROFILE_RECORD} is kept for the deny ACL(s) that failed` : ` and ${PROFILE_RECORD}`}`, ...aclLines);
  }
  for (const role of SEATS) {
    if (desc[`seat${role}`].probes !== true || !codexCliSeat(desc[`seat${role}`])) continue;
    const copy = copyPathOf(desc, role);
    if (!(await exists(copy)) && !(await exists(`${copy}.snapshot-building`)) && !(await exists(`${copy}.snapshot-complete`))) continue;
    const left = yes ? await removeCopy(desc, role) : null;
    if (left !== null) lines.push(`warning: seat ${role}'s probes copy ${copy} was left in place (${left}); if it is yours, remove it by hand`);
    else lines.push(`${yes ? 'removed' : 'would remove'} seat ${role}'s probes copy ${copy}`);
  }
  return { lines, aclFailed, kept };
}

// The seats' scratch folders of a run (in its phase folders and in <run-dir>-scratch-kept), with their sizes; with yes,
// deleted. A seat may not be able to delete its own folder (a host safety check), so the orchestrator does it here.
export async function cleanupScratch(runDir, yes, abandon = false) {
  const desc = await readRunDescriptor(runDir);
  setFoldsCase(desc.flags.foldsCase);
  for (const phase of ['phase1', 'phase2']) {
    for (const role of SEATS) {
      const record = await readResultAt(resultFile(desc, phase, role));
      if (record?.status === 'running' && !workerGone(record)) throw new StepError('cleanup', `seat ${role} (${phase}) is still running; run cleanup after it ends`);
    }
  }
  const auditor = abandon ? await readResultAt(path.join(auditDispatchDir(desc), 'result.json')) : null;
  if (auditor?.status === 'running' && !workerGone(auditor)) throw new StepError('cleanup', 'the auditor is still running; run cleanup after it ends');
  const kept = `${desc.runDir}-scratch-kept`;
  const replacedRoot = path.join(desc.runDir, 'replaced');
  const replaced = (await fs.readdir(replacedRoot, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw new StepError('cleanup', `cannot list ${replacedRoot}: ${err.code ?? err.message}`);
  })).filter((e) => e.isDirectory()).flatMap((e) => [path.join(replacedRoot, e.name), ...SEATS.map((role) => path.join(replacedRoot, e.name, `seat-${role}`))]);
  const dirs = new Set([kept, ...['phase1', 'phase2'].flatMap((phase) => [path.join(desc.runDir, phase), ...SEATS.map((role) => seatOutputDir(desc, phase, role))]), ...replaced]);
  const found = [];
  const skipped = [];
  // A folder searched here must be the real folder it names: a link anywhere below the run folder's own parent would
  // send the delete into the link's target.
  const realRun = await fs.realpath(desc.runDir);
  const realParent = await fs.realpath(path.dirname(desc.runDir));
  for (const dir of dirs) {
    const expected = dir === kept ? path.join(realParent, path.basename(kept)) : path.join(realRun, path.relative(desc.runDir, dir));
    const own = await isOwnFolder(dir, expected);
    if (own === null) continue;
    if (!own) {
      skipped.push(dir);
      continue;
    }
    // Only a missing folder is empty: any other error stops the command, so it never reports "no scratch" it did not see.
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
      throw new StepError('cleanup', `cannot list ${dir}: ${err.code ?? err.message}`);
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^scratch-[0-9a-f]{8}(?:-\d+)?$/.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      // The size is for the listing only; a part that cannot be read leaves it unknown.
      let bytes = 0;
      try {
        for (const item of await fs.readdir(full, { recursive: true, withFileTypes: true })) {
          if (item.isFile()) bytes += (await fs.lstat(path.join(item.parentPath ?? item.path, item.name))).size;
        }
      } catch {
        bytes = null;
      }
      found.push({ full, bytes });
    }
  }
  const mb = (n) => (n === null ? 'size unknown' : `${(n / 1048576).toFixed(1)} MB`);
  const failed = [];
  if (yes) {
    // A folder in use (Windows EBUSY, EPERM) stays; the rest are still deleted and every one is named.
    for (const f of found) await fs.rm(f.full, { recursive: true, force: true }).catch((err) => { failed.push({ ...f, code: err.code ?? err.message }); });
    await fs.rmdir(kept).catch(() => {});
  }
  const done = found.filter((f) => !failed.includes(f) && !failed.some((x) => x.full === f.full));
  const codexParts = await cleanupCodexParts(desc, yes, abandon);
  const worktreeLines = abandon ? await abandonedWorktrees(desc, yes) : [];
  const lines = [
    ...skipped.map((d) => `skipped ${d}: it is a link or lies behind one, so nothing under it is touched`),
    ...(yes ? done : found).map((f) => `${yes ? 'deleted' : 'would delete'} ${f.full} (${mb(f.bytes)})`),
    ...failed.map((f) => `could not delete ${f.full}: ${f.code} (a process may still use it)`),
    ...codexParts.lines,
    ...worktreeLines,
  ];
  const known = (list) => (list.some((f) => f.bytes === null) ? `${mb(list.reduce((n, f) => n + (f.bytes ?? 0), 0))} or more` : mb(list.reduce((n, f) => n + f.bytes, 0)));
  lines.push(found.length === 0 ? 'no seat scratch folder in this run' : yes ? `${done.length} of ${found.length} scratch folder(s) deleted, ${known(done)}` : `${found.length} scratch folder(s), ${known(found)}`);
  if (failed.length > 0 || codexParts.aclFailed) throw Object.assign(new StepError('cleanup', [failed.length > 0 ? `${failed.length} scratch folder(s) could not be deleted` : '', codexParts.aclFailed ? 'a Codex deny ACL could not be saved or removed (see the lines above)' : ''].filter(Boolean).join('; ')), { lines });
  lines.push((found.length > 0 || worktreeLines.length > 0 || codexParts.lines.length > (codexParts.kept ? 1 : 0)) && !yes ? `next: rerun with --yes to delete them, once every native seat's agent has finished: review-run cleanup --run-dir ${cmdPath(desc.runDir)} --yes${abandon ? ' --abandon' : ''}` : 'next: nothing left to delete');
  return lines;
}

// A failure once the exchange is prepared cannot be cured by phase2 --start again (prepare refuses to run twice); --wait starts the seat that never started.
async function phase2Start(desc, args, report) {
  const state = { prepared: false };
  try {
    await phase2StartSteps(desc, args, report, state);
  } catch (err) {
    if (state.prepared && err instanceof StepError && err.next === undefined) err.next = `run: review-run phase2 --run-dir ${cmdPath(desc.runDir)} --wait`;
    throw err;
  }
}

async function phase2StartSteps(desc, args, report, state) {
  if (skipsPhase2(desc)) {
    report.lines.push('mode none: Phase 2 skipped, no exchange');
    report.next = `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare`;
    return;
  }
  await assertFingerprint(desc, { report, step: 'phase2' });
  if (!(await finishedRecord(phase1DoneFile(desc)))) {
    const err = new StepError('phase2', `Phase 1 has not finished (no ${phase1DoneFile(desc)}): a seat may still be running, or its findings were not validated yet (a run started before this version has no marker: one phase1 --wait validates it and writes it)`);
    err.next = `run: review-run phase1 --run-dir ${cmdPath(desc.runDir)} --wait (rerun it while it exits 3), then phase2 --start`;
    throw err;
  }
  await assertResumeProfiles(desc);
  await moveLeftoverScratch(desc, report);
  state.prepared = (await Promise.all(SEATS.flatMap((role) => briefOf(desc, role)).map(exists))).some(Boolean);
  const prepared = await runScript('exchange prepare', 'exchange.mjs', ['prepare', '--run-dir', desc.runDir, '--target-dir', desc.targetDir, '--tokens', tokens(desc), ...sourceFlags(desc), ...checklistFlags(desc)]);
  let out;
  try {
    out = JSON.parse(prepared.stdout);
  } catch {
    throw new StepError('exchange prepare', 'exchange.mjs did not print its JSON result');
  }
  state.prepared = true;
  report.lines.push('exchange prepare: peer views and delta briefs built');
  if (preflightContext(desc) !== null) await resealRedacted(desc, report);
  for (const role of SEATS) {
    const skipped = out.skipped?.[role];
    const brief = out.briefs?.[role];
    const actor = desc[`seat${role}`];
    if (skipped || !brief) {
      report.lines.push(`seat ${role}: skipped (${skipped ?? 'no brief'})`);
    } else if (isCli(actor) && await alreadyStarted(desc, role, 'phase2')) {
      report.lines.push(`seat ${role}: exchange already started (${await alreadyStarted(desc, role, 'phase2')}); not resumed again`);
    } else if (isCli(actor)) {
      const own = path.join(dispatchDir(desc, 'phase2', role), 'delta-brief.txt');
      await withDispatchLock(dispatchDir(desc, 'phase2', role), `seat ${role}`, report, async () => true, async () => {
        const now = await alreadyStarted(desc, role, 'phase2');
        if (now) {
          report.lines.push(`seat ${role}: exchange already started (${now}); not resumed again`);
          return;
        }
        if (path.resolve(brief) !== path.resolve(own)) {
          await fs.mkdir(path.dirname(own), { recursive: true });
          await fs.copyFile(brief, own);
        }
        await startSeat(desc, role, 'phase2', own);
        report.lines.push(`seat ${role}: resumed (cli ${actor.runtime})`);
      });
    } else {
      const prompt = await writePrompt(desc, 'phase2', role, brief, canonicalPath(desc, 'phase2', role));
      report.lines.push(`seat ${role}: native; resume it with brief ${brief}; it writes ${canonicalPath(desc, 'phase2', role)}; prompt to send it: ${prompt}`);
    }
  }
  const nativeRoles = SEATS.filter((role) => !isCli(desc[`seat${role}`]) && !out.skipped?.[role] && out.briefs?.[role]);
  // Agent ids given to phase1 --wait are kept in native-agents.json and used again.
  const known = (await readResultAt(path.join(desc.runDir, 'native-agents.json'))) ?? {};
  const missing = nativeRoles.filter((role) => typeof known[role] !== 'string');
  const hint = nativeRoles.length === 0 ? ''
    : missing.length === 0 ? ` (the phase 1 agent id of seat ${nativeRoles.join(' and ')} is remembered; no flag needed)`
      : ` ${missing.map((role) => `--native-agent ${role}=<agent id>`).join(' ')} (or --native-done <seat> once the agent replied "written")`;
  report.next = `${nativeRoles.length > 0 ? 'resume each native seat, then run' : 'run'}: review-run phase2 --run-dir ${cmdPath(desc.runDir)} --wait${hint}`;
}

async function phase2Wait(desc, args, report) {
  if (skipsPhase2(desc)) {
    report.lines.push('mode none: Phase 2 skipped, no exchange');
    report.next = `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare`;
    return;
  }
  if (await laterStepDone(desc, 'phase2', report)) return;
  const roles = [];
  for (const role of SEATS) {
    if (role === args.incompleteSeat) {
      report.lines.push(`seat ${role}: declared incomplete (--incomplete-seat); its exchange is skipped and the review is incomplete`);
      // A CLI seat still working on its exchange is stopped first, so nothing writes its rebuttals after the finish.
      const record = isCli(desc[`seat${role}`]) ? await readResult(desc, 'phase2', role) : null;
      if (record?.status === 'running') {
        // Its worker first: before it has started the CLI, the worker is the only process to stop.
        const worker = await stopSeatWorker(record);
        const outcome = {};
        const child = stopChildImpl(record, { outcome });
        if (outcome.failed) report.lines.push(`warning: seat ${role}: its Phase 2 CLI (pid ${record.childPid}) could not be stopped or checked and may still be running; end it by hand`);
        report.lines.push(worker || child
          ? `seat ${role}: its Phase 2 ${[worker && 'worker', child && 'CLI'].filter(Boolean).join(' and ')} ${worker && child ? 'were' : 'was'} still running and ${worker && child ? 'were' : 'was'} stopped`
          : `warning: seat ${role}: its Phase 2 CLI is recorded as running but could not be stopped (worker pid ${record.workerPid ?? 'unknown'}, CLI pid ${record.childPid ?? 'unknown'}); check the process list`);
        // A worker stopped by its signal writes what its CLI left only to its log, not to result.json.
        const left = (record.workerLog ? await fs.readFile(record.workerLog, 'utf8').catch(() => '') : '').split(/\r?\n/).filter((l) => /left \d+ process\(es\) running/.test(l)).at(-1);
        if (left) report.lines.push(`warning: seat ${role}: ${left.replace(/^relay:\s*(?:WARNING:\s*)?/, '')}`);
      } else if (!isCli(desc[`seat${role}`])) {
        report.lines.push(`seat ${role}: a native agent is not stopped from here; make sure it no longer writes ${canonicalPath(desc, 'phase2', role)}`);
      }
    } else if ((await Promise.all(briefOf(desc, role).map(exists))).some(Boolean)) roles.push(role);
    else report.lines.push(`seat ${role}: no delta brief, nothing to wait for`);
  }
  await waitSeats(desc, 'phase2', roles, args.maxWait, report, (role) => canonicalPath(desc, 'phase2', role), args.nativeDone, args.nativeAgents, args);
  await sweepLate(desc, { phases: ['phase2'], auditor: false, sidecarsOnly: false });
  await assertFingerprint(desc, { report, step: 'phase2' });
  const finished = await runScript('exchange finish', 'exchange.mjs', ['finish', '--run-dir', desc.runDir, '--target-dir', desc.targetDir, ...sourceFlags(desc), ...checklistFlags(desc), ...(args.incompleteSeat ? ['--incomplete-seats', args.incompleteSeat] : [])]);
  let summary = '';
  try {
    const out = JSON.parse(finished.stdout);
    summary = ` (appended ${out.appended?.join(',') || 'none'}; concede ${out.concede}, dispute ${out.dispute})`;
  } catch {
    summary = '';
  }
  report.lines.push(`exchange finish: done${summary}`);
  const warnings = String(finished.stderr ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.includes('WARNING'));
  for (const warning of warnings) report.lines.push(warning.length > 230 ? `${warning.slice(0, 227)}...` : warning);
  report.next = `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare`;
}

// Both seats raised no claim: there is nothing for an auditor to confirm or refute, so the findings file is written empty.
// Only when each staged file carries its seat's own "No findings" marker: an empty or cut-off file is not a clean review.
async function zeroClaimRun(ai) {
  for (const name of ['X-findings.md', 'Y-findings.md']) {
    const text = await fs.readFile(path.join(ai, name), 'utf8').catch(() => null);
    if (text === null || !text.split(/\r?\n/).some((line) => NO_FINDINGS_RE.test(line))) return false;
  }
  return (await stagedClaimIds(ai)).size === 0;
}

// Writes phase3/coverage.json; a failure is reported and never stops the audit.
async function recordLedger(desc, report) {
  try {
    const auth = await readAuthorization(desc.runDir);
    const snapshotOk = desc.fingerprint?.snapshotHash ? await snapshotMatches(desc.targetDir, desc.fingerprint.snapshotHash) : null;
    return { auth, ledger: await writeCoverage(desc, { auth, snapshotOk }) };
  } catch (err) {
    report.lines.push(`warning: the coverage ledger was not written (${err.message})`);
    return { auth: null, ledger: null };
  }
}

async function finishZeroClaimRun(desc, report, args) {
  // The same target check as the auditor path: a changed target makes the empty result stale too.
  await assertFingerprint(desc, { acceptDrift: args.acceptDrift, report, step: 'audit' });
  const file = path.join(desc.runDir, 'phase3', 'findings.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  // An earlier file is kept only when it is the finished zero-claim record at this audit depth; an empty, cut-off or
  // other-depth one is written again.
  const earlier = await readResultAt(file);
  if (earlier?.zero_claims !== true || earlier.audit_depth !== desc.flags.auditDepth) {
    const temp = `${file}.tmp-${process.pid}`;
    await fs.writeFile(temp, `${JSON.stringify({ audit_depth: desc.flags.auditDepth, zero_claims: true, findings: [] }, null, 2)}${String.fromCharCode(10)}`, 'utf8');
    await renameRetry(temp, file);
  }
  report.lines.push('no claims from either seat: the auditor and the scorecard are not needed; wrote phase3/findings.json with no findings');
  const { auth, ledger } = await recordLedger(desc, report);
  try {
    report.lines.push(`blind audit: ${summarizeBlind(await blindAudit(desc, { auth, coverage: ledger })).line}`);
  } catch (err) {
    report.lines.push(`warning: the blind audit sample was not drawn (${err.message})`);
  }
  await runScript('clear-cache', 'blind-relabel.mjs', ['clear-cache']);
  assertProfilesRemoved(desc, await removeWorktrees(desc, report));
  report.next = `run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)}`;
}

async function auditPrepare(desc, args, report) {
  // Audit prep needs the Phase 1 done marker, or a finished exchange, which implies Phase 1 passed.
  if (!(await finishedRecord(phase1DoneFile(desc))) && !(await finishedRecord(path.join(desc.runDir, 'phase2', 'exchange-result.json')))) {
    const err = new StepError('audit-prep', `Phase 1 has not finished (no ${phase1DoneFile(desc)}): a seat may still be running, or its findings were not validated yet (a run started before this version has no marker: one phase1 --wait validates it and writes it)`);
    err.next = `run: review-run phase1 --run-dir ${cmdPath(desc.runDir)} --wait (rerun it while it exits 3), then audit --prepare`;
    throw err;
  }
  const p1 = path.join(desc.runDir, 'phase1');
  const p2 = path.join(desc.runDir, 'phase2');
  const mapping = mappingFile(desc);
  const ai = auditInputDir(desc);
  const breakdown = path.join(desc.runDir, 'phase3', 'falsification-breakdown.json');
  const staged = await exists(ai) && (await fs.readdir(ai)).length > 0;
  if (staged) {
    throw new StepError('audit-prep', `${ai} is not empty; audit-prep needs a new empty folder (set auditor.outputDir in run.json to a new one after a redaction)`);
  }
  await fs.mkdir(path.dirname(mapping), { recursive: true });
  await fs.mkdir(path.join(desc.runDir, 'phase3'), { recursive: true });
  if (await exists(mapping)) {
    report.lines.push('flip: kept the earlier coin flip');
  } else {
    await runScript('flip', 'blind-relabel.mjs', ['flip', '--out', mapping]);
    report.lines.push('flip: decided');
  }
  await fs.mkdir(ai, { recursive: true });
  const task = path.join(desc.runDir, 'task-packet.md');
  await runScript('audit-prep', 'blind-relabel.mjs', ['audit-prep', '--phase1-dir', p1, '--mapping', mapping, '--out-dir', ai, '--target-dir', desc.targetDir, '--tokens', tokens(desc),
    ...(skipsPhase2(desc) ? [] : ['--phase2-dir', p2]), ...((await exists(task)) ? ['--packet', task] : []), '--breakdown-out', breakdown, ...sourceFlags(desc), ...checklistFlags(desc)]);
  report.lines.push(`audit-prep: staged ${ai}`);
  let qualified = 0;
  try {
    qualified = (await readJson(breakdown)).falsificationBreakdown?.disputed ?? 0;
  } catch (err) {
    throw new StepError('audit-prep', `could not read ${breakdown}: ${err.message}`);
  }
  report.lines.push(`falsification: ${desc.flags.falsification ? 'requested' : 'not requested'}; qualified claims: ${qualified}`);
  if (await zeroClaimRun(ai)) {
    await finishZeroClaimRun(desc, report, args);
    return;
  }
  report.next = desc.flags.falsification && qualified > 0
    ? `run ${qualified} verifier(s) on the qualified claims and save their verification-<id>.md files in ${path.join(desc.runDir, 'phase3')}, then run: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish${nativeAuditorHint(desc)}`
    : `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish${nativeAuditorHint(desc)}`;
}

// A native auditor is spawned between the two finish runs; the second one needs the flag.
function nativeAuditorHint(desc) {
  return isCli(desc.auditor) ? '' : ' (it prints the auditor brief; spawn the auditor, then rerun with --native-agent auditor=<its agent id>, or --native-done auditor once it replied "written")';
}

async function copyOnce(source, destination, step) {
  if (await exists(destination)) {
    if (!(await fs.readFile(source)).equals(await fs.readFile(destination))) throw new StepError(step, `${destination} already exists and differs from ${source}`);
    return;
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
}

async function stagedClaimIds(ai) {
  const ids = new Set();
  for (const f of await fs.readdir(ai)) {
    if (!/^[XY]-findings\.md$/.test(f)) continue;
    const text = parseFenceLines(await fs.readFile(path.join(ai, f), 'utf8')).lines.map((l) => (l.inFence ? '' : l.text)).join('\n');
    for (const m of text.matchAll(/^#{1,6}[ \t]+([XY]\d+)\b/gm)) ids.add(m[1]);
  }
  return ids;
}

// Verification files are staged whenever they exist (also the post-audit deep verify of a run that started without
// falsification); only a run that requested falsification requires one for every qualifying claim.
// gate: the missing-verifier check, run when the brief is built; a later call only stages files that arrived since.
async function stageVerification(desc, ai, args, report, { gate = true } = {}) {
  const p3 = path.join(desc.runDir, 'phase3');
  const files = (await fs.readdir(p3).catch(() => [])).filter((f) => /^verification-.+\.md$/.test(f));
  if (desc.flags.falsification !== true && files.length === 0) return 0;
  const breakdown = (await readResultAt(path.join(p3, 'falsification-breakdown.json')))?.falsificationBreakdown;
  const qualified = breakdown?.disputed ?? 0;
  // The claims that qualify, by anonymous ID: a file for some other claim does not cover them. A breakdown written
  // before disputed_ids existed has only the count.
  const have = new Set(files.map((f) => /^verification-([XY]\d+)\.md$/.exec(f)?.[1]).filter(Boolean));
  const missing = Array.isArray(breakdown?.disputed_ids) ? breakdown.disputed_ids.filter((id) => !have.has(id)) : null;
  if (gate && desc.flags.falsification === true && (missing ? missing.length > 0 : files.length < qualified)) {
    const gap = missing
      ? `falsification was requested and ${qualified} disputed HIGH/CRITICAL claim(s) qualify, but no verification file names ${missing.join(', ')}`
      : `falsification was requested and ${qualified} disputed HIGH/CRITICAL claim(s) qualify, but ${files.length} verification file(s) exist`;
    if (!args.acceptMissingVerifiers) throw new StepError('verifiers', `${gap}; run the missing verifier(s) and save their verification-<id>.md files in ${p3}, or rerun with --accept-missing-verifiers to go on and report the pass as incomplete`);
    report.lines.push(`falsification INCOMPLETE: ${gap}; the report must say so`);
  }
  const claims = await stagedClaimIds(ai);
  for (const f of files) {
    const id = /^verification-([XY]\d+)\.md$/.exec(f)?.[1];
    if (!id) throw new StepError('stage verification', `${f} is not named for an anonymous claim ID (verification-X<n>.md or verification-Y<n>.md); a real-ID name would leak seat identity to the auditor`);
    if (!claims.has(id)) throw new StepError('stage verification', `${f} names ${id}, which is not a claim in the staged findings`);
    await runScript('stage verification', 'blind-relabel.mjs', ['scan', '--in', path.join(p3, f), '--target-dir', desc.targetDir, '--tokens', tokens(desc), ...sourceFlags(desc), ...checklistFlags(desc),
      '--phase1-dir', path.join(desc.runDir, 'phase1'), '--forbid-seats', 'A,B', ...(skipsPhase2(desc) ? [] : ['--phase2-dir', path.join(desc.runDir, 'phase2')])]);
    // A verifier's file that names this run's folder would point the auditor at the real-ID files, as a packet would.
    const text = await fs.readFile(path.join(p3, f), 'utf8');
    const named = runDirNamedIn(text, desc.runDir, desc.targetDir);
    if (named) throw new StepError('stage verification', `${f} names the run folder (${named.leaked}); have its verifier cite a copy outside the run folder, then rerun`);
    if (refutesByInference(text)) throw new StepError('stage verification', `${f} says Verdict REFUTED with Basis INFERENCE, which translate refuses: a refutation needs a command and its output or the cited lines; have its verifier rerun the check or write INCONCLUSIVE, then rerun`);
  }
  for (const f of files) await copyOnce(path.join(p3, f), path.join(ai, f), 'stage verification');
  return files.length;
}

async function archiveFindings(p3) {
  let n = 1;
  while (await exists(path.join(p3, `findings.attempt-${n}.json`))) n += 1;
  const name = `findings.attempt-${n}.json`;
  await fs.rename(path.join(p3, 'findings.json'), path.join(p3, name));
  return name;
}

async function archiveAuditOutput(p3, file) {
  let n = 1;
  while (await exists(path.join(p3, `findings.audit.attempt-${n}.json`))) n += 1;
  const name = `findings.audit.attempt-${n}.json`;
  await fs.mkdir(p3, { recursive: true });
  await fs.rename(file, path.join(p3, name));
  return name;
}

async function dispatchAuditor(desc, args, report, briefPath, outputExists) {
  const auditor = desc.auditor;
  if (auditor.runtime !== 'claude' && auditor.runtime !== 'codex') throw new StepError('auditor dispatch', `a CLI auditor runs through claude-dispatch or codex-dispatch; runtime "${auditor.runtime}" is not supported`);
  const dispatcher = dispatcherFor(auditor);
  const dir = path.dirname(briefPath);
  const result = path.join(dir, 'result.json');
  const prior = await recheckGone(result, await readRecordAt(result));
  const again = `review-run audit --run-dir ${cmdPath(desc.runDir)} --finish`;
  rateLimitGate('the auditor', 'auditor', prior, args, again);
  if (!prior && await exists(result)) {
    throw Object.assign(new StepError('auditor dispatch', `the auditor's ${result} exists but cannot be read, so whether its CLI ran is unknown and it is not dispatched`),
      { next: `check ${result}; a worker may still be writing it (wait a minute, rerun ${again}); if it is damaged, move it aside (a rerun then dispatches the auditor, a new paid run), or report the review incomplete (rule 4: review-run manifest, then report)` });
  }
  if (!prior && outputExists) throw new StepError('auditor output', `the auditor output exists but there is no result.json at ${result}, so the CLI auditor's completion cannot be confirmed; remove the output file to dispatch the auditor again`);
  const ended = prior ? await endedBadlyNow(result, prior) : null;
  if (ended) rateLimitGate('the auditor', 'auditor', ended, args, again);
  const auditFile = path.join(auditInputDir(desc), 'findings.audit.json');
  const answerLooksComplete = (text) => {
    try {
      const doc = JSON.parse(text);
      return doc !== null && typeof doc === 'object' && !Array.isArray(doc) && Array.isArray(doc.findings)
        && doc.findings.every((f) => f !== null && typeof f === 'object' && !Array.isArray(f) && Object.keys(f).length > 0);
    } catch {
      return false;
    }
  };
  const gateStop = ended ? await redispatchGate('the auditor', dir, ended, desc, args, again, '', [[auditFile], answerLooksComplete]) : null;
  const redispatch = !prior || Boolean(ended);
  if (redispatch) {
    const blocked = blockedByChild('auditor dispatch', prior, `${again}${args.redispatch ? ' --redispatch' : ''}`, args.redispatch);
    const earlier = prior ? await checkTouched('auditor', result) : '';
    if (earlier) report.lines.push(`auditor: earlier attempt: ${earlier}`);
    if (blocked) throw blocked;
    if (gateStop) throw gateStop;
    await withDispatchLock(dir, 'the auditor', report, async () => sameAttempt(await readResultAt(result), ended ?? prior ?? null), async () => {
      await assertFingerprint(desc, { acceptDrift: args.acceptDrift, report, step: 'audit' });
      if (args.redispatch) noteDuplicateRisk(report, 'the auditor', ended, dir);
      const leftover = path.join(auditInputDir(desc), 'findings.audit.json');
      if (await exists(leftover)) report.lines.push(`auditor: the failed attempt's output is kept as ${await archiveAuditOutput(path.join(desc.runDir, 'phase3'), leftover)}`);
      const argv = auditor.runtime === 'claude'
        ? ['--brief', briefPath, '--cd', desc.targetDir, '--model', auditor.model, ...effortFlags(auditor), ...envFlags(auditor), '--out-dir', auditInputDir(desc),
          ...sourceFlags(desc), ...(auditor.worktreePath ? ['--worktree', auditor.worktreePath] : []), ...timeoutFlags(desc),
          ...(channelFor(auditor, desc.host) === 'final-message' ? ['--final-message-out', path.join(auditInputDir(desc), 'findings.audit.json')] : []), '--detach']
        : ['--brief', briefPath, '--cd', desc.targetDir, '--sandbox', 'read-only', '--model', auditor.model, ...effortFlags(auditor), ...envFlags(auditor), ...timeoutFlags(desc),
          '--final-message-out', path.join(auditInputDir(desc), 'findings.audit.json'), '--detach'];
      const how = await launchOnce(desc, { phase: 'audit', role: 'auditor', dir, briefFile: briefPath, step: 'auditor dispatch', dispatcher, argv });
      report.lines.push(how === 'attached' ? 'auditor: not dispatched again; the recorded launch is attached' : prior ? `auditor: previous attempt ended with status ${endedAs(ended ?? prior)}; dispatched again (the earlier result is kept as an attempt file)` : `auditor: dispatched (cli ${auditor.runtime})`);
    });
  }
  if (redispatch || prior.status === 'running') {
    let waited;
    try {
      waited = await runScript('auditor wait', dispatcher, ['--wait', result, '--max-wait', String(args.maxWait)], { allow: [0, 3] });
    } catch (err) {
      const failed = await readResultAt(result);
      await noteAnswerStop(desc, failed, 'auditor', 'audit', report);
      if (err instanceof StepError) throw new StepError(err.step, `${err.message}; ${await rerunText(dir, failed, 'the auditor')}`);
      throw err;
    }
    if (waited.status === 3) throw new StillRunning('the auditor is still running; rerun this command');
  }
  const note = await checkTouched('auditor', result, null, { skipAttemptCache: redispatch && Boolean(prior) });
  report.lines.push(`auditor: completed${note ? `; ${note}` : ''}`);
  await noteAnswerStop(desc, await readResultAt(result), 'auditor', 'audit', report);
}

// cleanup --abandon: the recorded snapshot worktrees, listed or (with yes) removed under the same ownership checks.
async function abandonedWorktrees(desc, yes) {
  const { worktrees, recorded } = await runWorktrees(desc);
  const probesCopies = SEATS.filter((r) => desc[`seat${r}`].probes === true && codexCliSeat(desc[`seat${r}`])).map((r) => comparablePath(copyPathOf(desc, r)));
  const lines = [];
  for (const wt of worktrees) {
    if (probesCopies.includes(comparablePath(wt)) || !(await exists(wt))) continue;
    const unmarked = [];
    const problem = await seatCopyProblem(desc, wt, recorded);
    if (problem !== null) unmarked.reasons = new Map([[wt, problem]]);
    if (problem !== null || !(await exists(`${wt}.snapshot-complete`))) lines.push(keptWorktreeLine(desc, wt, unmarked));
    else if (!yes) lines.push(`would remove worktree ${wt}`);
    else {
      await removeWorktreeList(desc, [wt], unmarked, recorded);
      lines.push(`removed worktree ${wt}`);
    }
  }
  return lines;
}

// Every worktree the run's actors or result files name; `recorded` holds those a result file in the run's own folders names.
async function runWorktrees(desc) {
  const results = new Set();
  const dispatched = new Set();
  const addResult = (file, own = true) => {
    results.add(path.resolve(file));
    if (own) dispatched.add(path.resolve(file));
  };
  for (const phase of ['phase1', 'phase2']) {
    for (const role of SEATS) {
      const dir = dispatchDir(desc, phase, role);
      if (!(await exists(dir))) continue;
      for (const f of await fs.readdir(dir)) if (/^result(\.attempt-\d+)?\.json$/.test(f)) addResult(path.join(dir, f));
    }
  }
  const auditDir = auditDispatchDir(desc);
  if (await exists(auditDir)) for (const f of await fs.readdir(auditDir)) if (/^result(\.attempt-\d+)?\.json$/.test(f)) addResult(path.join(auditDir, f));
  const phase3 = path.join(desc.runDir, 'phase3');
  if (await exists(phase3)) {
    for (const entry of await fs.readdir(phase3, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const f of await fs.readdir(path.join(phase3, entry.name))) if (/^result(\.attempt-\d+)?\.json$/.test(f)) addResult(path.join(phase3, entry.name, f));
    }
  }
  for (const verifier of desc.verifiers) {
    const dir = path.resolve(verifier.outputDir);
    if (!(await exists(dir))) continue;
    for (const f of await fs.readdir(dir)) if (/^result(\.attempt-\d+)?\.json$/.test(f)) addResult(path.join(dir, f));
  }
  const actors = [desc.seatA, desc.seatB, desc.auditor, ...desc.verifiers];
  for (const actor of actors) if (actor.resultPath) addResult(actor.resultPath, false);
  const worktrees = new Set(actors.map((a) => a.worktreePath).filter(Boolean));
  const recorded = new Set();
  for (const file of results) {
    try {
      const wt = (await readJson(file)).worktreePath;
      if (typeof wt === 'string' && wt) {
        worktrees.add(path.resolve(wt));
        if (dispatched.has(file)) recorded.add(comparablePath(wt));
      }
    } catch {
      // a missing or unreadable result lists no worktree
    }
  }
  return { worktrees, recorded };
}

// Returns false when the run's Codex profiles or deny ACLs were not all removed.
async function removeWorktrees(desc, report) {
  const { worktrees, recorded } = await runWorktrees(desc);
  // Only worktrees the dispatcher marked are removed: a result file can name any path, such as the user's own worktree.
  const unmarked = [];
  report.lines.push(`worktrees: removed ${await removeWorktreeList(desc, worktrees, unmarked, recorded)}`);
  for (const wt of unmarked) report.lines.push(keptWorktreeLine(desc, wt, unmarked));
  if (!(await profileRecord(desc))) return true;
  return removeProfiles({ runDir: desc.runDir, platform: platformName, icacls: icaclsImpl }).then(
    (r) => { report.lines.push(...r.lines); return r.failed !== true; },
    (err) => { report.lines.push(`warning: the Codex permission profile(s) of this run were not removed (${err.code ?? err.message})`); return false; },
  );
}

// The audit is published, but the step fails while a profile or deny ACL of this run is left behind.
function assertProfilesRemoved(desc, removed) {
  if (removed) return;
  throw Object.assign(new StepError('cleanup', 'a Codex permission profile or deny ACL of this run was not removed (see the lines above); the audit itself is done'),
    { next: `run: review-run cleanup --run-dir ${cmdPath(desc.runDir)} --yes, then review-run manifest and report` });
}

const keptWorktreeLine = (desc, wt, list = null) => `warning: worktree ${wt} ${list?.reasons?.has(wt) ? `is not this run's own seat copy (${list.reasons.get(wt)})` : 'has no dispatcher snapshot marker'}, so it was not removed; if it is not one of yours, remove it with git -C "${desc.targetDir}" worktree remove --force "${wt}"`;

// Counts only worktrees still on disk and removed now (a rerun reports 0); with `unmarked`, only .snapshot-complete ones are removed and the rest listed there.
// `recorded` (comparable paths) are the worktrees a result file in this run's own dispatch folders names; null skips that test.
async function removeWorktreeList(desc, worktrees, unmarked = null, recorded = null) {
  let removed = 0;
  for (const wt of worktrees) {
    const notOwn = unmarked && await exists(wt) ? await seatCopyProblem(desc, wt, recorded) : null;
    if (notOwn !== null) {
      unmarked.push(wt);
      (unmarked.reasons ??= new Map()).set(wt, notOwn);
      continue;
    }
    if (unmarked && !(await exists(`${wt}.snapshot-complete`))) {
      if (await exists(wt)) unmarked.push(wt);
      continue;
    }
    if (await exists(wt)) {
      const r = spawnSync('git', ['-C', desc.targetDir, 'worktree', 'remove', '--force', wt], { windowsHide: true, encoding: 'utf8' });
      if (r.status !== 0) throw new StepError('worktree cleanup', `git worktree remove ${wt} failed: ${tail(r.stderr)}`);
      removed++;
    }
    await fs.rm(`${wt}.snapshot-complete`, { force: true });
    await fs.rm(`${wt}.snapshot-building`, { force: true });
  }
  return removed;
}

async function auditFinish(desc, args, report) {
  const ai = auditInputDir(desc);
  if (await zeroClaimRun(ai)) {
    await finishZeroClaimRun(desc, report, args);
    return;
  }
  if (!(await exists(path.join(ai, 'task-packet.md')))) {
    throw new StepError('audit prepare', `the staged audit folder ${ai} is missing or incomplete: run review-run audit --prepare first (it needs the exchange finished); nothing was started`);
  }
  const p1 = path.join(desc.runDir, 'phase1');
  const p3 = path.join(desc.runDir, 'phase3');
  const task = path.join(ai, 'task-packet.md');
  // "full" for every new run; translate reads an older run by the depth it ran with.
  const depth = desc.flags.auditDepth;
  const cliAuditor = isCli(desc.auditor);
  const briefPath = cliAuditor ? path.join(auditDispatchDir(desc), 'auditor-brief.txt') : path.join(ai, 'auditor-brief.txt');
  const audited = path.join(ai, 'findings.audit.json');
  await checkVerifiers(desc, report);
  // Only a brief that existed before this call can have an auditor that finished: a fresh brief always prints the spawn line.
  const briefWasThere = await exists(briefPath);
  if (!briefWasThere) {
    await assertFingerprint(desc, { acceptDrift: args.acceptDrift, report, step: 'audit' });
    const staged = await stageVerification(desc, ai, args, report);
    await fs.mkdir(path.dirname(briefPath), { recursive: true });
    await runScript('auditor brief', 'build-brief.mjs', ['--mode', 'auditor', '--packet', task, '--audit-dir', ai, '--target-dir', desc.targetDir, '--run-dir', desc.runDir, '--out', briefPath,
      ...(channelFor(desc.auditor, desc.host) === 'file' ? ['--output-path', audited] : []), '--channel', channelFor(desc.auditor, desc.host), ...sourceFlags(desc), ...rulesFlags(desc), ...timeLimitFlags(desc, desc.auditor)]);
    report.lines.push(`auditor brief: built (every claim is re-checked${staged > 0 ? `, ${staged} verification file(s) staged` : ''})`);
  } else if (await exists(path.join(desc.runDir, 'phase3', 'findings.json'))) {
    // A deep verify after the finished audit: its verification files are scanned and staged for the resumed auditor. Only a
    // native auditor can be resumed (phase-3 file); a CLI auditor's run takes a new run with falsification.
    // Only files new to the auditor's folder count; the step stops on them, so translate never reads the unchanged answer.
    const before = new Set(await fs.readdir(ai).catch(() => []));
    await stageVerification(desc, ai, args, report, { gate: false });
    const fresh = (await fs.readdir(ai).catch(() => [])).filter((f) => /^verification-.+\.md$/.test(f) && !before.has(f));
    // Staged files stay pending until a resumed native auditor rewrites its answer, so a plain rerun stops again.
    const pendingFile = path.join(p3, 'staged-after-audit.json');
    const taken = path.join(p3, 'findings.audit.json');
    const answered = !cliAuditor && (await exists(taken)) && (await exists(audited)) && !(await fs.readFile(taken)).equals(await fs.readFile(audited));
    const earlier = answered ? [] : (await readResultAt(pendingFile))?.files;
    // A file moved out of phase3 is not read by translate, so it no longer holds the step.
    const inP3 = new Set(await fs.readdir(p3).catch(() => []));
    const pending = [...new Set([...(Array.isArray(earlier) ? earlier : []), ...fresh])].filter((f) => typeof f === 'string' && inP3.has(f));
    if (pending.length === 0) await fs.rm(pendingFile, { force: true });
    else await fs.writeFile(pendingFile, `${JSON.stringify({ files: pending })}\n`);
    if (pending.length > 0 && cliAuditor) throw new StepError('stage verification', `${pending.join(', ')} staged after the audit, but a CLI auditor cannot be resumed to read them: run the review again with falsification (review-config seats --falsification) for these claims, or move them out of phase3 to go on without them`);
    if (pending.length > 0) throw new StillRunning(`${pending.join(', ')} staged for the auditor: resume the same auditor to add verifications[] and update final_state for those findings, then rerun with --native-done auditor once it replied`);
  } else {
    // Verifiers run between audit --prepare and --finish: a file that arrived after the brief was built is not in the
    // auditor's inputs and the audit cannot cite it, so the step stops on it instead of dropping it.
    const staged = new Set(await fs.readdir(ai).catch(() => []));
    const late = (await fs.readdir(p3).catch(() => [])).filter((f) => /^verification-.+\.md$/.test(f) && !staged.has(f));
    if (late.length > 0) throw new StepError('stage verification', `${late.join(', ')} arrived after the auditor brief was built, so the auditor cannot cite it; run verifiers between audit --prepare and --finish, or move the file out of phase3 to go on without it`);
    // translate publishes the phase3 copy: one that changed after it was staged would publish evidence the auditor never read.
    for (const f of [...staged].filter((n) => /^verification-.+\.md$/.test(n))) {
      const now = await fs.readFile(path.join(p3, f)).catch(() => null);
      if (now !== null && !now.equals(await fs.readFile(path.join(ai, f)))) throw new StepError('stage verification', `${f} changed after it was staged for the auditor, which read the earlier copy; put the staged copy back in phase3, or run the review again with the new verification`);
    }
  }
  if (cliAuditor) {
    await dispatchAuditor(desc, args, report, briefPath, await exists(audited));
    await sweepLate(desc, { phases: [], sidecarsOnly: true });
    if (!(await exists(audited))) {
      const result = path.join(path.dirname(briefPath), 'result.json');
      throw new StepError('auditor output', `the CLI auditor completed but did not write ${audited}; either save the finalMessage from ${result} as that file with a script, or remove ${result} so the next run dispatches the auditor again`);
    }
  } else if (!(await exists(audited))) {
    // With the auditor's agent id the sequencer waits for the agent itself instead of printing the spawn line again.
    if (args.nativeAgents.auditor) {
      if (!(await agentFinished(args.nativeAgents.auditor, 'auditor', args.maxWait))) throw new StillRunning("the auditor's agent is still working (its transcript has no final reply yet)");
      if (!(await fileAppears(audited, fileGraceS()))) {
        throw new StepError('auditor output', `the auditor's agent finished but ${audited} does not exist (waited ${fileGraceS()} s for the write); return it to the agent to write the file (never write it yourself)`);
      }
    } else if (args.nativeDone.includes('auditor') && briefWasThere) {
      if (!(await fileAppears(audited, fileGraceS()))) {
        throw new StepError('auditor output', `--native-done auditor says its agent finished, but ${audited} does not exist (waited ${fileGraceS()} s for the write); return it to the agent to write the file (never write it yourself), or drop --native-done auditor if it is still working`);
      }
    } else {
      const prompt = await writePrompt(desc, 'auditor', 'auditor', briefPath, audited);
      report.lines.push(`auditor: native; spawn it with brief ${briefPath}; it writes ${audited}; prompt to give it: ${prompt}`);
      report.next = `spawn the auditor, then rerun: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish --native-agent auditor=<its agent id> (or --native-done auditor once it replied "written")`;
      return;
    }
  }
  // A native auditor's file is new to this step when no copy was taken yet or it differs from that copy (a resumed auditor
  // after a finished audit): only then must its agent be shown finished.
  const takenCopy = path.join(p3, 'findings.audit.json');
  const freshAuditorFile = !(await exists(takenCopy)) || !(await fs.readFile(takenCopy)).equals(await fs.readFile(audited));
  if (!cliAuditor && !args.nativeDone.includes('auditor') && args.nativeAgents.auditor && freshAuditorFile) {
    if (!(await agentFinished(args.nativeAgents.auditor, 'auditor', args.maxWait))) throw new StillRunning("the auditor's agent is still working (its transcript has no final reply yet)");
    await checkFinalReply('auditor output', await agentTranscript(args.nativeAgents.auditor, 'auditor'), audited, report);
    report.lines.push('auditor: transcript shows the agent finished');
  } else if (!cliAuditor && !args.nativeDone.includes('auditor') && freshAuditorFile) {
    throw new StillRunning(`the native auditor's file ${audited} ${(await exists(takenCopy)) ? 'changed since the audit finished (a resumed auditor)' : 'exists'} but a file alone cannot show the agent finished; once it replied "written", rerun this command with --native-done auditor`);
  }
  await assertFingerprint(desc, { acceptDrift: args.acceptDrift, report, step: 'audit' });
  await checkVerifiers(desc);
  const audit = path.join(p3, 'findings.audit.json');
  const translated = await exists(path.join(p3, 'findings.json'));
  if (await exists(audit) && !(await fs.readFile(audit)).equals(await fs.readFile(audited))) {
    // After a finished audit a changed auditor file is the resumed auditor's (the post-audit deep verify): the earlier
    // output and findings are kept and the findings built again; before it, the changed file replaces a refused one.
    report.lines.push(`the ${translated ? 'earlier' : 'refused'} auditor output is kept as ${await archiveAuditOutput(p3, audit)}`);
    if (translated) report.lines.push(`the earlier findings are kept as ${await archiveFindings(p3)}`);
  }
  await copyOnce(audited, audit, 'copy auditor output');
  const findings = path.join(p3, 'findings.json');
  try {
    await runScript('translate', 'blind-relabel.mjs', ['translate', '--in', audit, '--out', findings, '--mapping', mappingFile(desc), '--phase1-dir', p1,
      ...(desc.flags.falsification === true || (await fs.readdir(p3).catch(() => [])).some((f) => /^verification-.+\.md$/.test(f)) ? ['--verification-dir', p3] : []), '--audit-depth', depth, ...checklistFlags(desc),
      ...((await finishedRecord(path.join(desc.runDir, 'phase2', 'exchange-result.json'))) ? ['--exchange-ran'] : [])]);
  } catch (err) {
    if (!(err instanceof StepError)) throw err;
    // A crash or an unreadable run file is not the auditor's to fix: the step fails as before.
    if (/unexpected failure|could not read|cannot read|ENOENT|EACCES|EPERM|--mapping|--phase1-dir|--verification-dir/i.test(err.message)) throw err;
    // A refused auditor file goes back to the auditor (never edited by hand). Both copies are moved aside, so a rerun waits for
    // the rewritten file instead of refusing the same one again.
    const kept = await archiveAuditOutput(p3, audit);
    await archiveAuditOutput(path.dirname(audited), audited);
    // A CLI auditor's result.json is moved aside too, so the rerun dispatches it again with no file removed by hand.
    const cliResult = path.join(path.dirname(briefPath), 'result.json');
    // Its stderr logs move with it, as a dispatcher retry moves them.
    if (cliAuditor) await preserveEarlierResult(cliResult);
    const fix = path.join(p3, 'prompt-auditor-fix.txt');
    const reason = stripCtl(err.lastLine || err.message).replace(/^blind-relabel\.mjs exited \d+: /, '').replace(/^blind-relabel: /, '');
    // translate checks the ids after mapping them to seat letters; the auditor only ever sees the blind X/Y labels.
    const labels = (await readResultAt(mappingFile(desc))) ?? {};
    const toLabel = (whole, seat, rest) => (typeof labels[seat] === 'string' ? `${labels[seat]}${rest}` : whole);
    const blindReason = reason.replace(/\b([AB])(\d+)\b/g, toLabel).replace(/\b([AB])(-findings\.md|-rebuttals-raw\.md)\b/g, toLabel);
    // A seat letter that still shows (a file name, "seat A") would tell the auditor which seat a label is: the orchestrator handles it.
    if (/\b[AB]-[a-z-]+\.md\b|\b[Ss]eat [AB]\b/.test(blindReason)) throw new StepError('auditor output', `the auditor's file was refused (kept as ${kept}) for a reason that names a seat, so it is not sent back to the auditor: ${reason}`);
    await fs.writeFile(fix, `Your audit file ${audited} was refused: ${blindReason}. Read the Output section of your brief ${briefPath} again, correct the file to that schema and rewrite it in one write. Do not edit any other file. Reply with only the word written.${String.fromCharCode(10)}`, 'utf8');
    const failed = new StepError('auditor output', `the auditor's file was refused (kept as ${kept}): ${reason}`);
    failed.next = cliAuditor
      ? `rerun: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish (it dispatches the auditor again, a new paid run; the refused attempt is kept)`
      : `send the auditor agent the message in ${fix} (never edit its file yourself), then rerun: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish --native-agent auditor=<its agent id>`;
    throw failed;
  }
  // The auditor's file passed: an earlier refusal's fix message is done with.
  await fs.rm(path.join(p3, 'prompt-auditor-fix.txt'), { force: true });
  await runScript('scorecard', 'blind-relabel.mjs', ['scorecard', '--in', findings, '--out', path.join(p3, 'scorecard.md'), '--phase1-dir', p1]);
  await runScript('clear-cache', 'blind-relabel.mjs', ['clear-cache']);
  report.lines.push('translate, scorecard, clear-cache: done');
  await recordLedger(desc, report);
  assertProfilesRemoved(desc, await removeWorktrees(desc, report));
  report.next = `run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)}`;
}

// ---- Preflight: sealed pass-1 lists and the two-call auditor ----

const pfDir = (desc) => path.join(desc.runDir, 'preflight');
const pfAuditResult = (desc) => path.join(pfDir(desc), 'audit-result.json');
const pfStage = (desc, n) => path.join(auditInputDir(desc), `stage${n}`);

// The pass-1 text as the seat wrote it: the pre-exchange copy when the exchange ran.
async function passOneText(desc, role) {
  const original = path.join(desc.runDir, 'phase1', 'original', `${role}-findings.md`);
  return fs.readFile((await exists(original)) ? original : canonicalPath(desc, 'phase1', role), 'utf8');
}

async function pfWrite(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

// The step ids of the staged plan's Steps table; null when the plan is free text (no inventory to reconcile against).
async function planStepIds(desc) {
  const ctx = preflightContext(desc);
  const dir = path.join(ctx.seatDirs.A, 'plan');
  const ids = [];
  let structured = false;
  for (const name of (await fs.readdir(dir).catch(() => [])).sort()) {
    if (!/\.md$/i.test(name)) continue;
    const checked = checkPlan(await fs.readFile(path.join(dir, name), 'utf8'), { kind: ctx.planType === 'implementation' ? 'implementation' : 'change' });
    if (checked.structured) { structured = true; ids.push(...checked.steps.map((s) => s.id)); }
  }
  return structured ? ids : null;
}

// The policy obligation ids that apply to this run's plan type and effects.
async function policyObligationIds(desc) {
  const ctx = preflightContext(desc);
  const staged = path.join(ctx.seatDirs.A, 'policy', 'preflight-policy.json');
  const policy = loadPolicy((await exists(staged)) ? staged : undefined);
  return obligationsFor({ planType: ctx.planType, effects: await runEffects(desc.runDir, { policy }) }, policy).map((o) => o.id);
}

// The rules appended to a Preflight seat's brief, with the policy obligation ids its "## Obligation states" section must cover.
async function seatBriefRules(desc) {
  if (preflightContext(desc) === null) return SEAT_FORMAT_RULES;
  const ids = await policyObligationIds(desc);
  return `${SEAT_FORMAT_RULES}\nPolicy obligation ids for this run (one "## Obligation states" line for each, with exactly these ids, not your own O-ids): ${ids.join(', ')}.`;
}

// What the auditor's stage 2 file must cover: the policy obligations, every sealed pass-1 claim (as its blind id), every gap, every stage 1 item.
async function pfExpected(desc, mapping, stage1Text) {
  const claims = [];
  const gaps = [];
  for (const role of SEATS) {
    const label = mapping[role] ?? role;
    claims.push(...((await readResultAt(path.join(pfDir(desc), `seal-${role}.json`)))?.claimIds ?? []).map((id) => `${label}${id.slice(1)}`));
    for (const g of (await readResultAt(path.join(pfDir(desc), `reconciliation-${role}.json`)))?.gaps ?? []) gaps.push(`${label}-${g.id}`);
  }
  return expectedInventory({ obligations: await policyObligationIds(desc), claims, gaps, stage1: stage1Items(stage1Text) });
}

// Each seat's pass-1 text, read once and checked against its seal; any difference is INCOMPLETE. The returned text is what gets staged.
async function pfSealedTexts(desc, report, calls = []) {
  const texts = {};
  for (const role of SEATS) {
    const seal = await readResultAt(path.join(pfDir(desc), `seal-${role}.json`));
    if (!seal) await pfFail(desc, report, [`seat ${role}'s obligation list was never sealed (phase1 --wait seals it)`], calls);
    texts[role] = await passOneText(desc, role);
    const same = verifySeal(texts[role], seal);
    if (!same.ok) await pfFail(desc, report, [`seat ${role}: ${same.reason}`], calls);
  }
  return texts;
}

// Each seat's pass-1 file is sealed at the end of Phase 1, before the exchange: the "## Obligations" block, the claim ids and the claims text; a later change is INCOMPLETE.
async function sealPass1(desc, report) {
  const failures = [];
  const done = [];
  const gaps = [];
  const planSteps = await planStepIds(desc);
  const policyIds = await policyObligationIds(desc);
  for (const role of SEATS) {
    const text = await passOneText(desc, role);
    const sealed = sealObligations(text);
    if (!sealed.ok) { failures.push(`seat ${role}: ${sealed.problems[0]}`); continue; }
    for (const p of checkProposedStates(text, { ids: policyIds })) failures.push(`seat ${role}: ${p}`);
    const file = path.join(pfDir(desc), `seal-${role}.json`);
    const earlier = await readResultAt(file);
    if (earlier) {
      const same = verifySeal(text, earlier);
      if (!same.ok) failures.push(`seat ${role}: ${same.reason}`);
    } else {
      await pfWrite(file, { role, sha256: sealed.sha256, bytes: sealed.bytes, count: sealed.obligations.length, ids: sealed.obligations.map((o) => o.id), claimsSha256: sealed.claimsSha256, claimIds: sealed.claimIds, at: new Date().toISOString() });
    }
    const rec = reconcile(text, sealed.obligations, { planSteps });
    await pfWrite(path.join(pfDir(desc), `reconciliation-${role}.json`), { role, ok: rec.ok, problems: rec.problems, gaps: rec.gaps, explained: rec.explained });
    for (const p of rec.problems) failures.push(`seat ${role}: ${p}`);
    gaps.push(rec.gaps.length);
    done.push(`${role} ${sealed.obligations.length} (${sealed.sha256.slice(0, 8)})`);
  }
  if (failures.length > 0) {
    throw Object.assign(new StepError('sealed obligations', `INCOMPLETE: ${failures.join('; ').slice(0, 400)}`), { next: `the seat's pass must be written again in the Preflight format (review-run switch-seat, or a new run); the sealed lists in ${pfDir(desc)} are not changed` });
  }
  report.lines.push(`sealed obligations: ${done.join(', ')}; unexplained reconciliation gaps: A ${gaps[0]}, B ${gaps[1]}`);
}

// A redaction round before the exchange (the blinding scan hit a vendor name in a sealed source quote) rewrites the pass-1 file; the seal is
// taken again over the redacted text, only when the obligation ids and claim ids are unchanged and the text holds a redaction placeholder.
async function resealRedacted(desc, report) {
  const planSteps = await planStepIds(desc);
  for (const role of SEATS) {
    const file = path.join(pfDir(desc), `seal-${role}.json`);
    const seal = await readResultAt(file);
    const text = await passOneText(desc, role);
    if (!seal || verifySeal(text, seal).ok || !/\[redacted\b/i.test(text)) continue;
    const now = sealObligations(text);
    if (!now.ok || JSON.stringify(now.obligations.map((o) => o.id)) !== JSON.stringify(seal.ids) || JSON.stringify(now.claimIds) !== JSON.stringify(seal.claimIds)) continue;
    await pfWrite(file, { ...seal, sha256: now.sha256, bytes: now.bytes, claimsSha256: now.claimsSha256, resealedFrom: seal.sha256, resealedAt: new Date().toISOString() });
    const rec = reconcile(text, now.obligations, { planSteps });
    await pfWrite(path.join(pfDir(desc), `reconciliation-${role}.json`), { role, ok: rec.ok, problems: rec.problems, gaps: rec.gaps, explained: rec.explained });
    report.lines.push(`sealed obligations: seat ${role} sealed again over its redacted text (${now.sha256.slice(0, 8)}); ids and claims unchanged`);
  }
}

async function pfFail(desc, report, failures, calls = []) {
  await pfWrite(pfAuditResult(desc), buildAuditResult({ protocolFailures: failures, calls }));
  throw Object.assign(new StepError('INCOMPLETE', failures.join('; ').slice(0, 500)), { next: `the review is INCOMPLETE (${pfAuditResult(desc)}); start a new Preflight run once the cause is fixed` });
}

const pfChannel = (desc) => channelFor(desc.auditor, desc.host);
const pfPayloadsFile = (desc) => path.join(pfDir(desc), 'payloads.json');

// An auditor payload as it will be sent: secret-screened, then digested and recorded; a hit or a later change is INCOMPLETE.
async function pfFreeze(desc, report, name, dir, calls = []) {
  const screen = await screenFolder(dir);
  if (!screenClean(screen)) await pfFail(desc, report, [`the secret screen stopped the ${name} payload: ${formatScreen(screen).split('\n')[0]}`], calls);
  const frozen = await digestFolder(dir);
  await pfWrite(pfPayloadsFile(desc), { ...((await readResultAt(pfPayloadsFile(desc))) ?? {}), [name]: { digest: frozen.digest, files: frozen.files.length, at: new Date().toISOString() } });
}

async function pfVerifyPayload(desc, report, name, dir, calls = []) {
  const recorded = (await readResultAt(pfPayloadsFile(desc)))?.[name];
  const now = await digestFolder(dir).then((d) => d.digest, () => null);
  if (!recorded || now !== recorded.digest) await pfFail(desc, report, [`the ${name} payload ${recorded ? 'changed after it was screened' : 'was never screened'}: not sent`], calls);
}

async function pfAuditPrepare(desc, args, report) {
  const exchange = path.join(desc.runDir, 'phase2', 'exchange-result.json');
  if (!(await finishedRecord(exchange))) {
    throw Object.assign(new StepError('audit-prep', 'the exchange has not finished: a Preflight audit needs both seats\' rebuttals first'), { next: `run: review-run phase2 --run-dir ${cmdPath(desc.runDir)} --start, then --wait, then audit --prepare` });
  }
  const unfinished = (await readResultAt(exchange))?.incomplete;
  if (Array.isArray(unfinished) && unfinished.length > 0) await pfFail(desc, report, [`the exchange is incomplete (seat ${unfinished.join(', ')} gave no rebuttals): INCOMPLETE`]);
  if (!isCli(desc.auditor)) {
    await pfFail(desc, report, ['the auditor route cannot make two separate calls (a native auditor is one session): INCOMPLETE']);
  }
  const ctx = preflightContext(desc);
  for (const role of SEATS) {
    const seal = await readResultAt(path.join(pfDir(desc), `seal-${role}.json`));
    if (!seal) await pfFail(desc, report, [`seat ${role}'s obligation list was never sealed (phase1 --wait seals it)`]);
    const same = verifySeal(await passOneText(desc, role), seal);
    if (!same.ok) await pfFail(desc, report, [`seat ${role}: ${same.reason}`]);
  }
  const mapping = mappingFile(desc);
  await fs.mkdir(path.dirname(mapping), { recursive: true });
  if (!(await exists(mapping))) await runScript('flip', 'blind-relabel.mjs', ['flip', '--out', mapping]);
  const inputs = path.join(pfStage(desc, 1), 'inputs');
  if (await exists(path.join(auditDispatchDir(desc), 'stage1', 'result.json'))) {
    await pfVerifyPayload(desc, report, 'stage1', inputs);
    report.lines.push('auditor stage 1 was already dispatched: its folder is verified against the digest recorded before the call, not staged again');
    report.next = `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish`;
    return;
  }
  await stageSources({ fromDir: ctx.seatDirs.A, dest: inputs });
  const hits = await leakScan(inputs);
  if (hits.length > 0) await pfFail(desc, report, [`leak scan hit before dispatch: ${leakLines(hits)}`]);
  await pfFreeze(desc, report, 'stage1', inputs);
  const found = { blocks: [], malformed: [] };
  for (const role of SEATS) {
    const raw = path.join(desc.runDir, 'phase2', `${role}-rebuttals-raw.md`);
    if (!(await exists(raw))) continue;
    const got = extractNewEvidence(await fs.readFile(raw, 'utf8'), { peer: role === 'A' ? 'B' : 'A' });
    found.blocks.push(...got.blocks);
    found.malformed.push(...got.malformed);
  }
  await pfWrite(path.join(pfDir(desc), 'new-evidence.json'), found);
  report.lines.push(`auditor stage 1 folder staged (${(await walkNames(inputs)).length} files, leak scan clean); new-evidence blocks: ${found.blocks.length}${found.malformed.length > 0 ? `, ${found.malformed.length} malformed (not passed on)` : ''}`);
  report.next = `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish`;
}

async function walkNames(dir, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await walkNames(dir, rel));
    else out.push(rel);
  }
  return out;
}

// One auditor call: its own folder, its own brief, no resumed session; the record names the result file and session.
async function pfAuditorCall(desc, args, { stage, cwd, outDir, outFile, brief, resultDir }) {
  const auditor = desc.auditor;
  const unsafe = screenProblem(brief, `the stage ${stage} auditor brief`);
  if (unsafe !== null) await pfFail(desc, { lines: [] }, [`${unsafe}; not sent`]);
  await fs.mkdir(resultDir, { recursive: true });
  await fs.mkdir(outDir, { recursive: true });
  const briefPath = path.join(resultDir, 'brief.txt');
  await fs.writeFile(briefPath, `${brief}\n`, 'utf8');
  const result = path.join(resultDir, 'result.json');
  const dispatcher = dispatcherFor(auditor);
  const startedAt = new Date().toISOString();
  // The same outcome, usage-limit and --redispatch gates as the normal auditor.
  const again = `review-run audit --run-dir ${cmdPath(desc.runDir)} --finish`;
  const who = `auditor stage ${stage}`;
  const prior = await recheckGone(result, await readRecordAt(result));
  rateLimitGate(who, 'auditor', prior, args, again);
  if (!prior && await exists(result)) throw Object.assign(new StepError(who, `${result} exists but cannot be read, so whether its CLI ran is unknown and it is not dispatched`), { next: `check ${result}; if it is damaged, move it aside and rerun ${again} (a new paid run), or report the review incomplete (rule 4)` });
  const ended = prior ? await endedBadlyNow(result, prior) : null;
  if (ended) rateLimitGate(who, 'auditor', ended, args, again);
  const gate = ended ? await redispatchGate(who, resultDir, ended, desc, args, again, '', [[outFile], () => false]) : null;
  if (!prior || ended) {
    const blocked = blockedByChild(who, prior, `${again}${args.redispatch ? ' --redispatch' : ''}`, args.redispatch);
    if (blocked) throw blocked;
    if (gate) throw gate;
    if (args.redispatch) noteDuplicateRisk(activeReport, who, ended, resultDir);
    if (ended && await exists(outFile)) await renameRetry(outFile, `${outFile}.failed-${Date.now()}`);
    const argv = auditor.runtime === 'claude'
      ? ['--brief', briefPath, '--cd', cwd, '--model', auditor.model, ...effortFlags(auditor), ...envFlags(auditor), '--out-dir', outDir, '--evidence-only', '--seat-file', path.basename(outFile), ...timeoutFlags(desc),
        ...(channelFor(auditor, desc.host) === 'final-message' ? ['--final-message-out', outFile] : []), '--detach']
      : ['--brief', briefPath, '--cd', cwd, '--sandbox', 'read-only', '--model', auditor.model, ...effortFlags(auditor), ...envFlags(auditor), ...timeoutFlags(desc), '--final-message-out', outFile, '--detach'];
    await launchOnce(desc, { phase: `audit-stage-${stage}`, role: 'auditor', dir: resultDir, briefFile: briefPath, step: `auditor stage ${stage}`, dispatcher, argv });
  }
  const waited = await runScript('auditor wait', dispatcher, ['--wait', result, '--max-wait', String(args.maxWait)], { allow: [0, 3] });
  if (waited.status === 3) throw new StillRunning('the auditor is still running; rerun this command');
  const rec = await readResultAt(result);
  if (rec?.status !== 'completed') throw new StepError(`auditor stage ${stage}`, `the auditor call ended with status ${rec?.status ?? 'unknown'} (${result})`);
  const clash = await auditorCallProblem(desc, stage, rec.modelResolved ?? null);
  if (clash !== null) await pfFail(desc, { lines: [] }, [`auditor stage ${stage}: ${clash}; no further paid call was made`]);
  return { stage, resultPath: result, sessionId: rec.sessionId ?? null, threadId: rec.threadId ?? null, model: rec.modelResolved ?? null, startedAt: rec.startedAt ?? startedAt, finishedAt: rec.finishedAt ?? new Date().toISOString() };
}

// Publishes the one verified run record (preflight/result.json) and puts its headline into the step's lines.
async function pfPublish(desc, args, report) {
  const drift = await auditorDrift(desc);
  if (drift !== null) throw Object.assign(new StepError('result', `INCOMPLETE: ${drift}`), { next: 'nothing was published; start a new Preflight run' });
  try {
    const { record } = await finalizeRun(desc.runDir, { desc, plansDirPath: args.plansDir });
    const shown = await currentHeadline(record, { plansDirPath: args.plansDir });
    report.lines.push(`headline: ${shown.text}`, `verified result: ${path.join(pfDir(desc), 'result.json')}`);
    const open = record.questions.filter((q) => q.answered !== true);
    if (open.length > 0) report.lines.push(`open questions (answer with preflight.mjs answer --run-dir ${cmdPath(desc.runDir)} --question <id> --reason <text> --evidence <text>): ${open.map((q) => q.id).join(', ')}`);
    return record;
  } catch (err) {
    if (!(err instanceof ResultError)) throw err;
    throw Object.assign(new StepError('result', err.message), { next: `nothing was published; fix what is reported, then rerun: review-run audit --run-dir ${cmdPath(desc.runDir)} --finish` });
  }
}

// The audit finish ends with a headline: a finished audit and an INCOMPLETE stop both publish the verified record.
// An INCOMPLETE stop is published as a verified INCOMPLETE record, so manifest and report work without a second step.
async function pfPublishIncomplete(desc, args, report) {
  try {
    await pfPublish(desc, args, report);
    return true;
  } catch (e) {
    report.lines.push(`result not published: ${e.message}`);
    return false;
  }
}

async function pfAuditPrepareThenPublish(desc, args, report) {
  try {
    await pfAuditPrepare(desc, args, report);
  } catch (err) {
    if (err instanceof StepError && err.step === 'INCOMPLETE' && (await exists(pfAuditResult(desc))) && (await pfPublishIncomplete(desc, args, report))) {
      err.next = `the review is INCOMPLETE (${pfAuditResult(desc)}); run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)} for the INCOMPLETE report; start a new Preflight run once the cause is fixed`;
    }
    throw err;
  }
}

async function pfAuditFinish(desc, args, report) {
  const stopped = await readResultAt(pfAuditResult(desc));
  if (stopped && stopped.complete !== true && Array.isArray(stopped.protocolFailures) && stopped.protocolFailures.length > 0 && !(await exists(path.join(pfStage(desc, 1), 'inputs')))) {
    report.lines.push(`the audit stopped INCOMPLETE before any auditor call: ${stopped.protocolFailures.join('; ').slice(0, 300)}`);
    await pfPublish(desc, args, report);
    report.next = `run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)}; start a new Preflight run once the cause is fixed`;
    return;
  }
  try {
    await pfAuditFinishRun(desc, args, report);
  } catch (err) {
    if (err instanceof StepError && err.step === 'INCOMPLETE' && (await exists(pfAuditResult(desc)))) await pfPublish(desc, args, report).catch((e) => report.lines.push(`result not published: ${e.message}`));
    throw err;
  }
  const record = await pfPublish(desc, args, report);
  report.next = `run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)}${record.headline === 'READY FOR APPROVAL' ? '' : '; then fix what the reasons list and run preflight.mjs recheck'}`;
}

async function pfBuildStage2(desc, report, { ctx, inputs2, mapping, stage1File, calls }) {
  const texts = await pfSealedTexts(desc, report, calls);
  await stageSources({ fromDir: ctx.seatDirs.A, dest: inputs2 });
  await fs.mkdir(path.join(inputs2, 'stage1'), { recursive: true });
  await fs.copyFile(stage1File, path.join(inputs2, 'stage1', 'stage1.md'));
  await fs.mkdir(path.join(inputs2, 'claims'), { recursive: true });
  const gapLines = [];
  for (const role of SEATS) {
    await fs.writeFile(path.join(inputs2, 'claims', `${mapping[role] ?? role}-pass1.md`), anonymize(texts[role], mapping), 'utf8');
    const rec = await readResultAt(path.join(pfDir(desc), `reconciliation-${role}.json`));
    for (const g of rec?.gaps ?? []) gapLines.push(`- ${mapping[role] ?? role}-${g.id}: ${anonymize(g.summary, mapping)}`);
  }
  await fs.writeFile(path.join(inputs2, 'gaps.md'), `# Unexplained reconciliation gaps\n\n${gapLines.length > 0 ? gapLines.join('\n') : 'None.'}\n`, 'utf8');
  const evidence = (await readResultAt(path.join(pfDir(desc), 'new-evidence.json'))) ?? { blocks: [] };
  await fs.writeFile(path.join(inputs2, 'new-evidence.md'), renderNewEvidence(evidence.blocks, mapping), 'utf8');
  // A recheck keeps the earlier findings beside the packet; only stage 2 receives them.
  const earlierFindings = await fs.readFile(path.join(pfDir(desc), 'earlier-findings.md'), 'utf8').catch(() => null);
  if (earlierFindings !== null) await fs.writeFile(path.join(inputs2, 'earlier-findings.md'), anonymize(earlierFindings, mapping), 'utf8');
  // An effect removal counts only when the auditor was shown it: it is staged here, so it is sealed with the stage 2 payload.
  const removals = (await readResultAt(path.join(pfDir(desc), 'effects-input.json')))?.removals;
  if (Array.isArray(removals) && removals.length > 0) await fs.writeFile(path.join(inputs2, 'effect-removals.json'), `${JSON.stringify(removals.map(stagedRemoval), null, 2)}\n`, 'utf8');
  const hits = await leakScan(inputs2, { extraTokens: [desc.seatA.model, desc.seatB.model], rawClaimIdFiles: ['claims/', 'gaps.md', 'new-evidence.md', 'earlier-findings.md'] });
  if (hits.length > 0) await pfFail(desc, report, [`leak scan hit before dispatch: ${leakLines(hits)}`], calls);
  await pfFreeze(desc, report, 'stage2', inputs2, calls);
}

async function pfAuditFinishRun(desc, args, report) {
  const existing = await readResultAt(pfAuditResult(desc));
  if (existing?.complete === true) {
    report.lines.push(`auditor already finished (${pfAuditResult(desc)})`);
    return;
  }
  const ctx = preflightContext(desc);
  const inputs1 = path.join(pfStage(desc, 1), 'inputs');
  if (!(await exists(inputs1))) throw Object.assign(new StepError('auditor stage 1', 'the stage 1 folder was not staged'), { next: `run: review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare` });
  const callsFile = path.join(pfDir(desc), 'auditor-calls.json');
  const calls = (await readResultAt(callsFile)) ?? [];
  const stage1File = path.join(pfStage(desc, 1), 'out', 'stage1.md');
  const sealFile = path.join(pfDir(desc), 'auditor-stage1.json');
  let seal = await readResultAt(sealFile);
  await pfSealedTexts(desc, report, calls);
  await pfVerifyPayload(desc, report, 'stage1', inputs1, calls);
  if (!seal) {
    const call = await pfAuditorCall(desc, args, { stage: 1, cwd: inputs1, outDir: path.dirname(stage1File), outFile: stage1File, brief: stage1Brief({ outFile: stage1File, channel: pfChannel(desc) }), resultDir: path.join(auditDispatchDir(desc), 'stage1') });
    const text = await fs.readFile(stage1File, 'utf8').catch(() => '');
    const problems = text === '' ? ['stage 1 wrote no output'] : checkStage1(text);
    if (problems.length > 0) await pfFail(desc, report, problems, [...calls, call]);
    seal = { ...sealText(text), at: new Date().toISOString() };
    calls.push(call);
    await pfWrite(sealFile, seal);
    await pfWrite(callsFile, calls);
  } else if (sealText(await fs.readFile(stage1File, 'utf8').catch(() => '')).sha256 !== seal.sha256) {
    await pfFail(desc, report, ['the stage 1 output changed after it was sealed'], calls);
  }
  const mapping = (await readResultAt(mappingFile(desc))) ?? {};
  const inputs2 = path.join(pfStage(desc, 2), 'inputs');
  // A stage 2 call that was made keeps the folder it received: it is verified against the recorded digest, never rebuilt or frozen again.
  if (!(await exists(path.join(auditDispatchDir(desc), 'stage2', 'result.json')))) await pfBuildStage2(desc, report, { ctx, inputs2, mapping, stage1File, calls });
  const out2 = path.join(pfStage(desc, 2), 'out');
  const stage2File = path.join(out2, 'stage2.json');
  const stage1Text = await fs.readFile(stage1File, 'utf8').catch(() => '');
  if (sealText(stage1Text).sha256 !== seal.sha256) await pfFail(desc, report, ['the stage 1 output changed after it was sealed'], calls);
  const expected = await pfExpected(desc, mapping, stage1Text);
  let doc = null;
  let problems = [];
  for (let i = calls.length - 1; i >= 0; i--) if (calls[i].stage === 2) calls.splice(i, 1);
  for (let attempt = 0; attempt < 2; attempt++) {
    // The repair writes its own file, so the first answer is never overwritten.
    const answer = attempt === 0 ? stage2File : path.join(out2, 'stage2-repair.json');
    await pfVerifyPayload(desc, report, 'stage2', inputs2, calls);
    const call = await pfAuditorCall(desc, args, { stage: 2, cwd: inputs2, outDir: out2, outFile: answer, brief: stage2Brief({ channel: pfChannel(desc), outFile: answer, stage1Sha256: seal.sha256, repairProblems: problems, expected }), resultDir: path.join(auditDispatchDir(desc), attempt === 0 ? 'stage2' : 'stage2-repair') });
    calls.push(call);
    await pfWrite(callsFile, calls);
    try {
      doc = JSON.parse((await fs.readFile(answer, 'utf8')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
    } catch (err) {
      doc = null;
      problems = [`the stage 2 file is not readable JSON: ${err.message}`];
    }
    if (doc !== null) {
      try {
        problems = validateStage2(doc, { stage1Sha256: seal.sha256, expected });
      } catch (err) {
        problems = [`the stage 2 file could not be checked: ${err.message}`];
      }
    }
    if (problems.length === 0) break;
  }
  const failures = problems.length > 0 ? [`stage 2 output malformed after one repair: ${problems.slice(0, 3).join('; ')}`] : checkTwoCalls(calls, { stage1Sha256: seal.sha256, doc });
  const gaps = [];
  for (const role of SEATS) gaps.push(...((await readResultAt(path.join(pfDir(desc), `reconciliation-${role}.json`)))?.gaps ?? []).map((g) => ({ ...g, seat: mapping[role] ?? role })));
  const seals = {};
  for (const role of SEATS) seals[mapping[role] ?? role] = await readResultAt(path.join(pfDir(desc), `seal-${role}.json`));
  // Malformed stage 2 output still keeps its FAILED states and defect findings: a failed check is never lost to a format error.
  const kept = problems.length > 0 ? salvageStage2(doc) : doc;
  const result = { ...buildAuditResult({ stage1: { ...seal, file: stage1File }, doc: kept, calls, protocolFailures: failures, gaps, expected, seals }), ...(problems.length === 0 && doc?.raisedEffects !== undefined ? { raisedEffects: doc.raisedEffects } : {}) };
  await pfWrite(pfAuditResult(desc), result);
  const plan = candidatePlan(result);
  await pfWrite(path.join(pfDir(desc), 'candidates.json'), { candidates: result.candidates, material: plan.material.map((c) => c.id), verifierCap: plan.cap, note: 'a verifier call is paid and runs only when the operator approves it' });
  report.lines.push(`auditor stage 1 sealed (${seal.sha256.slice(0, 8)}); stage 2 set ${result.obligationStates.length} obligation state(s) and ${result.findings.length} finding(s)${failures.length > 0 ? `; INCOMPLETE: ${failures[0]}` : ''}`);
  report.lines.push(`candidates: ${result.candidates.length}, material and open: ${plan.cap}${plan.cap > 0 ? ` (confirming them costs at most ${plan.cap} verifier call(s), only if you approve; none was started)` : ''}`);
  report.lines.push(`machine-readable result: ${pfAuditResult(desc)}`);
  if (failures.length > 0) throw Object.assign(new StepError('INCOMPLETE', failures.join('; ').slice(0, 500)), { next: `the review is INCOMPLETE (${pfAuditResult(desc)}); start a new Preflight run once the cause is fixed` });
  report.next = `run: review-run manifest --run-dir ${cmdPath(desc.runDir)}, then review-run report --run-dir ${cmdPath(desc.runDir)}`;
}

const PREFLIGHT_AUDIT = { prepare: pfAuditPrepareThenPublish, finish: pfAuditFinish };

const HANDLERS = {
  phase1: { start: phase1Start, wait: phase1Wait },
  phase2: { start: phase2Start, wait: phase2Wait },
  audit: { prepare: auditPrepare, finish: auditFinish },
};

// The scripts keep every time in UTC; --local adds the current time on this machine's clock with UTC beside it.
export function clockLine(now = new Date()) {
  const local = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const utc = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
  return `time: ${local} (${utc} UTC)`;
}

export function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown time';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

// One line per seat for a "still running" exit: how long it has run and, from its own logs, whether it is healthy.
// ", no output for 12m00s" when a running seat's log or transcript has not changed for 2 minutes or more, else "".
// Only a Codex CLI seat writes a live log, of its stderr alone (its JSON events go to stdout), so its text says "no stderr".
// A Claude CLI seat gets no idle text.
// With no file yet, idle time counts from sinceMs (the seat's start) when given.
export async function quietFor(file, nowMs, sinceMs = null, what = 'output') {
  const idle = nowMs - ((await fs.stat(file).catch(() => null))?.mtimeMs ?? (Number.isFinite(sinceMs) ? sinceMs : nowMs));
  return idle >= 120000 ? `, no ${what} for ${formatElapsed(idle)}` : '';
}

export async function seatStatusLines(desc, phase, nativeAgents = {}, nowMs = Date.now()) {
  const lines = [];
  for (const role of SEATS) {
    const actor = desc[`seat${role}`];
    if (isCli(actor)) {
      let record = await readResult(desc, phase, role);
      // Same rule as --wait (workerGone): a gone or reused worker pid, or no pid after the start window.
      const vanished = (r) => workerGone(r);
      let gone = vanished(record);
      if (gone) {
        record = (await readResult(desc, phase, role)) ?? record;
        gone = vanished(record);
      }
      if (!record) {
        lines.push(`seat ${role}: ${actor.runtime} cli, ${(await exists(resultFile(desc, phase, role))) ? 'result.json exists but cannot be read (held, not dispatched)' : 'no status record yet'}`);
      } else if (gone && recordedChildMayRun(record)) {
        const second = await failedAttempts(dispatchDir(desc, phase, role)) >= 1;
        const unknown = dispatchOutcome(record) === 'unknown';
        lines.push(`seat ${role}: ${actor.runtime} worker gone, CLI still running (pid ${record.childPid}); ${phase} --wait stops it and ${unknown ? 'then stops the seat (unknown outcome: it may have been charged; --redispatch starts it again, possible duplicate charge)' : second ? 'stops the seat (its second failure; --redispatch starts it again)' : 'dispatches the seat again'}`);
      } else if (gone && dispatchOutcome(record) === 'unknown') {
        lines.push(`seat ${role}: ${actor.runtime} unknown outcome: its worker${record.workerPid ? ` (pid ${record.workerPid})` : ''} is gone without a final result and its CLI may have run and been charged; ${phase} --wait stops; --redispatch starts it again (possible duplicate charge)`);
      } else if (gone) {
        const second = await failedAttempts(dispatchDir(desc, phase, role)) >= 1;
        lines.push(`seat ${role}: ${actor.runtime} stopped: its worker${record.workerPid ? ` (pid ${record.workerPid})` : ''} is gone without a final result; ${phase} --wait ${second ? 'stops (its second failure; --redispatch starts it again)' : 'dispatches it again'}`);
      } else if (record.status === 'running') {
        const liveFile = path.join(dispatchDir(desc, phase, role), 'result.stderr.live.log');
        const live = await fs.readFile(liveFile, 'utf8').catch(() => '');
        const failures = execFailureCount(live);
        lines.push(`seat ${role}: ${actor.runtime} running ${formatElapsed(nowMs - Date.parse(record.startedAt))}${failures > 0 ? `, ${failures} exec_command failure(s) so far` : ''}${actor.runtime === 'codex' ? await quietFor(liveFile, nowMs, Date.parse(record.startedAt), 'stderr') : ''}`);
      } else {
        const unknown = record.status !== 'completed' && (record.status !== 'rate-limited' || rateLimitedStarted(record)) && dispatchOutcome(record) === 'unknown';
        lines.push(`seat ${role}: ${actor.runtime} ${record.status}${Number.isFinite(record.durationMs) ? ` in ${formatElapsed(record.durationMs)}` : ''}${unknown ? `; unknown outcome: its CLI may have been charged, --redispatch${record.status === 'rate-limited' ? ` (with --limit-passed ${role} before its reset time)` : ''} starts it again (possible duplicate charge)` : ''}`);
      }
    } else if (nativeAgents[role]) {
      const file = await agentTranscript(nativeAgents[role], role).catch(() => null);
      const stats = file ? await agentStats(file) : null;
      if (!stats) {
        lines.push(`seat ${role}: native agent, transcript not readable yet`);
      } else {
        const state = { done: 'finished', aborted: 'turn aborted' }[await agentState(file)] ?? 'working';
        lines.push(`seat ${role}: native agent ${state}${stats.startedAtMs ? ` ${formatElapsed(nowMs - stats.startedAtMs)}` : ''}, ${stats.calls} tool call(s)${state === 'working' ? await quietFor(file, nowMs) : ''}`);
      }
    } else {
      lines.push(`seat ${role}: native; pass --native-agent ${role}=<agent id> to see its progress`);
    }
  }
  return lines;
}

// One line for a run folder: the step it has reached, and during a phase each seat's progress (runs nothing).
// The first brief's time is the latest safe start of an orchestrator usage window (auto@<start>/<end>): a later start drops work.
async function runStatus(dir, plansDirPath) {
  const line = await runStatusLine(dir, plansDirPath);
  const first = await firstBriefTime(path.resolve(dir));
  return first === null ? line : `${line} (first brief ${new Date(first).toISOString()})`;
}

// The status line of a CLI auditor whose attempt ended without a result and may have been charged, else null.
async function auditorUnknownLine(desc) {
  let record = null;
  for (const dir of [auditDispatchDir(desc), auditInputDir(desc)]) {
    record = await readRecordAt(path.join(dir, 'result.json'));
    if (record) break;
  }
  if (!record || record.status === 'completed' || (record.status === 'rate-limited' && !rateLimitedStarted(record))) return null;
  if (record.status === 'running' && !workerGone(record)) return null;
  if (dispatchOutcome(record) !== 'unknown') return null;
  return `audit: auditor ${desc.auditor.runtime} unknown outcome: its ${record.status === 'running' ? `worker${record.workerPid ? ` (pid ${record.workerPid})` : ''} is gone without a final result` : `attempt ended with status ${record.status}`} and its CLI may have run and been charged; audit --finish stops; --redispatch starts it again (possible duplicate charge)`;
}

async function runStatusLine(dir, plansDirPath) {
  const preflight = await preflightStatusLine(dir, plansDirPath === undefined ? {} : { plansDirPath });
  if (preflight !== null) return preflight;
  let desc;
  try {
    desc = await readRunDescriptor(dir);
  } catch (err) {
    // The message repeats the run folder already printed in front of it; the cause (ENOENT, not valid JSON) is what is new.
    return `run.json not readable (${err.message.split(path.join(path.resolve(dir), 'run.json')).join('run.json').slice(0, 160)})`;
  }
  const unfinished = await pendingSwitch(desc);
  if (unfinished) return `the switch of seat ${unfinished.role} to ${unfinished.to?.model} did not finish; next: ${switchCommand(desc, unfinished)}`;
  const refused = await readResultAt(refusedFile(desc));
  const refusedLine =refused && typeof refused === 'object' ? `INCOMPLETE: seat ${Object.keys(refused).join(' and ')}'s findings file was refused again after its one rewrite (${refusedFile(desc)})` : null;
  const findingsFile = path.join(desc.runDir, 'phase3', 'findings.json');
  if (await finishedRecord(path.join(desc.runDir, 'manifest.json'))) {
    const manifest = await readResultAt(path.join(desc.runDir, 'manifest.json'));
    const status = manifest?.status;
    // A manifest from a failed chain hides the audit that finished after it: its findings hash differs, or it has none and
    // is not complete (a completed manifest built without --findings is trusted).
    const recorded = manifest?.hashes?.findings_json;
    if (await finishedRecord(findingsFile) && (recorded ? recorded !== await hashFile(findingsFile, 'phase3/findings.json') : status !== 'completed')) return 'audit finished after manifest.json was built; next: review-run manifest (rebuilds it), then review-run report';
    // A re-audit after the manifest moved findings.json aside: until audit --finish passes again the run is not finished.
    const reAudit = (await fs.readdir(path.join(desc.runDir, 'phase3')).catch(() => [])).some((f) => /^findings\.attempt-\d+\.json$/.test(f));
    if (!(await finishedRecord(findingsFile)) && (reAudit || await exists(path.join(desc.runDir, 'phase3', 'prompt-auditor-fix.txt')))) {
      return `audit: the auditor is working or its output waits for audit --finish (${reAudit ? 'a re-audit after manifest.json was built' : "the auditor's file was refused after manifest.json was built"})`;
    }
    if (refusedLine) return `${refusedLine}; manifest.json is written (review-run report prints the report)`;
    const lost = Array.isArray(manifest?.unknown_outcomes) && manifest.unknown_outcomes.length > 0 ? `; ${manifest.unknown_outcomes.length} attempt(s) had an UNKNOWN OUTCOME and may have been charged (listed in manifest.json)` : '';
    return status === 'completed' ? `finished: manifest.json is written${lost} (review-run report prints the report)` : `finished INCOMPLETE: manifest.json status is "${status}"${lost} (review-run report prints why)`;
  }
  if (await finishedRecord(path.join(desc.runDir, 'phase3', 'findings.json'))) return 'audit finished; next: review-run manifest, then review-run report';
  const agents = (await readResultAt(path.join(desc.runDir, 'native-agents.json'))) ?? {};
  if (await exists(path.join(auditInputDir(desc), 'auditor-brief.txt')) || await exists(path.join(auditDispatchDir(desc), 'auditor-brief.txt'))) {
    const unknown = isCli(desc.auditor) ? await auditorUnknownLine(desc) : null;
    if (unknown) return unknown;
    return `audit: the auditor is working or its output waits for audit --finish${isCli(desc.auditor) || typeof agents.auditor === 'string' ? '' : ' (pass --native-agent auditor=<id> to wait on the native auditor)'}`;
  }
  if ((await fs.readdir(auditInputDir(desc)).catch(() => [])).length > 0) return 'audit prepared; next: audit --finish';
  if (refusedLine) return refusedLine;
  if (await finishedRecord(path.join(desc.runDir, 'phase2', 'exchange-result.json'))) return 'exchange finished; next: audit --prepare';
  for (const phase of ['phase2', 'phase1']) {
    const marks = phase === 'phase2' ? SEATS.flatMap((role) => briefOf(desc, role)) : SEATS.flatMap((role) => [path.join(desc.runDir, 'phase1', `brief-${role}.txt`), path.join(desc.runDir, 'phase1', role)]);
    const started = (await Promise.all(marks.map(exists))).some(Boolean);
    if (!started) continue;
    if (phase === 'phase1' && (await finishedRecord(phase1DoneFile(desc)))) return `phase1 finished; next: ${(await readResultAt(phase1DoneFile(desc))).next ?? `review-run phase2 --run-dir ${cmdPath(desc.runDir)} --start`}`;
    return `${phase}: ${(await seatStatusLines(desc, phase, agents)).join('; ')}`;
  }
  return 'not started; next: phase1 --start';
}

// The wait stops at the first unfinished seat; name the other seats that are not finished either.
export function otherPendingSeats(message, statusLines) {
  const named = /seat ([AB])/.exec(message)?.[1];
  const pending = statusLines
    .map((l) => /^seat ([AB]): (.*)$/.exec(l))
    .filter((m) => m && m[1] !== named && /running|stopped|working|no status record|not readable|pass --native-agent/.test(m[2]))
    .map((m) => m[1]);
  return pending.length > 0 ? ` (seat ${pending.join(', ')} is not finished either)` : '';
}

export function print(report, out) {
  if (report.clock) report.lines = [clockLine(), ...report.lines];
  // Over the cap the last line stays (it is the FAILED line when a step failed), and warning and failure lines are kept
  // before routine progress lines; the kept lines stay in their order.
  let lines = report.lines;
  if (lines.length > MAX_LINES) {
    const body = lines.slice(0, -1).map((text, i) => ({ text, i, warns: /warning|WARNING|FAILED|INCOMPLETE|refused/.test(text) }));
    const warns = body.filter((l) => l.warns);
    if (warns.length > MAX_LINES - 2) {
      // More warnings than room: the first ones stay whole and the rest share one line, each cut to its start, so none
      // is dropped; the line also counts the progress lines left out.
      const rest = warns.slice(MAX_LINES - 2).map((l) => (l.text.length > 120 ? `${l.text.slice(0, 117)}...` : l.text)).join(' | ');
      const routine = body.length - warns.length;
      lines = [...warns.slice(0, MAX_LINES - 2).map((l) => l.text), `${warns.length - (MAX_LINES - 2)} more warning(s): ${rest}${routine > 0 ? `; ${routine} more line(s) omitted` : ''}`, lines.at(-1)];
    } else {
      const keep = new Set([...warns, ...body.filter((l) => !l.warns)].slice(0, MAX_LINES - 2).map((l) => l.i));
      lines = [...body.filter((l) => keep.has(l.i)).map((l) => l.text), `... ${body.length - keep.size} more line(s) omitted`, lines.at(-1)];
    }
  }
  out.write(stripCtl(`${lines.join('\n')}${lines.length > 0 ? '\n' : ''}next: ${report.next}\n`));
}

const NO_REASON_OK = ['fixed', 'pre-existing'];
const FINDING_LINE_RE = /^\s*[-*|]?\s*\**(F\d+(?:\s*,\s*F\d+)*)\**\s*[:|\-–—]\s*(.+?)[\s|]*$/;
const isTable = (line) => line.trim().startsWith('|');
// A "|" in the status would split the cell, so it is written as "/".
const tableCells = (line) => line.replace(/\r$/, '').trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
// An existing row keeps its other cells and gets a new status (second cell); a new row has as many cells as the header.
function tableRow(id, status, cr, existing = null, header = null) {
  const cells = existing !== null ? tableCells(existing) : [id, '', ...Array(Math.max((header === null ? 2 : tableCells(header).length) - 2, 0)).fill('')];
  cells[1] = status.replace(/\|/g, '/');
  return `| ${cells.join(' | ')} |${cr}`;
}
// The first line of the table the line at index i belongs to.
function tableHeader(lines, i) {
  let top = i;
  while (top > 0 && isTable(lines[top - 1])) top--;
  return lines[top];
}

// Writes the author's outcomes into <run-dir>/phase3/report-notes.md ("## Finding status"); every other line stays as it was.
async function recordOutcomes(runDir, specs) {
  const findingsFile = path.join(path.resolve(runDir), 'phase3', 'findings.json');
  let doc;
  try {
    doc = await readJson(findingsFile);
  } catch (err) {
    return { code: 1, lines: [`FAILED outcome: cannot read ${findingsFile}: ${err.message}`, 'next: run the audit first (the findings come from phase3/findings.json)'] };
  }
  const known = new Set((Array.isArray(doc) ? doc : doc?.findings ?? []).map((f) => f?.id));
  const unknown = specs.filter((s) => !known.has(s.id)).map((s) => s.id);
  if (unknown.length > 0) return { code: 1, lines: [`FAILED outcome: not in ${findingsFile}: ${unknown.join(', ')}`, 'next: use the ids of phase3/findings.json; nothing was written'] };
  const notesFile = path.join(path.resolve(runDir), 'phase3', 'report-notes.md');
  let text = '';
  try {
    text = await fs.readFile(notesFile, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // A leading BOM would hide the first heading from the match below; it is kept when the file is written back.
  const bom = text.charCodeAt(0) === 0xfeff ? String.fromCharCode(0xfeff) : '';
  if (bom) text = text.slice(1);
  const crlf = text.includes('\r\n');
  const cr = crlf ? '\r' : '';
  // Every line keeps its own line ending; the file's last line gets one so appended lines start on a new line.
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  else if (lines.length > 0) lines[lines.length - 1] += cr;
  // Line ranges of every "## Finding status" section, any heading case: the report and recheck parsers merge them all.
  const statusSections = () => {
    const found = [];
    let open = null;
    lines.forEach((l, i) => {
      const h = /^##\s+(.+?)\s*$/.exec(l);
      if (h === null) return;
      if (open !== null) open.end = i;
      open = h[1].toLowerCase() === 'finding status' ? { start: i, end: lines.length } : null;
      if (open !== null) found.push(open);
    });
    return found;
  };
  if (statusSections().length === 0) {
    if (lines.length > 0) lines.push(cr);
    lines.push(`## Finding status${cr}`);
  }
  const report = [];
  for (const s of specs) {
    const sections = statusSections();
    const status = s.reason ? `${s.word}: ${s.reason}` : s.word;
    const gone = [];
    let old = null;
    let placed = false;
    for (const sec of sections) {
      for (let i = sec.start + 1; i < sec.end; i++) {
        const m = FINDING_LINE_RE.exec(lines[i].replace(/\r$/, ''));
        if (m === null) continue;
        const ids = m[1].split(',').map((x) => x.trim());
        if (!ids.includes(s.id)) continue;
        // The parsers keep the last line that names the id.
        old = lines[i].trim().startsWith('|') ? m[2].split('|')[0].trim() : m[2];
        if (ids.length > 1) lines[i] = lines[i].replace(m[1], ids.filter((x) => x !== s.id).join(', '));
        else if (sec === sections[0] && !placed) {
          lines[i] = isTable(lines[i]) ? tableRow(s.id, status, cr, lines[i]) :`- ${s.id}: ${status}${cr}`;
          placed = true;
        } else gone.push(i);
      }
    }
    if (!placed) {
      let at = sections[0].end;
      while (at - 1 > sections[0].start && (gone.includes(at - 1) || lines[at - 1].trim() === '')) at--;
      // A section whose last line is a table row takes the new id as a table row.
      lines.splice(at, 0, at - 1 > sections[0].start && isTable(lines[at - 1]) ? tableRow(s.id, status, cr, null, tableHeader(lines, at - 1)) :`- ${s.id}: ${status}${cr}`);
      for (let k = 0; k < gone.length; k++) if (gone[k] >= at) gone[k]++;
    }
    for (const i of gone.sort((a, b) => b - a)) lines.splice(i, 1);
    report.push(old === null ? `${s.id}: set ${status}` : `${s.id}: ${old} -> ${status}`);
  }
  await fs.writeFile(notesFile, `${bom}${lines.join('\n')}\n`, 'utf8');
  return { code: 0, lines: [...report, 'next: the report and review-run recheck read these; review-run rules-suggest uses them'] };
}

const SEVERITY_RANK = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
const REVIEW_MD_LIMIT = 8192;
const oneLine = (s, n = 240) => stripCtl(String(s ?? '').replace(/\s+/g, ' ').trim()).slice(0, n);

// Run folders under root, up to 3 levels deep, that hold run.json and phase3/findings.json.
async function findRunFolders(root, errOut = process.stderr) {
  const found = [];
  const walk = async (dir, depth) => {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') errOut.write(`review-run: skipping ${dir}: ${err.message}\n`);
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.endsWith('-target-copy') || e.name.endsWith('-audit-input')) continue;
      const sub = path.join(dir, e.name);
      const isRun = await fs.access(path.join(sub, 'run.json')).then(() => fs.access(path.join(sub, 'phase3', 'findings.json'))).then(() => true, () => false);
      if (isRun) found.push(sub);
      else if (depth < 3) await walk(sub, depth + 1);
    }
  };
  await walk(root, 1);
  return found.sort();
}

function gitTop(dir) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  return r.status === 0 && r.stdout.trim() !== '' ? path.resolve(r.stdout.trim()) : null;
}

// The REVIEW.md the review reads for a repository: the git top level's, or the folder's own for a plain folder.
const reviewMdFile = (repo) => path.join(gitTop(repo) ?? path.resolve(repo), 'REVIEW.md');

const sha256Of = (buf) => createHash('sha256').update(buf).digest('hex');

// What ready check counts against its limit for a file: the text without a BOM, with LF line ends.
function ruleBytes(buf) {
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return Buffer.byteLength(text.replace(/\r\n/g, '\n'));
}

// Every REVIEW.md a worktree-mode review of the repository would read, each with its size, and their total.
async function reviewMdRead(repo) {
  try {
    const rules = await readReviewRules([repo], 'worktree');
    const files = [];
    for (const f of rules?.record.files.filter((x) => x.used) ?? []) {
      const file = path.join(f.dir, f.path);
      files.push({ path: file, bytes: ruleBytes(await fs.readFile(file)) });
    }
    return { files, total: files.reduce((n, f) => n + f.bytes, 0), error: null };
  } catch (err) {
    return { files: [], total: null, error: err.message };
  }
}

async function reviewMdStatus(repo) {
  const top = gitTop(repo);
  const file = reviewMdFile(repo);
  // A link or non-file reads as none; an error other than a missing file is still reported.
  const info = await fs.lstat(file).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  const raw = info?.isFile() ? await fs.readFile(file) : null;
  const tracked = top === null ? null : spawnSync('git', ['ls-files', '--error-unmatch', 'REVIEW.md'], { cwd: top, encoding: 'utf8', windowsHide: true }).status === 0;
  let approved = null;
  let approvedError = null;
  if (raw !== null) {
    try {
      const want = comparablePath(file);
      const entry = (await readApprovedRules(approvedRulesFile(process.env))).find((e) => comparablePath(e.path) === want && e.sha256 === sha256Of(raw));
      approved = entry ? { at: entry.at ?? null } : null;
    } catch (err) {
      approved = null;
      approvedError = err.message;
    }
  }
  return { path: file, bytes: raw === null ? null : ruleBytes(raw), limit: REVIEW_MD_LIMIT, tracked, approved, approvedError, read: await reviewMdRead(repo) };
}

// Read-only: the confirmed findings of past reviews of one repository, for drafting REVIEW.md "Always check" lines.
async function suggestRules(args, errOut) {
  const root = path.resolve(args.runsRoot);
  const repo = path.resolve(args.repo);
  const minRank = SEVERITY_RANK[args.minSeverity];
  const rows = [];
  let runs = 0;
  let nonCode = 0;
  for (const dir of await findRunFolders(root, errOut)) {
    const rel = path.relative(root, dir).split(path.sep).join('/');
    let desc;
    let doc;
    try {
      desc = await readJson(path.join(dir, 'run.json'));
    } catch (err) {
      errOut.write(`review-run: skipping ${rel}: run.json does not parse (${err.message})\n`);
      continue;
    }
    const dirs = [desc?.targetDir, ...(Array.isArray(desc?.extraRepos) ? desc.extraRepos.map((r) => r?.dir) : [])].filter((d) => typeof d === 'string' && d !== '');
    // A run started with --cd on a subfolder records that subfolder.
    if (!dirs.some((d) => isInsidePath(path.resolve(d), repo))) continue;
    let packet = '';
    try {
      packet = await fs.readFile(path.join(dir, 'task-packet.md'), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!isCodeProfile(packetProfile(packet))) {
      nonCode++;
      continue;
    }
    try {
      doc = await readJson(path.join(dir, 'phase3', 'findings.json'));
    } catch (err) {
      errOut.write(`review-run: skipping ${rel}: findings.json does not parse (${err.message})\n`);
      continue;
    }
    runs++;
    let notes = '';
    try {
      notes = await fs.readFile(path.join(dir, 'phase3', 'report-notes.md'), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const outcomes = notesOutcomes(notes);
    for (const f of Array.isArray(doc) ? doc : doc?.findings ?? []) {
      const word = outcomes.get(f?.id)?.word;
      const severity = finalSeverity(f ?? {});
      if ((SEVERITY_RANK[severity] ?? 0) < minRank) continue;
      if (word === 'wrong' || word === 'intentional' || word === 'not-worth-it') continue;
      // A finding marked pre-existing is still a real bug, so it stays when the reviewers settled on it.
      const label = word === 'fixed' ? 'author-confirmed'
        : word === undefined && f.final_state === 'settled-agree' ? 'review-confirmed'
          : word === 'pre-existing' && f.final_state === 'settled-agree' ? 'review-confirmed (pre-existing)' : null;
      if (label) rows.push({ run: rel, id: stripCtl(f.id), severity, label, summary: oneLine(f.summary || f.title), same_shape: Array.isArray(f.same_shape) ? f.same_shape.filter((s) => seatLines([s], true) !== '').map((s) => oneLine(s)) : oneLine(f.same_shape) });
    }
  }
  rows.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || (a.run < b.run ? -1 : a.run > b.run ? 1 : 0) || a.id.localeCompare(b.id, 'en', { numeric: true }));
  const reviewMd = await reviewMdStatus(repo);
  if (args.json) return JSON.stringify({ runs, nonCodeRunsSkipped: nonCode, repo, findings: rows.map((r) => ({ ...r, same_shape: Array.isArray(r.same_shape) ? r.same_shape : r.same_shape || null })), reviewMd }, null, 2) + String.fromCharCode(10);
  const author = rows.filter((r) => r.label === 'author-confirmed').length;
  const skipped = nonCode > 0 ? `, ${nonCode} non-code runs skipped` : '';
  const lines = [`${runs} runs of ${repo}, ${rows.length} confirmed findings (${author} author-confirmed, ${rows.length - author} review-confirmed)${skipped}`];
  for (const r of rows) {
    lines.push(`${r.run} ${r.id} ${r.severity} ${r.label}`, `  summary: ${r.summary}`);
    const shape = Array.isArray(r.same_shape) ? r.same_shape.join(' | ') : r.same_shape;
    if (shape) lines.push(`  same shape: ${shape}`);
  }
  lines.push(`REVIEW.md: ${reviewMd.path}`, `  size: ${reviewMd.bytes === null ? 'none' : `${reviewMd.bytes} bytes`} (limit ${reviewMd.limit} bytes)`, `  git: ${reviewMd.tracked === null ? 'not a git repository' : reviewMd.tracked ? 'tracked' : 'not tracked'}`,
    `  approved: ${reviewMd.approved ? `yes (${reviewMd.approved.at ?? 'time unknown'})` : reviewMd.approvedError ? `unknown (${reviewMd.approvedError})` : 'no'}`);
  const read = reviewMd.read;
  if (read.error) lines.push(`  read: ${read.error}`);
  else if (read.files.length > 0) lines.push(`  read: ${read.total} of ${reviewMd.limit} bytes (${read.files.map((f) => `${f.path} ${f.bytes}`).join(', ')})`);
  lines.push('next: group findings that share one bug class across 2 or more runs into at most 3 REVIEW.md lines; show them to the user before editing REVIEW.md');
  return `${lines.join(String.fromCharCode(10))}${String.fromCharCode(10)}`;
}

const RULES_NEXT = 'next: the next review of this repository reads this REVIEW.md; commit it on the default branch when the team should share it';

const sectionStart = (lines, fenced, section) => lines.findIndex((l, i) => {
  const h = /^##\s+(.+?)\s*$/.exec(l);
  return !fenced[i] && h !== null && h[1].toLowerCase() === section.toLowerCase();
});

const sectionEnd = (lines, fenced, start, heading) => {
  const i = lines.findIndex((l, j) => j > start && !fenced[j] && heading.test(l));
  return i === -1 ? lines.length : i;
};

// The file's text with the lines added at the end of the section's own text, before its first sub-heading (or in a new section), every other byte kept.
function addRuleLines(raw, section, add) {
  const bom = raw !== null && raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(0, 3) : Buffer.alloc(0);
  const text = raw === null ? '' : raw.subarray(bom.length).toString('utf8');
  if (raw === null) return Buffer.from(`# Review instructions\n\n## ${section}\n\n${add.map((l) => `- ${l}\n`).join('')}`, 'utf8');
  const cr = text.includes('\r\n') ? '\r' : '';
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  else if (lines.length > 0) lines[lines.length - 1] += cr;
  const bullets = add.map((l) => `- ${l}${cr}`);
  const fenced = parseFenceLines(text).lines.map((l) => l.inFence);
  const start = sectionStart(lines, fenced, section);
  if (start === -1) {
    const blank = lines.length > 0 && lines[lines.length - 1].trim() !== '';
    lines.push(...(blank ? [cr] : []), `## ${section}${cr}`, cr, ...bullets);
  } else {
    let end = sectionEnd(lines, fenced, start, /^#{1,6}\s/);
    while (end - 1 > start && lines[end - 1].trim() === '') end--;
    lines.splice(end, 0, ...bullets);
  }
  return Buffer.concat([bom, Buffer.from(`${lines.join('\n')}\n`, 'utf8')]);
}

// True when the tracked REVIEW.md equals (git-normalised) the merge-base copy with origin/HEAD; with no merge-base it is false (approve with --approve-existing), because an approval outlives the missing origin.
// The branch's own commits are not trusted, so a branch cannot approve the rules it wrote.
function equalsReadyBase(repo) {
  const top = gitTop(repo);
  if (top === null) return false;
  const git = (args) => spawnSync('git', args, { cwd: top, encoding: 'utf8', windowsHide: true });
  const spec = ':(top)REVIEW.md';
  if (git(['ls-files', '--error-unmatch', '--', spec]).status !== 0) return false;
  const mb = git(['merge-base', 'HEAD', 'refs/remotes/origin/HEAD']);
  if (mb.status !== 0 || mb.stdout.trim() === '') return false;
  const base = mb.stdout.trim();
  if (git(['cat-file', '-e', `${base}:REVIEW.md`]).status !== 0) return false;
  return git(['diff', '--quiet', base, '--', spec]).status === 0;
}

// Creates or extends the repository's REVIEW.md with the lines the user approved, and records the file's hash as approved.
async function writeRules(args) {
  const fail = (message, next = 'next: fix that and run rules-write again; nothing was written') => ({ code: 1, lines: [`FAILED rules-write: ${message}`, next] });
  const repo = path.resolve(args.repo);
  if (!(await fs.stat(repo).then((s) => s.isDirectory(), () => false))) return fail(`${repo} is not a folder`);
  const file = reviewMdFile(repo);
  const info = await fs.lstat(file).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (info !== null && !info.isFile()) return fail('REVIEW.md is a link or not a regular file; rules-write only edits a plain REVIEW.md');
  const raw = await fs.readFile(file).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (args.approveExisting && raw === null) return fail(`${file} does not exist; nothing to approve`);
  const limit = REVIEW_MD_LIMIT;
  const approvedFile = approvedRulesFile(process.env);
  let approved;
  try {
    approved = await readApprovedRules(approvedFile);
  } catch (err) {
    return fail(`${approvedFile} does not parse (${err.message})`, 'next: fix or remove that file, then run rules-write again; nothing was written');
  }
  const section = args.section ?? 'Always check';
  const text = raw === null ? '' : raw.toString('utf8').replace(/^\u{FEFF}/u, '');
  const textLines = text.split('\n');
  const parsed = parseFenceLines(text);
  const fenced = parsed.lines.map((l) => l.inFence);
  if (!args.approveExisting && parsed.unterminated) {
    return fail(`REVIEW.md has an unclosed code fence (line ${parsed.lines.map((l) => l.isOpen).lastIndexOf(true) + 1})`, 'next: close it, then run rules-write again; nothing was written');
  }
  const first = sectionStart(textLines, fenced, section);
  const last = first === -1 ? 0 : sectionEnd(textLines, fenced, first, /^#{1,2}\s/);
  const have = new Set(first === -1 ? [] : textLines.slice(first + 1, last).filter((_, i) => !fenced[first + 1 + i]).map((l) => /^\s*[-*]\s+(.*?)\s*$/.exec(l)?.[1]).filter((t) => t !== undefined));
  const add = [];
  const there = [];
  for (const l of args.lines) (have.has(l) || add.includes(l) ? there : add).push(l);
  const next = add.length > 0 ? addRuleLines(raw, section, add) : raw;
  const lines = [...add.map((l) => `added to "## ${section}": - ${l}`), ...there.map((l) => `already there: - ${l}`)];
  if (add.length > 0) {
    if (ruleBytes(next) > limit) return fail(`the new ${file} would be ${ruleBytes(next)} bytes; the limit is ${limit} bytes`, 'next: shorten the lines or the file; nothing was written');
    const read = await reviewMdRead(repo);
    if (read.error) return fail(read.error);
    const total = read.total + ruleBytes(next) - (raw === null ? 0 : ruleBytes(raw));
    if (total > limit) return fail(`every REVIEW.md the review reads would total ${total} bytes (${read.files.map((f) => `${f.path} ${f.bytes}`).join(', ') || 'none'} now, ${ruleBytes(next) - (raw === null ? 0 : ruleBytes(raw))} bytes added); the limit is ${limit} bytes`, 'next: shorten the lines or the files; nothing was written');
  }
  const sha = sha256Of(next);
  const want = comparablePath(file);
  // The approval covers the whole file: the rest must be new, approved before or the committed copy, unless --approve-existing.
  const restTrusted = args.approveExisting || raw === null || approved.some((e) => comparablePath(e.path) === want && e.sha256 === sha256Of(raw))
    || equalsReadyBase(repo);
  // A plain folder needs no approval (ready check reads it from disk), and none is recorded for bytes nobody vouched for.
  const plain = !restTrusted && !(await isGitRepo(repo).catch(() => false));
  const plainLine = 'plain folder: no approval needed (ready check reads it from disk)';
  const notApproved = `not approved: the rest of ${file} was never approved or committed; show the user the whole file, then run rules-write --repo "${repo}" --approve-existing`;
  if (args.dryRun) {
    return { code: 0, lines: ['dry run: nothing was written', ...lines, `file: ${file}`, `final size: ${ruleBytes(next)} bytes (limit ${limit} bytes)`, restTrusted ? `would approve: ${sha.slice(0, 12)}` : plain ? plainLine : notApproved] };
  }
  if (add.length > 0) await fs.writeFile(file, next);
  if (!restTrusted) return { code: 0, lines: [...lines, `file: ${file}`, `size: ${ruleBytes(next)} bytes (limit ${limit} bytes)`, plain ? plainLine : notApproved] };
  const at = new Date().toISOString();
  const entries = [...approved.filter((e) => comparablePath(e.path) !== want), { path: file, sha256: sha, at }];
  await fs.mkdir(path.dirname(approvedFile), { recursive: true });
  const tmp = `${approvedFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ version: 1, approved: entries }, null, 2)}\n`, 'utf8');
  await renameRetry(tmp, approvedFile);
  return { code: 0, lines: [...lines, `file: ${file}`, `size: ${ruleBytes(next)} bytes (limit ${limit} bytes)`, `approved: ${sha.slice(0, 12)} at ${at}`, RULES_NEXT] };
}

const switchesFile = (desc) => path.join(desc.runDir, 'seat-switches.json');

function refusal(message, next) {
  const err = new StepError('switch-seat', message);
  err.next = next;
  return err;
}

const routeOf = (a) => ({ provider: a.provider, runtime: a.runtime, model: a.model, effort: a.effort ?? null, transport: a.transport });
const routeText = (a) => `${a.model} (${a.provider}/${a.runtime}, ${a.transport}, effort ${a.effort ?? 'default'})`;

// The first line two texts differ on, for the refusal that names it.
function firstDifference(stored, now) {
  const x = stored.split(/\r?\n/);
  const y = now.split(/\r?\n/);
  let i = 0;
  while (i < Math.max(x.length, y.length) && x[i] === y[i]) i++;
  const cut = (l) => (l === undefined ? '(end of text)' : `"${l.length > 100 ? `${l.slice(0, 97)}...` : l}"`);
  return `line ${i + 1}: stored ${cut(x[i])}, built now ${cut(y[i])}`;
}

// The first sign that the exchange started: Phase 1 files copied aside, a delta brief or the exchange result.
async function exchangeStartedBy(desc) {
  const marks = [path.join(desc.runDir, 'phase1', 'original'), path.join(desc.runDir, 'phase2', 'exchange-result.json'), ...SEATS.flatMap((role) => briefOf(desc, role))];
  for (const file of marks) if (await exists(file)) return path.relative(desc.runDir, file);
  return null;
}

async function moveAside(into, from) {
  if (!(await exists(from))) return;
  await fs.mkdir(into, { recursive: true });
  try {
    await fs.rename(from, path.join(into, path.basename(from)));
  } catch (err) {
    throw new StepError('switch-seat', `could not move ${from} to ${into}: ${err.code ?? err.message}; the run's seat table is already changed and the switch is recorded as pending: free that path, then rerun this same switch-seat command to finish it`);
  }
}

// Written beside the file and renamed over it; a failure is a StepError and leaves no temp file.
async function writeJsonFile(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await renameRetry(temp, file);
  } catch (err) {
    const rmErr = await fs.rm(temp, { force: true }).then(() => null, (e) => e);
    throw new StepError('switch-seat', `could not write ${file}: ${err.code ?? err.message}${rmErr ? `; temp file ${temp} not removed: ${rmErr.code ?? rmErr.message}` : ''}`);
  }
}

// Removes the keys `drop` accepts from a JSON object file and returns them; with keepIn the removed part is saved there under the same name.
async function dropFrom(file, drop, keepIn = null) {
  const data = await readResultAt(file);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const removed = Object.fromEntries(Object.entries(data).filter(([key]) => drop(key)));
  if (Object.keys(removed).length === 0) return [];
  if (keepIn) {
    await fs.mkdir(keepIn, { recursive: true });
    await writeJsonFile(path.join(keepIn, path.basename(file)), removed);
  }
  const rest = Object.fromEntries(Object.entries(data).filter(([key]) => !drop(key)));
  if (Object.keys(rest).length === 0) await fs.rm(file, { force: true });
  else await writeJsonFile(file, rest);
  return Object.keys(removed);
}

const dropRoleFrom = (file, role, keepIn = null) => dropFrom(file, (key) => key === role, keepIn);

// A missing folder lists as empty; any other failure stops the switch.
const listDir = (dir) => fs.readdir(dir).catch((err) => {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
  throw new StepError('switch-seat', `cannot list ${dir}: ${err.code ?? err.message}`);
});

// The worktrees a replaced actor's dispatch folder (result.json and its attempt files) and run.json name.
async function recordedWorktrees(dir, actor) {
  const found = new Set(actor.worktreePath ? [path.resolve(actor.worktreePath)] : []);
  const records = new Set();
  for (const f of await listDir(dir)) {
    if (!/^result(\.attempt-\d+)?\.json$/.test(f)) continue;
    const wt = (await readResultAt(path.join(dir, f)))?.worktreePath;
    if (typeof wt === 'string' && wt) {
      found.add(path.resolve(wt));
      records.add(path.resolve(wt));
    }
  }
  return Object.assign(found, { records });
}

// A kept seat's stored Phase 1 brief must be what this version builds now, or its pass was made under other rules.
// Returns whether a stored brief was compared.
async function assertKeptBrief(desc, role) {
  const stored = await fs.readFile(storedBrief(desc, role), 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw new StepError('switch-seat', `cannot read ${storedBrief(desc, role)}: ${err.code ?? err.message}`);
  });
  if (stored === null) {
    const finished = await exists(canonicalPath(desc, 'phase1', role)) || (await readResultAt(resultFile(desc, 'phase1', role)))?.status === 'completed';
    if (finished) throw refusal(`seat ${role} has finished work but no stored Phase 1 brief (${storedBrief(desc, role)}), so what it was asked cannot be checked`, 'start a new run (review-config seats, then ready check) with the models you want');
    return false;
  }
  const probe = path.join(desc.runDir, `brief-check-${role}.tmp`);
  try {
    await runScript(`rebuild seat ${role} brief`, 'build-brief.mjs', await phase1BriefArgs(desc, role, probe, ['--no-record']));
    const packet = await fs.readFile(path.join(desc.runDir, 'task-packet.md'), 'utf8').catch(() => '');
    if (packetPreflight(packet) !== null) await fs.appendFile(probe, `\n${await seatBriefRules(desc)}\n`, 'utf8');
    const now = await fs.readFile(probe, 'utf8');
    // The run folder spelled in another case changes the embedded paths and the hashed scratch name, not the rules.
    const runRe = new RegExp([desc.runDir, desc.runDir.replace(/\\/g, '/')].map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
    const norm = (x) => x.replace(runRe, '<RUN>').replace(/scratch-[0-9a-f]{8}/g, 'scratch-x');
    const sameFolded = (a, b) => norm(a) === norm(b);
    // The format-check line names the running skill's own seat-file.mjs, so a switch through the other skill differs there only.
    // switch-seat runs without the Preflight context, so the policy id line (fixed when the seat started) is left out of the comparison.
    const plain = (x) => x.replace(/node "[^"\r\n]*[\\/]seat-file\.mjs"/g, 'node "<SEAT-FILE>"').replace(/^Policy obligation ids for this run.*\r?\n?/m, '');
    if (plain(now) !== plain(stored) && !(desc.flags.foldsCase && sameFolded(plain(now), plain(stored)))) {
      throw refusal(`seat ${role}'s stored Phase 1 brief differs from the one this version builds (${firstDifference(stored, now)}): the kept pass was made under other rules`, 'start a new run (review-config seats, then ready check) with the models you want; a run started under an older release always fails this check');
    }
  } finally {
    await fs.rm(probe, { force: true });
  }
  return true;
}

const layoutProblem = (skill, mode, d) => {
  const seat = (a) => ({ provider: a.provider, runtime: a.runtime, model: a.model, effort: a.effort ?? 'default' });
  try {
    validateConfig({ version: 2, skill, mode, reviewers: { A: seat(d.seatA), B: seat(d.seatB) } }, skill);
    return null;
  } catch (err) {
    return err.message;
  }
};

const pendingSwitch = async (desc) => {
  const list = await readResultAt(switchesFile(desc));
  return (Array.isArray(list) ? list : []).find((e) => e?.pending === true) ?? null;
};

const sameRoute = (a, b) => JSON.stringify(routeOf(a)) === JSON.stringify(routeOf(b));

const switchCommand = (desc, p) => {
  const to = p.to ?? {};
  return `review-run switch-seat --run-dir ${cmdPath(desc.runDir)} --seat ${p.role} --provider ${to.provider} --runtime ${to.runtime} --model ${to.model}${to.effort ? ` --effort ${to.effort}` : ''} --transport ${to.transport} --reason "${String(p.reason).replace(/["$`]/g, "'").replace(/\\/g, '/').replace(/[\r\n]+/g, ' ')}"`;
};

async function assertNoPendingSwitch(desc, what) {
  const p = await pendingSwitch(desc);
  if (p) throw new StepError(what, `the switch of seat ${p.role} to ${p.to?.model} did not finish (its replaced files are not all moved aside); rerun: ${switchCommand(desc, p)}`);
}

// A step that read run.json before a switch-seat must not dispatch or publish for the replaced model after it.
async function assertDescriptorUnchanged(desc) {
  await assertNoPendingSwitch(desc, 'run.json');
  const now = await readRunDescriptor(desc.runDir);
  if (now.skill !== desc.skill || !SEATS.every((role) => sameRoute(now[`seat${role}`], desc[`seat${role}`]))) {
    throw new StepError('run.json', 'run.json was changed by switch-seat after this command started; rerun this command');
  }
}

// Moves the replaced seat's files aside, drops its records and removes its worktrees; safe to repeat after a failure.
async function settleSwitch(desc, entry) {
  const role = entry.role;
  const movedTo = entry.movedTo;
  // The stored destination is re-checked: a switch only moves files into this run's replaced/<n>-<role>.
  const fold = (p) => (desc.flags.foldsCase ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (!SEATS.includes(role) || typeof movedTo !== 'string' || fold(path.dirname(movedTo)) !== fold(path.join(desc.runDir, 'replaced')) || !new RegExp(`^\\d+-${role}$`).test(path.basename(movedTo))) {
    throw new StepError('switch-seat', `the recorded switch destination ${JSON.stringify(movedTo)} is not a replaced/<n>-${role} folder of this run`);
  }
  const p1 = path.join(desc.runDir, 'phase1');
  // A CLI seat's scratch folder sits in seat-<role> and moves with it; this one is a native file seat's, beside phase1.
  const scratch = seatScratchName(role, path.join(desc.runDir, 'task-packet.md'), p1);
  const attempts = (await fs.readdir(p1).catch(() => [])).filter((name) => new RegExp(`^${role}-findings\\.attempt-\\d+\\.md$`).test(name));
  for (const name of [role, `seat-${role}`, `${role}-findings.md`, `${role}-findings.refused.md`, ...attempts, `brief-${role}.txt`, `prompt-${role}.txt`, `prompt-rewrite-${role}.txt`, scratch]) await moveAside(movedTo, path.join(p1, name));
  await dropRoleFrom(rewritesFile(desc), role);
  await dropRoleFrom(refusedFile(desc), role);
  await fs.rm(phase1DoneFile(desc), { force: true });
  await dropRoleFrom(path.join(desc.runDir, 'seat-transcripts.json'), role, movedTo);
  // The replaced seat's records move with its files, so they are not charged to the new model and are not lost.
  const leftovers = await dropFrom(path.join(desc.runDir, 'stop-incomplete.json'), (name) => name.startsWith(`seat ${role} (`), movedTo);
  const warningsFile = path.join(desc.runDir, 'seat-warnings-phase1.json');
  const seatWarnings = await readResultAt(warningsFile);
  if (seatWarnings?.blind && typeof seatWarnings.blind === 'object' && Object.hasOwn(seatWarnings.blind, role)) {
    await fs.mkdir(movedTo, { recursive: true });
    await writeJsonFile(path.join(movedTo, 'seat-warnings-phase1.json'), { blind: { [role]: seatWarnings.blind[role] } });
    const { [role]: _replaced, ...blind } = seatWarnings.blind;
    if (Object.keys(blind).length > 0) await writeJsonFile(warningsFile, { ...seatWarnings, blind });
    else await fs.rm(warningsFile, { force: true });
  }
  const skipped = [];
  const recorded = Array.isArray(entry.recorded) ? new Set(entry.recorded.map((w) => comparablePath(w))) : null;
  const removed = await removeWorktreeList(desc, new Set((entry.worktrees ?? []).map((w) => path.resolve(w))), skipped, recorded);
  const earlier = await readResultAt(switchesFile(desc));
  const { pending: _pending, worktrees: _worktrees, recorded: _recorded, descriptor: _descriptor, ...done } = entry;
  await writeJsonFile(switchesFile(desc), (Array.isArray(earlier) ? earlier : []).map((e) => (e?.pending === true && e.role === role ? done : e)));
  return { removed, skipped, leftovers };
}

// The report lines both switch paths print after settleSwitch.
function settledLines(desc, report, settled, movedTo) {
  if (settled.removed > 0) report.lines.push(`worktrees: removed ${settled.removed}`);
  for (const wt of settled.skipped) report.lines.push(keptWorktreeLine(desc, wt, settled.skipped));
  for (const name of settled.leftovers) report.lines.push(`warning: ${name} of the replaced model left its output open after it stopped, so a process it started may still run; the record is kept in ${movedTo}`);
}

function auditorStillOld(desc, role, oldModel, report) {
  const sameModel = role === 'A' ? [desc.auditor, ...desc.verifiers].filter((a) => a.model === oldModel) : [];
  if (sameModel.length > 0) report.lines.push(`warning: the ${sameModel.map((a) => a.role).join(' and ')} still runs ${oldModel}, the model seat A ran before; no command changes it after ready check, so start a new run with review-config seats --auditor <model> if you want another`);
}

async function switchSeat(args, report, io) {
  const role = args.seat;
  if (role === 'auditor') throw refusal('switching the auditor is not supported; rerun audit --finish after the limit resets, or start a new run', 'rerun review-run audit --finish after the limit resets, or start a new run (review-config seats, then ready check)');
  const desc = await readRunDescriptor(args.runDir);
  setFoldsCase(desc.flags.foldsCase);
  if (skillName === null) throw refusal('this engine folder is not named cross-review or pair-review, so switch-seat cannot tell which skill the run moves to', 'rerun the same command with --skill cross-review or --skill pair-review');
  const me = currentOwner(skillName, engineDir);
  try {
    const { warning } = await checkOwner(desc, me);
    if (warning) {
      await adoptRun(desc, me);
      report.lines.push(warning);
    }
  } catch (err) {
    if (!(err instanceof GateError)) throw err;
    // Moving a run to the other skill is the one command that already names the new owner.
    if (args.adopt !== true && desc.skill === skillName) throw refusal(err.message, err.next);
    await adoptRun(desc, me);
  }
  const key = `seat${role}`;
  const who = `seat ${role}`;
  const runNext = `run: review-run phase1 --run-dir ${cmdPath(desc.runDir)} --start (it starts only the new seat), then --wait`;
  // The cutoffs come first, so not even an interrupted switch is finished once the exchange, Phase 1 or a manifest is past.
  const started = await exchangeStartedBy(desc);
  if (started) {
    throw refusal(`the exchange has started (${started}), so ${who} cannot be switched: the peer already answered its Phase 1 file`,
      `resume ${who} (review-run phase2 --run-dir ${cmdPath(desc.runDir)} --wait dispatches it again after a usage limit resets) or report the review incomplete (rule 4: review-run manifest, then report); no switch after the exchange`);
  }
  if (await exists(phase1DoneFile(desc))) {
    const continueWith = skipsPhase2(desc) ? `review-run audit --run-dir ${cmdPath(desc.runDir)} --prepare` : `review-run phase2 --run-dir ${cmdPath(desc.runDir)} --start`;
    throw refusal(`Phase 1 is already validated (phase1-done.json exists), so ${who} cannot be switched`,
      `continue the run with ${continueWith} (after a usage limit resets, if one stopped the seat), or report the review incomplete (rule 4: review-run manifest, then report)`);
  }
  if (await exists(path.join(desc.runDir, 'manifest.json')) || await exists(path.join(desc.runDir, 'phase3', 'manifest-body.json'))) {
    throw refusal('a manifest was already built; switch before building it', 'start a new run, or finish this one as it is (rule 4: review-run manifest, then report)');
  }
  // A pending record of this seat is finished first, on the route it recorded, whatever flags this command carries.
  const pending = await pendingSwitch(desc);
  if (pending) {
    if (pending.role !== role) throw refusal(`an earlier switch of seat ${pending.role} to ${pending.to?.model} did not finish`, `finish it first: ${switchCommand(desc, pending)}`);
    if (sameRoute(desc[key], pending.from)) await rewriteRunDescriptor(desc.runDir, pending.descriptor);
    else if (!sameRoute(desc[key], pending.to)) {
      throw refusal(`run.json holds ${who} on ${routeText(desc[key])}, which is neither the route the interrupted switch started from (${routeText(pending.from)}) nor the one it moves to (${routeText(pending.to)})`,
        `put ${who} in run.json back to one of those two routes, then rerun: ${switchCommand(desc, pending)}`);
    }
    const settled = await settleSwitch(desc, pending);
    report.lines.push(`finished the switch of ${who} to ${pending.to?.model}`, `replaced files kept in ${pending.movedTo}`);
    if (pending.from?.model) auditorStillOld(desc, role, pending.from.model, report);
    settledLines(desc, report, settled, pending.movedTo);
    report.next = runNext;
    return;
  }
  if (args.transport === 'native' || [desc.seatA, desc.seatB].some((a) => a.transport !== 'cli')) {
    throw refusal('switch-seat supports CLI seats only', 'a seat can be switched only when both seats run as CLI seats: build the seats file with review-config seats --transport cli');
  }
  const old = desc[key];
  const other = skillName === 'cross-review' ? 'pair-review' : 'cross-review';
  const mode = skillName === 'cross-review' && desc.flags.mode !== 'none' ? 'adversarial' : desc.flags.mode;
  const record = await readResultAt(resultFile(desc, 'phase1', role));
  const findings = canonicalPath(desc, 'phase1', role);
  // A seat that stopped on a limit or an error may leave a partial findings file; only a completed result or a file with no such stop means the pass finished.
  // A seat whose file was refused twice did not finish usefully: switching it is the way to finish the run.
  const formatRefused = Object.hasOwn((await readJson(refusedFile(desc)).catch(() => null)) ?? {}, role);
  if (!formatRefused && (record?.status === 'completed' || (await exists(findings) && !['rate-limited', 'error', 'timed-out', 'running'].includes(record?.status)))) {
    throw refusal(`${who} already finished its Phase 1 pass`, `to replace it anyway, move ${findings} and ${resultFile(desc, 'phase1', role)} aside, then rerun this command`);
  }
  const stopIt = (pid) => `stop it first (end process ${pid} and the CLI it started), then rerun this command`;
  if (Number.isInteger(record?.workerPid) && record.workerPid > 1 && workerIsLive(record.workerPid, record.workerStartedAt, { recordedToken: record.workerStartToken })) {
    throw refusal(`${who}'s recorded worker (pid ${record.workerPid}) is still running`, stopIt(record.workerPid));
  }
  if (recordedChildMayRun(record)) throw refusal(`${who}'s recorded child (pid ${record.childPid}) is still running`, stopIt(record.childPid));
  const stopOutcome = { failed: false };
  if (record && (io.stopChild ?? stopRecordedChild)(record, { outcome: stopOutcome })) report.lines.push(`stopped a process the replaced seat's CLI left running (pid ${record.childPid})`);
  if (stopOutcome.failed) throw refusal(`${who}'s recorded CLI process (pid ${record.childPid}) could not be stopped or checked`, `stop the replaced seat's CLI by hand (end process ${record.childPid} and what it started), then rerun this command`);
  if (record?.status === 'running' && !record.workerPid && Date.now() - Date.parse(record.startedAt) <= START_WINDOW_MS) {
    throw refusal(`${who}'s dispatch is running and has not recorded a worker pid yet`, 'wait a minute for it to record its pid or end, then rerun this command');
  }
  try {
    const { migrated } = await ensureAuthorization(desc);
    noteMigrated(migrated, report);
  } catch (err) {
    if (err instanceof GateError) throw refusal(err.message, err.next ?? 'start a new run');
    throw err;
  }
  // The replacement is a new paid call on another route; the old one may already have been charged.
  if (record && record.status !== 'completed' && (record.status !== 'rate-limited' || rateLimitedStarted(record)) && dispatchOutcome(record) === 'unknown' && args.redispatch !== true) {
    throw refusal(`${who}'s earlier attempt has an UNKNOWN OUTCOME (${endedAs(record)}): its CLI may have run and been charged, and the replacement is another paid call (possible duplicate charge); nothing was changed`,
      'rerun this command with --redispatch to switch it anyway, or report the review incomplete (rule 4: review-run manifest, then report)');
  }
  await assertFingerprint(desc, { step: 'switch' });
  let provider;
  try {
    provider = inferProvider(args.model, args.provider ?? undefined) ?? inferProviderByPrefix(args.model) ?? undefined;
  } catch (err) {
    throw refusal(err.message, 'leave --provider out to take the catalog provider, or pick a model of the provider you named');
  }
  if (provider === undefined) {
    throw refusal(`model ${args.model} is not in the catalog and its provider cannot be told from its name`, 'give --provider (anthropic or openai; review-config.mjs catalog lists them)');
  }
  const runtime = args.runtime ?? defaultRuntimeOf(provider);
  const actor = actorWithDefaults({
    provider, runtime, model: args.model, effort: args.effort && args.effort !== 'default' ? args.effort : null, transport: 'cli',
    ...(old.env && runtime === old.runtime ? { env: old.env } : {}), ...(old.grantDirs ? { grantDirs: old.grantDirs } : {}), selectionSource: 'switch',
  }, role, old.outputDir);
  // The vendors that may see the target were frozen when the run was written; a switch cannot add one.
  const recipients = allowedRecipients(desc);
  if (!recipients.includes(actor.provider)) {
    throw refusal(`${who} on ${routeText(actor)} would send the target to ${actor.provider}, which is not allowed by the request record of this run (recipients: ${recipients.join(', ')}); nothing was changed or dispatched`,
      `${REAUTHORIZE}, naming ${actor.provider}; or pick a model of ${recipients.join(' or ')}`);
  }
  // A model outside the catalog still runs; the report line says it is experimental.
  const experimental = experimentalWarnings({ [role]: actor }).map((w) => `warning: ${w}`);
  if (sameRoute(actor, old)) throw refusal(`${who} already runs ${old.model}; nothing to switch`, 'pick another --model, or the same model with another --effort');
  const skillDir = io.skillDir ?? path.dirname(SCRIPTS);
  const next = { ...desc, skill: skillName, skillDir, flags: { ...desc.flags, mode }, [key]: actor };
  const follows = (d) => [d.auditor, ...d.verifiers].every((a) => a.provider === d.seatA.provider);
  const problem = layoutProblem(skillName, mode, next);
  if (problem) {
    const fitsOther = layoutProblem(other, other === 'cross-review' ? 'adversarial' : desc.flags.mode, next) === null && !(follows(desc) && !follows(next));
    const distinct = /^(Pair|Cross) review requires two distinct models/.test(problem);
    const pairing = /^(Pair|Cross) review requires/.test(problem);
    const peer = desc[role === 'A' ? 'seatB' : 'seatA'];
    throw refusal(`${who} on ${routeText(actor)} does not fit ${skillName}: ${problem}`, fitsOther
      ? `this pairing fits only ${other}: run the same command with ${other}'s review-run.mjs`
      : distinct ? `pick a model different from seat ${role === 'A' ? 'B' : 'A'}'s (${peer.model})`
        : pairing ? 'seat letters never change; pick a model that keeps the pairing valid'
        : 'give a valid --model and --effort (model: letters, digits and . _ : / -; effort: lower-case letters, digits, _ or -), then rerun this command');
  }
  if (follows(desc) && !follows(next)) {
    throw refusal(`after the switch the auditor or a verifier no longer runs on seat A's provider (${next.seatA.provider})`,
      'one switch cannot move seat A to another provider together with the auditor and verifiers that follow it: start a new run (review-config seats, then ready check) with the pairing you want');
  }
  let moved = null;
  try {
    moved = await checkSwitch({ desc, next, dir: io.plansDir });
  } catch (err) {
    if (err instanceof PreflightError) throw refusal(err.message, err.next ?? 'fix the Preflight record, then rerun this command');
    throw err;
  }
  if (moved !== null && !moved.ok) {
    throw refusal(`${who} cannot move to ${next[key].model}: ${moved.refusal}`, `pick a model that is none of the writer's, seat ${role === 'A' ? 'B' : 'A'}'s or the auditor's (${next.seatA.model}, ${next.seatB.model}, ${next.auditor.model}); nothing was changed`);
  }
  const layout = seatLayoutProblem({ platform: platformName, seats: { A: next.seatA, B: next.seatB, auditor: next.auditor }, preflight: moved !== null, allowProbes: allowHeldProbes, allowLayout: allowHeldLayout });
  if (layout !== null) throw refusal(`${who} on ${routeText(actor)} would leave the run with a layout that is refused: ${layout.message}; nothing was changed`, layout.next);
  const inRepo = await runFolderInRepo(desc.targetDir, desc.runDir, next,(await readJson(path.join(desc.runDir, 'target-copy.json')).catch(() => null))?.copied === true);
  if (inRepo) throw refusal(`"${inRepo}" is inside the git repository that holds the target and is not git-ignored; a Claude CLI actor snapshots that whole repository, so the run's own files would be copied into its snapshot`, 'start a new run with the run folder (and the evidence and work folders) outside the repository, or in a folder the repository ignores');
  const rows = evaluateSupport(next);
  const unsupported = rows.find((r) => r.status === 'unsupported');
  if (unsupported) throw refusal(`actor "${unsupported.role}" (${unsupported.runtime}, ${unsupported.transport}) is unsupported on host ${desc.host}: ${unsupported.reason}`, 'pick another model');
  if (Array.isArray(desc.support)) {
    const row = rows.find((r) => r.role === role);
    const earlier = desc.support.find((r) => r?.role === role && r.status === 'trial' && r.runtime === row.runtime && r.transport === row.transport);
    if (row.status !== 'supported' && !(earlier && (row.status !== 'probe' || earlier.probe?.ok === true))) {
      throw refusal(`${who} (${row.runtime}, ${row.transport}) is a ${row.status} route on host ${desc.host}: ${row.reason}`, 'start a new run with ready.mjs --allow-trial (and --probe-claude-session --yes-paid where it asks)');
    }
    const fresh = { role, runtime: row.runtime, transport: row.transport, status: row.status === 'supported' ? 'supported' : 'trial', ...(row.status !== 'supported' && earlier.probe ? { probe: earlier.probe } : {}) };
    next.support = desc.support.some((r) => r?.role === role) ? desc.support.map((r) => (r?.role === role ? fresh : r)) : [...desc.support, fresh];
  }
  const checked = new Map();
  for (const kept of SEATS.filter((r) => r !== role)) checked.set(kept, await assertKeptBrief(desc, kept));
  const warnings = [...experimental];
  if (runtime === 'codex' && !(await exists(path.join(desc.runDir, 'seat-tools.json')))) {
    warnings.push(`warning: this run's ready check never probed the Codex CLI (no seat-tools.json), so the Codex sandbox tools and codex doctor checks were skipped; run them with ready.mjs --host ${desc.host} --cd ${cmdPath(desc.targetDir)} --run-dir <a new folder> --seats <seats file>`);
  }
  const earlierSwitches = await readResultAt(switchesFile(desc));
  // A switch that moved no file made no folder, so the numbers its record names count as taken too.
  const recorded = (Array.isArray(earlierSwitches) ? earlierSwitches : []).map((e) => (typeof e?.movedTo === 'string' ? path.basename(e.movedTo) : ''));
  const taken = [...(await listDir(path.join(desc.runDir, 'replaced'))), ...recorded].map((name) => Number(/^(\d+)-/.exec(name)?.[1] ?? 0));
  const movedTo = path.join(desc.runDir, 'replaced', `${Math.max(0, ...taken) + 1}-${role}`);
  const worktrees = await recordedWorktrees(dispatchDir(desc, 'phase1', role), old);
  const entry = { at: new Date().toISOString(), role, reason: args.reason, from: routeOf(old), to: routeOf(actor), skillFrom: desc.skill, skillTo: skillName, movedTo, worktreePath: [...worktrees][0] ?? null };
  // The pending record goes first, with the worktree list and the run.json to write, so a rerun can finish a switch that stopped anywhere after it.
  const history = Array.isArray(earlierSwitches) ? earlierSwitches : [];
  const pendingEntry = { ...entry, pending: true, worktrees: [...worktrees], recorded: [...worktrees.records], descriptor: next };
  await writeJsonFile(switchesFile(desc), [...history, pendingEntry]);
  try {
    await rewriteRunDescriptor(desc.runDir, next);
  } catch (err) {
    if (history.length > 0) await writeJsonFile(switchesFile(desc), history);
    else await fs.rm(switchesFile(desc), { force: true });
    throw err;
  }
  const settled = await settleSwitch(desc, pendingEntry);
  report.lines.push(`switched ${who}: ${routeText(old)} -> ${routeText(actor)}`, `replaced files kept in ${movedTo}`);
  for (const [kept, compared] of checked) report.lines.push(`seat ${kept}: kept as it is (${compared ? 'its stored Phase 1 brief matches this version' : 'no stored brief, no finished work'})`);
  auditorStillOld(desc, role, old.model, report);
  if (desc.skill !== skillName) report.lines.push(`run.json now says ${skillName} (was ${desc.skill}); flags.mode ${mode}`);
  settledLines(desc, report, settled, movedTo);
  report.lines.push(...warnings);
  report.next = runNext;
}

async function run(argv, io = {}) {
  const out = io.stdout ?? process.stdout;
  const errOut = io.stderr ?? process.stderr;
  stepsOverride = io.steps ?? null;
  engineDir = io.engineDir ?? SCRIPTS;
  platformName = io.platform ?? process.platform;
  stopChildImpl = io.stopChild ?? stopRecordedChild;
  icaclsImpl = io.icacls;
  allowHeldProbes = io.allowProbes === true;
  allowHeldLayout = io.allowLayout === true;
  activeReport = null;
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    errOut.write(`review-run: ${err.message}\n`);
    out.write('next: fix the arguments (review-run --help)\n');
    return 2;
  }
  skillName = io.skill ?? args.skill ?? FOLDER_SKILL;
  redispatchConsent = args.redispatch === true;
  activeRunsDir = io.activeRunsDir ?? path.join(os.tmpdir(), 'skillarray-active-runs');
  if (args.help) {
    out.write(USAGE);
    return 0;
  }
  if (args.forward) {
    // The step has no help text of its own: --help prints this command's usage lines.
    if (args.forward.includes('--help') || args.forward.includes('-h')) {
      out.write(`${USAGE.split(String.fromCharCode(10)).filter((l) => l.startsWith(`  node review-run.mjs ${args.command} `)).join(String.fromCharCode(10))}${String.fromCharCode(10)}`);
      return 0;
    }
    // A manifest or report built over an unfinished switch-seat would record a switch that has not happened.
    const at = args.forward.indexOf('--run-dir');
    if (['manifest', 'report'].includes(args.command) && at >= 0 && args.forward[at + 1]) {
      const runDir = path.resolve(args.forward[at + 1]);
      const p = await pendingSwitch({ runDir });
      if (p) {
        errOut.write(`review-run: ${args.command}: the switch of seat ${p.role} to ${p.to?.model} did not finish; finish it before the ${args.command}\n`);
        out.write(`next: rerun: ${switchCommand({ runDir }, p)}\n`);
        return 1;
      }
    }
    // A result that landed after the last wait is kept and listed before the manifest reads attempts.jsonl.
    if (args.command === 'manifest' && at >= 0 && args.forward[at + 1] && await exists(path.join(path.resolve(args.forward[at + 1]), 'run.json'))) {
      try {
        await sweepLate(await readRunDescriptor(path.resolve(args.forward[at + 1])));
      } catch (err) {
        errOut.write(`review-run: manifest: late results were not scanned (${err.message})\n`);
      }
    }
    // A Preflight run has no phase3/findings.json: its manifest and report come from the verified preflight/result.json.
    if (['manifest', 'report'].includes(args.command) && at >= 0 && args.forward[at + 1]) {
      const runDir = path.resolve(args.forward[at + 1]);
      const saysPreflight = packetPreflight(await fs.readFile(path.join(runDir, 'task-packet.md'), 'utf8').catch(() => '')) !== null;
      const bound = (await readResultAt(path.join(runDir, 'preflight-binding.json')))?.reviewType === 'preflight' || (await exists(path.join(runDir, 'preflight-stage.json')));
      if (bound && !saysPreflight) {
        errOut.write(`review-run: ${args.command}: this run was bound to Preflight, but its packet is unreadable or no longer says "Review type: preflight"; a code-review ${args.command} would describe another review. No file was written\n`);
        out.write('next: restore the packet, or start a new run: the review type does not change inside a run\n');
        return 1;
      }
      if (saysPreflight) {
        const outAt = args.forward.indexOf('--out');
        try {
          const step = await preflightStep(args.command, runDir, { out: outAt >= 0 ? args.forward[outAt + 1] ?? null : null, json: args.forward.includes('--json'), plansDirPath: io.plansDir });
          out.write(step.text);
          return 0;
        } catch (err) {
          if (!(err instanceof ResultError)) throw err;
          errOut.write(`review-run: ${args.command}: ${err.message}\n`);
          out.write(`next: run review-run audit --run-dir ${cmdPath(runDir)} --finish (it publishes the verified result), then rerun this command\n`);
          return 1;
        }
      }
    }
    // The step's own refusal goes to stderr, its output to stdout; its exit code is review-run's.
    const r = await FORWARD[args.command](args.forward, { tty: out.isTTY === true });
    out.write(r.stdout);
    errOut.write(r.stderr);
    return r.code;
  }
  if (args.command === 'outcome') {
    const r = await recordOutcomes(args.runDir, args.specs);
    out.write(`${r.lines.join(String.fromCharCode(10))}${String.fromCharCode(10)}`);
    return r.code;
  }
  if (args.command === 'rules-suggest') {
    out.write(await suggestRules(args, errOut));
    return 0;
  }
  if (args.command === 'stats') {
    const root = path.resolve(args.runsRoot);
    const { records, skipped } = await collectRecords({ root, repo: args.repo, dirs: await findRunFolders(root, errOut), errOut });
    const stats = buildStats(records);
    if (args.json) out.write(`${JSON.stringify({ runsRoot: root, repo: args.repo ? path.resolve(args.repo) : null, skipped, ...stats }, null, 2)}\n`);
    else out.write(`${[...renderStatsText(stats, { root, repo: args.repo, skipped }).map(stripCtl), 'next: record the author outcome of every Fix now and Fix next finding with review-run outcome; rates need many runs'].join('\n')}\n`);
    return 0;
  }
  if (args.command === 'fix-tasks') {
    try {
      const lines = await writeFixTasks({ runDir: args.runDir, out: args.out, all: args.all });
      out.write(`${[...lines.map(stripCtl), 'next: give each task file to a coding agent; after the fixes run /skillarray:verify (on Codex, $verify) with verify-spec.json, then review-run outcome'].join('\n')}\n`);
      return 0;
    } catch (err) {
      if (!(err instanceof FixTasksError)) throw err;
      out.write(`FAILED fix-tasks: ${stripCtl(err.message)}\nnext: fix what is reported, then rerun review-run fix-tasks\n`);
      return 1;
    }
  }
  if (args.command === 'rules-write') {
    const r = await writeRules(args);
    out.write(`${r.lines.join(String.fromCharCode(10))}${String.fromCharCode(10)}`);
    return r.code;
  }
  if (args.command === 'switch-seat') {
    const report = { lines: [], next: '' };
    try {
      await switchSeat(args, report, io);
      print(report, out);
      return 0;
    } catch (err) {
      if (!(err instanceof StepError) && !(err instanceof RunDescriptorError)) throw err;
      report.lines.push(`FAILED ${err instanceof StepError ? err.step : 'run.json'}: ${err.message}`);
      const given = [['--provider', args.provider], ['--runtime', args.runtime], ['--effort', args.effort], ['--transport', args.transport]].filter(([, v]) => v !== null).map(([flag, v]) => ` ${flag} ${v}`).join('');
      report.next = err.next ?? `fix what is reported, then rerun: review-run switch-seat --run-dir ${cmdPath(path.resolve(args.runDir))} --seat ${args.seat} --model ${args.model}${given} --reason "<why>"`;
      print(report, out);
      return 1;
    }
  }
  if (args.command === 'status') {
    const lines = [];
    for (const dir of args.runDirs) lines.push(`${path.resolve(dir)}: ${await runStatus(dir, io.plansDir)}`);
    // No line cap here: every run gets its line.
    out.write([...lines, 'next: act on each run with its own command; rerun status to refresh', ''].join(String.fromCharCode(10)));
    return 0;
  }
  if (args.command === 'cleanup') {
    try {
      out.write([...await cleanupScratch(args.runDir, args.yes, args.abandon), ''].join(String.fromCharCode(10)));
      return 0;
    } catch (err) {
      if (!(err instanceof StepError) && !(err instanceof RunDescriptorError)) throw err;
      out.write([...(err.lines ?? []), `FAILED cleanup: ${err.message}`, `next: rerun review-run cleanup --run-dir ${cmdPath(path.resolve(args.runDir))}${args.yes ? ' --yes' : ''}${args.abandon ? ' --abandon' : ''} once that is fixed`, ''].join(String.fromCharCode(10)));
      return 1;
    }
  }
  const report = { lines: [], next: '', clock: args.local, acceptDrift: args.acceptDrift === true };
  const rerun = `review-run ${args.command} --run-dir ${cmdPath(path.resolve(args.runDir))} --${args.half}`;
  let loadedDesc = null;
  try {
    const desc = await readRunDescriptor(args.runDir);
    loadedDesc = desc;
    // Before any staging or write: a linked run folder would key the profiles and denies to the link target's siblings.
    if (platformName === 'win32' && SEATS.some((role) => codexCliSeat(desc[`seat${role}`]))) await assertPlainRunDir(args.runDir);
    // The steps run in this process: they read the run folder's letter case as ready check found it.
    setFoldsCase(desc.flags.foldsCase);
    const agentsFile = path.join(desc.runDir, 'native-agents.json');
    const known = await readResultAt(agentsFile);
    args.nativeAgents = { ...(known && typeof known === 'object' ? known : {}), ...args.nativeAgents };
    if (Object.keys(args.nativeAgents).length > 0 && JSON.stringify(args.nativeAgents) !== JSON.stringify(known)) {
      await fs.writeFile(agentsFile, JSON.stringify(args.nativeAgents, null, 2) + String.fromCharCode(10), 'utf8');
    }
    skillName ??= desc.skill;
    if (desc.skill !== skillName) throw new StepError('run.json', `run.json was made for ${desc.skill}, but this is ${skillName}'s review-run`);
    activeReport = report;
    const me = currentOwner(skillName, engineDir);
    try {
      const { warning } = await checkOwner(desc, me);
      if (warning) {
        if (args.half !== 'wait') await adoptRun(desc, me);
        report.lines.push(warning);
      } else if (args.adopt === true) {
        report.lines.push('note: --adopt is no longer needed; a run belongs to its skill, and a changed engine path only prints a warning');
      }
    } catch (err) {
      if (!(err instanceof GateError)) throw err;
      if (args.adopt !== true) throw Object.assign(new StepError('run owner', err.message), { next: err.next });
      await adoptRun(desc, me);
      report.lines.push(`adopted this run folder for ${me.skill}, engine ${me.engine}`);
    }
    // The request record is checked where paid work is admitted (every launch and every native prompt), never on a read-only step.
    // A step that starts or prepares work, or waits on Phase 1, does not run over an unfinished switch-seat.
    if (args.half === 'start' || args.half === 'prepare' || (args.command === 'phase1' && args.half === 'wait')) await assertNoPendingSwitch(desc, args.command);
    try {
      const ctx = await preflightGate({ desc, command: args.command, half: args.half, allowSameAuthor: args.allowSameAuthor === true, dir: io.plansDir });
      if (ctx !== null) report.lines.push(`preflight: plan ${ctx.planId}, ${ctx.planType}; ${ctx.check.assurance} assurance${ctx.check.readyPossible ? '' : '; READY not possible (preflight-check.json)'}`);
    } catch (err) {
      if (err instanceof PreflightError) throw Object.assign(new StepError('preflight', err.message), err.next ? { next: err.next } : {});
      throw err;
    }
    const handler = args.command === 'audit' && preflightContext(desc) !== null ? PREFLIGHT_AUDIT[args.half] : HANDLERS[args.command][args.half];
    args.plansDir = io.plansDir;
    await handler(desc, args, report);
    print(report, out);
    return 0;
  } catch (caught) {
    const err = asStepError(caught);
    if (err instanceof StillRunning) {
      let others = '';
      if (loadedDesc && (args.command === 'phase1' || args.command === 'phase2')) {
        try {
          const status = await seatStatusLines(loadedDesc, args.command, args.nativeAgents);
          report.lines.push(...status);
          others = otherPendingSeats(err.message, status);
        } catch (statusErr) {
          report.lines.push(`seat status unavailable: ${statusErr.message}`);
        }
      }
      const hold = args.command === 'phase1' ? '; do not start phase2 until this exits 0' : args.command === 'phase2' ? '; do not run audit --prepare until this exits 0' : '';
      report.next = `${err.message}${others}: ${rerun}${hold}`;
      print(report, out);
      return 3;
    }
    const step = err instanceof StepError ? err.step : err instanceof RunDescriptorError ? 'run.json' : null;
    if (step === null) throw err;
    report.lines.push(`FAILED ${step}: ${err.message}`);
    // No run.json means the host ready check never wrote it (it refused, or was not run): rerunning that is the fix.
    const noDescriptor = err instanceof RunDescriptorError && !(await exists(path.join(path.resolve(args.runDir), 'run.json')));
    report.next = err.next ?? (noDescriptor
      ? `run.json is written by the host ready check: run ready.mjs --host <host> --cd <target> --run-dir ${cmdPath(path.resolve(args.runDir))} --seats <seats.json> (if it refused, fix what it reported first), then rerun: ${rerun}`
      : `fix "${step}" (every artifact is kept under ${path.resolve(args.runDir)}), then rerun: ${rerun}`);
    print(report, out);
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  // A reader that stops early (head, Select-Object -First) closes the pipe: the rest of the output is dropped, the exit code stays.
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') return;
    throw err;
  });
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`review-run: unexpected failure: ${err.stack || err}\n`);
    process.exitCode = 1;
  });
}

export { parseArgs, run, neverSpawned };
