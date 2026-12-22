#!/usr/bin/env node
// Wraps `codex exec` for cross-review: sends a brief, captures the
// --json event stream, writes a structured result.json next to the brief.

// `exec resume` doesn't accept -s/--sandbox or -C/--cd, it reuses the resumed
// session's own sandbox and cwd. Prompt goes over stdin ("-"); finalMessage
// is the last item.completed agent_message seen.

// Non-goals: multi-provider routing, --clean-env/--keep-env, --resume-last, --out-dir.

import { promises as fs, appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildChildEnv as buildChildEnvShared } from './env-filter.mjs';
import { hashWriteInventory, diffInventories, DEPENDENCIES_NOTE } from './snapshot-utils.mjs';
import { createDetachHandlers, DEFAULT_MAX_WAIT_S, retryDeadline, processStartToken } from './detach-utils.mjs';
import { findChildThreads, findThreadRollout, rolloutEffort, rolloutModel } from './rollout-utils.mjs';
import { GIT_C_LOCALE, gitRepoFromProbe, isMainModule } from './path-utils.mjs';
import {
  killTree as killTreeShared,
  spawnCli,
  preserveEarlierResult,
  completedRunRefusal,
  writeFinalMessage,
  answerGraceMs,
  atomicWriteJson,
  readCliVersion,
  hasExited,
} from './spawn-utils.mjs';
import { ProfileError, codexHomeFor, legacySandboxProblem } from './codex-profile.mjs';
import { runCli, installSignalForwarding as installSignalForwardingShared } from './cli-run.mjs';
import { GateError, gateHandLaunch, ungatedRoleRefusal } from './dispatch-gate.mjs';
import { RunDescriptorError } from './run-descriptor.mjs';
import { setupIsolatedWorktree } from './worktree-utils.mjs';

const DEFAULT_TIMEOUT_S = 3600;

// Observed from codex 0.156: "You've hit your usage limit. ... or try again at 10:51 AM."
const USAGE_LIMIT_RE = /\b(usage|rate) limit\b/i;
const RETRY_AT_RE = /\btry again (?:at|in) ([^.]+?)\.?\s*$/i;

// codex's own credential-locator variable (not a secret itself -- see
// env-filter.mjs's module comment for the threat model this addresses).
// Auth is file-based (~/.codex/auth.json, config.toml), read via HOME on
// POSIX and USERPROFILE on Windows, or this override.
// The proxy and CA names match claude-dispatch's: a seat behind a corporate proxy cannot reach its provider without them.
const CODEX_ENV_ALLOWLIST = [
  'CODEX_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
];

// Thin wrapper over the shared filter: fixes in codex's own credential-locator
// allowlist so every call site here doesn't need to repeat it.
function buildChildEnv(opts) {
  return buildChildEnvShared({ ...opts, providerAllowlist: CODEX_ENV_ALLOWLIST });
}

// killTree wired to this file's own log() so a taskkill failure is reported
// with this dispatcher's own message prefix, matching pre-extraction behavior.
function killTree(child, options = {}) {
  return killTreeShared(child, { log, ...options });
}

function installSignalForwarding(child, options = {}) {
  return installSignalForwardingShared(child, { killTreeFn: killTree, exit: (code) => process.exit(code), log, ...options });
}

const USAGE = `codex-dispatch.mjs — dispatch a brief to Codex CLI ("codex exec") and capture the result as JSON.

Usage:
  node codex-dispatch.mjs --brief <path> --cd <path> [--session <threadId>]
                 [--sandbox <mode>] [--skip-git-repo-check] [--model <id>] [--effort <level>]
                 [--timeout <seconds>] [--env-mode filtered|inherit] [--env-passthrough NAME,NAME]
                 [--web] [--previous-result <result.json>] [--detach] [--keep-user-extensions]
  node codex-dispatch.mjs --wait <result.json> [--max-wait <seconds>]
  node codex-dispatch.mjs --wait-retry <result.json> [--max-wait <seconds>]

Required:
  --brief <path>         Path to a text file containing the prompt/brief to send to Codex.
  --cd <path>            Working directory to run "codex exec" in (the target repo), and the
                         directory the touchedFiles git snapshots are taken in. NOT forwarded
                         to "codex exec resume" (which reuses the original session's cwd), but
                         still REQUIRED on a resume and must be the SAME path Phase 1 used --
                         passing a different one audits the wrong directory.

Optional:
  --model <id>          Explicit model, forwarded on fresh and resumed runs.
  --effort <level>      model_reasoning_effort override, forwarded on both runs.
                         Omit to retain runtime default. Verify model support before dispatch;
                         this wrapper does not verify the effective runtime effort.
  --session <threadId>   Resume an existing Codex session/thread (codex exec resume
                         <threadId>) instead of starting a new one. NOTE: on the current
                         Codex CLI, "codex exec resume" does not accept --sandbox or --cd,
                         so those flags are not forwarded when --session is used.
  --sandbox <mode>       Sandbox policy passed to "codex exec -s/--sandbox". One of:
                         read-only, workspace-write, danger-full-access.
                         Default: read-only. Ignored when --session is given.
  --permission-profile <name>  Start the seat under the Codex permission profile <name> ("codex -p <name> exec ...",
                         also on "exec resume") and pass no --sandbox; refused together with --sandbox.
                         The profile file is written by the sequencer (codex-profile.mjs).
  --probes               With a profile: the seat may write and run probe tests in its own copy of the target.
                         Needs --worktree; the target must be the root of a git repository.
  --worktree <path>      The probes copy: built (or reused) here from --cd, passed as -C on a fresh call and
                         used as the child's working folder on a fresh and a resumed call. --cd stays the real
                         target, whose before/after write check still runs. Recorded as worktreePath.
  --skip-git-repo-check  Pass through to codex exec as --skip-git-repo-check. Note:
                         codex-dispatch.mjs also auto-detects whether --cd is a git repo on
                         its own (for touchedFiles tracking), and forwards
                         --skip-git-repo-check to codex automatically whenever it
                         is not — so the run still proceeds even without this
                         flag. For a --cd that is not a git repo, touchedFiles
                         comes from a before/after content-hash inventory
                         instead (snapshot-utils.mjs), regardless of this flag.
  --timeout <seconds>    Kill codex exec (whole process tree on win32, process group on POSIX)
                         if it hasn't closed within this
                         many seconds, and write status "timed-out" instead of "completed" or
                         "error". 0 means unlimited (never times out). Default when omitted:
                         3600 (60 minutes); measured sessions: median 4 min, 99% under 29 min.
                         A codex still running 30 s after its final answer (REVIEW_ANSWER_GRACE_MS
                         overrides) is stopped the same way and the run is "completed" with
                         "stoppedAfterAnswer": true and a WARNING. When its output stays open (a
                         process it started left the tree), or codex had already exited with its
                         output still open, result.json also has "stopIncomplete": true.
  --env-mode <mode>      "filtered" (default) or "inherit". "filtered" passes the spawned
                         codex process only a base OS allowlist, codex's own credential-locator
                         variables (CODEX_HOME; auth itself is file-based under HOME/USERPROFILE,
                         also allowlisted), the proxy and CA variables (HTTP_PROXY, HTTPS_PROXY,
                         ALL_PROXY, NO_PROXY in both cases, NODE_EXTRA_CA_CERTS, NODE_USE_SYSTEM_CA,
                         SSL_CERT_FILE, SSL_CERT_DIR, REQUESTS_CA_BUNDLE, CURL_CA_BUNDLE), and
                         anything named in --env-passthrough -- excluding
                         everything else in this process's environment (AWS_*, GITHUB_TOKEN,
                         database passwords, etc.) that the REVIEWED repository's own code could
                         otherwise read if codex executes a command against it. "inherit" passes
                         the full parent environment unfiltered.
  --env-passthrough <names>  Comma-separated extra environment variable names to allow through
                         under --env-mode filtered (e.g. a provider auth var this allowlist
                         doesn't already cover). Ignored under --env-mode inherit.
  Web record: with --web, result.json "webCalls" lists every web_search item codex reported:
                         {action, queries, url, resultUrls}. queries lists every query of
                         the call (one batched call can carry several; count queries, not
                         entries, against the web cap). resultUrls are the pages the search
                         returned (the seat saw their snippets); url is set when the action
                         opened a page. An empty list means no web search ran.
  Failed runs: result.json "error" starts with codex's own failure events ("codex reported:
                         ...", also listed in "codexErrors"); codex's MCP client log lines
                         ("rmcp::...") are left out of it unless nothing else explains the
                         failure. Any stderr is saved whole to result.stderr.log ("stderrLog").
                         An existing result.json (and result.stderr.log) in the brief's folder
                         is first renamed to result.attempt-<n>.*, so a retry never overwrites
                         earlier evidence.
  --previous-result <path>  On a --session resume, the result.json of the previous call on
                         the same thread; used only to compute usage_delta (this call's own
                         tokens). It never changes what codex runs.
  --final-message-out <path>  Also write finalMessage to this file (UTF-8, no BOM, exact
                         text), e.g. phase1/B-findings.md. Written only when status is
                         "completed"; on any other status an existing file there is left
                         as it was. result.json records the path as "finalMessageOut".
  --web                 Enable Codex's native live web search (the Responses API's
                         web_search tool) by passing --search to "codex". This flag is
                         GLOBAL on the codex CLI and must precede the "exec" subcommand
                         in argv (confirmed empirically: "codex exec --search" is
                         rejected as an unrecognized argument, but "codex --search exec"
                         works and was independently verified to produce real
                         "web search:" tool-call traces and genuinely fetched page
                         content, both on a fresh dispatch and on "exec resume"). Sets
                         result.json's webAccess to true; false when omitted.
  --detach               Start the dispatch as a separate worker process and return at once,
                         so a harness that stops long background shells (low memory) does not
                         stop Codex with it. On Windows the worker is started through WMI
                         (Win32_Process.Create): a plain detached child is still killed with
                         the shell's job there. result.json gets status "running" with
                         detached:true, workerPid and workerLog (dispatch-worker.log next to
                         the brief, where the worker writes what would go to stdout/stderr).
                         The worker keeps PATH and CODEX_HOME from this shell (in
                         dispatch-job.json); other --env-passthrough variables must be set for
                         the user, since the job file never stores them.
  --replace-completed    Run even though the --final-message-out file already exists. Without
                         it the dispatcher refuses (exit 2) before starting, so a duplicate
                         call never replaces a seat's finished answer.
  --run-dir <dir>        A launch made by hand for a review run (a verifier; a verifier folder
                         without it is refused): checks the run's request record auth.json and
                         that OpenAI is an allowed vendor of the run, is recorded in attempts.jsonl before it starts, and an earlier
                         attempt of the same actor with an unknown outcome is launched again only
                         with --redispatch (a possible duplicate charge).
  --keep-user-extensions Start the seat with the user's Codex sub-agents, plugins, apps,
                         skills catalog and MCP servers (outside the read-only sandbox). By default every call (fresh and resumed) passes
                         -c agents.enabled=false, features.multi_agent=false,
                         features.plugins=false, features.apps=false,
                         features.skill_search=false and skills.max_context_tokens=1: a seat
                         is one reviewer, and a spawned agent's tokens are billed but never
                         appear in "usage" (one seat started a 3-level chain that used 6.2M
                         input tokens more than its result.json showed). Every MCP server
                         "codex mcp list --json" reports as enabled is also passed as
                         -c mcp_servers.<name>.enabled=false: such a server (node_repl,
                         cua_repl) runs outside the read-only sandbox. If that list cannot
                         be read, nothing is started. The user's config.toml still loads,
                         so its sandbox settings keep working.
                         result.json "configOverrides" lists what was passed (only approval_policy=never with this flag).
                         "childThreads" lists every agent thread this call spawned, found in
                         CODEX_HOME/sessions ([] when none; null when the scan failed), each
                         with its own usage; a non-empty list is also printed as a WARNING.
  --wait <result.json>   Wait for a detached dispatch. Exit 0 when result.json says completed,
                         1 on any other final status, when the worker is gone while the file
                         still says running (it prints the threadId to resume), or when no
                         result.json appears (nothing was dispatched there), 3 when
                         --max-wait seconds pass first (default 540, under a 10-minute tool
                         limit; 0 waits without limit). It only reads files, so stopping and
                         rerunning it is always safe.
  --wait-retry <result.json>
                         Wait until a "rate-limited" call's retryAfter time (a clock time such
                         as "3:06 PM", this machine's local time), then exit 0 and print the
                         threadId to resume. Exit 3 when --max-wait passes first (default 540,
                         so a foreground call returns before a 10-minute tool limit; 0 waits
                         without limit, for a background shell),
                         2 when the status is not rate-limited or retryAfter is not a clock time.
  -h, --help             Print this message and exit 0.

Output:
  Writes <directory containing --brief>/result.json (atomic write via temp file + rename).
  result.json fields:
    threadId      string|null   Codex session/thread id, if one was observed.
    finalMessage  string        Last agent_message text observed in the event stream.
    touchedFiles  string[]|null List of paths changed/added/removed during the run,
                                 computed from a git status snapshot taken BEFORE the
                                 run and one taken AFTER the run; for a non-git --cd,
                                 from a before/after content hash of every file
                                 (skipping .git/; node_modules too only when the tree
                                 is too large, logged as such). null (not []) when
                                 either probe fails, since an empty array would
                                 wrongly claim "confirmed nothing touched" instead of
                                 "unknown". The git path may under-report a file that
                                 was already dirty before the run and was modified
                                 again during it (the before/after status line can be
                                 identical in that case); the inventory path does not.
    touchedFilesNote string     Present only when touchedFiles is null; explains why
                                 (a git or inventory probe failed).
    modelRequested string|null  --model as passed, unverified against the actual runtime.
    effortRequested string|null --effort as passed, unverified against the actual runtime.
    modelResolved  string|null  The model in the thread's rollout turn_context; null when the
                                 rollout is missing or has none (see selectionNote).
    effortResolved string|null  The effort in the same turn_context ("high", "medium", ...);
                                 "codex-default (not reported)" when no --effort was passed and the
                                 rollout has none (Codex records no effort on its default); null when
                                 the rollout is missing.
    selectionNote  string       States the modelResolved/effortResolved limitation above.
    isolated       false        Always false: Codex's read-only guarantee is its own
                                 --sandbox flag, not a worktree. Present so this shares a
                                 schema with claude-dispatch.mjs's result.json.
    worktreePath   string|null The probes copy (--worktree) of a probes seat, else null.
    mechanism      "profile"|"sandbox"  How the seat was confined: --permission-profile, else --sandbox.
    permissionProfile string|null  The profile name, else null.
    isolationNote  null         Always null, same reason as isolated.
    webAccess      boolean      true when --web was passed (codex was launched with the
                                 global --search flag ahead of "exec"), false otherwise.
                                 Records that the flag was requested, not that a search
                                 actually occurred during the run -- Phase 3's auditor
                                 reads this to decide whether a seat could have verified
                                 a URL-backed claim at all.
    status        "completed"|"error"|"timed-out"|"rate-limited"|"running".
                                 "rate-limited": codex reported a usage or rate limit; the
                                 thread is intact, so resume it (--session threadId) after
                                 "retryAfter" (codex's own text such as "10:51 AM", in that
                                 machine's local time, or null). Exit code is 1 as for an error.
                                 "running" is written as soon
                                 as codex reports its thread (threadId set, finishedAt null) and
                                 replaced when codex exits; a "running" file left behind means
                                 the dispatcher was killed, and its threadId can be resumed.
    error         string        Present when status is "error" or "timed-out"; failure reason.
    usage         object        {input_tokens, cached_input_tokens, cache_write_input_tokens,
                                 output_tokens, reasoning_tokens, estimated_cost_usd, source, raw}
                                 when codex's own turn.completed event was observed
                                 (source: "provider"), or {source: "unavailable"} otherwise
                                 (e.g. killed by --timeout before completion). Fields are
                                 recorded exactly as codex reports them -- cached_input_tokens
                                 is NOT assumed to be a subset of, or additive with,
                                 input_tokens; no derived/combined total is computed here.
                                 "raw" is codex's own turn.completed.usage object verbatim.
                                 estimated_cost_usd is always null: no price table ships with
                                 the skill, so cost is reported in tokens only.
                                 usage is CUMULATIVE for the whole codex thread: a resumed
                                 call reports everything the thread has used so far.
    usage_delta   object        This call's own cost. A fresh thread: the same numbers as usage
                                 (source "fresh-thread"). A resume given --previous-result
                                 <that thread's last result.json>: usage minus that file's
                                 usage (source "delta-from-previous-result"). Otherwise
                                 {source: "unavailable", reason}.

  Session identity: on --session, the resumed run must emit a thread.started event whose
  thread_id equals the requested session. If it does not, the run fails closed with status
  "error" and one of: "session mismatch: requested ... but observed thread_id ..." or "resume
  requested session ... but no thread.started event was observed". A resume is never reported
  completed unless the correct session is confirmed. A THIRD error shape reaches this same
  status "error" without ever running that check: if --session names a thread codex itself
  doesn't recognize (mistyped, or wiped from local session storage), codex exec exits non-zero
  first with an error containing "no rollout found for thread id ..." (and no mention of the
  word "session" at all) -- treat any status:"error" here as a hard stop regardless of which of
  the three shapes it is.

Exit code: 0 on success, non-zero on failure (missing brief/--cd, codex not found or
not authenticated, codex exited non-zero, etc).
`;

function printUsageAndExit(code) {
  process.stdout.write(USAGE);
  process.exit(code);
}

function parseArgs(argv) {
  const args = {
    brief: null,
    cd: null,
    session: null,
    model: null,
    effort: null,
    sandbox: 'read-only',
    sandboxExplicit: false,
    permissionProfile: null,
    probes: false,
    worktree: null,
    skipGitRepoCheck: false,
    timeout: null,
    envMode: 'filtered',
    envPassthrough: [],
    web: false,
    userExtensions: false,
    replaceCompleted: false,
    previousResult: null,
    finalMessageOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const takeValue = () => {
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        throw new RelayError(`${tok} requires a value`);
      }
      return value;
    };
    switch (tok) {
      case '-h':
      case '--help':
        printUsageAndExit(0);
        break;
      case '--brief':
        args.brief = takeValue();
        break;
      case '--previous-result':
        args.previousResult = takeValue();
        break;
      case '--final-message-out':
        args.finalMessageOut = takeValue();
        break;
      case '--cd':
        args.cd = takeValue();
        break;
      case '--session':
        args.session = takeValue();
        break;
      case '--model':
        args.model = takeValue();
        break;
      case '--effort':
        args.effort = takeValue();
        break;
      case '--sandbox':
        args.sandbox = takeValue();
        args.sandboxExplicit = true;
        break;
      case '--permission-profile':
        args.permissionProfile = takeValue();
        break;
      case '--probes':
        args.probes = true;
        break;
      case '--worktree':
        args.worktree = takeValue();
        break;
      case '--timeout':
        args.timeout = takeValue();
        break;
      case '--env-mode':
        args.envMode = takeValue();
        break;
      case '--env-passthrough':
        args.envPassthrough = takeValue().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--skip-git-repo-check':
        args.skipGitRepoCheck = true;
        break;
      case '--web':
        args.web = true;
        break;
      case '--detach':
        args.detach = true;
        break;
      case '--keep-user-extensions':
        args.userExtensions = true;
        break;
      case '--replace-completed':
        args.replaceCompleted = true;
        break;
      case '--run-dir':
        args.runDir = takeValue();
        break;
      case '--redispatch':
        args.redispatch = true;
        break;
      case '--isolate':
        throw new RelayError(
          '--isolate is not a codex-dispatch option; Codex has its own real read-only ' +
            'sandbox (--sandbox read-only) and does not need a disposable worktree'
        );
      default:
        throw new RelayError(`unrecognized argument: ${tok}`);
    }
  }
  if (!args.brief) throw new RelayError('--brief <path> is required');
  if (!args.cd) throw new RelayError('--cd <path> is required');
  const validSandboxModes = ['read-only', 'workspace-write', 'danger-full-access'];
  if (args.permissionProfile !== null) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(args.permissionProfile)) throw new RelayError('--permission-profile must be a profile name (letters, digits, _, . and -)');
    if (args.sandboxExplicit) throw new RelayError('--permission-profile cannot be combined with --sandbox: the profile is the sandbox');
    args.sandbox = null;
  } else if (!validSandboxModes.includes(args.sandbox)) {
    throw new RelayError(
      `--sandbox must be one of ${validSandboxModes.join(', ')}, got "${args.sandbox}"`
    );
  }
  if (args.probes && args.permissionProfile === null) throw new RelayError('--probes needs --permission-profile');
  if (args.probes && !args.worktree) throw new RelayError('--probes needs --worktree <path> for the seat\'s own copy of the target');
  if (args.worktree && !args.probes) throw new RelayError('--worktree is only for a --probes seat');
  if (args.model !== null && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(args.model)) {
    throw new RelayError('--model must be a model ID, not a shell expression');
  }
  if (args.effort !== null && (!/^[a-z][a-z0-9_-]*$/.test(args.effort) || args.effort === 'default')) {
    throw new RelayError('--effort must be a level token; omit it for default effort');
  }
  if (args.timeout !== null) {
    // Above 2147483 s the timer overflows and fires at once.
    if (!/^[0-9]+$/.test(args.timeout) || Number(args.timeout) > 2147483) {
      throw new RelayError('--timeout must be a whole number of seconds between 0 and 2147483, 0 for unlimited');
    }
    args.timeout = Number(args.timeout);
  } else {
    // 3600 s: measured, 99% of 1,242 sessions ended under 29 minutes.
    args.timeout = DEFAULT_TIMEOUT_S;
  }
  if (args.envMode !== 'filtered' && args.envMode !== 'inherit') {
    throw new RelayError('--env-mode must be "filtered" or "inherit"');
  }
  for (const name of args.envPassthrough) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new RelayError(`--env-passthrough: "${name}" is not a valid environment variable name`);
    }
  }
  return args;
}

class RelayError extends Error {}

function log(msg) {
  process.stderr.write(`relay: ${msg}\n`);
}

// For the small git probes below; the codex exec run itself streams via spawnCli too (see runCodex).
function runCapture(cmd, args, cwd, env = process.env, timeoutMs = Number(process.env.REVIEW_PROBE_TIMEOUT_MS) || 120000, { start = spawnCli, kill = killTreeShared } = {}) {
  return new Promise((resolve) => {
    const child = start(cmd, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    // A probe that never answers (a hung "codex mcp list") would keep this process, and a detached worker, alive forever.
    const timer = setTimeout(() => {
      timedOut = true;
      Promise.resolve(hasExited(child) ? null : kill(child)).finally(() => done({ code: -1, stdout, stderr: `${stderr}${cmd} ${args.slice(-3).join(' ')} did not finish in ${Math.round(timeoutMs / 1000)} s; it was stopped`, timedOut: true }));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    // After a timeout the kill closes the child too: the timeout result is the one reported.
    child.on('error', (err) => { if (!timedOut) done({ code: -1, stdout, stderr: String(err) }); });
    child.on('close', (code) => { if (!timedOut) done({ code, stdout, stderr }); });
  });
}

async function isGitRepo(cwd) {
  // No git at all: the target is read as a plain folder (content hashes), as before; only a repository git refuses to open
  // is an error. "git --version" tells the two apart in any language.
  if ((await runCapture('git', ['--version'], cwd)).code !== 0) return false;
  const res = await runCapture('git', ['rev-parse', '--git-dir'], cwd, { ...process.env, ...GIT_C_LOCALE });
  try {
    return gitRepoFromProbe(res, cwd);
  } catch (err) {
    throw new RelayError(err.message);
  }
}

async function gitStatusPorcelain(cwd) {
  // -z gives NUL-delimited paths, never quoted/octal-escaped for spaces or non-ASCII bytes.
  const res = await runCapture('git', ['status', '--porcelain', '-z'], cwd);
  if (res.code !== 0) {
    throw new RelayError(`git status --porcelain -z failed in ${cwd}: ${res.stderr.trim()}`);
  }
  return res.stdout;
}

// { code, paths } per record, paths has length 2 for rename/copy
// ([newPath, oldPath], two consecutive NUL-terminated -z fields), else 1.
// Structured, not joined-then-split, so a filename containing " -> " isn't
// misparsed as a rename.
function parsePorcelainRecords(porcelainZ) {
  const records = [];
  const fields = porcelainZ.split('\0').filter((f) => f.length > 0);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const code = field.slice(0, 2);
    const path = field.slice(3); // strip the 2-char status code + 1 space
    const isRenameOrCopy = /^[RC]/.test(code[0]) || /^[RC]/.test(code[1]);
    if (isRenameOrCopy) {
      const oldPath = fields[++i] ?? '';
      records.push({ code, paths: [path, oldPath] });
    } else {
      records.push({ code, paths: [path] });
    }
  }
  return records;
}

function parsePorcelainPaths(record) {
  return new Set(record.paths);
}

// Keyed on code+paths, not just paths: a status-code-only change (" M" -> "MM")
// is still a real diff. NUL-joined since it's the one byte -z guarantees absent from a path.
function recordKey(record) {
  return record.code + '\0' + record.paths.join('\0');
}

// Reliable against a clean baseline; can under-report a path already dirty before
// the run and touched again (before/after status can be byte-identical).
function diffTouchedFiles(beforePorcelainZ, afterPorcelainZ) {
  const beforeRecords = parsePorcelainRecords(beforePorcelainZ);
  const afterRecords = parsePorcelainRecords(afterPorcelainZ);
  const beforeKeys = new Set(beforeRecords.map(recordKey));
  const afterKeys = new Set(afterRecords.map(recordKey));
  const changedRecords = [
    ...beforeRecords.filter((r) => !afterKeys.has(recordKey(r))),
    ...afterRecords.filter((r) => !beforeKeys.has(recordKey(r))),
  ];
  const result = new Set();
  for (const record of changedRecords) {
    for (const p of parsePorcelainPaths(record)) result.add(p);
  }
  return [...result].sort();
}

async function readBrief(briefPath) {
  try {
    return await fs.readFile(briefPath, 'utf8');
  } catch (err) {
    throw new RelayError(`could not read --brief file "${briefPath}": ${err.message}`);
  }
}

async function checkCdExists(cdPath) {
  try {
    const st = await fs.stat(cdPath);
    if (!st.isDirectory()) {
      throw new RelayError(`--cd "${cdPath}" exists but is not a directory`);
    }
  } catch (err) {
    if (err instanceof RelayError) throw err;
    throw new RelayError(`--cd path "${cdPath}" not found: ${err.message}`);
  }
}

// Spawns codex exec (fresh or resume), feeds the brief over stdin, parses the JSONL stream.
// forceSkipGitCheck: set when --cd isn't a git repo, so codex still runs
// without --skip-git-repo-check needing to be typed explicitly.
//
// --search is a GLOBAL codex flag, not an "exec" subcommand flag (confirmed:
// "codex exec --search" is rejected as an unrecognized argument; "codex
// --search exec ..." works). It must be the first element, ahead of "exec",
// on both the fresh and resume argv shapes -- pushing it anywhere after
// "exec" reproduces that rejection.
// A review seat is one reviewer: no spawned sub-agents (their tokens never reach this thread's
// usage), and none of the user's plugins, apps or skills catalog. Each key is in Codex's config
// reference; the user's config.toml still loads, so its sandbox settings keep working.
export const CODEX_DEFAULT_EFFORT = 'codex-default (not reported)';

// The effort a seat ran with: the rollout's own, else (Codex writes none on its default) a marker when none was asked for;
// null only when the rollout could not be read.
export function resolvedEffort(rolloutText, effortRequested) {
  if (rolloutText === null) return null;
  return rolloutEffort(rolloutText) ?? (effortRequested ? null : CODEX_DEFAULT_EFFORT);
}

// approval_policy "never" makes a sandbox denial final: no escalation request, whatever approvals_reviewer the user's config sets.
const APPROVAL_OVERRIDE = 'approval_policy=never';
const SEAT_CONFIG_OVERRIDES = [
  APPROVAL_OVERRIDE,
  'agents.enabled=false',
  'features.multi_agent=false',
  'features.plugins=false',
  'features.apps=false',
  'features.skill_search=false',
  'skills.max_context_tokens=1',
];

// The user's MCP servers run outside the Codex sandbox (a node_repl or cua_repl server runs code with the user's own rights,
// and a server can hold a key), so a review seat starts with every configured server off. Codex has no switch for all of
// them: each is turned off by name, from "codex mcp list --json" (an array of { name, enabled, ... }).
export function mcpOffOverrides(listJson) {
  let list;
  try {
    list = JSON.parse(String(listJson ?? '').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new RelayError(`"codex mcp list --json" did not print JSON (${err.message})`);
  }
  if (!Array.isArray(list)) throw new RelayError('"codex mcp list --json" did not print a list of servers');
  const names = list.filter((s) => s && s.enabled !== false).map((s) => String(s?.name ?? ''));
  const bad = names.find((n) => !/^[A-Za-z0-9_-]+$/.test(n));
  if (bad !== undefined) throw new RelayError(`the Codex MCP server name "${bad}" cannot be turned off by a -c override (only letters, digits, _ and -)`);
  return names.map((n) => `mcp_servers.${n}.enabled=false`);
}

// Listed under the seat's own overrides: a plugin's server is already off with features.plugins=false, and Codex rejects an
// enabled=false override for a server that only a plugin defines ("invalid transport").
async function listMcpOverrides(cd) {
  const r = await runCapture('codex', [...SEAT_CONFIG_OVERRIDES.flatMap((o) => ['-c', o]), 'mcp', 'list', '--json'], cd);
  if (r.code !== 0) throw new RelayError(`"codex mcp list --json" exited ${r.code}: ${r.stderr.trim().split(/\r?\n/).slice(-1)[0] ?? ''}`);
  return mcpOffOverrides(r.stdout);
}

function buildCodexArgs({ cd, session, sandbox, permissionProfile = null, skipGitRepoCheck, forceSkipGitCheck, model, effort, web, userExtensions = false, mcpOverrides = [] }) {
  const args = [];
  // -p is a top-level option, so it precedes exec (and "exec resume"); a profile seat passes no -s.
  if (permissionProfile) args.push('-p', permissionProfile);
  if (web) args.push('--search');
  args.push('exec');
  if (session) {
    args.push('resume', session);
  } else {
    args.push('-C', cd);
    if (!permissionProfile) args.push('-s', sandbox);
  }
  if (model) args.push('--model', model);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  // Hosted web search stays off unless the run asked for web (--search above). The installed CLI validates this key: web_search = disabled | cached | indexed | live.
  if (!web) args.push('-c', 'web_search=disabled');
  // --keep-user-extensions keeps the user's agents, plugins and servers; approvals stay off either way.
  for (const o of userExtensions ? [APPROVAL_OVERRIDE] : [...SEAT_CONFIG_OVERRIDES, ...mcpOverrides]) args.push('-c', o);
  if (skipGitRepoCheck || forceSkipGitCheck) args.push('--skip-git-repo-check');
  args.push('--json', '-');
  return args;
}

// The codex adapter: its --json events carry the thread, the agent's messages, the usage, web calls and failures.
async function runCodex(options) {
  const { briefText, cd, timeout, envMode, envPassthrough } = options;
  const state = { threadId: null, finalMessage: null, usage: null, badLines: [], codexErrors: [], webCalls: [] };
  // The same stderr, written as it arrives, so a sequencer can count failures while the seat still runs.
  if (options.liveStderrPath) {
    try { writeFileSync(options.liveStderrPath, ''); } catch (err) { log(`could not start ${options.liveStderrPath}: ${err.message}`); }
  }
  const run = await runCli({
    command: 'codex', args: buildCodexArgs(options), cwd: cd, env: buildChildEnv({ envMode, envPassthrough }), input: briefText,
    timeoutS: timeout, log, exit: (code) => process.exit(code), onSpawn: options.onSpawn ?? (() => {}),
    onStderr: (chunk) => {
      if (!options.liveStderrPath) return;
      try { appendFileSync(options.liveStderrPath, chunk); } catch { /* live log is best effort; the full stderr is saved at the end */ }
    },
    onLine: (line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        state.badLines.push(trimmed);
        return false;
      }
      if (evt.type === 'thread.started' && typeof evt.thread_id === 'string') {
        state.threadId = evt.thread_id;
        if (options.onThreadStarted) options.onThreadStarted(state.threadId);
      } else if (evt.type === 'item.completed' && evt.item && evt.item.type === 'agent_message' && typeof evt.item.text === 'string') {
        state.finalMessage = evt.item.text;
      } else if (evt.type === 'turn.completed' && evt.usage && typeof evt.usage === 'object') {
        state.usage = evt.usage;
        // A codex that keeps running after its answer (it can hang after its Stop hook) is stopped, and the answer kept.
        return state.finalMessage !== null && state.finalMessage.trim() !== '';
      } else if (evt.type === 'item.completed' && evt.item && evt.item.type === 'web_search') {
        // Shape observed from codex 0.156: {query, action: {type, query? | queries?, url?}, results: [{url, ...}]}.
        // A batched call lists every query in action.queries; its top-level query is a shortened "..." summary.
        const it = evt.item;
        const queries = Array.isArray(it.action?.queries)
          ? it.action.queries.filter((q) => typeof q === 'string' && q !== '')
          : [it.action?.query || it.query].filter((q) => typeof q === 'string' && q !== '');
        state.webCalls.push({
          action: it.action?.type ?? null,
          queries,
          url: it.action?.url ?? null,
          resultUrls: Array.isArray(it.results) ? it.results.map((r) => r?.url).filter((u) => typeof u === 'string') : [],
        });
      } else if (evt.type === 'error' || evt.type === 'turn.failed') {
        const text = describeCodexError(evt.type === 'error' ? evt.message : evt.error?.message);
        if (text && !state.codexErrors.includes(text)) state.codexErrors.push(text);
      }
      return false;
    },
  }).catch((err) => { throw new RelayError(err.message); });
  return { ...state, ...run };
}

// codex --json reports a failed turn on stdout ("error" / "turn.failed" events); its message is
// often the provider's JSON body, e.g. {"status":400,"error":{"message":"..."}}.
function describeCodexError(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const body = JSON.parse(raw);
    const inner = body?.error?.message;
    if (typeof inner === 'string') return `${body.status ? `HTTP ${body.status}: ` : ''}${inner}`;
  } catch {
    // Not JSON: the message is already plain text.
  }
  return raw.trim();
}

// Only codex's MCP client logger ("rmcp::..."); any other line that mentions MCP stays visible.
const MCP_STDERR_RE = /\brmcp::/;
const MAX_ERROR_STDERR_CHARS = 4000;

// The error field leads with codex's own failure events, then stderr without MCP connector lines
// (a broken connector, such as one with an expired key, can fill stderr and hide the real cause).
// The full stderr is in result.stderr.log (stderrLog), so nothing filtered here is lost.
function composeRunError(prefix, codexResult, stderrLog = null) {
  const parts = [prefix];
  if (codexResult.codexErrors?.length > 0) parts.push(`codex reported: ${codexResult.codexErrors.join(' | ')}`);
  const lines = codexResult.stderr.split(/\r?\n/).filter((l) => l.trim() !== '');
  const mcp = lines.filter((l) => MCP_STDERR_RE.test(l)).length;
  const clip = (s) => (s.length > MAX_ERROR_STDERR_CHARS ? `...${s.slice(-MAX_ERROR_STDERR_CHARS)}` : s);
  const rest = lines.filter((l) => !MCP_STDERR_RE.test(l)).join('\n');
  if (rest) parts.push(`stderr: ${clip(rest)}`);
  if (mcp > 0 && (rest || codexResult.codexErrors?.length > 0)) {
    parts.push(`(${mcp} stderr line(s) from MCP connectors not shown)`);
  } else if (mcp > 0) {
    // Nothing else to go on: show the connector lines rather than an empty error.
    parts.push(`stderr (MCP connector lines only): ${clip(lines.join('\n'))}`);
  }
  if (stderrLog) parts.push(`full stderr: ${stderrLog}`);
  return parts.join('\n');
}

// Maps the raw turn.completed.usage event (or its absence) to result.json's
// "usage" field, with explicit provenance. Never assumes a relationship
// between cached_input_tokens and input_tokens (e.g. that one is a subset of
// the other) -- codex's own event does not disclose that, so the fields are
// recorded exactly as reported, with no derived/combined total computed here.
// "raw" keeps codex's own event verbatim, so a reader can recover the exact original shape.
function buildUsageField(rawUsage) {
  if (!rawUsage) {
    return { source: 'unavailable' };
  }
  return {
    input_tokens: rawUsage.input_tokens ?? null,
    cached_input_tokens: rawUsage.cached_input_tokens ?? null,
    cache_write_input_tokens: rawUsage.cache_write_input_tokens ?? null,
    output_tokens: rawUsage.output_tokens ?? null,
    reasoning_tokens: rawUsage.reasoning_output_tokens ?? null,
    estimated_cost_usd: null,
    source: 'provider',
    raw: rawUsage,
  };
}

const USAGE_DELTA_KEYS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_tokens'];

// Codex reports usage cumulatively for a thread, so a resumed call's own cost is its total minus
// the previous call's total on the same thread; a fresh thread's total is already its own cost.
function buildUsageDelta(usage, { session, threadId, previous }) {
  if (usage.source !== 'provider') return { source: 'unavailable', reason: 'no usage reported for this call' };
  const pick = (u) => Object.fromEntries(USAGE_DELTA_KEYS.map((k) => [k, u[k] ?? null]));
  if (!session) return { ...pick(usage), source: 'fresh-thread' };
  if (!previous) return { source: 'unavailable', reason: 'resumed thread: pass --previous-result <the last result.json of this thread>' };
  if (previous.threadId !== threadId || previous.usage?.source !== 'provider') {
    return { source: 'unavailable', reason: '--previous-result is not a completed result for this thread' };
  }
  const delta = {};
  for (const k of USAGE_DELTA_KEYS) {
    const now = usage[k];
    const before = previous.usage[k];
    delta[k] = Number.isFinite(now) && Number.isFinite(before) ? now - before : null;
  }
  return { ...delta, source: 'delta-from-previous-result' };
}

// Fails closed rather than trusting whatever thread_id the child emits: a
// resume must echo back the exact requested id, or a caller can silently get
// a fresh, context-free session instead of the one it asked to resume.
function checkSessionIdentity({ session, observedThreadId }) {
  if (!observedThreadId) {
    return session
      ? `resume requested session "${session}" but no thread.started event was observed on the ` +
          `resumed run — cannot confirm the correct session actually continued`
      : `no thread.started event was observed on stdout — cannot confirm a session was started`;
  }
  if (session && observedThreadId !== session) {
    return (
      `session mismatch: requested "${session}" but observed thread_id "${observedThreadId}" — ` +
      `codex may have silently started a different session instead of resuming the requested one`
    );
  }
  return null; // confirmed: session identity is sound
}

// Every result.json write from either dispatcher carries these keys (plus its
// own session-id key: threadId here, sessionId in claude-dispatch.mjs), so
// review-protocol.md's manifest fields always exist regardless of which
// runtime dispatched a seat. touchedFilesNote and error are conditional.
//
// startedAt/finishedAt/durationMs/timeoutS are stamped here, by this script,
// not authored by the orchestrator or any model -- deterministic code owns
// timing data. "usage" is populated from codex's own turn.completed event
// when one was observed (source: "provider"); {source: "unavailable"}
// otherwise (e.g. the process was killed by --timeout before completing, or
// codex's event stream omitted the event for some other reason). See
// buildUsageField() above and docs/design/structured-artifacts.md.
// Codex enforces its own sandbox, so a read-only run is read-only for file tools and the shell alike.
function codexReadOnly(args) {
  const readOnly = args.permissionProfile ? !args.probes : args.sandbox === 'read-only';
  return readOnly ? { fileTools: 'enforced', shell: 'enforced', cwd: 'target' } : null;
}

// The fields every result file carries about how the seat was confined and where its probes copy is.
function confinementFields(args) {
  return {
    worktreePath: args.probes && args.worktree ? path.resolve(args.worktree) : null,
    mechanism: args.permissionProfile ? 'profile' : 'sandbox',
    permissionProfile: args.permissionProfile ?? null,
  };
}

const RESULT_REQUIRED_KEYS = [
  'finalMessage', 'touchedFiles',
  'modelRequested', 'effortRequested', 'modelResolved', 'effortResolved', 'selectionNote',
  'isolated', 'worktreePath', 'isolationNote', 'status',
  'startedAt', 'finishedAt', 'durationMs', 'timeoutS',
  'usage',
  'envMode',
  'webAccess',
];

// Provider fields for both foreground and detached in-progress records.
function runningRecord(args, { startedAt, threadId = null, worker = null, child = null, dispatch = null }) {
  return {
    threadId, finalMessage: '', touchedFiles: null,
    touchedFilesNote: 'run still in progress; touchedFiles is computed when codex exits',
    modelRequested: args.model, effortRequested: args.effort,
    modelResolved: null, effortResolved: null,
    selectionNote: 'Requested flags are recorded; the JSON event stream does not verify effective model or effort.',
    isolated: false, isolationNote: null, ...confinementFields(args),
    webAccess: args.web,
    host: null, transport: 'cli', readOnly: codexReadOnly(args),
    status: 'running',
    startedAt, finishedAt: null, durationMs: null, timeoutS: args.timeout,
    usage: buildUsageField(null), envMode: args.envMode, dispatchProtocol: 2,
    ...(worker ?? {}),
    ...(child ?? {}),
    ...(dispatch ? { dispatch } : {}),
  };
}

const { runDetach, runWait, runWaitRetry, runJob } = createDetachHandlers({
  scriptPath: fileURLToPath(import.meta.url), dispatch, runningRecord, atomicWriteJson, RelayError, log,
  workerEnvNames: ['PATH', 'CODEX_HOME', 'REVIEW_SEAT_JOB'],
});

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) printUsageAndExit(0);
  try {
    if (argv[0] === '--wait') return await runWait(argv.slice(1));
    if (argv[0] === '--wait-retry') return await runWaitRetry(argv.slice(1));
    if (argv[0] === '--job') return await runJob(argv[1]);
  } catch (err) {
    if (err instanceof RelayError) {
      log(err.message);
      process.exit(2);
    }
    throw err;
  }
  return dispatch(argv);
}

// Why a seat must not start for its Codex configuration, or null. A probes seat's own copy is checked too: it can write there.
async function seatConfigProblem(args) {
  if (process.platform !== 'win32' && args.permissionProfile === null) return null;
  try {
    codexHomeFor({ env: process.env });
    if (args.permissionProfile === null) return null;
    for (const cwd of [args.cd, args.worktree].filter(Boolean)) {
      const problem = await legacySandboxProblem({ env: process.env, cwd });
      if (problem) return problem;
    }
  } catch (err) {
    if (!(err instanceof ProfileError)) throw err;
    return err.message;
  }
  return null;
}

async function dispatch(argv, { worker = null } = {}) {
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();

  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof RelayError) {
      // The error goes last and alone: the full help would scroll it off the screen.
      process.stderr.write('Run with --help for every option.\n');
      log(err.message);
      process.exit(2);
    }
    throw err;
  }
  const configProblem = await seatConfigProblem(args);
  if (configProblem) {
    log(configProblem);
    if (worker) {
      await atomicWriteJson(path.join(path.dirname(path.resolve(args.brief)), 'result.json'), {
        ...runningRecord(args, { startedAt, worker, dispatch: { state: 'not-spawned' } }), status: 'error', error: configProblem, finishedAt: new Date().toISOString(),
      });
    }
    process.exit(2);
  }
  if (!args.runDir && !worker) {
    const refusal = await ungatedRoleRefusal(args.brief);
    if (refusal) { log(refusal); process.exit(2); }
  }
  if (args.runDir && !worker) {
    try {
      const gate = await gateHandLaunch({ runDir: args.runDir, brief: args.brief, model: args.model, provider: 'openai', redispatch: args.redispatch === true });
      if (gate.attached) {
        log(`attached to the launch recorded at ${gate.since} (${gate.key}); not launched again, add --redispatch to open a new attempt`);
        process.exit(0);
      }
    } catch (err) {
      if (!(err instanceof GateError) && !(err instanceof RunDescriptorError)) throw err;
      log(`${err.message}${err.next ? `; next: ${err.next}` : ''}`);
      process.exit(2);
    }
  }
  if (args.detach && !worker) {
    try {
      return await runDetach(args, argv);
    } catch (err) {
      if (!(err instanceof RelayError)) throw err;
      log(err.message);
      process.exit(1);
    }
  }

  const briefDir = path.dirname(path.resolve(args.brief));
  const resultPath = path.join(briefDir, 'result.json');
  // Read --previous-result first: when it is this folder's result.json, the retry below renames it.
  let previousText = null;
  let previousError = null;
  if (args.previousResult) {
    try {
      previousText = await fs.readFile(args.previousResult, 'utf8');
    } catch (err) {
      previousError = err;
    }
  }
  // A detached worker's parent already kept the earlier result and wrote the placeholder it now replaces.
  if (worker) {
    await atomicWriteJson(resultPath, runningRecord(args, { startedAt, worker }));
  } else {
    if (!args.replaceCompleted) {
      const refusal = await completedRunRefusal(args.finalMessageOut);
      if (refusal) {
        log(refusal);
        process.exit(2);
      }
    }
    const kept = await preserveEarlierResult(resultPath);
    if (kept) log(`kept the earlier result.json as ${path.basename(kept)}`);
  }
  // How far the call got: intent (written before the CLI starts), spawned, receipt (a thread id was seen), not-spawned.
  let dispatchState = null;
  const timingFields = (usage = null) => {
    const finishedAt = new Date().toISOString();
    return {
      startedAt, finishedAt, durationMs: Date.now() - startedAtMs,
      timeoutS: args.timeout,
      usage: buildUsageField(usage),
      envMode: args.envMode,
    };
  };

  const writeErrorResult = async (message) => {
    try {
      await atomicWriteJson(resultPath, {
        threadId: null,
        finalMessage: '',
        touchedFiles: null,
        touchedFilesNote: 'dispatch failed before touched-files tracking completed',
        modelRequested: args.model, effortRequested: args.effort,
        modelResolved: null, effortResolved: null,
        selectionNote: 'Requested flags are recorded; the JSON event stream does not verify effective model or effort.',
        isolated: false, isolationNote: null, ...confinementFields(args),
        webAccess: args.web,
        host: null, transport: 'cli', readOnly: codexReadOnly(args),
        ...(worker ?? {}),
        ...(dispatchState ? { dispatch: dispatchState } : {}),
        status: 'error',
        error: message,
        ...timingFields(),
      });
    } catch (writeErr) {
      log(`additionally failed to write result.json: ${writeErr.message}`);
    }
  };

  let briefText;
  let cdAbs;
  try {
    cdAbs = path.resolve(args.cd);
    await checkCdExists(cdAbs);
    briefText = await readBrief(args.brief);
  } catch (err) {
    const msg = err instanceof RelayError ? err.message : String(err);
    log(msg);
    await writeErrorResult(msg);
    process.exit(1);
  }

  let gitTracked = false;
  let beforeStatus = null;
  let beforeInventory = null;
  let dependenciesCovered = true;
  let touchedFilesNote;
  try {
    gitTracked = await isGitRepo(cdAbs);
  } catch (err) {
    // A repository git refuses to open is not reviewed as a plain folder.
    log(err.message);
    await writeErrorResult(err.message);
    process.exit(1);
  }
  // A probes seat works in its own copy of the target; the real target stays --cd, so the write check below still watches it.
  let seatCwd = cdAbs;
  if (args.probes) {
    const copy = path.resolve(args.worktree);
    const refusal = !gitTracked
      ? `--probes needs a git repository at --cd "${cdAbs}"; a seat never runs probes in the real target`
      : null;
    const setup = refusal ? { ok: false, reason: refusal } : await setupIsolatedWorktree(cdAbs, copy, { allowWorktreeChanges: true });
    if (!setup.ok) {
      const msg = `probes copy refused: ${setup.reason}`;
      log(msg);
      await writeErrorResult(msg);
      process.exit(1);
    }
    seatCwd = copy;
  }
  try {
    try {
      // Content hashes see a write to a file that was already dirty, to a new file inside an untracked folder and to an
      // ignored one, none of which a change in `git status` shows.
      const baseline = await hashWriteInventory(cdAbs);
      beforeInventory = baseline.files;
      dependenciesCovered = baseline.dependenciesCovered;
      if (!dependenciesCovered) log(DEPENDENCIES_NOTE);
    } catch (err) {
      if (!gitTracked) throw err;
      // Too many files to hash: git status still works at any size, with the weaker check.
      beforeStatus = await gitStatusPorcelain(cdAbs);
    }
  } catch (err) {
    gitTracked = false;
    beforeInventory = null;
    touchedFilesNote = `baseline capture failed, touchedFiles tracking disabled: ${err.message}`;
    log(touchedFilesNote);
  }

  // Written as soon as codex names its thread, so a dispatch killed from outside (low memory, a
  // stopped background task) still leaves a threadId to resume instead of starting over.
  let runningWrite = Promise.resolve();
  // A detached worker records the codex child's pid, so a worker killed with SIGKILL does not leave the seat running unseen.
  let child = null;
  let spawnedChild = null;
  let lastThreadId = null;
  const writeRunningResult = (threadId) => {
    lastThreadId = threadId;
    // Chained: the spawn and thread-start writes share one temp file, so two at once collide on its rename.
    runningWrite = runningWrite.then(() => atomicWriteJson(resultPath, runningRecord(args, { startedAt, threadId, worker, child, dispatch: dispatchState })))
      .catch((err) => log(`could not write the in-progress result.json: ${err.message}`));
  };

  let codexResult;
  let mcpOverrides = [];
  let cliVersion = null;
  try {
    if (!args.userExtensions) {
      mcpOverrides = await listMcpOverrides(cdAbs).catch((err) => {
        throw new RelayError(`${err.message}; a seat runs with every MCP server off, so nothing was started (update the Codex CLI until "codex mcp list --json" works)`);
      });
    }
    cliVersion = await readCliVersion('codex', { cwd: cdAbs, env: buildChildEnv({ envMode: args.envMode, envPassthrough: args.envPassthrough }) });
    // Written and awaited before the CLI starts: a crash after this point may have sent the call, one before it cannot have.
    dispatchState = { state: 'intent', at: new Date().toISOString() };
    if (worker) await atomicWriteJson(resultPath, runningRecord(args, { startedAt, threadId: null, worker, dispatch: dispatchState }));
    codexResult = await runCodex({
      mcpOverrides,
      onThreadStarted: (threadId) => {
        dispatchState = { ...dispatchState, state: 'receipt', at: new Date().toISOString() };
        writeRunningResult(threadId);
      },
      onSpawn: (spawned) => {
        // A spawn that failed leaves no pid; its error arrives next and the dispatch stays at intent.
        if (Number.isInteger(spawned.pid)) dispatchState = { ...dispatchState, state: 'spawned', childPid: spawned.pid, at: new Date().toISOString() };
        spawnedChild = { childPid: spawned.pid, childStartToken: processStartToken(spawned.pid), childStartedAt: new Date().toISOString(), ...(spawned.reviewRunId ? { childRunId: spawned.reviewRunId } : {}) };
        if (!worker) return;
        child = spawnedChild;
        writeRunningResult(lastThreadId);
      },
      liveStderrPath: path.join(briefDir, 'result.stderr.live.log'),
      briefText,
      cd: seatCwd,
      session: args.session,
      model: args.model,
      effort: args.effort,
      sandbox: args.sandbox,
      permissionProfile: args.permissionProfile,
      skipGitRepoCheck: args.skipGitRepoCheck,
      forceSkipGitCheck: !gitTracked, // --cd already known not to be a git repo
      web: args.web,
      userExtensions: args.userExtensions,
      timeout: args.timeout,
      envMode: args.envMode,
      envPassthrough: args.envPassthrough,
    });
  } catch (err) {
    const msg = err instanceof RelayError ? err.message : String(err);
    log(msg);
    await runningWrite;
    // Still at intent: the CLI was never started (the spawn failed or an argument was refused first).
    if (dispatchState?.state === 'intent') dispatchState = { ...dispatchState, state: 'not-spawned' };
    await writeErrorResult(msg);
    process.exit(1);
  }
  // The final write below must land after the in-progress one, never race it.
  await runningWrite;

  if (codexResult.badLines.length > 0) {
    log(
      `${codexResult.badLines.length} non-JSON line(s) on codex stdout were ignored ` +
        `(first: ${codexResult.badLines[0].slice(0, 200)})`
    );
  }

  let touchedFiles = null;
  if (beforeInventory) {
    try {
      touchedFiles = diffInventories(beforeInventory, (await hashWriteInventory(cdAbs, { includeDependencies: dependenciesCovered })).files);
    } catch (err) {
      touchedFilesNote = `after-run file inventory failed, touchedFiles will be null: ${err.message}`;
      log(touchedFilesNote);
      touchedFiles = null;
    }
  } else if (beforeStatus !== null) {
    try {
      const afterStatus = await gitStatusPorcelain(cdAbs);
      touchedFiles = diffTouchedFiles(beforeStatus, afterStatus);
    } catch (err) {
      touchedFilesNote = `git after-run status failed, touchedFiles will be null: ${err.message}`;
      log(touchedFilesNote);
      touchedFiles = null;
    }
  }

  const baseFields = {
    threadId: codexResult.threadId, touchedFiles, cliVersion,
    modelRequested: args.model, effortRequested: args.effort,
    modelResolved: null, effortResolved: null,
    selectionNote: 'modelResolved and effortResolved come from the thread rollout (turn_context), null when it is missing.',
    // Codex's read-only guarantee is its own sandbox or profile, not a worktree; only a probes seat has a copy.
    isolated: false, isolationNote: null, ...confinementFields(args),
    webAccess: args.web,
    host: null, transport: 'cli', readOnly: codexReadOnly(args),
    ...(worker ?? {}),
    ...(dispatchState ? { dispatch: dispatchState } : {}),
    ...timingFields(codexResult.usage),
  };
  if (touchedFiles === null && touchedFilesNote) {
    baseFields.touchedFilesNote = touchedFilesNote;
  } else if (!dependenciesCovered) {
    baseFields.touchedFilesNote = DEPENDENCIES_NOTE;
  }
  let previous = null;
  if (args.previousResult) {
    try {
      if (previousError) throw previousError;
      previous = JSON.parse(previousText.replace(/^\uFEFF/, ''));
    } catch (err) {
      log(`--previous-result unreadable, usage_delta will be unavailable: ${err.message}`);
    }
  }
  baseFields.usage_delta = buildUsageDelta(baseFields.usage, {
    session: args.session, threadId: codexResult.threadId, previous,
  });
  baseFields.configOverrides = args.userExtensions ? [APPROVAL_OVERRIDE] : [...SEAT_CONFIG_OVERRIDES, ...mcpOverrides];
  // Spawned agents bill the same account but are not in "usage"; list them so the cost is not hidden.
  const sessionsDir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  baseFields.childThreads = await findChildThreads(codexResult.threadId, startedAtMs, sessionsDir).catch((err) => {
    log(`could not scan ${sessionsDir} for spawned agents: ${err.message}`);
    return null;
  });
  const rolloutText = await findThreadRollout(codexResult.threadId, sessionsDir)
    .then(async (file) => (file ? fs.readFile(file, 'utf8') : null))
    .catch((err) => {
      log(`could not read the model from the rollout in ${sessionsDir}: ${err.message}`);
      return null;
    });
  baseFields.modelResolved = rolloutText === null ? null : rolloutModel(rolloutText);
  baseFields.effortResolved = resolvedEffort(rolloutText, baseFields.effortRequested);
  if (baseFields.childThreads?.length > 0) {
    const input = baseFields.childThreads.reduce((s, c) => s + (c.usage?.input_tokens ?? 0), 0);
    log(`WARNING: codex spawned ${baseFields.childThreads.length} agent thread(s) using ${input} more input tokens, not counted in "usage"; see childThreads`);
  }

  if (codexResult.codexErrors.length > 0) baseFields.codexErrors = codexResult.codexErrors;
  // The Windows job object: what the CLI left running and was stopped, or why no job could be used.
  if (codexResult.leftoversStopped) baseFields.leftoversStopped = codexResult.leftoversStopped;
  if (codexResult.jobRefused !== undefined) baseFields.jobRefused = codexResult.jobRefused;
  // A CLI that may still run keeps its identity in the record, so a later step can find it.
  if (codexResult.killFailed) Object.assign(baseFields, spawnedChild, { killFailed: true, stopIncomplete: true });
  if (codexResult.exitedOutputOpen) {
    baseFields.stopIncomplete = true;
    log('WARNING: codex exec exited without an answer, but its output stayed open: a process it started may still be running; check the process list');
  }
  if (codexResult.stoppedAfterAnswer) {
    baseFields.stoppedAfterAnswer = true;
    if (codexResult.exitedBeforeStop) {
      baseFields.stopIncomplete = true;
      log(`WARNING: codex exec exited after its final answer, but its output was still open ${codexResult.stoppedAtTimeout ? 'when its --timeout ended' : `${answerGraceMs() / 1000} s later`}: a process it started may still be running; check the process list. The answer was kept`);
    } else {
      log(`WARNING: codex exec was still running ${codexResult.stoppedAtTimeout ? 'when its --timeout ended' : `${answerGraceMs() / 1000} s`} after its final answer; it was stopped and the answer kept`);
      if (codexResult.stopIncomplete) {
        baseFields.stopIncomplete = true;
        log('WARNING: its output stayed open after the stop: a process it started may still be running; check the process list');
      }
    }
  }
  // With --web, every web search the seat ran, so a TRUST-BOUNDARY hit can be checked against it.
  if (args.web) baseFields.webCalls = codexResult.webCalls;
  let stderrLog = null;
  if (codexResult.stderr.trim() !== '') {
    stderrLog = path.join(briefDir, 'result.stderr.log');
    try {
      await fs.writeFile(stderrLog, codexResult.stderr, 'utf8');
      baseFields.stderrLog = stderrLog;
    } catch (err) {
      log(`could not write ${stderrLog}: ${err.message}`);
      stderrLog = null;
    }
  }
  if (codexResult.stderr.trim() === '' || stderrLog !== null) await fs.rm(path.join(briefDir, 'result.stderr.live.log'), { force: true });

  if (codexResult.timedOut) {
    const msg = `codex exec killed after exceeding --timeout ${args.timeout}s`;
    log(msg);
    await atomicWriteJson(resultPath, {
      ...baseFields,
      finalMessage: codexResult.finalMessage || '',
      status: 'timed-out',
      error: msg,
    });
    process.exit(1);
  }

  if (codexResult.code !== 0) {
    const msg = composeRunError(`codex exec exited with code ${codexResult.code}`, codexResult, stderrLog);
    log(msg);
    // An account limit is a wait, not a broken run: the thread survives and can be resumed later.
    const limit = codexResult.codexErrors.find((e) => USAGE_LIMIT_RE.test(e));
    const limited = limit
      ? { status: 'rate-limited', retryAfter: RETRY_AT_RE.exec(limit)?.[1] ?? null,
          retryAfterNote: 'as printed by the Codex CLI, in that machine\'s local time; null when codex gave no time' }
      : { status: 'error' };
    await atomicWriteJson(resultPath, {
      ...baseFields,
      finalMessage: codexResult.finalMessage || '',
      ...limited,
      error: msg,
    });
    process.exit(1);
  }

  if (codexResult.finalMessage === null) {
    const msg = composeRunError('codex exec exited 0 but no agent_message event was observed on stdout', codexResult, stderrLog);
    log(msg);
    await atomicWriteJson(resultPath, {
      ...baseFields,
      finalMessage: '',
      status: 'error',
      error: msg,
    });
    process.exit(1);
  }

  // A seat always answers with text; an empty last message is a failed turn, and writing it to
  // --final-message-out would leave a 0-byte answer file that later steps misread.
  if (codexResult.finalMessage.trim() === '') {
    const msg = composeRunError('codex exec exited 0 but its last agent_message was empty; resume the same thread to ask again', codexResult, stderrLog);
    log(msg);
    await atomicWriteJson(resultPath, {
      ...baseFields,
      finalMessage: '',
      status: 'error',
      error: msg,
    });
    process.exit(1);
  }

  const identityError = checkSessionIdentity({
    session: args.session,
    observedThreadId: codexResult.threadId,
  });
  if (identityError) {
    log(identityError);
    await atomicWriteJson(resultPath, {
      ...baseFields,
      finalMessage: codexResult.finalMessage,
      status: 'error',
      error: identityError,
    });
    process.exit(1);
  }

  if (args.finalMessageOut) {
    const outPath = path.resolve(args.finalMessageOut);
    try {
      await writeFinalMessage(outPath, codexResult.finalMessage);
      baseFields.finalMessageOut = outPath;
    } catch (err) {
      const msg = `could not write --final-message-out ${outPath}: ${err.message}`;
      log(msg);
      await atomicWriteJson(resultPath, {
        ...baseFields,
        finalMessage: codexResult.finalMessage,
        status: 'error',
        error: msg,
      });
      process.exit(1);
    }
  }

  await atomicWriteJson(resultPath, {
    ...baseFields,
    finalMessage: codexResult.finalMessage,
    status: 'completed',
  });

  process.stdout.write(`relay: done. result written to ${resultPath}\n`);
  process.exit(0);
}

// Lets the test file import the pure functions below without triggering a live
// run. pathToFileURL, not string concat: a hand-built file:// URL is missing
// the third slash a Windows drive letter needs and silently never matches.
const isDirectRun =
  isMainModule(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    log(`unexpected failure: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}

export {
  runCapture,
  buildCodexArgs,
  SEAT_CONFIG_OVERRIDES,
  findChildThreads,
  parsePorcelainRecords,
  parsePorcelainPaths,
  diffTouchedFiles,
  checkSessionIdentity,
  parseArgs,
  RelayError,
  installSignalForwarding,
  RESULT_REQUIRED_KEYS,
  codexReadOnly,
  DEFAULT_MAX_WAIT_S,
  retryDeadline,
  spawnCli,
  buildChildEnv,
  buildUsageField,
  buildUsageDelta,
  killTree,
};
