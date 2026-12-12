# job-runner

Runs async jobs with bounded concurrency (`runner.mjs`).

Spec:
- `runJobs(jobs, options)` takes an array of functions (sync or async). Options: `concurrency` (default 4, positive integer), `retries` (extra attempts after the first, a non-negative integer, default 2), `baseDelayMs` (default 100), `timeoutMs` per attempt (default 30000), `onStart(index)` (awaited before a job starts; it must not throw or reject, otherwise `runJobs` rejects). A bad `concurrency` or `retries` throws `RangeError`.
- At most `concurrency` jobs run at the same time, and each job runs once (apart from retries). Results are returned in the same order as `jobs`.
- Each result is `{ status: "ok", value, attempts }` or `{ status: "failed", error, attempts }`. `value` is the job's resolved value, not a promise.
- A job that throws, rejects or exceeds `timeoutMs` (the error is a timeout error) is retried up to `retries` times. The wait before retry number n (n = 1, 2, ...) is `baseDelayMs * 2^(n-1)` milliseconds. After the last failed attempt the result is `failed` with the last error and `attempts = retries + 1`.
- `runJobs` itself never rejects because a job failed.
- A timed-out attempt is abandoned, not cancelled: it may keep running in the background, and the concurrency limit counts only attempts the runner is still waiting for.
- `summarizeResults` returns counts of `ok` and `failed` results and the total attempts.
