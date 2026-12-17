// Tests for ../tokens.mjs -- pure functions, no model call. Run: node --test bench/tests/tokens.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { combineUsage, isRateLimitText, looksRateLimited, newTokens, sumModelUsage } from '../tokens.mjs';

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
