import { applyRetention } from "./retention.mjs";

const NEVER_RUN = { lastRunAt: null, failures: 0, lastFailureAt: null };

export function createState() {
  return { jobs: {}, backups: {} };
}

export function retryDelay(job, failures) {
  return Math.min(job.retryDelayMs * 2 ** failures, job.intervalMs);
}

export function isDue(job, jobState, now) {
  const current = jobState ?? NEVER_RUN;
  if (current.failures > 0) {
    return now - current.lastFailureAt >= retryDelay(job, current.failures);
  }
  if (current.lastRunAt === null) {
    return true;
  }
  return now - current.lastRunAt >= job.intervalMs;
}

function totalBytes(backups, ids) {
  return backups.filter((b) => ids.has(b.id)).reduce((sum, b) => sum + b.sizeBytes, 0);
}

function quotaPrunes(backups, keepIds, maxTotalBytes) {
  const keptSet = new Set(keepIds);
  const okOldestFirst = backups
    .filter((b) => keptSet.has(b.id) && b.status === "ok")
    .sort((a, b) => a.createdAt - b.createdAt);
  let total = totalBytes(backups, keptSet);
  const extra = [];
  for (const backup of okOldestFirst) {
    if (total <= maxTotalBytes) {
      break;
    }
    extra.push(backup.id);
    total -= backup.sizeBytes;
  }
  return extra;
}

function pruneIds(job, backups, now) {
  const { keep, prune } = applyRetention(backups, job.retention, now);
  const extra = job.maxTotalBytes === null ? [] : quotaPrunes(backups, keep, job.maxTotalBytes);
  const createdAt = new Map(backups.map((b) => [b.id, b.createdAt]));
  return [...prune, ...extra].sort((a, b) => createdAt.get(a) - createdAt.get(b));
}

export function planRun(config, state, now) {
  const actions = [];
  for (const job of config.jobs) {
    if (isDue(job, state.jobs[job.name], now)) {
      actions.push({ type: "backup", job: job.name });
    }
    const ids = pruneIds(job, state.backups[job.name] ?? [], now);
    if (ids.length > 0) {
      actions.push({ type: "prune", job: job.name, ids });
    }
  }
  return { actions };
}

export function recordResult(state, name, result, now) {
  const previous = state.jobs[name] ?? NEVER_RUN;
  const backups = [...(state.backups[name] ?? [])];
  let jobState;
  if (result.ok) {
    backups.push({ id: result.id, createdAt: now, sizeBytes: result.sizeBytes, status: "ok" });
    jobState = { lastRunAt: now, failures: 0, lastFailureAt: null };
  } else {
    if (result.id !== undefined && result.sizeBytes !== undefined) {
      backups.push({ id: result.id, createdAt: now, sizeBytes: result.sizeBytes, status: "failed" });
    }
    jobState = { ...previous, failures: previous.failures + 1, lastFailureAt: now };
  }
  return {
    jobs: { ...state.jobs, [name]: jobState },
    backups: { ...state.backups, [name]: backups },
  };
}

export function nextDueAt(job, jobState) {
  const current = jobState ?? NEVER_RUN;
  if (current.failures > 0) {
    return current.lastFailureAt + retryDelay(job, current.failures);
  }
  return current.lastRunAt === null ? null : current.lastRunAt + job.intervalMs;
}

export function formatPlan(plan) {
  if (plan.actions.length === 0) {
    return "nothing to do";
  }
  return plan.actions
    .map((a) => (a.type === "backup" ? `backup ${a.job}` : `prune ${a.job} ${a.ids.join(",")}`))
    .join("\n");
}

export function totalsByJob(state) {
  const totals = {};
  for (const [name, backups] of Object.entries(state.backups)) {
    totals[name] = {
      count: backups.length,
      failed: backups.filter((b) => b.status === "failed").length,
      bytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
    };
  }
  return totals;
}
