// Token and rate-limit helpers shared by bench/run-comparison.mjs and bench/adapters/live.mjs. No model calls.
// "New tokens" (one definition for every arm): input that was not read from a cache, plus the cache write, plus output.

const num = (v) => (Number.isFinite(v) ? v : null);

// New tokens of one provider-metered record, null when it is not fully metered. A record with fresh_tokens (a sum of
// metered parts) uses that figure; a Codex record (cached_input_tokens inside input_tokens) subtracts the cached part.
export function newTokens(u) {
  if (u?.source === 'provider-sum') return Number.isFinite(u.fresh_tokens) ? u.fresh_tokens : null;
  if (u?.source !== 'provider' || ![u.input_tokens, u.output_tokens].every(Number.isFinite)) return null;
  if (Number.isFinite(u.cached_input_tokens)) return u.cached_input_tokens > u.input_tokens ? null : u.input_tokens - u.cached_input_tokens + u.output_tokens;
  return u.input_tokens + (u.cache_creation_input_tokens ?? u.cache_write_input_tokens ?? 0) + u.output_tokens;
}

// A review run's manifest usage record (a seat, one seat call, or the auditor) in the shape newTokens reads; null when
// it is not fully metered (calls_without_usage means a lower bound). The cache format is decided as the skill report's
// separateCache does: Claude and OpenCode report the cache apart from input, Codex counts it inside input.
export function manifestUsage(provider, u, model) {
  if (!u || !Number.isFinite(u.input_tokens) || !Number.isFinite(u.output_tokens) || u.calls_without_usage > 0) return null;
  const separate = provider === 'anthropic' || provider === 'opencode' || /^claude/i.test(model ?? '')
    || u.raw?.cache_creation_input_tokens !== undefined || u.raw?.cache_read_input_tokens !== undefined || u.raw?.tokens?.cache !== undefined;
  const write = num(u.cache_write_input_tokens);
  // A separate cache write is part of the new tokens, so an unknown one leaves the record unmetered.
  if (separate) return write === null ? null : { source: 'provider', input_tokens: u.input_tokens, cache_write_input_tokens: write, cache_read_input_tokens: num(u.cached_input_tokens), output_tokens: u.output_tokens };
  if (num(u.cached_input_tokens) === null) return null;
  return { source: 'provider', input_tokens: u.input_tokens, cached_input_tokens: u.cached_input_tokens, cache_write_input_tokens: write, output_tokens: u.output_tokens };
}

// Sums the per-model entries of a `claude -p --output-format json` modelUsage object, null when it is absent or empty.
// modelUsage covers the whole process including native subagents; the top-level `usage` field does not.
export function sumModelUsage(modelUsage) {
  if (modelUsage === null || typeof modelUsage !== 'object') return null;
  const models = Object.entries(modelUsage).filter(([, v]) => v && typeof v === 'object');
  if (models.length === 0) return null;
  const total = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, thinking_tokens: 0 };
  for (const [, v] of models) {
    total.input_tokens += num(v.inputTokens) ?? 0;
    total.cache_creation_input_tokens += num(v.cacheCreationInputTokens) ?? 0;
    total.cache_read_input_tokens += num(v.cacheReadInputTokens) ?? 0;
    total.output_tokens += num(v.outputTokens) ?? 0;
    total.thinking_tokens += num(v.thinkingTokens) ?? 0;
  }
  return { ...total, models: models.map(([name]) => name).sort() };
}

// Combines named parts ({ label, usage }) into one record. All parts metered gives source "provider-sum"; otherwise
// "partial": fresh_tokens is the sum of the metered parts only and unavailable_parts names the rest.
export function combineUsage(parts) {
  const known = {};
  const unavailable = [];
  let fresh = 0;
  for (const { label, usage } of parts) {
    const n = newTokens(usage);
    if (n === null) unavailable.push(label);
    else { known[label] = n; fresh += n; }
  }
  return { source: unavailable.length === 0 ? 'provider-sum' : 'partial', fresh_tokens: fresh, parts: known, unavailable_parts: unavailable };
}

const RATE_LIMIT_RE = /hit your [\w -]{0,30}limit|usage limit|rate[ _-]?limit|too many requests|quota (?:exceeded|exhausted)|\b429\b/i;

export const isRateLimitText = (text) => typeof text === 'string' && RATE_LIMIT_RE.test(text);

// True when a failed provider run was cut by a usage or rate limit. Looks only at error signals (the CLI's is_error
// result, the dispatcher's error text, stderr), never at review text.
export function looksRateLimited({ stdout = '', stderr = '', error = '' } = {}) {
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === 'object') {
      if (parsed.api_error_status === 429) return true;
      if (parsed.is_error === true && isRateLimitText(parsed.result)) return true;
      return isRateLimitText(error) || isRateLimitText(stderr);
    }
  } catch {
    // not JSON: fall through to the plain-text signals
  }
  return isRateLimitText(error) || isRateLimitText(stderr) || isRateLimitText(stdout);
}
