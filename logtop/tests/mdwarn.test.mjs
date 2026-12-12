import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../digest.mjs';

const WARNINGS = [
  { type: 'id-list-large', signature: 'S001', total: 50, known_ids: 100 },
  { type: 'line-truncated', file: 'a.log', count: 2, max_chars: 2000 },
  { type: 'unknown-zone', file: 'a.log', count: 3, zones: ['CET'] },
  { type: 'low-parsed-share', file: 'a.log', parsed_share: 0.5, unparsed_lines: 10, min: 0.95 },
  { type: 'file-skipped', file: 'b.log', reason: 'time-budget' },
  { type: 'time-budget', file: 'a.log', lines_read: 5, bytes_read: 10, bytes_total: 100, unread_bytes: 90 },
  { type: 'read-error', file: 'a.gz', message: 'unexpected end of file' },
  { type: 'syslog-year-inferred', file: 'a.log', year: 2025, years: [2025], source: 'mtime' },
  { type: 'range-sparse', range_seconds: 86400, covered_seconds: 3600 },
  { type: 'signatures-capped', max_signatures: 2, dropped_signatures: 3, dropped_signatures_is_lower_bound: false, dropped_occurrences: 9 },
  { type: 'hosts-capped', max_hosts: 5 },
  { type: 'ids-capped', max_ids: 5 },
  { type: 'bucket-coarsened', bucket_seconds: 120 },
  { type: 'baseline-incomplete', file: 'base.json' },
  { type: 'brand-new-kind', file: 'x.log', detail: 7 },
];

test('every warning kind prints readable text, never undefined', () => {
  const d = {
    logs: [{ file: 'a.log', lines: 1 }], totals: { signatures: 0, records: 0 },
    truncation: { dropped_signatures: 0, dropped_occurrences: 0, max_signatures: 1, sample_lines_omitted: 0 },
    warnings: WARNINGS, masking: { enabled: true, total: 0 }, bursts: [], hosts: { quiet: [] }, clock_offsets: [], signatures: [],
  };
  const md = renderMarkdown(d);
  assert.ok(!/undefined|NaN|\[object/.test(md), md);
  const lines = md.split('\n').filter((l) => l.startsWith('- Warning:'));
  assert.equal(lines.length, WARNINGS.length);
  assert.match(md, /unexpected end of file/);
  assert.match(md, /CET/);
  assert.match(md, /brand-new-kind/);
});
