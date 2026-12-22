#!/usr/bin/env node
// Local reviewer preferences. Runtime availability is checked before dispatch.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { catalog, isSupportedPair, PROVIDERS } from './provider-catalog.mjs';
import { isMainModule, renameRetry } from './path-utils.mjs';
import { PROBES_HELD, seatLayoutProblem } from './codex-profile.mjs';
import { experimentalWarnings, inferProviderByPrefix, modelIdentity } from './model-identity.mjs';
import { findCopies, duplicateCopyProblem } from './copy-detect.mjs';

const SKILLS = ['pair-review', 'cross-review'];
// Every name a run.json or a saved config may carry: the product name Cross-Array is cross-review.
const SKILL_ALIASES = Object.freeze({ 'cross-array': 'cross-review' });
export const HISTORICAL_SKILLS = Object.freeze([...SKILLS, ...Object.keys(SKILL_ALIASES)]);
const MODES = ['collaborate', 'adversarial', 'none'];
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const EFFORT = /^[a-z][a-z0-9_-]*$/;

export const PAIR_REVIEW_DEPRECATION = 'Pair-Review is deprecated and still works in this release. For new reviews use /cross-review and pick two different models from the same vendor. Existing reports stay readable. Removal will be announced before a future major release.';

// The notice for a skill name; only Pair-Review has one.
export function deprecationFor(skill) {
  return canonicalSkill(skill) === 'pair-review' ? PAIR_REVIEW_DEPRECATION : null;
}

export function canonicalSkill(skill) {
  return Object.hasOwn(SKILL_ALIASES, skill) ? SKILL_ALIASES[skill] : skill;
}

export function configPath(skill, env = process.env, home = os.homedir()) {
  const name = canonicalSkill(skill);
  if (!SKILLS.includes(name)) throw new Error('Unknown review skill');
  const root = env.REVIEW_SKILLS_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'review-skills');
  if (!path.isAbsolute(root)) throw new Error('Configuration directory must be absolute');
  return path.join(root, `${name}.json`);
}

// A user's own bug checklists live next to the saved choices, never in the repository: <config dir>/checklists/<NAME>.md, one "- item" per line.
export function checklistDir(env = process.env, home = os.homedir()) {
  return path.join(path.dirname(configPath(SKILLS[0], env, home)), 'checklists');
}

// REVIEW.md copies the user approved with `review-run rules-write`: {"version":1,"approved":[{"path","sha256","at"}]}, outside every repository.
export function approvedRulesFile(env = process.env, home = os.homedir()) {
  return path.join(path.dirname(configPath(SKILLS[0], env, home)), 'review-rules-approved.json');
}

// The approved entries; none when the file is missing. A file that does not parse throws, so the caller can warn.
export async function readApprovedRules(file = approvedRulesFile()) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const doc = JSON.parse(text.replace(/^\uFEFF/, ''));
  return Array.isArray(doc?.approved) ? doc.approved.filter((e) => typeof e?.path === 'string' && typeof e?.sha256 === 'string') : [];
}

const CHECKLIST_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export async function listChecklists(dir) {
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter((f) => f.endsWith('.md') && CHECKLIST_FILE_RE.test(f.slice(0, -3))).map((f) => f.slice(0, -3)).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const out = [];
  for (const name of names) out.push({ name, items: (await readChecklist(dir, name)).items.length });
  return out;
}

export async function readChecklist(dir, name) {
  if (!CHECKLIST_FILE_RE.test(name)) throw new Error('A checklist name is letters, digits, "-" or "_" (up to 40 characters)');
  let text;
  try {
    text = await fs.readFile(path.join(dir, `${name}.md`), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`No checklist "${name}" in ${dir}`);
    throw err;
  }
  const items = text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '').split(/\r?\n/).map((l) => /^\s*[-*]\s+(.+?)\s*$/.exec(l)?.[1]).filter(Boolean);
  return { name, items };
}

function defaultRuntime(provider) {
  return Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider].runtimes[0] : null;
}

// The provider the catalog lists a model under, when exactly one does; a given provider that conflicts is refused.
export function inferProvider(model, provider = undefined) {
  const hits = Object.entries(PROVIDERS).filter(([, p]) => p.models.some((m) => m.id === model)).map(([name]) => name);
  if (hits.length !== 1) return provider;
  if (provider !== undefined && provider !== hits[0]) throw new Error(`Model ${model} is listed under provider ${hits[0]} in the catalog, not ${provider}`);
  return hits[0];
}

// A seat's provider for a model: the catalog's, else the one given, else the one the id's prefix names, else the saved seat's own;
// a model outside the catalog with none of these (nothing saved either) is refused.
function seatProvider(model, provider, saved) {
  const found = inferProvider(model, provider) ?? inferProviderByPrefix(model) ?? saved;
  if (found === undefined || found === null) throw new Error(`Model ${model} is not in the catalog and its provider cannot be told from its name: give --a-provider or --b-provider (anthropic or openai)`);
  return found;
}

// Warnings for models outside the catalog: they run, but are experimental and never qualified.
export function configWarnings(config) {
  return experimentalWarnings({ A: config?.reviewers?.A, B: config?.reviewers?.B });
}

export function defaultRuntimeOf(provider) {
  return defaultRuntime(provider);
}

function normalizeConfig(config, skill) {
  if (!config || typeof config.skill !== 'string' || canonicalSkill(config.skill) !== canonicalSkill(skill)) throw new Error('Unsupported configuration version or wrong skill');
  if (config.version === 2) return { ...structuredClone(config), skill: canonicalSkill(skill) };
  if (config.version !== 1) throw new Error('Unsupported configuration version or wrong skill');
  const migrated = structuredClone(config);
  migrated.version = 2;
  migrated.skill = canonicalSkill(skill);
  for (const seat of Object.values(migrated.reviewers || {})) {
    if (seat && !seat.runtime) seat.runtime = defaultRuntime(seat.provider);
  }
  return migrated;
}

function validateSeat(seat, role) {
  if (!seat || typeof seat.provider !== 'string' || !TOKEN.test(seat.provider) ||
      typeof seat.runtime !== 'string' || !TOKEN.test(seat.runtime) ||
      !isSupportedPair(seat.provider, seat.runtime) || typeof seat.model !== 'string' ||
      !TOKEN.test(seat.model) || seat.model === 'inherit' || typeof seat.effort !== 'string' ||
      !EFFORT.test(seat.effort)) {
    throw new Error(`Invalid reviewer ${role}; supply explicit provider, runtime, model, and effort or default`);
  }
}

// saved: the config is a saved default; cross-review cannot keep lite (mode none) as one, a run may still be lite.
export function validateConfig(config, skill, { saved = false } = {}) {
  const name = canonicalSkill(skill);
  const normalized = normalizeConfig(config, name);
  if (!MODES.includes(normalized.mode) || (name === 'cross-review' && normalized.mode === 'collaborate')) {
    throw new Error('Invalid review mode');
  }
  if (saved && name === 'cross-review' && normalized.mode === 'none') {
    throw new Error('Invalid review mode: cross-review cannot keep mode none as a saved default; lite is chosen per run');
  }
  for (const role of ['A', 'B']) validateSeat(normalized.reviewers?.[role], role);
  const { A, B } = normalized.reviewers;
  const sameVendor = A.provider === B.provider;
  if (name === 'pair-review' || sameVendor) {
    // Two distinct models of one vendor: Pair-Review's rules, also taken by Cross-Array in its same-vendor mode.
    const label = name === 'pair-review' ? 'Pair review' : 'Cross review';
    const vendors = { anthropic: 'claude', openai: 'codex' };
    if (!sameVendor || vendors[A.provider] === undefined || A.runtime !== vendors[A.provider] || B.runtime !== vendors[B.provider]) {
      throw new Error(`${label} requires two reviewers from one vendor: both anthropic/claude or both openai/codex`);
    }
    if (modelIdentity(A.model, A.provider).id === modelIdentity(B.model, B.provider).id) {
      throw new Error(`${label} requires two distinct models${name === 'pair-review' ? '' : ' when both seats use one vendor'} (aliases of one model count as one)`);
    }
  } else {
    // Seat A is a Claude reviewer and seat B a Codex one; no other layout has a defined dispatch path.
    if (A.provider !== 'anthropic' || A.runtime !== 'claude') {
      throw new Error('Cross review requires seat A to run on the Claude harness (provider anthropic, runtime claude)');
    }
    if (B.runtime !== 'codex') {
      throw new Error('Cross review requires seat B to run through codex-dispatch.mjs (provider openai, runtime codex)');
    }
  }
  return normalized;
}

export async function readConfig(file, skill) {
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch (err) { throw new SyntaxError(`${file} is not valid JSON (${err.message}); fix it or run reset`); }
  // A file saved by an older version (an OpenCode seat, say) no longer validates: name it and the way out.
  try { return validateConfig(parsed, skill, { saved: true }); }
  catch (err) { throw new Error(`${file} holds saved choices this version cannot use (${err.message}); run reset, then setup`); }
}

function emptyConfig(skill) {
  return {
    version: 2, skill, mode: skill === 'pair-review' ? 'collaborate' : 'adversarial',
    reviewers: {
      A: { provider: 'anthropic', runtime: 'claude', model: '', effort: 'default' },
      B: skill === 'pair-review'
        ? { provider: 'anthropic', runtime: 'claude', model: '', effort: 'default' }
        : { provider: 'openai', runtime: 'codex', model: '', effort: 'default' },
    },
  };
}

export function resolveConfig(saved, skill, options = {}) {
  const config = saved ? structuredClone(validateConfig(saved, skill)) : emptyConfig(skill);
  if (options.mode !== undefined) config.mode = options.mode;
  for (const role of ['A', 'B']) {
    const key = role.toLowerCase();
    const seat = config.reviewers[role];
    const providerKey = `${key}-provider`;
    const runtimeKey = `${key}-runtime`;
    const provider = options[key] === undefined ? options[providerKey] : seatProvider(options[key], options[providerKey], saved ? seat.provider : undefined);
    if (provider !== undefined && provider !== seat.provider) {
      seat.provider = provider;
      seat.runtime = defaultRuntime(seat.provider);
      seat.model = '';
      seat.effort = 'default';
    }
    if (options[runtimeKey] !== undefined && options[runtimeKey] !== seat.runtime) {
      seat.runtime = options[runtimeKey];
      seat.model = '';
      seat.effort = 'default';
    }
    if (options[key] !== undefined && options[key] !== seat.model) {
      seat.model = options[key];
      seat.effort = 'default';
    }
    if (options[`${key}-effort`] !== undefined) seat.effort = options[`${key}-effort`];
  }
  return validateConfig(config, skill);
}

export const PRESETS = Object.freeze({
  quick: { effort: 'low', falsification: false },
  standard: { effort: null, falsification: false },
  deep: { effort: 'high', falsification: true },
});

// A preset fills only what the run left unset: an effort still `default` after resolveConfig was neither given nor saved for this model.
export function applyPreset(config, preset, options = {}) {
  const spec = PRESETS[preset];
  if (!spec) throw new Error(`Unknown preset: ${preset}; use quick, standard or deep`);
  const out = { config: structuredClone(config), falsification: options.falsification === true, auditorEffort: options['auditor-effort'] ?? null, applied: [], kept: [] };
  if (spec.effort !== null) {
    for (const role of ['A', 'B']) {
      const flag = `${role.toLowerCase()}-effort`;
      const seat = out.config.reviewers[role];
      if (options[flag] !== undefined) out.kept.push(`seat ${role} effort ${seat.effort} (given with --${flag})`);
      else if (seat.effort !== 'default') out.kept.push(`seat ${role} effort ${seat.effort} (saved)`);
      else {
        seat.effort = spec.effort;
        out.applied.push(`seat ${role} effort ${spec.effort}`);
      }
    }
    if (options.auditor !== undefined && options['auditor-effort'] === undefined) {
      out.auditorEffort = spec.effort;
      out.applied.push(`auditor effort ${spec.effort}`);
    }
  }
  if (spec.falsification && !out.falsification) {
    out.falsification = true;
    out.applied.push('deep verify on');
  }
  return out;
}

const NATIVE_RUNTIME_OF_HOST = { 'claude-code': 'claude', codex: 'codex' };

// The seats file ready.mjs --host reads, built from a resolved configuration: an actor whose runtime is the host's own
// is a native agent unless transport says cli; every other runtime runs through its CLI. The auditor repeats seat A unless --auditor names another model (of another vendor too).
// --env ROLE=NAME,NAME, --env-mode ROLE=filtered|inherit and --use-api-key ROLE (each once per role) as run.json env settings.
export function seatEnv(options = {}) {
  const out = {};
  const roleOf = (role, flag) => {
    if (!['A', 'B', 'auditor'].includes(role)) throw new Error(`${flag} takes a role first: A, B or auditor`);
    return (out[role] ??= {});
  };
  const once = (env, key, flag, role) => {
    if (env[key] !== undefined) throw new Error(`${flag} given twice for ${role}`);
  };
  for (const value of options.env ?? []) {
    const m = /^([^=]+)=(.+)$/.exec(value);
    if (!m) throw new Error('--env takes ROLE=NAME,NAME (variable names, never values)');
    const env = roleOf(m[1], '--env');
    once(env, 'pass', '--env', m[1]);
    env.pass = m[2].split(',').map((s) => s.trim()).filter(Boolean);
    const bad = env.pass.find((n) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
    if (bad !== undefined) throw new Error(`--env ${m[1]}: "${bad}" is not a variable name (names only, never NAME=value)`);
  }
  for (const value of options['env-mode'] ?? []) {
    const m = /^([^=]+)=(filtered|inherit)$/.exec(value);
    if (!m) throw new Error('--env-mode takes ROLE=filtered or ROLE=inherit');
    const env = roleOf(m[1], '--env-mode');
    once(env, 'mode', '--env-mode', m[1]);
    env.mode = m[2];
  }
  for (const role of options['use-api-key'] ?? []) {
    const env = roleOf(role, '--use-api-key');
    once(env, 'apiKey', '--use-api-key', role);
    env.apiKey = true;
  }
  return out;
}

// --probes ROLE (each once, A or B): the roles whose Codex CLI seat may write and run probe tests in its own copy of the target.
export function seatProbes(options = {}) {
  const roles = [];
  for (const role of options.probes ?? []) {
    if (!['A', 'B'].includes(role)) throw new Error('--probes takes a role: A or B (the auditor never runs probes)');
    if (roles.includes(role)) throw new Error(`--probes given twice for ${role}`);
    roles.push(role);
  }
  if (roles.length > 0) throw new Error(`--probes: ${PROBES_HELD}; run the seat without --probes (it keeps its read-only profile)`);
  return roles;
}

export function buildSeats(config, host, { transport = null, repoOnly = false, falsification = false, auditorModel = null, auditorProvider = null, auditorEffort = null, env = {}, exchange = null, probes = [], preflight = false, platform = process.platform, allowHeldProbes = false } = {}) {
  const nativeRuntime = NATIVE_RUNTIME_OF_HOST[host];
  if (!nativeRuntime) throw new Error('--host must be claude-code or codex');
  if (transport !== null && !['native', 'cli'].includes(transport)) throw new Error('--transport must be native or cli');
  if (auditorModel !== null && !/^[^\s]+$/.test(auditorModel)) throw new Error('--auditor must be one model id with no spaces');
  if (auditorEffort !== null && auditorModel === null) throw new Error('--auditor-effort needs --auditor');
  if (auditorProvider !== null && auditorModel === null) throw new Error('--auditor-provider needs --auditor');
  if (auditorProvider !== null && !Object.hasOwn(PROVIDERS, auditorProvider)) throw new Error(`--auditor-provider takes ${Object.keys(PROVIDERS).join(' or ')}`);
  const { A, B } = config.reviewers;
  // The auditor's provider: the catalog's for the model, else --auditor-provider, else seat A's.
  const auditorOn = auditorModel === null ? A.provider : (inferProvider(auditorModel, auditorProvider ?? undefined) ?? A.provider);
  const actor = (seat) => ({
    provider: seat.provider, runtime: seat.runtime, model: seat.model,
    effort: seat.effort === 'default' ? null : seat.effort,
    transport: seat.runtime === nativeRuntime ? (transport ?? (preflight ? 'cli' : 'native')) : 'cli',
  });
  if (auditorOn !== A.provider) {
    const id = modelIdentity(auditorModel, auditorOn).id;
    const clash = [['A', A], ['B', B]].find(([, s]) => modelIdentity(s.model, s.provider).id === id);
    if (clash) throw new Error(`--auditor ${auditorModel} is the same model as seat ${clash[0]}; the auditor must differ from both seats`);
  }
  const auditor = auditorModel === null ? actor(A)
    : { ...actor(auditorOn === A.provider ? A : { provider: auditorOn, runtime: defaultRuntime(auditorOn), model: auditorModel, effort: 'default' }), model: auditorModel, effort: auditorEffort };
  const seats = {
    seatA: actor(A), seatB: actor(B), auditor,
    flags: { falsification, mode: config.mode, repoOnly: repoOnly === true, ...(typeof exchange === 'boolean' ? { exchange } : {}) },
  };
  // An auditor on seat A's provider takes seat A's setting unless it has its own; one on another provider has only its own.
  for (const [role, key] of [['A', 'seatA'], ['B', 'seatB'], ['auditor', 'auditor']]) {
    const own = env[role] ?? (role === 'auditor' && auditorOn === A.provider ? env.A : undefined);
    if (!own) continue;
    if (seats[key].transport !== 'cli') {
      if (env[role]) throw new Error(`the environment options for ${role} apply to a CLI actor only; ${role} runs as a native agent (use --transport cli)`);
      continue;
    }
    if (own.apiKey && seats[key].runtime !== 'claude') throw new Error(`--use-api-key ${role}: ANTHROPIC_API_KEY is for a Claude CLI actor; name the variable with --env ${role}=NAME instead`);
    seats[key].env = { ...own };
  }
  // Set after the auditor copy of seat A is made, so the auditor never carries it.
  for (const role of probes) {
    const seat = seats[`seat${role}`];
    if (seat.runtime !== 'codex' || seat.transport !== 'cli') throw new Error(`probes applies to a Codex CLI seat only; seat ${role} is ${seat.runtime === 'codex' ? 'a native Codex agent (use --transport cli)' : `a ${seat.runtime} seat`}`);
    seat.probes = true;
  }
  const layout = seatLayoutProblem({ platform, preflight, allowProbes: allowHeldProbes, seats: { A: seats.seatA, B: seats.seatB, auditor: seats.auditor } });
  if (layout !== null) throw new Error(`${layout.message}; ${layout.next}`);
  return seats;
}

export async function writeConfig(file, config) {
  const normalized = validateConfig(config, config.skill, { saved: true });
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(normalized, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await renameRetry(temp, file);
  } finally {
    try { await fs.unlink(temp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

export function parseOptions(argv) {
  const [command = 'show', ...rest] = argv;
  if (!['show', 'setup', 'resolve', 'reset', 'catalog', 'seats', 'checklists', '--help'].includes(command)) throw new Error('Unknown command');
  const options = {};
  const allowed = ['a', 'b', 'a-effort', 'b-effort', 'a-provider', 'b-provider', 'a-runtime', 'b-runtime', 'mode', 'skill'];
  if (command === 'checklists') allowed.push('name');
  if (command === 'seats') allowed.push('host', 'transport', 'out', 'auditor', 'auditor-provider', 'auditor-effort', 'env', 'env-mode', 'use-api-key', 'preset', 'exchange', 'probes');
  const repeatable = command === 'seats' ? ['env', 'env-mode', 'use-api-key', 'probes'] : [];
  if (rest.includes('--help') || rest.includes('-h')) return { command: '--help', options: {} };
  for (let i = 0; i < rest.length; i += 2) {
    if (repeatable.includes(rest[i]?.replace(/^--/, '')) && rest[i].startsWith('--')) {
      if (!rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`${rest[i]} requires a value`);
      (options[rest[i].slice(2)] ??= []).push(rest[i + 1]);
      continue;
    }
    if (command === 'seats' && (rest[i] === '--repo-only' || rest[i] === '--falsification' || rest[i] === '--replace' || rest[i] === '--preflight')) {
      const flag = rest[i].slice(2);
      if (options[flag]) throw new Error(`Duplicate option: ${rest[i]}`);
      options[flag] = true;
      i -= 1;
      continue;
    }
    const key = rest[i].replace(/^--/, '');
    if (!rest[i].startsWith('--') || !allowed.includes(key)) throw new Error(`Unknown option: ${rest[i]}`);
    if (options[key] !== undefined) throw new Error(`Duplicate option: ${rest[i]}`);
    if (!rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`${rest[i]} requires a value`);
    options[key] = rest[i + 1];
  }
  if (options.preset !== undefined && !Object.hasOwn(PRESETS, options.preset)) throw new Error(`Unknown preset: ${options.preset}; use quick, standard or deep`);
  if (options.exchange !== undefined && !['on', 'off'].includes(options.exchange)) throw new Error('--exchange takes on or off');
  if (!['setup', 'resolve', 'seats', 'checklists'].includes(command) && Object.keys(options).some((key) => key !== 'skill')) throw new Error(`${command} takes no options`);
  return { command, options };
}

// The skill a command acts for: --skill, else the folder this script sits in when that is cross-review or pair-review.
export function skillFor(options, folder) {
  const skill = options.skill ?? folder;
  if (!SKILLS.includes(canonicalSkill(skill))) throw new Error(`this folder is named "${folder}", not cross-review or pair-review: pass --skill cross-review or --skill pair-review`);
  return skill;
}

// Notices printed on stdout (never stderr: Windows PowerShell 5.1 treats stderr output as a failure): the Pair-Review
// deprecation and, on a machine holding two copies of this skill, the duplicate-copy report.
async function noticeFields(skill, env = process.env) {
  const out = {};
  const deprecation = deprecationFor(skill);
  if (deprecation !== null) out.deprecation = deprecation;
  const running = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const problem = duplicateCopyProblem(await findCopies({ skill, home: env.REVIEW_SKILLS_HOME || os.homedir() }), { running });
  if (problem !== null) out.duplicateCopies = problem;
  return out;
}

function warningFields(config) {
  const warnings = configWarnings(config);
  return warnings.length > 0 ? { warnings } : {};
}

async function main() {
  const folder = path.basename(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
  const { command, options } = parseOptions(process.argv.slice(2));
  const needsSkill = !['--help', 'catalog', 'checklists'].includes(command);
  const skill = needsSkill ? skillFor(options, folder) : folder;
  delete options.skill;
  if (command === '--help') {
    process.stdout.write('review-config.mjs show|catalog|setup|resolve|seats|checklists|reset\n' +
      'checklists [--name NAME]: lists your own bug checklists (<config dir>/checklists/NAME.md, one "- item" per line, never in the repository), or prints one so its items can go into the task packet as hypotheses.\n' +
      'seats: --host claude-code|codex [--transport native|cli] [--repo-only] [--falsification] [--preflight (the seats file of a Preflight run)] [--preset quick|standard|deep (this run only: effort low or high on seats left on default; deep also turns on deep verify)] [--auditor MODEL [--auditor-provider anthropic|openai] [--auditor-effort LEVEL] (a model of another vendor than seat A adds that vendor to the recipients)] [--env ROLE=NAME,NAME] [--env-mode ROLE=filtered|inherit] [--use-api-key ROLE] [--probes ROLE (held: refused for now, see references/configuration.md)] [--exchange on|off (this run only; the default is on for a review whose packet Profile includes Code, off otherwise; Preflight always runs it)] [--out FILE [--replace]] [--a MODEL --b MODEL --a-effort LEVEL --b-effort LEVEL --mode MODE, and the other resolve overrides, for this run only]: prints (or writes) the seats file ready.mjs --host reads, built from the saved choices.\n' +
      'setup/resolve: --a-provider PROVIDER --a-runtime RUNTIME --a MODEL [--a-effort LEVEL] (same for B) [--mode MODE]\n' +
      'setup saves; resolve overrides for one run without saving; reset removes only this skill config.\n');
    return;
  }
  if (command === 'checklists') {
    const dir = checklistDir();
    if (options.name) {
      const { items } = await readChecklist(dir, options.name);
      process.stdout.write(items.map((item) => `- ${item}`).join('\n') + '\n');
    } else {
      process.stdout.write(JSON.stringify({ dir, checklists: await listChecklists(dir) }, null, 2) + '\n');
    }
    return;
  }
  if (command === 'catalog') { process.stdout.write(JSON.stringify(catalog(), null, 2) + '\n'); return; }
  const file = configPath(skill);
  if (command === 'reset') {
    await fs.rm(file, { force: true });
    process.stdout.write(JSON.stringify({ path: file, configured: false }) + '\n');
    return;
  }
  const saved = await readConfig(file, skill);
  if (command === 'show') {
    process.stdout.write(JSON.stringify({ path: file, configured: saved !== null, config: saved, ...warningFields(saved), ...(await noticeFields(skill)) }, null, 2) + '\n');
    return;
  }
  let config = resolveConfig(saved, skill, options);
  if (command === 'seats') {
    if (!options.host) throw new Error('seats needs --host claude-code or --host codex');
    if (options.exchange === 'on' && config.mode === 'none') throw new Error('--exchange on conflicts with mode none (lite skips the exchange); drop one');
    let falsification = options.falsification === true;
    let auditorEffort = options['auditor-effort'] ?? null;
    if (options.preset !== undefined) {
      const preset = applyPreset(config, options.preset, options);
      ({ config, falsification, auditorEffort } = preset);
      const kept = preset.kept.length ? `; kept as set: ${preset.kept.join(', ')}` : '';
      process.stderr.write(`review-config: note: preset ${options.preset}: ${preset.applied.join(', ') || 'nothing to change'}${kept}.\n`);
    }
    const seats = buildSeats(config, options.host, { transport: options.transport ?? null, repoOnly: options['repo-only'] === true, falsification, auditorModel: options.auditor ?? null, auditorProvider: options['auditor-provider'] ?? null, auditorEffort, env: seatEnv(options), exchange: options.exchange === undefined ? null : options.exchange === 'on', probes: seatProbes(options), preflight: options.preflight === true });
    // The manifest's selection_source: "saved" when the seat's model came from the saved choices, "explicit" when this run
    // chose another model, provider or runtime (an effort override alone keeps the saved model).
    for (const role of ['A', 'B']) {
      const overridden = ['', '-provider', '-runtime'].some((suffix) => options[`${role.toLowerCase()}${suffix}`] !== undefined);
      seats[`seat${role}`].selectionSource = saved !== null && !overridden ? 'saved' : 'explicit';
    }
    const text = JSON.stringify(seats, null, 2) + '\n';
    for (const warning of experimentalWarnings({ A: seats.seatA, B: seats.seatB, auditor: seats.auditor })) process.stderr.write(`review-config: WARNING: ${warning}\n`);
    const seatVendors = [seats.seatA.provider, seats.seatB.provider];
    if (!seatVendors.includes(seats.auditor.provider)) process.stderr.write(`review-config: note: the auditor runs on ${seats.auditor.provider} (${seats.auditor.model}), a vendor neither seat uses; recipients (the vendors that may receive any part of the target): ${[...new Set([...seatVendors, seats.auditor.provider])].sort().join(', ')}\n`);
    // No effort is chosen for the user; the note says where Codex takes its default from, which the rollout may not report.
    for (const role of ['A', 'B']) {
      const seat = seats[`seat${role}`];
      if (seat.runtime === 'codex' && seat.transport === 'cli' && !seat.effort) {
        process.stderr.write(`review-config: note: seat ${role} (codex) runs on its default effort: model_reasoning_effort in the user's Codex config.toml, else the model's own default; --${role.toLowerCase()}-effort <level> sets one for this run\n`);
      }
    }
    // A native agent starts with whatever the host loads into every agent (the user's global instructions, memory).
    const native = [['seat A', seats.seatA], ['seat B', seats.seatB], ['the auditor', seats.auditor]].filter(([, s]) => s?.transport === 'native').map(([n]) => n);
    if (native.length > 0) process.stderr.write(`review-config: note: ${native.join(', ')} ${native.length === 1 ? 'runs as a native agent and also sees' : 'run as native agents and also see'} the host's own instructions and memory (told to treat them as unchecked context); use --transport cli where that matters\n`);
    if (options.out) {
      try {
        // --replace: switching a seat's transport before ready check; run.json keeps its own copy, so a run already started is unchanged.
        await fs.mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
        await fs.writeFile(path.resolve(options.out), text, { flag: options.replace === true ? 'w' : 'wx' });
      } catch (err) {
        if (err.code === 'EEXIST') throw new Error(`${path.resolve(options.out)} already exists: choose a new --out path, or add --replace to overwrite it`);
        throw err;
      }
      process.stdout.write(JSON.stringify({ seatsFile: path.resolve(options.out) }) + '\n');
    } else {
      process.stdout.write(text);
    }
    return;
  }
  if (command === 'setup' && skill === 'cross-review' && config.mode === 'none') {
    throw new Error('cross-review cannot save mode none as its default: lite is chosen per run with the lite word or seats --mode none; run reset first if a saved file holds it');
  }
  if (command === 'setup') await writeConfig(file, config);
  process.stdout.write(JSON.stringify({ path: file, saved: command === 'setup', config, ...warningFields(config), ...(command === 'setup' ? await noticeFields(skill) : {}) }, null, 2) + '\n');
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => { process.stderr.write(`review-config: ${err.message}\n`); process.exitCode = 1; });
}
