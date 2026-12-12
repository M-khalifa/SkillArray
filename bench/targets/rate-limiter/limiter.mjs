// Per-key token bucket limiter with a tiny HTTP-style helper.

const UNIT_SECONDS = { s: 1, sec: 1, min: 60, hour: 3600 };

export function parseRate(text) {
  const m = /^(\d+)\/(s|sec|min|hour)$/.exec(String(text).trim());
  if (!m) {
    throw new Error(`bad rate: ${text}`);
  }
  return Number(m[1]) / UNIT_SECONDS[m[2]];
}

export class RateLimiter {
  constructor({ capacity, refillPerSec }) {
    if (!(capacity > 0) || !(refillPerSec > 0)) {
      throw new RangeError("capacity and refillPerSec must be positive");
    }
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.buckets = new Map();
  }

  _bucket(key, now) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
      return bucket;
    }
    const elapsedMs = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedMs * this.refillPerSec);
    bucket.updatedAt = now;
    return bucket;
  }

  allow(key, cost = 1, now = Date.now()) {
    if (typeof cost !== "number" || !(cost >= 0)) {
      throw new RangeError("cost must be a number of at least 0");
    }
    if (cost > this.capacity) {
      return { allowed: false, retryAfterMs: null };
    }
    const bucket = this._bucket(key, now);
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, retryAfterMs: 0 };
    }
    const missing = cost - bucket.tokens;
    return { allowed: false, retryAfterMs: Math.floor((missing / this.refillPerSec) * 1000) };
  }

  remaining(key, now = Date.now()) {
    if (!this.buckets.has(key)) {
      return Math.floor(this.capacity);
    }
    return Math.floor(this._bucket(key, now).tokens);
  }

  sweep(now = Date.now(), idleMs = 600000) {
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > idleMs) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

export function retryAfterHeader(result) {
  if (result.allowed || result.retryAfterMs === null) {
    return null;
  }
  return String(Math.ceil(result.retryAfterMs / 1000));
}

export function limitRequest(limiter, request, now = Date.now()) {
  const key = request.apiKey ?? request.ip;
  const result = limiter.allow(key, request.cost ?? 1, now);
  if (result.allowed) {
    return { status: 200, headers: { "X-Remaining": String(limiter.remaining(key, now)) } };
  }
  const headers = {};
  const retry = retryAfterHeader(result);
  if (retry !== null) {
    headers["Retry-After"] = retry;
  }
  return { status: result.retryAfterMs === null ? 413 : 429, headers };
}
