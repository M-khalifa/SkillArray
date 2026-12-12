// Post-scan analysis: time buckets, signature classes, ranking. Pure functions over scan state.

const SEVERITY = { FATAL: 0, CRITICAL: 1, ERROR: 2, WARN: 3 };
const BUCKET_MS = 60000;
const MAX_BUCKETS = 2000;
const MIN_RANGE_BUCKETS = 4;
const BASELINE_SPAN = 0.6;
const BASELINE_MIN_COUNT = 4;
const NEW_AFTER = 0.25;
const SPIKE_FACTOR = 6;
const SPIKE_MIN = 10;
const ESCALATE_FACTOR = 4;
const BLAST_SHARE = 0.3;
const BLAST_MIN_HOSTS = 3;
const SEVERE_SHORT_SPAN = 0.25;
const RARITY = { 'new-since-baseline': 0, anomaly: 1, intermittent: 2, unclassified: 2, baseline: 3 };

function newBuckets() {
  return { ms: BUCKET_MS, coarsened: 0, global: new Map(), sigMaps: new Set() };
}

function rebin(map, merge) {
  const entries = [...map];
  map.clear();
  for (const [k, v] of entries) {
    const nk = Math.floor(k / 2);
    const cur = map.get(nk);
    map.set(nk, cur === undefined ? v : merge(cur, v));
  }
}

function coarsen(b) {
  b.ms *= 2;
  b.coarsened += 1;
  rebin(b.global, (a, c) => ({ n: a.n + c.n, min: Math.min(a.min, c.min), max: Math.max(a.max, c.max) }));
  for (const m of b.sigMaps) rebin(m, (a, c) => a + c);
}

// Adds one timed record to the shared global series and to the signature's own series.
function addToBuckets(b, sigMap, ts) {
  const k = Math.floor(ts / b.ms);
  sigMap.set(k, (sigMap.get(k) ?? 0) + 1);
  const g = b.global.get(k);
  if (g) {
    g.n += 1;
    if (ts < g.min) g.min = ts;
    if (ts > g.max) g.max = ts;
  } else b.global.set(k, { n: 1, min: ts, max: ts });
  while (sigMap.size > MAX_BUCKETS || b.global.size > MAX_BUCKETS) coarsen(b);
}

function median(values) {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Median of a series of `total` buckets whose non-empty values are `vals`; the rest are zero.
function medianWithZeros(vals, total) {
  const zeros = Math.max(0, total - vals.length);
  if (zeros > total / 2) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const at = (i) => (i < zeros ? 0 : s[i - zeros]);
  const mid = total >> 1;
  return total % 2 ? at(mid) : (at(mid - 1) + at(mid)) / 2;
}

function seriesStats(sig, ctx) {
  const q = [0, 0, 0, 0];
  const th = [0, 0, 0];
  const vals = [];
  let timed = 0;
  let peak = 0;
  for (const [k, n] of sig.buckets) {
    const f = Math.min(0.999999, Math.max(0, ((k + 0.5) * ctx.ms - ctx.start) / ctx.range));
    q[Math.floor(f * 4)] += n;
    th[Math.floor(f * 3)] += n;
    timed += n;
    vals.push(n);
    if (n > peak) peak = n;
  }
  return { q, th, timed, peak, medianAll: medianWithZeros(vals, Math.floor(ctx.range / ctx.ms) + 1) };
}

function classify(sig, ctx) {
  const hostsHit = sig.hosts.size;
  sig.hosts_hit = hostsHit;
  sig.reasons = [];
  if (!ctx.valid || sig.first_seen_ms === null) {
    sig.class = 'unclassified';
    return;
  }
  const st = seriesStats(sig, ctx);
  sig.peak = st.peak;
  const span = (sig.last_seen_ms - sig.first_seen_ms) / ctx.range;
  if (span >= BASELINE_SPAN && st.q.filter((n) => n > 0).length >= 3 && st.timed >= BASELINE_MIN_COUNT) {
    sig.class = 'baseline';
    return;
  }
  const r = sig.reasons;
  if ((sig.first_seen_ms - ctx.start) / ctx.range >= NEW_AFTER) r.push('new');
  if (st.peak >= Math.max(SPIKE_MIN, SPIKE_FACTOR * st.medianAll)) r.push('spike');
  if (st.th[0] >= 1 && st.th[2] >= ESCALATE_FACTOR * st.th[0]) r.push('escalating');
  if (hostsHit >= Math.max(BLAST_MIN_HOSTS, Math.ceil(BLAST_SHARE * ctx.totalHosts)) && span < BASELINE_SPAN) r.push('blast-radius');
  if (SEVERITY[sig.level] <= SEVERITY.ERROR && span < SEVERE_SHORT_SPAN) r.push('severe-short');
  sig.class = r.length ? 'anomaly' : 'intermittent';
}

function rarityOf(sig) {
  return sig.new_since_baseline ? RARITY['new-since-baseline'] : RARITY[sig.class];
}

function compareRank(a, b) {
  return (
    SEVERITY[a.level] - SEVERITY[b.level] ||
    b.hosts_hit - a.hosts_hit ||
    rarityOf(a) - rarityOf(b) ||
    a.count - b.count ||
    (a.first_seen_ms ?? Infinity) - (b.first_seen_ms ?? Infinity) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

function classLabel(sig) {
  if (sig.new_since_baseline) return 'new since the baseline run';
  if (sig.class === 'unclassified') return 'no usable time range';
  if (sig.class === 'anomaly') return `anomaly (${sig.reasons.join(', ')})`;
  return sig.class === 'baseline' ? 'baseline noise' : 'intermittent';
}

function rankReason(sig, totalHosts) {
  const hosts = totalHosts === 0 ? 'no host data' : `${sig.hosts_hit} host${sig.hosts_hit === 1 ? '' : 's'} hit`;
  const first = sig.first_seen_ms === null ? 'first seen unknown' : `first seen ${new Date(sig.first_seen_ms).toISOString()}`;
  return [`severity ${sig.level}`, hosts, classLabel(sig), `count ${sig.count}`, first].join('; ');
}

// Classifies, ranks and numbers the signatures (S001 = rank 1). Returns them sorted.
function analyzeSignatures(sigs, scan) {
  const { start, end } = scan.lineRange;
  const ctx = {
    ms: scan.buckets.ms,
    start,
    end,
    range: end - start,
    totalHosts: scan.hostStats.size,
    valid: start !== null && end - start >= MIN_RANGE_BUCKETS * scan.buckets.ms,
  };
  for (const s of sigs) classify(s, ctx);
  sigs.sort(compareRank);
  sigs.forEach((s, i) => {
    s.rank = i + 1;
    s.id = `S${String(i + 1).padStart(3, '0')}`;
    s.rank_reason = rankReason(s, ctx.totalHosts);
  });
  return { ctx };
}

export { SEVERITY, newBuckets, addToBuckets, analyzeSignatures, median, MAX_BUCKETS };
