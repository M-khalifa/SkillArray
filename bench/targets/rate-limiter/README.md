# rate-limiter

Per-key token bucket limiter (`limiter.mjs`).

Spec:
- `parseRate("10/min")` returns tokens per second (10/min = 0.1667). Units: `s`, `sec`, `min`, `hour`. Anything else throws.
- `new RateLimiter({ capacity, refillPerSec })` requires both to be positive. A key's bucket starts full.
- Tokens refill continuously in proportion to elapsed time (`refillPerSec` tokens per second), never above `capacity`. `now` arguments are milliseconds.
- `allow(key, cost, now)` throws a `RangeError` when `cost` is negative, NaN or not a number (strings and `null` included). It takes `cost` tokens when available and returns `{ allowed: true, retryAfterMs: 0 }`. When they are not available it takes nothing and returns `retryAfterMs`, the whole milliseconds (rounded up) until enough tokens exist. A cost above `capacity` can never succeed: `retryAfterMs` is `null`.
- `remaining(key, now)` returns the whole tokens left, rounded down (a key never seen has `capacity`, rounded down). `now` must not go backwards for a key; behaviour is undefined if it does.
- `sweep(now, idleMs)` removes buckets idle for at least `idleMs` and returns how many were removed.
- `retryAfterHeader` gives the `Retry-After` value in whole seconds, rounded up, or `null` when none applies.
- `limitRequest` answers 200 with `X-Remaining`, 429 with `Retry-After` when the caller must wait, and 413 when the cost can never fit.
