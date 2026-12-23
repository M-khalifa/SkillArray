// Private staging for a Preflight run: each seat gets its own folder holding the staged inputs and nothing else.
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { digestFolder, digestOf, PlanRecordError } from './plan-record.mjs';
import { isInsidePath } from './path-utils.mjs';
import { formatScreen, screenClean, screenFolder } from './secret-screen.mjs';

export const INPUT_KINDS = ['plan', 'basis', 'ticket', 'requirements', 'evidence'];
const REQUIRED_KINDS = ['plan', 'basis'];
const FORBIDDEN_NAME = /^(?:run\.json|task-packet\.md|[AB]-(?:findings|rebuttals)[^/\\]*|.*\.refused\.md|seat-to-audit.*|plan-[0-9a-f-]{36}\.json)$/i;
const POLICY_NAME = 'preflight-policy.json';

export class StageError extends Error {}

export function stageRootOf(runDir) {
  return `${path.resolve(runDir)}-stage`;
}

export function seatStageDir(runDir, role) {
  return path.join(stageRootOf(runDir), `seat-${role}`);
}

async function isDir(p) {
  return fs.stat(p).then((s) => s.isDirectory(), () => false);
}

const CLAIM_MARKER = 'blueprint-coverage-claim';
const CLAIM_NAME = /^coverage-claim\.md$/i;
const CLAIM_JSON_NAME = /^(?:trace|requirements)\.json$/i;

// Blueprint's coverage claim must not reach a seat: by name, by its marker anywhere in the first 64 KB, or as its trace and requirement files.
async function claimProblem(file, name) {
  if (CLAIM_NAME.test(name)) return 'is named like the Blueprint coverage claim';
  const handle = await fs.open(file, 'r');
  let head;
  try {
    const buf = Buffer.alloc(65536);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    head = buf.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
  if (head.includes(CLAIM_MARKER)) return `holds the Blueprint coverage claim marker (${CLAIM_MARKER})`;
  if (CLAIM_JSON_NAME.test(name) && /"tool"\s*:\s*"blueprint-|"planDigest"\s*:/.test(head)) return 'is a Blueprint trace or requirement file';
  return null;
}

async function copyTree(from, to, kind) {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (entry.isSymbolicLink()) throw new StageError(`${source} is a link; only regular files are staged`);
    if (FORBIDDEN_NAME.test(entry.name)) throw new StageError(`${source} is named like a run or record file (${entry.name}); it is not staged under ${kind}`);
    if (entry.isFile()) {
      const why = await claimProblem(source, entry.name);
      if (why) throw new StageError(`${source} ${why}: the Blueprint coverage claim is withheld from the reviewers; keep it outside the inputs folder`);
    }
    if (entry.isDirectory()) await copyTree(source, path.join(to, entry.name), kind);
    else if (entry.isFile()) await fs.copyFile(source, path.join(to, entry.name), fsConstants.COPYFILE_EXCL);
    else throw new StageError(`${source} is not a regular file`);
  }
}

// Policy as the skill ships it, when a policy file exists; its policyVersion field names the version.
async function readPolicy(skillDir) {
  if (!skillDir) return null;
  const file = path.join(skillDir, 'references', POLICY_NAME);
  try {
    const text = await fs.readFile(file, 'utf8');
    const version = JSON.parse(text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''))?.policyVersion;
    return { file, policyVersion: typeof version === 'string' || typeof version === 'number' ? String(version) : null };
  } catch {
    return null;
  }
}

// Copies the inputs folder's plan, basis, ticket, requirements and evidence subfolders (and the policy file) into one folder per seat,
// then digests what is on disk there, so every digest covers the files actually sent.
export async function stageInputs({ inputsDir, runDir, roles = ['A', 'B'], skillDir = null }) {
  const inputs = path.resolve(inputsDir);
  const root = stageRootOf(runDir);
  if (!(await isDir(inputs))) throw new StageError(`the inputs folder ${inputs} does not exist`);
  const real = await fs.realpath(inputs);
  const run = path.resolve(runDir);
  if (isInsidePath(real, run) || isInsidePath(run, real) || isInsidePath(real, root) || isInsidePath(root, real)) {
    throw new StageError(`the inputs folder ${inputs} overlaps the run folder or its staging folder; keep the owner's inputs outside both`);
  }
  for (const kind of REQUIRED_KINDS) {
    if (!(await isDir(path.join(inputs, kind))) || (await fs.readdir(path.join(inputs, kind))).length === 0) {
      throw new StageError(`the inputs folder has no ${kind}/ folder with files in it`);
    }
  }
  const screen = await screenFolder(inputs).catch((err) => { throw new StageError(err.message); });
  if (!screenClean(screen)) throw new StageError(`the secret screen stopped the run:\n${formatScreen(screen)}`);
  const policy = await readPolicy(skillDir);
  const perSeat = {};
  for (const role of roles) {
    const dir = path.join(root, `seat-${role}`);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    for (const kind of INPUT_KINDS) {
      if (await isDir(path.join(inputs, kind))) await copyTree(path.join(inputs, kind), path.join(dir, kind), kind);
    }
    if (policy) {
      await fs.mkdir(path.join(dir, 'policy'), { recursive: true });
      await fs.copyFile(policy.file, path.join(dir, 'policy', POLICY_NAME));
    }
    const copied = await screenFolder(dir).catch((err) => { throw new StageError(err.message); });
    if (!screenClean(copied)) {
      await fs.rm(root, { recursive: true, force: true });
      throw new StageError(`the secret screen stopped the run (the files staged for seat ${role}, not the source folder):\n${formatScreen(copied)}`);
    }
    const digests = {};
    const files = [];
    for (const kind of [...INPUT_KINDS, ...(policy ? ['policy'] : [])]) {
      if (!(await isDir(path.join(dir, kind)))) continue;
      const d = await digestFolder(path.join(dir, kind));
      digests[kind] = d.digest;
      files.push(...d.files.map((f) => ({ kind, ...f })));
    }
    perSeat[role] = { dir, digests, files };
  }
  const first = perSeat[roles[0]];
  for (const role of roles.slice(1)) {
    if (JSON.stringify(perSeat[role].digests) !== JSON.stringify(first.digests)) throw new StageError(`seat ${role}'s staged files differ from seat ${roles[0]}'s; the inputs changed while they were copied`);
  }
  return {
    digests: { planDigest: first.digests.plan, basisDigest: first.digests.basis, evidenceDigest: first.digests.evidence ?? digestOf([]) },
    policyVersion: policy?.policyVersion ?? null,
    seatDirs: Object.fromEntries(roles.map((r) => [r, perSeat[r].dir])),
    files: first.files,
    kindDigests: first.digests,
  };
}

// The digests staging would record for an inputs folder, before any run exists (the plan record is made from these).
export async function digestInputs(inputsDir) {
  const one = async (kind) => ((await isDir(path.join(inputsDir, kind))) ? (await digestFolder(path.join(inputsDir, kind))).digest : null);
  return { planDigest: await one('plan'), basisDigest: await one('basis'), evidenceDigest: (await one('evidence')) ?? digestOf([]) };
}

// Problems found when the staged folders no longer match the digests recorded at staging; empty when they match.
export async function verifyStage(stage) {
  const problems = [];
  for (const [role, dir] of Object.entries(stage.seatDirs)) {
    const actual = {};
    for (const kind of Object.keys(stage.kindDigests)) {
      actual[kind] = await digestFolder(path.join(dir, kind)).then((d) => d.digest, (err) => (err instanceof PlanRecordError ? 'unreadable' : 'missing'));
      if (actual[kind] !== stage.kindDigests[kind]) problems.push(`seat ${role}: staged ${kind}/ changed since staging`);
    }
    const names = await fs.readdir(dir).catch(() => []);
    for (const extra of names.filter((n) => !Object.hasOwn(stage.kindDigests, n))) problems.push(`seat ${role}: ${extra} is in the staged folder and was never staged`);
  }
  return problems;
}
