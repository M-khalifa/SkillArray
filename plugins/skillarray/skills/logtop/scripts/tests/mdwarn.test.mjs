import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../digest.mjs';

const WARNINGS = [
  { type: 'id-list-large', signature: 'S001', total: 50, known_ids: 100 },
  { type: 'line-truncated', log: 'L1', count: 2, max_chars: 2000 },
  { type: 'unknown-zone', log: 'L1', count: 3 },
  { type: 'low-parsed-share', log: 'L1', parsed_share: 0.5, unparsed_lines: 10, min: 0.95 },
  { type: 'file-skipped', log: 'L2', reason: 'time-budget' },
  { type: 'time-budget', log: 'L1', lines_read: 5, bytes_read: 10, bytes_total: 100, unread_bytes: 90 },
  { type: 'read-error', log: 'L3', code: 'Z_DATA_ERROR' },
  { type: 'syslog-year-inferred', log: 'L1', year: 2025, years: [2025], source: 'mtime' },
  { type: 'range-sparse', range_seconds: 86400, covered_seconds: 3600 },
  { type: 'signatures-capped', max_signatures: 2, dropped_signatures: 3, dropped_signatures_is_lower_bound: false, dropped_occurrences: 9 },
  { type: 'hosts-capped', max_hosts: 5 },
  { type: 'ids-capped', max_ids: 5 },
  { type: 'bucket-coarsened', bucket_seconds: 120 },
  { type: 'baseline-incomplete' },
  { type: 'brand-new-kind', log: 'L1', detail: 7 },
];

test('every warning kind prints readable text, never undefined', () => {
  const d = {
    logs: [{ id: 'L1', archive: null, lines: 1, records: 0, parsed_share: 1 }], totals: { signatures: 0, records: 0 },
    truncation: { dropped_signatures: 0, dropped_occurrences: 0, max_signatures: 1 },
    warnings: WARNINGS, bursts: [], hosts: { quiet: [] }, clock_offsets: [], signatures: [],
  };
  const md = renderMarkdown(d);
  assert.ok(!/undefined|NaN|\[object/.test(md), md);
  const limits = md.slice(md.indexOf('## Limits of this report')).split('\n').filter((l) => l.startsWith('- ') && !l.startsWith('- Privacy:'));
  assert.equal(limits.length, WARNINGS.length);
  assert.match(md, /Z_DATA_ERROR/);
  assert.match(md, /brand-new-kind/);
});
