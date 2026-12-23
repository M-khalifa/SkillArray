// Tests for ../tokens.mjs -- pure functions, no model call. Run: node --test bench/tests/tokens.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { combineUsage, isRateLimitText, looksRateLimited, manifestUsage, newTokens, sumModelUsage } from '../tokens.mjs';
import { separateCache } from '../../plugins/cross-review/skills/cross-review/scripts/build-report.mjs';

const metered = (provider, usage, model) => newTokens(manifestUsage(provider, { input_tokens: 100, output_tokens: 10, ...usage }, model));

test('manifestUsage: a lower bound or an unknown cached count is not metered; zero cached is', () => {
  assert.equal(metered('anthropic', { calls_without_usage: 1 }), null);
  assert.equal(metered('openai', { cached_input_tokens: 40, calls_without_usage: 2 }), null);
  assert.equal(metered('anthropic', { calls_without_usage: 0, cache_write_input_tokens: 5 }), 115);
  assert.equal(metered('openai', { cached_input_tokens: null }), null);
  assert.equal(metered('openai', {}), null);
  assert.equal(metered('openai', { cached_input_tokens: 0 }), 110);
  assert.equal(metered('openai', { cached_input_tokens: 40 }), 70);
});

test('manifestUsage: a separate-cache record with no cache write figure is unmetered; a written 0 is metered', () => {
  assert.equal(metered('anthropic', { cache_write_input_tokens: null, cached_input_tokens: 900 }), null);
  assert.equal(metered('anthropic', {}), null);
  assert.equal(metered('opencode', { cached_input_tokens: 900 }), null);
  assert.equal(metered('anthropic', { cache_write_input_tokens: 0 }), 110);
  assert.equal(metered('openai', { cached_input_tokens: 40 }), 70, 'a Codex record counts the write inside input');
});

test('manifestUsage decides the cache format as the skill report does', () => {
  const usage = { cached_input_tokens: 90, cache_write_input_tokens: 5 };
  const rows = [
    ['anthropic', undefined, {}], ['opencode', 'kimi-k2', {}], ['openai', 'gpt-6', {}], [undefined, 'claude-opus-5', {}],
    [undefined, undefined, {}], [undefined, undefined, { raw: { cache_read_input_tokens: 1 } }],
    [undefined, undefined, { raw: { cache_creation_input_tokens: 1 } }], [undefined, undefined, { raw: { tokens: { cache: {} } } }],
  ];
  for (const [provider, model, extra] of rows) {
    const expected = separateCache({ ...usage, ...extra }, provider, model) ? 115 : 20;
    assert.equal(metered(provider, { ...usage, ...extra }, model), expected, `${provider} ${model} ${JSON.stringify(extra)}`);
  }
});

test('newTokens: one definition for every arm, null when not fully metered', () => {
  assert.equal(newTokens({ source: 'provider', input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 900, output_tokens: 5 }), 20);
  assert.equal(newTokens({ source: 'provider', input_tokens: 100, cached_input_tokens: 80, output_tokens: 10 }), 30);
  assert.equal(newTokens({ source: 'provider-sum', fresh_tokens: 77 }), 77);
  assert.equal(newTokens({ source: 'partial', fresh_tokens: 77 }), null);
  assert.equal(newTokens({ source: 'orchestrator-only', input_tokens: 1, output_tokens: 1 }), null);
  assert.equal(newTokens({ source: 'unavailable' }), null);
  assert.equal(newTokens(undefined), null);
});

test('sumModelUsage: adds every model, null when empty or absent', () => {
  const sum = sumModelUsage({
    a: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, thinkingTokens: 5 },
    b: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40 },
  });
  assert.deepEqual(sum, { input_tokens: 11, cache_creation_input_tokens: 44, cache_read_input_tokens: 33, output_tokens: 22, thinking_tokens: 5, models: ['a', 'b'] });
  assert.equal(sumModelUsage({}), null);
  assert.equal(sumModelUsage(undefined), null);
  assert.equal(sumModelUsage('x'), null);
});

test('combineUsage: all parts metered is provider-sum; a missing part makes it partial and is named', () => {
  const metered = { source: 'provider', input_tokens: 10, output_tokens: 5 };
  const all = combineUsage([{ label: 'a', usage: metered }, { label: 'b', usage: { source: 'provider-sum', fresh_tokens: 100 } }]);
  assert.deepEqual(all, { source: 'provider-sum', fresh_tokens: 115, parts: { a: 15, b: 100 }, unavailable_parts: [] });
  const some = combineUsage([{ label: 'a', usage: metered }, { label: 'b', usage: { source: 'unavailable' } }, { label: 'c', usage: null }]);
  assert.equal(some.source, 'partial');
  assert.equal(some.fresh_tokens, 15);
  assert.deepEqual(some.unavailable_parts, ['b', 'c']);
});

test('looksRateLimited: the CLI error result, the dispatcher error and stderr count; ordinary results do not', () => {
  assert.equal(looksRateLimited({ stdout: JSON.stringify({ is_error: true, api_error_status: 429, result: 'x' }) }), true);
  assert.equal(looksRateLimited({ stdout: JSON.stringify({ is_error: true, result: 'You\'ve hit your 5-hour limit · resets 2:40am' }) }), true);
  assert.equal(looksRateLimited({ stdout: JSON.stringify({ is_error: true, result: 'You\'ve hit your weekly limit' }) }), true);
  assert.equal(looksRateLimited({ error: 'You\'ve hit your usage limit. Try again later.' }), true);
  assert.equal(looksRateLimited({ stderr: 'Error: 429 Too Many Requests' }), true);
  assert.equal(looksRateLimited({ stdout: 'plain text: usage limit reached' }), true);
  assert.equal(looksRateLimited({ stdout: JSON.stringify({ is_error: false, result: 'the limiter has a rate limit bug, see 429 handling' }) }), false, 'review text is not an error signal');
  assert.equal(looksRateLimited({ stdout: JSON.stringify({ is_error: true, result: 'boom' }), error: 'claude -p exited 1' }), false);
  assert.equal(looksRateLimited({}), false);
  assert.equal(isRateLimitText(undefined), false);
});
