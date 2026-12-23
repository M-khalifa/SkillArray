const FAILED_GRACE_MS = 3_600_000;
const DAY_MS = 86_400_000;

function utcDay(timestamp) {
  return Math.floor(timestamp / DAY_MS);
}

function newestDailyKeeps(okBackups, keepDaily) {
  const days = new Set();
  const keeps = new Set();
  for (const backup of okBackups) {
    const day = utcDay(backup.createdAt);
    if (days.has(day)) {
      continue;
    }
    if (days.size >= keepDaily) {
      break;
    }
    days.add(day);
    keeps.add(backup.id);
  }
  return keeps;
}

export function applyRetention(backups, policy, now) {
  const kept = new Set();
  const pruned = new Set();
  const okBackups = [];
  for (const backup of backups) {
    if (backup.status === "failed") {
      (now - backup.createdAt <= FAILED_GRACE_MS ? kept : pruned).add(backup.id);
    } else {
      okBackups.push(backup);
    }
  }
  okBackups.sort((a, b) => b.createdAt - a.createdAt);

  const lastKeeps = new Set(okBackups.slice(0, policy.keepLast).map((b) => b.id));
  const dailyKeeps = newestDailyKeeps(okBackups, policy.keepDaily);

  for (const backup of okBackups) {
    const tooOld = policy.maxAgeMs !== null && now - backup.createdAt >= policy.maxAgeMs;
    const dailyKeep = dailyKeeps.has(backup.id) && !tooOld;
    if (lastKeeps.has(backup.id) || dailyKeep) {
      kept.add(backup.id);
    } else {
      pruned.add(backup.id);
    }
  }

  const byId = new Map(backups.map((b) => [b.id, b]));
  return {
    keep: [...kept].sort((a, b) => byId.get(b).createdAt - byId.get(a).createdAt),
    prune: [...pruned].sort((a, b) => byId.get(a).createdAt - byId.get(b).createdAt),
  };
}

export function explainRetention(backups, policy, now) {
  const { keep, prune } = applyRetention(backups, policy, now);
  const lines = [];
  for (const id of keep) {
    lines.push(`keep ${id}`);
  }
  for (const id of prune) {
    lines.push(`prune ${id}`);
  }
  return lines;
}

export function countByStatus(backups) {
  const counts = { ok: 0, failed: 0 };
  for (const backup of backups) {
    counts[backup.status] += 1;
  }
  return counts;
}

export function oldestAge(backups, now) {
  if (backups.length === 0) {
    return null;
  }
  return now - Math.min(...backups.map((b) => b.createdAt));
}
