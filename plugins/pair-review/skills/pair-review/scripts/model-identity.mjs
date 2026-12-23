// Alias-aware model identity and the Preflight identity check: seat A, seat B, the auditor and the plan's writer are all different models.
import { PROVIDERS, isSupportedPair } from './provider-catalog.mjs';

const ANTHROPIC_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
const WRITER_KINDS = ['ai', 'human', 'mixed', 'unknown'];
const ROLE_ORDER = ['A', 'B', 'auditor'];

// A model id or alias in one comparable form: no vendor prefix, no context suffix such as [1m], no date suffix.
export function normalizeModel(model) {
  return String(model ?? '').trim().toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^(?:anthropic|openai|models)\//, '')
    .replace(/[-@]\d{8}$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

function guessProvider(norm) {
  if (/^claude-/.test(norm) || /^fable(?:$|[-_.:/0-9])/.test(norm) || ANTHROPIC_FAMILIES.some((f) => norm === f)) return 'anthropic';
  if (/^(?:gpt|o\d|codex)/.test(norm)) return 'openai';
  return null;
}

// The provider a model id's prefix points to (gpt-, o-series, codex -> openai; claude-, fable -> anthropic), else null.
export function inferProviderByPrefix(model) {
  return guessProvider(normalizeModel(model));
}

export const EXPERIMENTAL_NOTE = 'not in the catalog: experimental, not qualified';

// Seats whose model is no catalog model and no family alias: they run, but only with this warning.
export function experimentalWarnings(actors) {
  return unresolvedModels(actors).map((u) => `${u.role === 'auditor' ? 'the auditor' : `seat ${u.role}`} model "${u.model}" is ${EXPERIMENTAL_NOTE}`);
}

// "sonnet", "claude-sonnet-5" and "claude-sonnet-5-5[1m]" are one identity; an OpenAI model is its own id.
export function modelIdentity(model, provider = null) {
  const norm = normalizeModel(model);
  const vendor = provider && Object.hasOwn(PROVIDERS, provider) ? provider : guessProvider(norm);
  if (vendor === 'anthropic') {
    const family = ANTHROPIC_FAMILIES.find((f) => new RegExp(`(?:^|[-_.:/])${f}(?:$|[-_.:/0-9])`).test(norm));
    return { id: `anthropic:${family ?? norm}`, provider: 'anthropic', family: family ?? null, known: family !== undefined };
  }
  if (vendor === 'openai') return { id: `openai:${norm}`, provider: 'openai', family: null, known: PROVIDERS.openai.models.some((m) => m.id === norm) };
  return { id: `unknown:${norm}`, provider: null, family: null, known: false };
}

function attested(attestation) {
  return attestation !== null && typeof attestation === 'object' && typeof attestation.by === 'string' && attestation.by.trim() !== '' && typeof attestation.at === 'string' && attestation.at.trim() !== '';
}

// The writer record as the check reads it: models the writer is known to be, and why READY may be blocked.
export function normalizeWriter(writer) {
  const kind = WRITER_KINDS.includes(writer?.kind) ? writer.kind : 'unknown';
  const listed = (Array.isArray(writer?.models) ? writer.models : []).filter((m) => typeof m?.model === 'string' && m.model.trim() !== '');
  const blockers = [];
  let models = listed;
  if (kind === 'human') models = [];
  else if (kind === 'ai' && listed.length === 0) blockers.push('the writer record says AI but names no model: READY is impossible until the model is named');
  else if (kind === 'mixed' || kind === 'unknown') {
    if (attested(writer?.attestation)) {
      models = Array.isArray(writer.attestation.models) ? writer.attestation.models.filter((m) => typeof m?.model === 'string') : listed;
    } else {
      blockers.push(`the plan's authorship is ${kind === 'mixed' ? 'mixed' : 'unknown'}: READY is impossible unless a human attests the authorship`);
    }
  }
  return { kind, identities: models.map((m) => ({ ...modelIdentity(m.model, m.provider ?? null), model: m.model })), blockers };
}

// seats: { A, B, auditor } each { model, provider }. Returns the verdict; refusal is set when the models are too few or repeat.
export function checkModels({ seats, writer = null, allowSameAuthor = false }) {
  const roles = ROLE_ORDER.map((role) => ({ role, ...modelIdentity(seats[role]?.model, seats[role]?.provider ?? null), model: seats[role]?.model }));
  const normalized = normalizeWriter(writer);
  const conflicts = [];
  for (let i = 0; i < roles.length; i++) {
    for (let j = i + 1; j < roles.length; j++) {
      if (roles[i].id === roles[j].id) conflicts.push({ kind: 'role', a: roles[i].role, b: roles[j].role, id: roles[i].id });
    }
    for (const w of normalized.identities) if (w.id === roles[i].id) conflicts.push({ kind: 'writer', a: roles[i].role, b: 'writer', id: w.id });
  }
  const blocking = conflicts.filter((c) => c.kind === 'role' || !allowSameAuthor);
  const label = (r) => (r === 'writer' ? "the plan's writer" : r === 'auditor' ? 'the auditor' : `seat ${r}`);
  const refusal = blocking.length === 0 ? null
    : `not enough distinct models: ${blocking.map((c) => `${label(c.a)} and ${label(c.b)} are both ${c.id}`).join('; ')}; seat A, seat B, the auditor and the plan's writer must be four different models (three when a human wrote the plan)`;
  const advisory = conflicts.some((c) => c.kind === 'writer') && allowSameAuthor;
  const experimental = roles.filter((r) => typeof r.model === 'string' && r.model.trim() !== '' && !r.known).map((r) => `${label(r.role)} model "${r.model}" is ${EXPERIMENTAL_NOTE}: READY is impossible until a catalog model is used`);
  const readyBlockers = [...normalized.blockers, ...experimental, ...(advisory ? ['--allow-same-author: a reviewer shares the writer\'s model, so findings are advisory and READY is impossible'] : [])];
  return {
    ok: refusal === null,
    refusal,
    assurance: advisory ? 'advisory' : 'full',
    readyPossible: refusal === null && readyBlockers.length === 0,
    readyBlockers,
    writerKind: normalized.kind,
    conflicts,
    identities: { A: roles[0].id, B: roles[1].id, auditor: roles[2].id, writer: normalized.identities.map((w) => w.id) },
  };
}

// Whether `candidates` (model ids) hold enough distinct identities for a review of a plan by this writer; for route choice.
export function enoughDistinctModels(candidates, writer = null) {
  const normalized = normalizeWriter(writer);
  const writerIds = new Set(normalized.identities.map((w) => w.id));
  const distinct = new Set(candidates.map((c) => modelIdentity(typeof c === 'string' ? c : c.model, typeof c === 'string' ? null : c.provider ?? null).id));
  return [...distinct].filter((id) => !writerIds.has(id)).length >= 3;
}

// Models as the dispatch results report them: the resolved name when a result recorded one, else the requested name.
export function seatsWithResolved(requested, resolved) {
  const out = {};
  for (const role of ROLE_ORDER) {
    const r = resolved?.[role];
    const provider = requested[role].provider ?? null;
    // A resolved name that maps to no known model cannot show a different identity, so the requested one stays.
    out[role] = { model: typeof r === 'string' && modelIdentity(r, provider).known ? r : requested[role].model, provider };
  }
  return out;
}

// Roles whose alias resolved to another identity than the one requested.
export function aliasChanges(requested, resolved) {
  const changes = [];
  for (const role of ROLE_ORDER) {
    const a = modelIdentity(requested[role]?.model, requested[role]?.provider ?? null);
    const b = modelIdentity(resolved[role]?.model, resolved[role]?.provider ?? null);
    if (a.id !== b.id) changes.push({ role, requested: a.id, resolved: b.id });
  }
  return changes;
}

// Roles whose model name resolves to no known identity (a name that is no catalog id and no family alias): such a seat runs
// as experimental and is never qualified.
export function unresolvedModels(actors) {
  // An empty model or an unknown provider is the descriptor check's error to name, not an alias problem.
  return ROLE_ORDER.filter((role) => typeof actors[role]?.model === 'string' && actors[role].model.trim() !== '' && isSupportedPair(actors[role].provider, actors[role].runtime))
    .map((role) => ({ role, model: actors[role].model, id: modelIdentity(actors[role].model, actors[role].provider ?? null) }))
    .filter((r) => !r.id.known)
    .map(({ role, model, id }) => ({ role, model, identity: id.id }));
}
