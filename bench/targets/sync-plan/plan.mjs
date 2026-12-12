// Plan (and optionally apply) a one-way folder sync from listings.
import path from "node:path";

const MTIME_TOLERANCE_MS = 2000;

export function normalizePath(p) {
  return p.replace("\\", "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function indexEntries(entries) {
  const map = new Map();
  for (const entry of entries) {
    map.set(normalizePath(entry.path), entry);
  }
  return map;
}

function sameContent(a, b) {
  if (a.hash && b.hash) {
    return a.hash === b.hash;
  }
  return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) <= MTIME_TOLERANCE_MS;
}

function isProtected(p, protect) {
  return protect.some((raw) => {
    const prefix = normalizePath(raw).replace(/\/+$/, "");
    return p === prefix || p.startsWith(`${prefix}/`);
  });
}

export function planSync(source, dest, { mirror = false, protect = [] } = {}) {
  const src = indexEntries(source);
  const dst = indexEntries(dest);
  const actions = [];

  for (const p of [...src.keys()].sort()) {
    const s = src.get(p);
    const d = dst.get(p);
    if (!d) {
      actions.push({ type: "copy", path: p });
    } else if (!sameContent(s, d)) {
      const type = d.mtimeMs < s.mtimeMs ? "conflict" : "update";
      actions.push({ type, path: p });
    }
  }

  if (mirror) {
    for (const p of [...dst.keys()].sort()) {
      if (!src.has(p) && !isProtected(p, protect)) {
        actions.push({ type: "delete", path: p });
      }
    }
  }
  return actions;
}

export function summarize(actions) {
  const counts = { copy: 0, update: 0, conflict: 0, delete: 0 };
  for (const action of actions) {
    counts[action.type] += 1;
  }
  return counts;
}

export function resolveTarget(root, rel) {
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  if (!full.startsWith(base)) {
    throw new Error(`path escapes ${root}: ${rel}`);
  }
  return full;
}

export async function applyPlan(actions, { srcRoot, dstRoot, fsApi, dryRun = false }) {
  const done = [];
  for (const action of actions) {
    if (action.type === "conflict") {
      continue;
    }
    const target = resolveTarget(dstRoot, action.path);
    if (action.type === "delete") {
      if (!dryRun) {
        await fsApi.rm(target);
      }
    } else {
      const from = resolveTarget(srcRoot, action.path);
      if (!dryRun) {
        await fsApi.mkdir(path.dirname(target), { recursive: true });
        await fsApi.copyFile(from, target);
      }
    }
    done.push(`${action.type} ${action.path}`);
  }
  return done;
}
