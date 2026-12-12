// Run async jobs with bounded concurrency, retries and per-attempt timeouts.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runWithRetries(job, { retries, baseDelayMs, timeoutMs }) {
  const maxAttempts = retries + 1;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await withTimeout(Promise.resolve().then(job), timeoutMs);
      return { status: "ok", value, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await sleep(baseDelayMs * 2 ** attempt);
      }
    }
  }
  return { status: "failed", error: lastError, attempts: maxAttempts };
}

export async function runJobs(jobs, options = {}) {
  const {
    concurrency = 4,
    retries = 2,
    baseDelayMs = 100,
    timeoutMs = 30000,
    onStart = async () => {},
  } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(retries) || retries < 0) {
    throw new RangeError("concurrency must be a positive integer and retries a non-negative integer");
  }
  const results = new Array(jobs.length);
  let next = 0;

  async function worker() {
    while (next < jobs.length) {
      const index = next;
      await onStart(index);
      next += 1;
      results[index] = await runWithRetries(jobs[index], { retries, baseDelayMs, timeoutMs });
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, jobs.length); i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

export function summarizeResults(results) {
  const summary = { ok: 0, failed: 0, attempts: 0 };
  for (const result of results) {
    summary[result.status] += 1;
    summary.attempts += result.attempts;
  }
  return summary;
}
