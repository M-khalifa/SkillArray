// LRU cache with per-entry expiry and shared in-flight loads.

export class TtlCache {
  constructor({ maxEntries = 100, ttlSeconds = 60, clock = Date.now } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive integer");
    }
    this.maxEntries = maxEntries;
    this.ttlMs = checkTtl(ttlSeconds) * 1000;
    this.clock = clock;
    this.entries = new Map();
    this.inflight = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  _isExpired(entry) {
    return this.clock() >= entry.expiresAt;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (this._isExpired(entry)) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  has(key) {
    return this.entries.has(key);
  }

  set(key, value, ttlSeconds) {
    const ttlMs = ttlSeconds === undefined ? this.ttlMs : checkTtl(ttlSeconds) * 1000;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.clock() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
  }

  delete(key) {
    return this.entries.delete(key);
  }

  getOrLoad(key, loader) {
    const cached = this.get(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }
    const promise = new Promise((resolve) => resolve(loader(key))).then((value) => {
      this.set(key, value);
      this.inflight.delete(key);
      return value;
    });
    this.inflight.set(key, promise);
    return promise;
  }

  purgeExpired() {
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (this._isExpired(entry)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      size: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : this.hits / total,
    };
  }
}

function checkTtl(ttlSeconds) {
  if (typeof ttlSeconds !== "number" || !(ttlSeconds >= 0)) {
    throw new RangeError("ttlSeconds must be a non-negative number");
  }
  return ttlSeconds;
}
