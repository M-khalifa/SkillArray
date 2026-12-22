const DURATION_UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const SIZE_UNITS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };

export function parseDuration(text) {
  const match = /^(\d+)(s|m|h|d)$/.exec(String(text).trim());
  if (!match) {
    throw new RangeError(`invalid duration: ${text}`);
  }
  const value = Number(match[1]) * DURATION_UNITS[match[2]];
  if (value === 0) {
    throw new RangeError(`duration must be positive: ${text}`);
  }
  return value;
}

export function parseSize(text) {
  const match = /^(\d+)(B|KB|MB|GB)$/.exec(String(text).trim());
  if (!match) {
    throw new RangeError(`invalid size: ${text}`);
  }
  const value = Number(match[1]) * SIZE_UNITS[match[2]];
  if (value === 0) {
    throw new RangeError(`size must be positive: ${text}`);
  }
  return value;
}

function ageLimit(value) {
  if (value === undefined || value === "none") {
    return 0;
  }
  return parseDuration(value);
}

function normaliseRetention(raw) {
  const retention = raw ?? {};
  const keepLast = retention.keepLast ?? 1;
  const keepDaily = retention.keepDaily ?? 0;
  if (!Number.isInteger(keepLast) || keepLast < 1) {
    throw new RangeError("keepLast must be an integer of at least 1");
  }
  if (!Number.isInteger(keepDaily) || keepDaily < 0) {
    throw new RangeError("keepDaily must be a non-negative integer");
  }
  return { keepLast, keepDaily, maxAgeMs: ageLimit(retention.maxAge) };
}

function normaliseJob(job) {
  if (typeof job?.name !== "string" || job.name === "") {
    throw new TypeError("every job needs a name");
  }
  if (job.every === undefined) {
    throw new TypeError(`job ${job.name} needs an every value`);
  }
  return {
    name: job.name,
    intervalMs: parseDuration(job.every),
    retryDelayMs: parseDuration(job.retryDelay ?? "1m"),
    retention: normaliseRetention(job.retention),
    maxTotalBytes: job.maxTotal === undefined ? null : parseSize(job.maxTotal),
  };
}

export function loadConfig(raw) {
  if (!raw || !Array.isArray(raw.jobs) || raw.jobs.length === 0) {
    throw new TypeError("config needs a non-empty jobs array");
  }
  const seen = new Set();
  const jobs = raw.jobs.map((job) => {
    const normalised = normaliseJob(job);
    if (seen.has(normalised.name)) {
      throw new Error(`duplicate job name: ${normalised.name}`);
    }
    seen.add(normalised.name);
    return normalised;
  });
  jobs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { jobs };
}

export function formatDuration(ms) {
  for (const unit of ["d", "h", "m", "s"]) {
    if (ms % DURATION_UNITS[unit] === 0) {
      return `${ms / DURATION_UNITS[unit]}${unit}`;
    }
  }
  return `${ms}ms`;
}

export function formatSize(bytes) {
  for (const unit of ["GB", "MB", "KB"]) {
    if (bytes % SIZE_UNITS[unit] === 0) {
      return `${bytes / SIZE_UNITS[unit]}${unit}`;
    }
  }
  return `${bytes}B`;
}

export function describeJob(job) {
  const { keepLast, keepDaily, maxAgeMs } = job.retention;
  const parts = [`${job.name}: every ${formatDuration(job.intervalMs)}`, `keep last ${keepLast}`];
  if (keepDaily > 0) {
    parts.push(`daily ${keepDaily}`);
  }
  if (maxAgeMs !== null) {
    parts.push(`max age ${formatDuration(maxAgeMs)}`);
  }
  if (job.maxTotalBytes !== null) {
    parts.push(`quota ${formatSize(job.maxTotalBytes)}`);
  }
  return parts.join(", ");
}
