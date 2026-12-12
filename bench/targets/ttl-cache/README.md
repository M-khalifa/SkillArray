# ttl-cache

LRU cache with expiry (`cache.mjs`).

Spec:
- Options: `maxEntries` (default 100), `ttlSeconds` (default 60), `clock` (a function returning milliseconds, default `Date.now`).
- `set(key, value, ttlSeconds)` stores a value; the per-call TTL overrides the default. A `ttlSeconds` (option or per call) that is not a non-negative number throws `RangeError`. An entry is expired once `clock()` is greater than or equal to its expiry time. When the cache grows past `maxEntries`, the least recently used entry is removed.
- `get(key)` returns the value or `undefined`. A hit refreshes recency. A missing or expired key counts as a miss (expired entries are also removed).
- A cached value of `undefined` cannot be told from a missing one: `get` returns `undefined` for it and `getOrLoad` treats it as not cached and calls the loader (`has` is still true for it while it is unexpired).
- `has(key)` is true only for entries that exist and are not expired.
- `getOrLoad(key, loader)` returns the cached value, or calls `loader(key)` (sync or async; a loader that throws counts as a failure and `getOrLoad` always returns a promise) and caches the result. Concurrent calls for the same missing key share one loader call. If the loader fails, nothing is cached, every waiting caller sees the failure, and a later call tries the loader again.
- `purgeExpired()` removes expired entries and returns how many.
- `stats()` returns `size`, `hits`, `misses` and `hitRate` (0 when there were no lookups).
